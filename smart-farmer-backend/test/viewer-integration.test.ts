import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, readdir, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import pg from 'pg';
import {buildApp} from '../src/app.js';
import {sha256, token as sessionToken} from '../src/security.js';

const viewerMigration = '022_read_only_farm_viewer.sql';
const migration = (name: string) => readFile(new URL('../migrations/' + name, import.meta.url), 'utf8');
type Actor = {userId: string; token: string};

async function fixture(t: TestContext, includeViewer = true) {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.endsWith('_test'), 'An explicitly isolated *_test database is required');
  const schema = 'viewer_integration_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({connectionString: url});
  await admin.query('CREATE SCHEMA ' + schema);
  const db = new pg.Pool({connectionString: url, options: '-c search_path=' + schema});
  for (const name of (await readdir(new URL('../migrations/', import.meta.url))).filter(n => n.endsWith('.sql')).sort()) {
    if (includeViewer || name !== viewerMigration) await db.query(await migration(name));
  }
  const oldRoot = process.env.MEDIA_ROOT, oldProvider = process.env.MEDIA_PROVIDER;
  const mediaRoot = await mkdtemp(join(tmpdir(), 'farmer-viewer-'));
  process.env.MEDIA_ROOT = mediaRoot;
  process.env.MEDIA_PROVIDER = 'file';
  const app = buildApp(db, 'http://localhost:5173');
  app.log.level = 'silent';
  t.after(async () => {
    await app.close(); await db.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); await admin.end();
    await rm(mediaRoot, {recursive: true, force: true});
    if (oldRoot === undefined) delete process.env.MEDIA_ROOT; else process.env.MEDIA_ROOT = oldRoot;
    if (oldProvider === undefined) delete process.env.MEDIA_PROVIDER; else process.env.MEDIA_PROVIDER = oldProvider;
  });
  const farmId = randomUUID();
  await db.query("INSERT INTO farms(id,name,timezone) VALUES($1,'Synthetic viewer farm','Africa/Harare')", [farmId]);
  async function actor(role?: string): Promise<Actor> {
    const userId = randomUUID(), token = sessionToken();
    await db.query("INSERT INTO users(id,username,password_hash,language) VALUES($1,$2,'test-only-unused-password','sn')", [userId, userId]);
    await db.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '1 hour')", [sha256(token), userId]);
    if (role) await db.query('INSERT INTO memberships(user_id,farm_id,role) VALUES($1,$2,$3)', [userId, farmId, role]);
    return {userId, token};
  }
  const owner = await actor('owner'), base = '/v1/farms/' + farmId;
  const send = (method: any, path: string, body?: unknown, who = owner) => app.inject({
    method, url: path.startsWith('/v1/') || path === '/ready' ? path : base + path,
    headers: {authorization: 'Bearer ' + who.token}, ...(body === undefined ? {} : {payload: body as any}),
  });
  const created = await send('POST', '/projects', {name: 'Synthetic maize', crop: 'maize', objective: 'Private agronomy detail'});
  assert.equal(created.statusCode, 201, created.body);
  return {app, db, farmId, base, actor, owner, send, mediaRoot, projectId: created.json().id as string};
}

test('viewer rollout requires both role constraints and preserves pre-existing records', async t => {
  const f = await fixture(t, false);
  assert.equal((await f.send('GET', '/ready')).statusCode, 503, 'the API must not report ready with only migrations through 021');
  const before = (await f.db.query('SELECT id,name FROM projects ORDER BY id')).rows;
  await f.db.query(await migration(viewerMigration));
  assert.equal((await f.send('GET', '/ready')).statusCode, 200);
  assert.deepEqual((await f.db.query('SELECT id,name FROM projects ORDER BY id')).rows, before);
  const viewer = await f.actor('viewer');
  assert.equal((await f.send('GET', '/viewer-overview', undefined, viewer)).statusCode, 200);
  // A partial rollout that adds membership but omits invitation support is not ready.
  await f.db.query("ALTER TABLE invitations DROP CONSTRAINT invitations_role_check; ALTER TABLE invitations ADD CONSTRAINT invitations_role_check CHECK(role IN ('manager','worker','adviser'))");
  assert.equal((await f.send('GET', '/ready')).statusCode, 503);
  await f.db.query(await migration(viewerMigration));
  assert.equal((await f.send('GET', '/ready')).statusCode, 200);
  assert.equal((await f.db.query('SELECT role FROM memberships WHERE farm_id=$1 AND user_id=$2', [f.farmId, viewer.userId])).rows[0].role, 'viewer');
});

