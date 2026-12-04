import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile, readdir} from 'node:fs/promises';
import pg from 'pg';
import {buildApp} from '../src/app.js';

async function fixture(role='manager') {
  const url=process.env.TEST_DATABASE_URL;
  assert.ok(url&&new URL(url).pathname.endsWith('_test'),'An isolated *_test PostgreSQL database is required');
  const schema='invitation_review_authority_'+randomUUID().replaceAll('-','');
  const admin=new pg.Pool({connectionString:url});await admin.query(`CREATE SCHEMA ${schema}`);
  const db=new pg.Pool({connectionString:url,options:`-c search_path=${schema}`});
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())
    await db.query(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8'));
  const app=buildApp(db,'http://localhost:5173');
  async function register(label:string) {
    const username=label+'_'+randomUUID().slice(0,8),password='Isolated-invitation-review-password';
    const created=await app.inject({method:'POST',url:'/v1/register',payload:{username,password,language:'sn',farmName:label+' fixture'}});
    assert.equal(created.statusCode,201,created.body);
    const login=await app.inject({method:'POST',url:'/v1/sessions',payload:{username,password}});
    assert.equal(login.statusCode,200,login.body);
    return {...created.json(),headers:{authorization:'Bearer '+login.json().token}};
  }
  const owner=await register('owner'),operator=await register('operator');
  await db.query('INSERT INTO memberships(farm_id,user_id,role) VALUES($1,$2,$3)',[owner.farmId,operator.userId,role]);
  const prefix='/v1/farms/'+owner.farmId;
  const send=(method:any,path:string,payload:any,actor=owner)=>app.inject({method,url:path.startsWith('/v1/')?path:prefix+path,headers:actor.headers,...(payload===undefined?{}:{payload})});
  async function post(path:string,payload:any,actor=owner,status=201) {
    const r=await send('POST',path,payload,actor);assert.equal(r.statusCode,status,r.body);return r.json();
  }
  async function completedBooking() {
    const provider=await register('provider'), pp='/v1/farms/'+provider.farmId;
    const service=await post(pp+'/services',{id:randomUUID(),name:'Fixture service',description:'Agreed fixture service',serviceArea:'Fixture district',rate:10,currency:'USD',rateBasis:'hour',operatorIncluded:true,fuelIncluded:true},provider);
    let booking=await post('/v1/services/'+service.id+'/bookings',{id:randomUUID(),farmId:owner.farmId,startsAt:new Date(Date.now()+3600000).toISOString(),endsAt:new Date(Date.now()+7200000).toISOString(),requestedQuantity:1,requestedUnit:'hour'});
    booking=await post(pp+'/bookings/'+booking.id+'/status',{status:'quoted',version:booking.version,amount:10,currency:'USD',workDescription:'Agreed fixture service'},provider,200);
    booking=await post('/bookings/'+booking.id+'/status',{status:'confirmed',version:booking.version},owner,200);
    await post(pp+'/bookings/'+booking.id+'/work',{id:randomUUID(),observedAt:new Date().toISOString(),quantity:1,unit:'hour',note:'Recorded fixture work'},provider);
    booking=await post('/bookings/'+booking.id+'/status',{status:'completed',version:booking.version},owner,200);
    return booking;
  }
  async function snapshot() {
    return {
      invitations:(await db.query('SELECT id,role,created_by,accepted_by,accepted_at FROM invitations WHERE farm_id=$1 ORDER BY id',[owner.farmId])).rows,
      reviews:(await db.query('SELECT id,actor_id,booking_id,order_id,rating,note FROM interaction_reviews ORDER BY id')).rows,
    };
  }
  async function close(){await app.close();await db.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
  return {db,owner,operator,send,post,completedBooking,snapshot,close};
}
async function waitForBlock(db:pg.Pool,pid:number,expected:RegExp) {
  for(let n=0;n<100;n++) {
    const r=await db.query("SELECT query FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND $1=ANY(pg_blocking_pids(pid)) AND wait_event_type='Lock'",[pid]);
    // The activity view and blocking PIDs can reflect adjacent statements.
    if(r.rows.some(row=>expected.test(row.query)))return;
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  assert.fail(`The request must reach a real PostgreSQL lock wait for ${expected}`);
}

for(const operation of ['create worker','create manager','delete'] as const) {
  test(`invitation authority rejects ${operation} after concurrent demotion`,async()=>{
    const f=await fixture(operation==='create manager'?'owner':'manager');
    let blocker:pg.PoolClient|undefined,open=false,pending:Promise<any>|undefined;
    try {
      const invitation=operation==='delete'?await f.post('/invitations',{role:'worker'}):null;
      const path='/invitations'+(invitation?'/'+invitation.id:'');
      const body=operation==='delete'?undefined:{role:operation==='create manager'?'manager':'worker'};
      const method=operation==='delete'?'DELETE':'POST';
      const before=await f.snapshot();
      blocker=await f.db.connect();await blocker.query('BEGIN');open=true;
      const pid=Number((await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      await blocker.query('SELECT id FROM farms WHERE id=$1 FOR NO KEY UPDATE',[f.owner.farmId]);
      await blocker.query('UPDATE memberships SET role=$3 WHERE farm_id=$1 AND user_id=$2',[f.owner.farmId,f.operator.userId,operation==='create manager'?'manager':'worker']);
      // A normal table lock keeps the old INSERT/DELETE pending after its outer role read.
      await blocker.query('LOCK TABLE invitations IN SHARE MODE');
      pending=f.send(method,path,body,f.operator);
      await waitForBlock(f.db,pid,/farms|memberships|invitations/);
      await blocker.query('COMMIT');open=false;
      const denied=await pending;
      assert.deepEqual({status:denied.statusCode,state:await f.snapshot()},{status:404,state:before},denied.body);
      assert.equal(denied.json().error,'not_found');
      const allowed=await f.send(method,path,body,f.owner);
      assert.equal(allowed.statusCode,operation==='delete'?204:201,allowed.body);
      if(operation!=='delete') {
        assert.equal(allowed.headers['cache-control'],'no-store');
        assert.match(allowed.json().token,/^[A-Za-z0-9_-]{43}$/);
      }
    } finally {
      if(open&&blocker)await blocker.query('ROLLBACK');blocker?.release();
      if(pending)await pending.catch(()=>{});await f.close();
    }
  });
}

for(const change of ['demotion','removal'] as const) {
  test(`completed service review rejects a customer manager's concurrent ${change}`,async()=>{
    const f=await fixture();
    let blocker:pg.PoolClient|undefined,open=false,pending:Promise<any>|undefined;
    try {
      const booking=await f.completedBooking(),body={id:randomUUID(),bookingId:booking.id,rating:4,note:'Fixture review'};
      const before=await f.snapshot();
      blocker=await f.db.connect();await blocker.query('BEGIN');open=true;
      const pid=Number((await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      await blocker.query('SELECT id FROM farms WHERE id=$1 FOR NO KEY UPDATE',[f.owner.farmId]);
      await blocker.query(change==='demotion'?"UPDATE memberships SET role='worker' WHERE farm_id=$1 AND user_id=$2":'DELETE FROM memberships WHERE farm_id=$1 AND user_id=$2',[f.owner.farmId,f.operator.userId]);
      await blocker.query('SELECT id FROM service_bookings WHERE id=$1 FOR UPDATE',[booking.id]);
      pending=f.send('POST','/v1/reviews',body,f.operator);
      await waitForBlock(f.db,pid,/memberships|interaction_reviews/);
      await blocker.query('COMMIT');open=false;
      const denied=await pending;
      assert.deepEqual({status:denied.statusCode,state:await f.snapshot()},{status:404,state:before},denied.body);
      const accepted=await f.send('POST','/v1/reviews',body,f.owner);assert.equal(accepted.statusCode,201,accepted.body);
      const once=await f.snapshot();
      const replay=await f.send('POST','/v1/reviews',body,f.owner);assert.equal(replay.statusCode,200,replay.body);
      assert.deepEqual(replay.json(),accepted.json());assert.deepEqual(await f.snapshot(),once);
    } finally {
      if(open&&blocker)await blocker.query('ROLLBACK');blocker?.release();
      if(pending)await pending.catch(()=>{});await f.close();
    }
  });
}
