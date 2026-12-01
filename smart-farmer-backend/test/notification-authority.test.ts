import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile, readdir} from 'node:fs/promises';
import pg from 'pg';
import {buildApp} from '../src/app.js';

async function fixture() {
  const url=process.env.TEST_DATABASE_URL;
  assert.ok(url&&new URL(url).pathname.endsWith('_test'),'An isolated *_test PostgreSQL database is required');
  const schema='notification_authority_'+randomUUID().replaceAll('-','');
  const admin=new pg.Pool({connectionString:url});await admin.query(`CREATE SCHEMA ${schema}`);
  const db=new pg.Pool({connectionString:url,options:`-c search_path=${schema}`});
  for(const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())
    await db.query(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8'));
  const app=buildApp(db,'http://localhost:5173');
  async function register(label:string) {
    const username=label+'_'+randomUUID().slice(0,8),password='Isolated-notification-authority-password';
    const created=await app.inject({method:'POST',url:'/v1/register',payload:{username,password,language:'sn',farmName:label+' fixture'}});
    assert.equal(created.statusCode,201,created.body);
    const login=await app.inject({method:'POST',url:'/v1/sessions',payload:{username,password}});assert.equal(login.statusCode,200,login.body);
    return {...created.json(),headers:{authorization:'Bearer '+login.json().token}};
  }
  const owner=await register('owner'),operator=await register('operator');
  await db.query("INSERT INTO memberships(farm_id,user_id,role) VALUES($1,$2,'manager')",[owner.farmId,operator.userId]);
  const send=(method:any,path:string,payload:any)=>app.inject({method,url:'/v1/farms/'+owner.farmId+path,headers:operator.headers,...(payload===undefined?{}:{payload})});
  async function snapshot() {
    return {
      requests:(await db.query('SELECT id,actor_id,payload_hash FROM notification_requests WHERE farm_id=$1 ORDER BY id',[owner.farmId])).rows,
      notifications:(await db.query('SELECT id,user_id,arguments,acknowledged_at FROM notifications WHERE farm_id=$1 ORDER BY id',[owner.farmId])).rows,
      preferences:(await db.query('SELECT * FROM notification_preferences WHERE farm_id=$1 ORDER BY user_id',[owner.farmId])).rows,
      deliveries:Number((await db.query('SELECT count(*) AS n FROM notification_deliveries')).rows[0].n),
    };
  }
  async function restore() {await db.query("INSERT INTO memberships(farm_id,user_id,role) VALUES($1,$2,'manager') ON CONFLICT(farm_id,user_id) DO UPDATE SET role='manager'",[owner.farmId,operator.userId]);}
  async function close(){await app.close();await db.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
  return {db,owner,operator,send,snapshot,restore,close};
}
async function waitForBlock(db:pg.Pool,pid:number) {
  for(let n=0;n<100;n++) {
    const r=await db.query("SELECT query FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND $1=ANY(pg_blocking_pids(pid)) AND wait_event_type='Lock'",[pid]);
    if(r.rowCount)return r.rows[0].query as string;
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  assert.fail('The request must reach a real PostgreSQL lock wait');
}

for(const operation of ['manual demotion','manual removal','manual replay','preferences','acknowledgement'] as const) {
  test(`notification authority rejects stale ${operation} without changing inbox or delivery intent`,async()=>{
    const f=await fixture();let blocker:pg.PoolClient|undefined,open=false,pending:Promise<any>|undefined;
    try {
      const id=randomUUID();
      const manual={id,audience:'members',kind:'reminder',title:'Synthetic farm reminder',note:'Test inbox only'};
      const preferences={inApp:true,push:true,email:true,sms:false,quietStart:'20:00',quietEnd:'06:00'};
      const isManual=operation.startsWith('manual');
      const path=isManual?'/notifications':operation==='preferences'?'/notification-preferences':'/notifications/'+id+'/ack';
      const method=operation==='preferences'?'PATCH':'POST';
      const body=isManual?manual:operation==='preferences'?preferences:undefined;
      if(operation==='manual replay')assert.equal((await f.send('POST',path,body)).statusCode,201);
      if(operation==='preferences')await f.db.query('INSERT INTO notification_preferences(farm_id,user_id) VALUES($1,$2)',[f.owner.farmId,f.operator.userId]);
      if(operation==='acknowledgement')await f.db.query("INSERT INTO notifications(id,farm_id,user_id,kind,message_key,dedupe_key) VALUES($1,$2,$3,'reminder','reminder',$4)",[id,f.owner.farmId,f.operator.userId,'synthetic:'+id]);
      const before=await f.snapshot();
      blocker=await f.db.connect();await blocker.query('BEGIN');open=true;
      const pid=Number((await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      await blocker.query('SELECT id FROM farms WHERE id=$1 FOR NO KEY UPDATE',[f.owner.farmId]);
      if(operation==='manual removal')await blocker.query('DELETE FROM memberships WHERE farm_id=$1 AND user_id=$2',[f.owner.farmId,f.operator.userId]);
      else await blocker.query('UPDATE memberships SET role=$3 WHERE farm_id=$1 AND user_id=$2',[f.owner.farmId,f.operator.userId,isManual?'worker':'viewer']);
      if(isManual)await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['notification:'+id]);
      else if(operation==='preferences')await blocker.query('SELECT farm_id FROM notification_preferences WHERE farm_id=$1 AND user_id=$2 FOR UPDATE',[f.owner.farmId,f.operator.userId]);
      else await blocker.query('SELECT id FROM notifications WHERE id=$1 FOR UPDATE',[id]);
      pending=f.send(method,path,body);
      assert.match(await waitForBlock(f.db,pid),/memberships|pg_advisory_xact_lock|notification/);
      await blocker.query('COMMIT');open=false;
      const denied=await pending;
      assert.deepEqual({status:denied.statusCode,state:await f.snapshot()},{status:404,state:before},denied.body);
      await f.restore();
      const accepted=await f.send(method,path,body);
      assert.equal(accepted.statusCode,isManual&&operation!=='manual replay'?201:200,accepted.body);
      const once=await f.snapshot();
      const replay=await f.send(method,path,body);assert.equal(replay.statusCode,200,replay.body);
      assert.deepEqual(await f.snapshot(),once,'Retry must retain one set of effects');
      assert.equal(once.deliveries,0,'No provider delivery is invoked by these isolated inbox tests');
    } finally {
      if(open&&blocker)await blocker.query('ROLLBACK');blocker?.release();
      if(pending)await pending.catch(()=>{});await f.close();
    }
  });
}