test('022 also upgrades an isolated database that already applied the unmerged 020 viewer candidate', async t => {
  const f = await fixture(t, false);
  await f.db.query("ALTER TABLE memberships DROP CONSTRAINT memberships_role_check; ALTER TABLE memberships ADD CONSTRAINT memberships_role_check CHECK(role IN ('owner','manager','worker','adviser','viewer')); ALTER TABLE invitations DROP CONSTRAINT invitations_role_check; ALTER TABLE invitations ADD CONSTRAINT invitations_role_check CHECK(role IN ('manager','worker','adviser','viewer'))");
  await f.db.query("CREATE TABLE schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now()); INSERT INTO schema_migrations(name) VALUES('020_read_only_farm_viewer.sql')");
  const viewer = await f.actor('viewer');
  await f.db.query(await migration(viewerMigration));
  assert.equal((await f.send('GET', '/viewer-overview', undefined, viewer)).statusCode, 200);
  assert.equal((await f.db.query("SELECT count(*)::int AS count FROM schema_migrations WHERE name='020_read_only_farm_viewer.sql'")).rows[0].count, 1, 'historical migration records are not rewritten');
});

test('readiness ignores unrelated constraint catalogs while another schema changes', async t => {
  const f = await fixture(t), schema = 'readiness_churn_' + randomUUID().replaceAll('-', '');
  const churn = new pg.Pool({connectionString: process.env.TEST_DATABASE_URL, max: 1});
  await churn.query('CREATE SCHEMA ' + schema);
  // Force another valid catalog plan so correctness does not depend on its
  // currently estimated row counts or use of the constraint-name index.
  await f.db.query('SET enable_indexscan=off; SET enable_bitmapscan=off');
  try {
    const changing = (async () => {
      for (let round = 0; round < 80; round++) {
        const definitions = Array.from({length: 20}, (_, i) =>
          'CREATE TABLE ' + schema + '.unrelated_' + i + '(role text CONSTRAINT ' +
          (i % 2 ? 'memberships_role_check' : 'invitations_role_check') + " CHECK(role IN ('owner','viewer')))").join(';');
        await churn.query(definitions);
        await churn.query('DROP TABLE ' + Array.from({length: 20}, (_, i) => schema + '.unrelated_' + i).join(','));
      }
    })();
    // Exercise the real catalog concurrently; a planner may evaluate WHERE
    // functions before an unrelated-row filter. Only the two selected role
    // constraints may be deparsed for readiness.
    const reading = (async () => {
      for (let i = 0; i < 160; i++) {
        const response = await f.send('GET', '/ready');
        assert.equal(response.statusCode, 200, response.body);
      }
    })();
    const outcomes = await Promise.allSettled([changing, reading]);
    for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
  } finally {
    await churn.query('DROP SCHEMA ' + schema + ' CASCADE');
    await churn.end();
  }
});

