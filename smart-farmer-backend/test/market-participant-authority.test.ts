import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile, readdir} from 'node:fs/promises';
import pg from 'pg';
import {buildApp} from '../src/app.js';

async function fixture() {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.endsWith('_test'), 'An isolated *_test PostgreSQL database is required');
  const admin = new pg.Pool({connectionString:url});
  const schema = 'market_participant_' + randomUUID().replaceAll('-', '');
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new pg.Pool({connectionString:url, options:`-c search_path=${schema}`});
  for (const name of (await readdir(new URL('../migrations/', import.meta.url))).filter(name => name.endsWith('.sql')).sort())
    await db.query(await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8'));
  const app = buildApp(db, 'http://localhost:5173');
  async function register(label: string) {
    const username = label + '_' + randomUUID().slice(0,8), password = 'isolated-participant-password';
    const created = await app.inject({method:'POST', url:'/v1/register', payload:{username,password,language:'sn',farmName:label+' fixture'}});
    assert.equal(created.statusCode, 201, created.body);
    const login = await app.inject({method:'POST', url:'/v1/sessions', payload:{username,password}});
    assert.equal(login.statusCode, 200, login.body);
    return {...created.json(), headers:{authorization:'Bearer '+login.json().token}};
  }
  const owner = await register('owner'), seller = await register('seller'), buyer = await register('buyer');
  await db.query("INSERT INTO memberships(farm_id,user_id,role) VALUES($1,$2,'manager')", [owner.farmId,seller.userId]);
  const prefix = '/v1/farms/' + owner.farmId;
  const send = async (method: any, path: string, payload: any, actor = owner) =>
    app.inject({method,url:path.startsWith('/v1/') ? path : prefix+path,headers:actor.headers,...(payload===undefined ? {} : {payload})});
  async function post(path: string, payload: any, actor = owner) {
    const response = await send('POST', path, payload, actor);
    assert.equal(response.statusCode, 201, response.body);
    return response.json();
  }
  const stock = await post('/stock', {id:randomUUID(),name:'Fixture grain',unit:'kg',quantity:5});
  const listing = await post('/listings', {id:randomUUID(),stockItemId:stock.id,title:'Fixture grain',quantity:5,price:2,currency:'USD',collectionArea:'Fixture district'});
  const enquiry = await post('/v1/market/listings/'+listing.id+'/enquiries', {id:randomUUID(),message:'Buyer asks about grain'}, buyer);
  const request = await post('/v1/market/requests', {id:randomUUID(),title:'Buyer needs grain',category:'produce',quantity:2,unit:'kg',area:'Fixture district',details:'Dry grain',expiresAt:new Date(Date.now()+3600000).toISOString()}, buyer);
  async function snapshot() {
    return {
      messages:(await db.query('SELECT * FROM market_messages ORDER BY id')).rows,
      responses:(await db.query('SELECT * FROM buying_responses ORDER BY id')).rows,
      requests:(await db.query('SELECT * FROM product_requests ORDER BY id')).rows,
      audits:Number((await db.query('SELECT count(*) AS n FROM audit_events')).rows[0].n),
    };
  }
  async function close() {await app.close();await db.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
  return {db,owner,seller,buyer,listing,enquiry,request,send,post,snapshot,close};
}

async function waitForBlock(db: pg.Pool, blockerPid: number, expected: RegExp) {
  for (let attempt=0; attempt<100; attempt++) {
    const blocked = await db.query(
      "SELECT a.query FROM pg_stat_activity a WHERE a.pid<>pg_backend_pid() AND $1=ANY(pg_blocking_pids(a.pid)) AND a.wait_event_type='Lock'",
      [blockerPid],
    );
    // An unrelated activity sample is not proof of the controlled SQL boundary.
    const waiting = blocked.rows.find(row => typeof row.query==='string' && expected.test(row.query));
    if (waiting) return waiting.query as string;
    await new Promise(resolve => setTimeout(resolve,30));
  }
  assert.fail('The HTTP request must wait on the exact controlled PostgreSQL transaction');
}

test('market participant lock polling ignores an unrelated activity sample until the intended SQL boundary', async () => {
  // Retained CI observation: the blocker/wait check matched while query still
  // named the preceding authentication read. It is not the controlled boundary.
  const authentication = 'SELECT s.user_id,s.onesa_grant,s.onesa_token_issuer,u.onesa_subject,u.onesa_issuer FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()';
  const membership = 'SELECT role FROM memberships WHERE farm_id=$1 AND user_id=$2 FOR SHARE';
  const samples = [[authentication], [], [authentication, membership]];
  let calls = 0;
  const db = {query: async (_sql: string, values: unknown[]) => {
    assert.deepEqual(values, [12345], 'Every poll must keep the same controlled blocker PID');
    assert.ok(calls < samples.length, 'The matching boundary should settle the poll');
    const queries = samples[calls++]!;
    return {rowCount:queries.length, rows:queries.map(query => ({query}))};
  }} as unknown as pg.Pool;
  assert.equal(await waitForBlock(db, 12345, /memberships.*FOR SHARE|INSERT INTO buying_responses/), membership);
  assert.equal(calls, 3, 'An unrelated first sample or first row must not release the controlled transaction');
});

test('market participant lock polling fails within its existing bound when no intended SQL boundary appears', async () => {
  let calls = 0;
  const db = {query: async (_sql: string, values: unknown[]) => {
    calls++;
    assert.deepEqual(values, [12345]);
    return {rowCount:1, rows:[{query:'SELECT s.user_id FROM sessions s JOIN users u ON u.id=s.user_id'}]};
  }} as unknown as pg.Pool;
  await assert.rejects(waitForBlock(db, 12345, /memberships.*FOR SHARE|INSERT INTO buying_responses/),
    /The HTTP request must wait on the exact controlled PostgreSQL transaction/);
  assert.equal(calls, 100, 'Unrelated samples must not bypass or extend the original poll count');
});

for (const kind of ['message','linked response'] as const) {
  for (const replay of [false,true]) {
    for (const change of ['demotion','removal'] as const) {
      test(`market participant authority refuses ${kind} ${replay ? 'replay' : 'creation'} after concurrent ${change}`, async t => {
        const f = await fixture();
        let blocker: pg.PoolClient | undefined, open = false, pending: Promise<any> | undefined;
        try {
          const body = {id:randomUUID(),message:'Seller shares a deliberate answer',...(kind==='linked response' ? {listingId:f.listing.id} : {})};
          const path = kind==='message' ? '/v1/market/enquiries/'+f.enquiry.id+'/messages' : '/v1/market/requests/'+f.request.id+'/responses';
          const initial = replay ? await f.post(path, body, f.seller) : null;
          const before = await f.snapshot();
          blocker = await f.db.connect(); await blocker.query('BEGIN'); open = true;
          const pid = Number((await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
          // Follow the owner's farm-before-membership order. Other transactions
          // still see the old committed role until this controlled change commits.
          await blocker.query('SELECT id FROM farms WHERE id=$1 FOR NO KEY UPDATE', [f.owner.farmId]);
          await blocker.query(change==='demotion' ? "UPDATE memberships SET role='worker' WHERE farm_id=$1 AND user_id=$2" : 'DELETE FROM memberships WHERE farm_id=$1 AND user_id=$2', [f.owner.farmId,f.seller.userId]);
          if (kind==='message' || replay) {
            await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['product:'+body.id]);
          } else {
            // The old response path reads the old role, then blocks on its
            // child INSERT's real foreign-key check. The fixed path waits at
            // membership FOR SHARE before it can start the business action.
            await blocker.query('SELECT id FROM buying_requests WHERE id=$1 FOR UPDATE', [f.request.id]);
          }
          pending = f.send('POST', path, body, f.seller);
          const boundary = kind==='message' || replay ? /pg_advisory_xact_lock/ : /memberships.*FOR SHARE|INSERT INTO buying_responses/;
          const waited = await waitForBlock(f.db, pid, boundary);
          assert.match(waited, boundary);
          await blocker.query('COMMIT'); open = false;
          const response = await pending;
          const after = await f.snapshot();
          t.diagnostic(JSON.stringify({
            kind,replay,change,waitedAt:waited.includes('pg_advisory_xact_lock') ? 'product_advisory' : waited.includes('memberships') ? 'membership' : 'response_parent_fk',
            status:response.statusCode,messageDelta:after.messages.length-before.messages.length,responseDelta:after.responses.length-before.responses.length,
            requestDelta:after.requests.length-before.requests.length,auditDelta:after.audits-before.audits,
          }));
          assert.deepEqual({status:response.statusCode,state:after}, {status:404,state:before}, response.body);
          assert.equal(response.json().error, 'not_found');
          // Restored current authority may reuse the same previously refused ID
          // or replay its original receipt, without creating a second response.
          await f.db.query("INSERT INTO memberships(farm_id,user_id,role) VALUES($1,$2,'manager') ON CONFLICT(farm_id,user_id) DO UPDATE SET role='manager'", [f.owner.farmId,f.seller.userId]);
          const allowed = await f.send('POST', path, body, f.seller);
          assert.equal(allowed.statusCode, replay ? 200 : 201, allowed.body);
          if (initial) assert.deepEqual(allowed.json(), initial);
          const again = await f.send('POST', path, body, f.seller);
          assert.equal(again.statusCode, 200, again.body);
          assert.deepEqual(again.json(), allowed.json());
          const receipt = (await f.db.query('SELECT farm_id,actor_id FROM product_requests WHERE id=$1', [body.id])).rows[0];
          assert.deepEqual(receipt, {farm_id:null,actor_id:f.seller.userId}, 'Historical null request scope and actor binding must survive');
          const table = kind==='message' ? 'market_messages' : 'buying_responses';
          assert.equal(Number((await f.db.query('SELECT count(*) AS n FROM '+table+' WHERE id=$1', [body.id])).rows[0].n), 1);
        } finally {
          if (open && blocker) await blocker.query('ROLLBACK');
          blocker?.release();
          if (pending) await pending.catch(() => {});
          await f.close();
        }
      });
    }
  }
}

test('market participant authority retains buyer messages and personal responses after seller membership removal', async () => {
  const f = await fixture();
  try {
    await f.db.query("INSERT INTO memberships(farm_id,user_id,role) VALUES($1,$2,'manager')", [f.owner.farmId,f.buyer.userId]);
    await f.db.query('DELETE FROM memberships WHERE farm_id=$1 AND user_id=ANY($2::uuid[])', [f.owner.farmId,[f.buyer.userId,f.seller.userId]]);
    const cases = [
      {path:'/v1/market/enquiries/'+f.enquiry.id+'/messages',body:{id:randomUUID(),message:'Buyer remains a personal participant'},actor:f.buyer},
      {path:'/v1/market/requests/'+f.request.id+'/responses',body:{id:randomUUID(),message:'Personal response without a farm listing'},actor:f.seller},
    ];
    for (const item of cases) {
      const created = await f.post(item.path, item.body, item.actor);
      const before = await f.snapshot();
      const again = await f.send('POST', item.path, item.body, item.actor);
      assert.equal(again.statusCode, 200, again.body);
      assert.deepEqual(again.json(), created);
      assert.deepEqual(await f.snapshot(), before);
      assert.deepEqual((await f.db.query('SELECT farm_id,actor_id FROM product_requests WHERE id=$1', [item.body.id])).rows[0], {farm_id:null,actor_id:item.actor.userId});
      const changed = await f.send('POST', item.path, {...item.body,message:'Changed payload with old ID'}, item.actor);
      assert.equal(changed.statusCode, 409, changed.body);
      assert.equal(changed.json().error, 'idempotency_conflict');
      const otherActor = await f.send('POST', item.path, item.body, f.owner);
      assert.equal(otherActor.statusCode, 409, otherActor.body);
      assert.equal(otherActor.json().error, 'idempotency_conflict');
      assert.deepEqual(await f.snapshot(), before);
    }
    const outsiderMessage = await f.send('POST', cases[0]!.path, {id:randomUUID(),message:'Former seller cannot impersonate the buyer'}, f.seller);
    assert.equal(outsiderMessage.statusCode, 404, outsiderMessage.body);
    const wrongFarmResponse = await f.send('POST', cases[1]!.path, {id:randomUUID(),message:'Cannot share a former farm listing',listingId:f.listing.id}, f.seller);
    assert.equal(wrongFarmResponse.statusCode, 404, wrongFarmResponse.body);
  } finally { await f.close(); }
});

test('market participant authority preserves archived-listing response replay while rechecking seller and payload', async () => {
  const f = await fixture();
  try {
    const path = '/v1/market/requests/'+f.request.id+'/responses';
    const body = {id:randomUUID(),message:'Current seller shares the listing',listingId:f.listing.id};
    const initial = await f.post(path, body, f.seller);
    const archived = await f.send('POST', '/listings/'+f.listing.id+'/archive', undefined);
    assert.equal(archived.statusCode, 200, archived.body);
    const before = await f.snapshot();
    const replay = await f.send('POST', path, body, f.seller);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json(), initial);
    assert.deepEqual(await f.snapshot(), before);
    const newResponse = await f.send('POST', path, {...body,id:randomUUID()}, f.seller);
    assert.equal(newResponse.statusCode, 404, 'An archived listing cannot be shared in a new response: '+newResponse.body);
    const changed = await f.send('POST', path, {...body,message:'Changed message'}, f.seller);
    assert.equal(changed.statusCode, 409, changed.body);
    const wrongActor = await f.send('POST', path, body, f.owner);
    assert.equal(wrongActor.statusCode, 409, wrongActor.body);
    await f.db.query("UPDATE memberships SET role='worker' WHERE farm_id=$1 AND user_id=$2", [f.owner.farmId,f.seller.userId]);
    const revokedReplay = await f.send('POST', path, body, f.seller);
    assert.equal(revokedReplay.statusCode, 404, revokedReplay.body);
    assert.deepEqual(await f.snapshot(), before);
    await f.db.query("UPDATE memberships SET role='manager' WHERE farm_id=$1 AND user_id=$2", [f.owner.farmId,f.seller.userId]);
    assert.equal((await f.send('POST', path, body, f.seller)).statusCode, 200);
    assert.equal((await f.db.query('SELECT farm_id FROM product_requests WHERE id=$1', [body.id])).rows[0].farm_id, null);
    assert.deepEqual(await f.snapshot(), before);
  } finally { await f.close(); }
});
