import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile, readdir} from 'node:fs/promises';
import pg from 'pg';
import {buildApp} from '../src/app.js';

async function fixture() {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.endsWith('_test'), 'An isolated *_test PostgreSQL database is required');
  const schema = 'market_authority_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({connectionString:url});
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new pg.Pool({connectionString:url,options:`-c search_path=${schema}`});
  for (const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name => name.endsWith('.sql')).sort())
    await db.query(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8'));
  const app = buildApp(db,'http://localhost:5173');
  async function register(label: string) {
    const username = label+'_'+randomUUID().slice(0,8), password = 'isolated-market-authority-password';
    const created = await app.inject({method:'POST',url:'/v1/register',payload:{username,password,language:'sn',farmName:label+' fixture'}});
    assert.equal(created.statusCode,201,created.body);
    const login = await app.inject({method:'POST',url:'/v1/sessions',payload:{username,password}});
    assert.equal(login.statusCode,200,login.body);
    return {...created.json(),headers:{authorization:'Bearer '+login.json().token}};
  }
  const owner = await register('owner'), seller = await register('seller'), buyer = await register('buyer');
  await db.query("INSERT INTO memberships(farm_id,user_id,role) VALUES($1,$2,'manager')",[owner.farmId,seller.userId]);
  const prefix = '/v1/farms/'+owner.farmId;
  const send = async (method: any, path: string, payload: any, actor = owner) =>
    app.inject({method,url:path.startsWith('/v1/') ? path : prefix+path,headers:actor.headers,...(payload===undefined ? {} : {payload})});
  async function post(path: string, body: any, actor = owner) {
    const response = await send('POST',path,body,actor);
    assert.equal(response.statusCode,201,response.body);
    return response.json();
  }
  const stock = await post('/stock',{id:randomUUID(),name:'Fixture grain',unit:'kg',quantity:5});
  const listing = await post('/listings',{id:randomUUID(),stockItemId:stock.id,title:'Fixture grain',quantity:5,price:2,currency:'USD',collectionArea:'Fixture district'});
  async function offer() {
    return post('/v1/market/listings/'+listing.id+'/offers',{id:randomUUID(),quantity:1,amount:2,currency:'USD',expiresAt:new Date(Date.now()+3600000).toISOString()},buyer);
  }
  async function snapshot() {
    return {
      listing:(await db.query('SELECT title,status,version,remaining_quantity FROM market_listings WHERE id=$1',[listing.id])).rows[0],
      stock:(await db.query('SELECT quantity,reserved_quantity FROM stock_items WHERE id=$1',[stock.id])).rows[0],
      offers:(await db.query('SELECT id,status,version,order_id FROM market_offers WHERE listing_id=$1 ORDER BY id',[listing.id])).rows,
      orders:Number((await db.query('SELECT count(*) AS n FROM market_orders WHERE listing_id=$1',[listing.id])).rows[0].n),
      requests:Number((await db.query('SELECT count(*) AS n FROM product_requests')).rows[0].n),
      audits:Number((await db.query('SELECT count(*) AS n FROM audit_events WHERE farm_id=$1',[owner.farmId])).rows[0].n),
    };
  }
  async function close() {await app.close();await db.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
  return {db,owner,seller,buyer,stock,listing,send,post,offer,snapshot,close};
}

async function waitForBlock(db: pg.Pool, blockerPid: number) {
  for(let n=0;n<100;n++) {
    const rows=await db.query("SELECT a.query FROM pg_stat_activity a WHERE a.pid<>pg_backend_pid() AND $1=ANY(pg_blocking_pids(a.pid)) AND a.wait_event_type='Lock'",[blockerPid]);
    if(rows.rowCount) return rows.rows[0].query as string;
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  assert.fail('The HTTP request must reach a real PostgreSQL lock wait');
}

for(const change of ['demotion','removal'] as const) {
  for(const operation of ['listing edit','listing archive','offer accepted','offer rejected'] as const) {
    test(`market authority refuses ${operation} after concurrent ${change}`,async () => {
      const f=await fixture();
      let blocker: pg.PoolClient|undefined, open=false, pending: Promise<any>|undefined;
      try {
        const offer=operation.startsWith('offer ') ? await f.offer() : null;
        const before=await f.snapshot();
        const body=operation==='listing edit' ? {version:1,reason:'Reviewed fixture change',title:'Changed after revocation'}
          : operation==='listing archive' ? undefined
          : {id:randomUUID(),version:1,status:operation==='offer accepted' ? 'accepted' : 'rejected'};
        const path=offer ? '/v1/market/offers/'+offer.id+'/status'
          : '/listings/'+f.listing.id+(operation==='listing archive' ? '/archive' : '');
        const method=operation==='listing edit' ? 'PATCH' : 'POST';
        blocker=await f.db.connect();await blocker.query('BEGIN');open=true;
        const pid=Number((await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
        await blocker.query('SELECT id FROM farms WHERE id=$1 FOR NO KEY UPDATE',[f.owner.farmId]);
        await blocker.query(change==='demotion' ? "UPDATE memberships SET role='worker' WHERE farm_id=$1 AND user_id=$2" : 'DELETE FROM memberships WHERE farm_id=$1 AND user_id=$2',[f.owner.farmId,f.seller.userId]);
        await blocker.query('SELECT id FROM market_listings WHERE id=$1 FOR UPDATE',[f.listing.id]);
        pending=f.send(method,path,body,f.seller);
        const waited=await waitForBlock(f.db,pid);
        assert.match(waited,/memberships|market_listings/);
        await blocker.query('COMMIT');open=false;
        const response=await pending;
        const observed={status:response.statusCode,state:await f.snapshot()};
        assert.deepEqual(observed,{status:404,state:before},response.body);
        assert.equal(response.json().error,'not_found');
        const current=await f.send(method,path,body,f.owner);
        assert.equal(current.statusCode,offer ? 201 : 200,current.body);
        if(offer) {
          const replay=await f.send(method,path,body,f.owner);
          assert.equal(replay.statusCode,200,replay.body);
          assert.deepEqual(replay.json(),current.json());
          assert.equal((await f.db.query('SELECT farm_id FROM product_requests WHERE id=$1',[body!.id])).rows[0].farm_id,null,'Existing global request scope must not change');
          assert.equal((await f.snapshot()).orders,operation==='offer accepted' ? 1 : 0);
        }
      } finally {
        if(open && blocker) await blocker.query('ROLLBACK');
        blocker?.release();
        if(pending) await pending.catch(()=>{});
        await f.close();
      }
    });
  }
}

test('market authority rechecks seller on an existing null-scoped offer retry without reserving twice',async () => {
  const f=await fixture();
  let blocker: pg.PoolClient|undefined, open=false, pending: Promise<any>|undefined;
  try {
    const offer=await f.offer(), body={id:randomUUID(),version:1,status:'accepted'};
    const path='/v1/market/offers/'+offer.id+'/status';
    const initial=await f.send('POST',path,body,f.seller);
    assert.equal(initial.statusCode,201,initial.body);
    assert.equal((await f.db.query('SELECT farm_id FROM product_requests WHERE id=$1',[body.id])).rows[0].farm_id,null);
    const before=await f.snapshot();
    blocker=await f.db.connect();await blocker.query('BEGIN');open=true;
    const pid=Number((await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    await blocker.query('SELECT id FROM farms WHERE id=$1 FOR NO KEY UPDATE',[f.owner.farmId]);
    await blocker.query("UPDATE memberships SET role='worker' WHERE farm_id=$1 AND user_id=$2",[f.owner.farmId,f.seller.userId]);
    await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['product:'+body.id]);
    pending=f.send('POST',path,body,f.seller);
    assert.match(await waitForBlock(f.db,pid),/pg_advisory_xact_lock/);
    await blocker.query('COMMIT');open=false;
    const denied=await pending;
    assert.equal(denied.statusCode,404,denied.body);
    assert.equal(denied.json().error,'not_found');
    assert.deepEqual(await f.snapshot(),before);
    await f.db.query("UPDATE memberships SET role='manager' WHERE farm_id=$1 AND user_id=$2",[f.owner.farmId,f.seller.userId]);
    const replay=await f.send('POST',path,body,f.seller);
    assert.equal(replay.statusCode,200,replay.body);
    assert.deepEqual(replay.json(),initial.json());
    assert.deepEqual(await f.snapshot(),before);
    assert.equal(before.orders,1);
  } finally {
    if(open && blocker) await blocker.query('ROLLBACK');
    blocker?.release();
    if(pending) await pending.catch(()=>{});
    await f.close();
  }
});

test('market authority preserves buyer withdrawal without seller membership',async () => {
  const f=await fixture();
  try {
    const offer=await f.offer(), body={id:randomUUID(),version:1,status:'withdrawn'};
    const path='/v1/market/offers/'+offer.id+'/status';
    const response=await f.send('POST',path,body,f.buyer);
    assert.equal(response.statusCode,201,response.body);
    assert.equal(response.json().status,'withdrawn');
    const replay=await f.send('POST',path,body,f.buyer);
    assert.equal(replay.statusCode,200,replay.body);
    assert.deepEqual(replay.json(),response.json());
    assert.equal((await f.snapshot()).orders,0);
  } finally {await f.close();}
});