test('viewer remains restricted across monitoring, new farm tools, private media and account role changes', async t => {
  const f = await fixture(t), viewer = await f.actor('viewer'), outsider = await f.actor();
  await f.db.query("INSERT INTO tasks(id,farm_id,project_id,title,instructions,created_by,payload_hash) VALUES($1,$2,$3,'Check maize','Private work instructions',$4,'fixture')", [randomUUID(), f.farmId, f.projectId, f.owner.userId]);
  await f.db.query("INSERT INTO incidents(id,farm_id,project_id,title,description,severity,note,created_by,payload_hash) VALUES($1,$2,$3,'Pipe inspection','Private incident detail','low','Private note',$4,'fixture')", [randomUUID(), f.farmId, f.projectId, f.owner.userId]);
  const overview = await f.send('GET', '/viewer-overview', undefined, viewer);
  assert.equal(overview.statusCode, 200, overview.body);
  assert.deepEqual(Object.keys(overview.json().tasks[0]).sort(), ['due_at','id','status','title']);
  assert.deepEqual(Object.keys(overview.json().incidents[0]).sort(), ['created_at','id','severity','status','title']);
  assert.ok(!overview.body.includes('Private'));
  const reads = ['/monitoring','/monitoring/rules','/monitoring/alerts','/weather','/weather/observations',
    '/market-prices','/support/centres','/support/guides','/support/visits','/trials','/growing-systems',
    '/basic-phone','/media','/notifications','/notification-preferences','/provider-status'];
  for (const path of reads) {
    const own = await f.send('GET', path);
    assert.equal(own.statusCode, 200, path + ': ' + own.body);
    for (const who of [viewer, outsider]) assert.equal((await f.send('GET', path, undefined, who)).statusCode, 404, path);
  }
  for (const path of ['/monitoring/rules','/weather/refresh','/market-prices','/support/centres','/support/guides','/support/visits',
    '/trials','/growing-systems','/basic-phone/link','/media','/projects/' + f.projectId + '/companion/chat']) {
    assert.equal((await f.send('POST', path, {}, viewer)).statusCode, 404, path);
  }
  assert.equal((await f.send('GET', '/media/' + randomUUID() + '/content', undefined, viewer)).statusCode, 404);
  for (const role of ['worker','adviser','manager']) {
    const changed = await f.send('PATCH', '/members/' + viewer.userId, {role});
    assert.equal(changed.statusCode, 200, changed.body);
    assert.equal((await f.send('GET', '/monitoring', undefined, viewer)).statusCode, 200, role);
    assert.equal((await f.send('GET', '/market-prices', undefined, viewer)).statusCode, 200, role);
    assert.equal((await f.send('GET', '/viewer-overview', undefined, viewer)).statusCode, 404, role);
  }
  assert.equal((await f.send('PATCH', '/members/' + viewer.userId, {role: 'viewer'})).statusCode, 200);
  assert.equal((await f.send('GET', '/monitoring', undefined, viewer)).statusCode, 404);
  assert.equal((await f.send('GET', '/viewer-overview', undefined, viewer)).statusCode, 200);
  const farmList = await f.send('GET', '/v1/farms', undefined, viewer);
  assert.equal(farmList.json().items.find((farm: any) => farm.id === f.farmId).role, 'viewer');
  assert.equal((await f.send('DELETE', '/members/' + viewer.userId)).statusCode, 204);
  assert.equal((await f.send('GET', '/viewer-overview', undefined, viewer)).statusCode, 404);
});

test('an upload waiting on the farm lock cannot write after its actor is downgraded to viewer', async t => {
  const f = await fixture(t), worker = await f.actor('worker'), activityId = randomUUID(), mediaId = randomUUID();
  const activity = await f.send('POST', '/activities', {id: activityId, projectId: f.projectId, kind: 'observation',
    observedAt: new Date().toISOString(), note: 'Synthetic field evidence'}, worker);
  assert.equal(activity.statusCode, 201, activity.body);
  const blocker = await f.db.connect();
  let pending: Promise<any> | undefined;
  try {
    await blocker.query('BEGIN');
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await blocker.query('SELECT id FROM farms WHERE id=$1 FOR NO KEY UPDATE', [f.farmId]);
    await blocker.query("UPDATE memberships SET role='viewer' WHERE farm_id=$1 AND user_id=$2", [f.farmId, worker.userId]);
    pending = f.send('POST', '/media', {id: mediaId, activityId, mimeType: 'image/png',
      dataBase64: Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]).toString('base64')}, worker).then(response => response);
    let waiting = false;
    for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
      waiting = (await f.db.query('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting', [pid])).rows[0].waiting;
      if (!waiting) await pause(10);
    }
    assert.ok(waiting, 'the upload must reach the real row lock before the downgrade commits');
    await blocker.query('COMMIT');
    const response = await pending;
    assert.equal(response.statusCode, 404, response.body);
    assert.equal((await f.db.query('SELECT count(*)::int AS count FROM private_media WHERE id=$1', [mediaId])).rows[0].count, 0);
    assert.deepEqual(await readdir(f.mediaRoot), [], 'no private object is stored for a rejected upload');
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    if (pending) await pending;
  }
});
