import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.js';

type Scenario = {
  name: string; action: string; table: string; initialRole?: string;
  nextRole: string | null; denied: number; error: string;
};
const scenarios: Scenario[] = [
  { name: 'project creation after membership removal', action: 'project-create', table: 'projects', nextRole: null, denied: 404, error: 'not_found' },
  { name: 'project edit', action: 'project-edit', table: 'projects', nextRole: 'worker', denied: 404, error: 'not_found' },
  { name: 'cost activity and linked task completion', action: 'cost', table: 'activities', nextRole: 'worker', denied: 403, error: 'financial_permission_required' },
  { name: 'stock opening', action: 'stock-create', table: 'stock_items', nextRole: 'worker', denied: 404, error: 'not_found' },
  { name: 'stock purchase and expense', action: 'stock-purchase', table: 'stock_record_requests', nextRole: 'worker', denied: 404, error: 'not_found' },
  { name: 'task creation', action: 'task-create', table: 'tasks', nextRole: 'worker', denied: 404, error: 'not_found' },
  { name: 'manager-only task edit after demotion to worker', action: 'task-edit', table: 'tasks', nextRole: 'worker', denied: 403, error: 'task_permission_required' },
  { name: 'assigned incident creation after demotion to worker', action: 'incident-create', table: 'incidents', nextRole: 'worker', denied: 403, error: 'assignment_permission_required' },
  { name: 'manager-only incident assignment after demotion to worker', action: 'incident-edit', table: 'incidents', nextRole: 'worker', denied: 403, error: 'incident_permission_required' },
  { name: 'manual animal revenue payment', action: 'payment', table: 'manual_payment_records', nextRole: 'worker', denied: 404, error: 'not_found' },
  { name: 'worker input use after demotion to adviser', action: 'input-use', table: 'activities', initialRole: 'worker', nextRole: 'adviser', denied: 403, error: 'adviser_observation_only' },
  { name: 'adviser observation after demotion to viewer', action: 'observation', table: 'activities', initialRole: 'adviser', nextRole: 'viewer', denied: 404, error: 'not_found' },
];

async function fixture(scenario?: Scenario) {
  const connectionString = process.env.TEST_DATABASE_URL;
  assert.ok(connectionString, 'TEST_DATABASE_URL must name an isolated PostgreSQL test database');
  const schema = 'core_authority_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString });
  await admin.query('CREATE SCHEMA ' + schema);
  const db = new pg.Pool({ connectionString, options: '-c search_path=' + schema });
  const media = await mkdtemp(join(tmpdir(), 'core-authority-'));
  const previousMedia = process.env.MEDIA_ROOT;
  process.env.MEDIA_ROOT = media;
  const app = buildApp(db, 'http://localhost:5173');
  app.log.level = 'silent';
  const close = async () => {
    await app.close(); await db.end(); await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); await admin.end();
    if (previousMedia === undefined) delete process.env.MEDIA_ROOT; else process.env.MEDIA_ROOT = previousMedia;
    await rm(media, { recursive: true, force: true });
  };
  try {
    for (const name of (await readdir(new URL('../migrations/', import.meta.url))).filter(name => name.endsWith('.sql')).sort())
      await db.query(await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8'));
    async function register(name: string) {
      const username = name + '_' + randomUUID().slice(0, 8), password = 'Synthetic-core-authority-password';
      const registered = await app.inject({ method: 'POST', url: '/v1/register', payload: { username, password, language: 'sn', farmName: name + ' fixture' } });
      assert.equal(registered.statusCode, 201, registered.body);
      const signed = await app.inject({ method: 'POST', url: '/v1/sessions', payload: { username, password } });
      assert.equal(signed.statusCode, 200, signed.body);
      return { ...registered.json(), headers: { authorization: 'Bearer ' + signed.json().token } };
    }
    const owner = await register('owner'), actor = await register('actor');
    const initialRole = scenario?.initialRole ?? 'manager';
    await db.query('INSERT INTO memberships(user_id,farm_id,role) VALUES($1,$2,$3)', [actor.userId, owner.farmId, initialRole]);
    const send = (person: any, method: any, path: string, body?: any) => app.inject({ method, url: path, headers: person.headers, ...(body === undefined ? {} : { payload: body }) });
    const request = async (person: any, method: any, path: string, body: any, status = 201) => {
      const response = await send(person, method, path, body);
      assert.equal(response.statusCode, status, response.body);
      return response.json();
    };
    const prefix = '/v1/farms/' + owner.farmId, observedAt = new Date().toISOString();
    const project = await request(owner, 'POST', prefix + '/projects', { id: randomUUID(), name: 'Synthetic maize project', crop: 'maize' });
    const stock = await request(owner, 'POST', prefix + '/stock', { id: randomUUID(), name: 'Synthetic seed stock', projectId: project.id, unit: 'kg', quantity: 10, unitCost: 2, currency: 'USD' });
    const task = await request(owner, 'POST', prefix + '/tasks', { id: randomUUID(), title: 'Recorded fixture task', projectId: project.id, assigneeId: scenario?.action === 'cost' ? actor.userId : owner.userId });
    const incident = await request(owner, 'POST', prefix + '/incidents', { id: randomUUID(), title: 'Recorded fixture incident', projectId: project.id, severity: 'low' });
    let method = 'POST', path = prefix, body: any = { id: randomUUID() };
    switch (scenario?.action) {
      case 'project-create': path += '/projects'; body = { ...body, name: 'New reviewed field', crop: 'maize' }; break;
      case 'project-edit': method = 'PATCH'; path += '/projects/' + project.id; body = { version: 1, reason: 'Reviewed new name', name: 'Updated field' }; break;
      case 'cost': path += '/activities'; body = { ...body, projectId: project.id, kind: 'cost', amount: 7, currency: 'USD', taskId: task.id, taskVersion: 1, observedAt }; break;
      case 'stock-create': path += '/stock'; body = { ...body, name: 'New stock', unit: 'kg', quantity: 3, projectId: project.id, unitCost: 2, currency: 'USD' }; break;
      case 'stock-purchase': path += '/stock/' + stock.id + '/movements'; body = { ...body, kind: 'purchase', quantity: 2, unit: 'kg', amount: 6, currency: 'USD', observedAt, reason: 'Manual purchase fixture' }; break;
      case 'task-create': path += '/tasks'; body = { ...body, title: 'New task', projectId: project.id }; break;
      case 'task-edit': method = 'PATCH'; path += '/tasks/' + task.id; body = { version: 1, title: 'Privileged title edit' }; break;
      case 'incident-create': path += '/incidents'; body = { ...body, title: 'Assigned new incident', projectId: project.id, severity: 'medium', assigneeId: owner.userId }; break;
      case 'incident-edit': method = 'PATCH'; path += '/incidents/' + incident.id; body = { version: 1, status: 'acknowledged', assigneeId: actor.userId }; break;
      case 'input-use': path += '/activities'; body = { ...body, projectId: project.id, kind: 'input_use', stockItemId: stock.id, quantity: 2, unit: 'kg', observedAt }; break;
      case 'observation': path += '/activities'; body = { ...body, projectId: project.id, kind: 'observation', note: 'Observed fixture condition', observedAt }; break;
      case 'payment': {
        const animals = await request(owner, 'POST', prefix + '/projects', { id: randomUUID(), name: 'Synthetic broilers', enterpriseType: 'broiler', openingCount: 5, countBasis: 'verified', asOfDate: observedAt.slice(0, 10) });
        const eventId = randomUUID();
        await request(owner, 'POST', prefix + '/projects/' + animals.id + '/events', { id: eventId, type: 'sale', count: 1, amount: 20, currency: 'USD', observedAt });
        const revenue = (await db.query("SELECT id FROM financial_entries WHERE farm_id=$1 AND source_id=$2 AND kind='revenue'", [owner.farmId, eventId])).rows[0];
        assert.ok(revenue);
        path += '/projects/' + animals.id + '/payments'; body = { ...body, revenueId: revenue.id, amount: 5, currency: 'USD', observedAt, note: 'Manually received fixture payment' }; break;
      }
    }
    const snapshot = async () => {
      const result: Record<string, any[]> = {};
      for (const table of ['projects', 'activities', 'stock_items', 'stock_movements', 'stock_record_requests', 'tasks', 'incidents', 'financial_entries', 'manual_payment_records'])
        result[table] = (await db.query('SELECT * FROM ' + table + ' WHERE farm_id=$1 ORDER BY id', [owner.farmId])).rows;
      result.audit = (await db.query("SELECT * FROM audit_events WHERE farm_id=$1 AND entity_type IN('project','task','incident') ORDER BY id", [owner.farmId])).rows;
      return result;
    };
    const memberPath = prefix + '/members/' + actor.userId;
    const restoreRole = async () => {
      if (scenario?.nextRole === null) {
        const invitation = await request(owner, 'POST', prefix + '/invitations', { role: initialRole });
        await request(actor, 'POST', '/v1/invitations/accept', { token: invitation.token });
      } else await request(owner, 'PATCH', memberPath, { role: initialRole }, 200);
    };
    return { db, owner, actor, prefix, project, stock, task, incident, observedAt, body, method, memberPath, send, request, snapshot, restoreRole, close, act: () => send(actor, method, path, body) };
  } catch (error) { await close(); throw error; }
}

for (const scenario of scenarios) test('core authority: ' + scenario.name + ' rejects authority lost before the write', { timeout: 25000 }, async () => {
  const f = await fixture(scenario);
  let writeLocker: pg.PoolClient | undefined, membershipLocker: pg.PoolClient | undefined;
  let mutation: ReturnType<typeof f.act> | undefined, demotion: ReturnType<typeof f.send> | undefined;
  try {
    const before = await f.snapshot();
    writeLocker = await f.db.connect(); await writeLocker.query('BEGIN');
    // A real table lock blocks only the target mutation, without a test hook in the app.
    await writeLocker.query('LOCK TABLE ' + scenario.table + ' IN SHARE MODE');
    const writePid = Number((await writeLocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    membershipLocker = await f.db.connect(); await membershipLocker.query('BEGIN');
    await membershipLocker.query('SELECT role FROM memberships WHERE farm_id=$1 AND user_id=$2 FOR UPDATE', [f.owner.farmId, f.actor.userId]);
    const membershipPid = Number((await membershipLocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    const waitFor = async (predicate: (row: any) => boolean, message: string) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const rows = (await f.db.query("SELECT pid,query,pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock'")).rows;
        const found = rows.find(predicate); if (found) return found;
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      assert.fail(message);
    };
    demotion = f.send(f.owner, scenario.nextRole === null ? 'DELETE' : 'PATCH', f.memberPath, scenario.nextRole === null ? undefined : { role: scenario.nextRole });
    const ownerWait = await waitFor(row => String(row.query).includes('SELECT role FROM memberships') && String(row.query).includes('FOR UPDATE') && row.blockers.includes(membershipPid), 'Owner authority change must queue before the stale request');
    mutation = f.act();
    await waitFor(row => (String(row.query).includes('SELECT role FROM memberships') && String(row.query).includes('FOR SHARE') && (row.blockers.includes(membershipPid) || row.blockers.includes(Number(ownerWait.pid)))) || (Number(row.pid) !== Number(ownerWait.pid) && row.blockers.includes(writePid)), 'Request must pass HTTP authorization and reach membership or the target write');
    await membershipLocker.query('COMMIT'); membershipLocker.release(); membershipLocker = undefined;
    const revoked = await demotion; assert.equal(revoked.statusCode, scenario.nextRole === null ? 204 : 200, revoked.body);
    const current = (await f.db.query('SELECT role FROM memberships WHERE farm_id=$1 AND user_id=$2', [f.owner.farmId, f.actor.userId])).rows[0];
    assert.equal(current?.role ?? null, scenario.nextRole);
    await writeLocker.query('COMMIT'); writeLocker.release(); writeLocker = undefined;
    const response = await mutation, after = await f.snapshot();
    assert.equal(response.statusCode, scenario.denied, JSON.stringify({ response: response.json(), before: Object.fromEntries(Object.entries(before).map(([key, rows]) => [key, rows.length])), after: Object.fromEntries(Object.entries(after).map(([key, rows]) => [key, rows.length])) }));
    assert.equal(response.json().error, scenario.error);
    assert.deepEqual(after, before, 'Rejected authority must leave source rows, task/incident state, stock, money, audit and replay receipts untouched');

    await f.restoreRole();
    const authorized = await f.act(); assert.equal(authorized.statusCode, f.method === 'POST' ? 201 : 200, authorized.body);
    const completed = await f.snapshot();
    if (['cost', 'stock-purchase', 'input-use', 'payment'].includes(scenario.action)) {
      const rows = completed.financial_entries.filter(row => row.source_id === f.body.id);
      assert.equal(rows.length, 1, 'An authorized operation has exactly one financial effect');
      assert.equal(Number(rows[0].amount), { cost: 7, 'stock-purchase': 6, 'input-use': 4, payment: 5 }[scenario.action]);
      assert.equal(rows[0].kind, { cost: 'expense', 'stock-purchase': 'expense', 'input-use': 'input_consumption', payment: 'payment' }[scenario.action]);
    }
    if (scenario.action === 'cost') assert.equal(completed.tasks.find(row => row.id === f.task.id).status, 'completed');
    if (scenario.action === 'input-use') assert.equal(Number(completed.stock_items.find(row => row.id === f.stock.id).quantity), 8);
    if (scenario.action === 'stock-purchase') assert.equal(Number(completed.stock_items.find(row => row.id === f.stock.id).quantity), 12);
    if (scenario.action === 'payment') { assert.equal(authorized.json().provenance, 'manual'); assert.equal(authorized.json().providerVerified, false); }
    const replay = await f.act(); assert.equal(replay.statusCode, f.method === 'POST' ? 200 : 409, replay.body);
    if (f.method === 'PATCH') assert.equal(replay.json().error, 'version_conflict');
    assert.deepEqual(await f.snapshot(), completed, 'Same-ID replay or stale-version rejection must not duplicate any effect');
  } finally {
    for (const locker of [membershipLocker, writeLocker]) if (locker) { await locker.query('ROLLBACK').catch(() => {}); locker.release(); }
    await Promise.allSettled([mutation, demotion].filter(Boolean));
    await f.close();
  }
});

test('core authority preserves assigned worker progress and adviser observation/incident permissions', async () => {
  const f = await fixture();
  try {
    await f.request(f.owner, 'PATCH', f.prefix + '/tasks/' + f.task.id, { version: 1, assigneeId: f.actor.userId }, 200);
    await f.request(f.owner, 'PATCH', f.memberPath, { role: 'worker' }, 200);
    await f.request(f.actor, 'PATCH', f.prefix + '/tasks/' + f.task.id, { version: 2, status: 'started' }, 200);
    const work = { id: randomUUID(), projectId: f.project.id, kind: 'work', taskId: f.task.id, taskVersion: 3, observedAt: f.observedAt, note: 'Worker completion evidence' };
    await f.request(f.actor, 'POST', f.prefix + '/activities', work);
    const afterWork = await f.snapshot();
    await f.request(f.actor, 'POST', f.prefix + '/activities', work, 200);
    assert.deepEqual(await f.snapshot(), afterWork);
    assert.equal(afterWork.tasks.find(row => row.id === f.task.id).status, 'completed');
    const forbidden = await f.send(f.actor, 'PATCH', f.prefix + '/tasks/' + f.task.id, { version: 4, title: 'Forbidden worker reassignment' });
    assert.equal(forbidden.statusCode, 403); assert.equal(forbidden.json().error, 'task_permission_required');

    await f.request(f.owner, 'PATCH', f.memberPath, { role: 'adviser' }, 200);
    for (const kind of ['observation', 'rain']) {
      const observation = { id: randomUUID(), projectId: f.project.id, kind, observedAt: f.observedAt, note: 'Adviser field observation' };
      await f.request(f.actor, 'POST', f.prefix + '/activities', observation);
      await f.request(f.actor, 'POST', f.prefix + '/activities', observation, 200);
    }
    const incident = await f.request(f.actor, 'POST', f.prefix + '/incidents', { id: randomUUID(), title: 'Adviser follow-up', severity: 'low' });
    await f.request(f.actor, 'PATCH', f.prefix + '/incidents/' + incident.id, { version: 1, status: 'resolved', note: 'Observed resolution' }, 200);
    const beforeDenied = await f.snapshot();
    const assigned = await f.send(f.actor, 'PATCH', f.prefix + '/incidents/' + incident.id, { version: 2, status: 'open', assigneeId: f.actor.userId });
    assert.equal(assigned.statusCode, 403); assert.equal(assigned.json().error, 'incident_permission_required');
    const consumption = await f.send(f.actor, 'POST', f.prefix + '/activities', { id: randomUUID(), projectId: f.project.id, kind: 'input_use', stockItemId: f.stock.id, quantity: 1, unit: 'kg', observedAt: f.observedAt });
    assert.equal(consumption.statusCode, 403); assert.equal(consumption.json().error, 'adviser_observation_only');
    assert.deepEqual(await f.snapshot(), beforeDenied);
    assert.equal(beforeDenied.financial_entries.length, 0);
    assert.equal(Number(beforeDenied.stock_items.find(row => row.id === f.stock.id).quantity), 10);
  } finally { await f.close(); }
});
