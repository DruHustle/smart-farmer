import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import pg from 'pg';
import {buildApp} from '../src/app.js';

async function fixture(role = 'owner', protocol: 'simulator' | 'http' = 'simulator') {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.endsWith('_test'), 'An isolated *_test database is required');
  const schema = 'privacy_authority_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({connectionString:url});
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new pg.Pool({connectionString:url,options:`-c search_path=${schema} -c statement_timeout=15000`});
  for (const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())
    await db.query(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8'));
  const directory = await mkdtemp(join(tmpdir(),'farmer-privacy-authority-'));
  const previousMedia = process.env.MEDIA_ROOT;
  process.env.MEDIA_ROOT = directory;
  process.env.NODE_ENV = 'test';
  const app = buildApp(db,'http://localhost:5173');
  async function register() {
    const username='privacy_'+randomUUID().slice(0,8), password='Isolated-privacy-fixture-password';
    const created=await app.inject({method:'POST',url:'/v1/register',payload:{username,password,language:'sn',farmName:'Private camera fixture'}});
    assert.equal(created.statusCode,201,created.body);
    const session=await app.inject({method:'POST',url:'/v1/sessions',payload:{username,password}});
    assert.equal(session.statusCode,200,session.body);
    return {...created.json(),headers:{authorization:'Bearer '+session.json().token}};
  }
  const owner=await register(), actor=await register(), recipient=await register();
  await db.query('INSERT INTO memberships(farm_id,user_id,role) VALUES($1,$2,$3),($1,$4,\'worker\')',[owner.farmId,actor.userId,role,recipient.userId]);
  const prefix='/v1/farms/'+owner.farmId, assetId=randomUUID();
  const request=(method:any,path:string,payload?:unknown,as=owner)=>app.inject({method,url:prefix+path,headers:as.headers,...(payload===undefined?{}:{payload})});
  async function ok(method:any,path:string,payload?:unknown,status=200,as=owner) {
    const response=await request(method,path,payload,as);assert.equal(response.statusCode,status,response.body);return response.json();
  }
  await ok('POST','/assets',{id:assetId,name:'Private fixture camera',category:'camera',protocol},201);
  const camera='/cameras/'+assetId;
  const configuration={version:1,provider:protocol==='simulator'?'simulator':'gateway',retentionDays:7,eventsEnabled:true,liveEnabled:true};
  await ok('POST',camera+'/configure',configuration);
  // A demoted worker can still view this camera; that grant never confers owner authority.
  await ok('POST',camera+'/access',{userId:actor.userId});
  async function snapshot(c:pg.Pool|pg.PoolClient=db) {
    const state:Record<string,unknown>={};
    state.settings=(await c.query('SELECT operations_settings FROM farms WHERE id=$1',[owner.farmId])).rows;
    state.asset=(await c.query('SELECT version,protocol,integration_state FROM assets WHERE id=$1',[assetId])).rows;
    state.configuration=(await c.query('SELECT * FROM camera_configurations WHERE asset_id=$1',[assetId])).rows;
    state.access=(await c.query('SELECT user_id,granted_by FROM camera_access WHERE asset_id=$1 ORDER BY user_id',[assetId])).rows;
    state.sessions=(await c.query('SELECT id,user_id,event_id,expires_at FROM camera_sessions WHERE asset_id=$1 ORDER BY id',[assetId])).rows;
    state.events=(await c.query('SELECT id,incident_id,acknowledged_at,acknowledged_by FROM camera_events WHERE asset_id=$1 ORDER BY id',[assetId])).rows;
    state.incidents=(await c.query('SELECT id,created_by,assignee_id,payload_hash FROM incidents WHERE farm_id=$1 ORDER BY id',[owner.farmId])).rows;
    for(const table of ['camera_segments','camera_snapshots','notifications','audit_events'])
      state[table]=Number((await c.query(`SELECT count(*) AS n FROM ${table} WHERE farm_id=$1`,[owner.farmId])).rows[0].n);
    return state;
  }
  async function close() {
    await app.close();await db.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();
    await rm(directory,{recursive:true,force:true});
    if(previousMedia===undefined)delete process.env.MEDIA_ROOT;else process.env.MEDIA_ROOT=previousMedia;
  }
  return {app,db,owner,actor,recipient,prefix,assetId,camera,configuration,request,ok,snapshot,close};
}

async function waitForBlock(db:pg.Pool,blockerPid:number) {
  for(let n=0;n<150;n++) {
    const rows=await db.query("SELECT a.pid,a.query FROM pg_stat_activity a WHERE a.pid<>pg_backend_pid() AND $1=ANY(pg_blocking_pids(a.pid)) AND a.wait_event_type='Lock'",[blockerPid]);
    if(rows.rowCount)return rows.rows[0] as {pid:number;query:string};
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.fail('The actual HTTP transaction must reach the held PostgreSQL lock');
}

type Operation='retention'|'configure'|'grant'|'revoke'|'event'|'incident'|'assignment';
const cases:{operation:Operation;role:string;nextRole:string|null}[]=[];
for(const operation of ['retention','configure','grant','revoke'] as const)
  for(const nextRole of ['manager',null])cases.push({operation,role:'owner',nextRole});
for(const operation of ['grant','revoke'] as const)cases.push({operation,role:'owner',nextRole:'worker'});
for(const nextRole of ['worker',null])cases.push({operation:'event',role:'manager',nextRole});
cases.push({operation:'incident',role:'worker',nextRole:null},{operation:'assignment',role:'manager',nextRole:'worker'});

for(const scenario of cases) {
  test(`privacy authority refuses ${scenario.operation} after ${scenario.role} becomes ${scenario.nextRole??'removed'}`,async()=>{
    const f=await fixture(scenario.role);
    let blocker:pg.PoolClient|undefined,open=false,pending:Promise<any>|undefined;
    try {
      const id=randomUUID(),observedAt=new Date().toISOString();
      let method='POST',path=f.camera+'/configure',body:any={...f.configuration,version:2,retentionDays:1,eventsEnabled:false,liveEnabled:false};
      if(scenario.operation==='retention'){method='PATCH';path='/media-policy';body={retentionDays:30,confirmed:true};}
      if(['grant','revoke'].includes(scenario.operation)){
        path=f.camera+'/access';body={userId:f.recipient.userId};
        if(scenario.operation==='revoke'){
          await f.ok('POST',path,body);
          await f.ok('POST',f.camera+'/sessions',{confirmed:true},200,f.recipient);
          method='DELETE';path+='/'+f.recipient.userId;body=undefined;
        }
      }
      if(scenario.operation==='event'){path='/camera-events';body={id,assetId:f.assetId,kind:'motion',observedAt};}
      if(['incident','assignment'].includes(scenario.operation)){
        const eventId=randomUUID();
        await f.ok('POST','/camera-events',{id:eventId,assetId:f.assetId,kind:'motion',observedAt},201);
        path='/camera-events/'+eventId+'/incident';
        body={id,title:'Review the fixture camera',severity:'medium',confirmed:true,...(scenario.operation==='assignment'?{assigneeId:f.recipient.userId}:{})};
      }
      blocker=await f.db.connect();await blocker.query('BEGIN');open=true;
      const pid=Number((await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      await blocker.query('SELECT id FROM farms WHERE id=$1 FOR NO KEY UPDATE',[f.owner.farmId]);
      if(scenario.nextRole===null)await blocker.query('DELETE FROM memberships WHERE farm_id=$1 AND user_id=$2',[f.owner.farmId,f.actor.userId]);
      else await blocker.query('UPDATE memberships SET role=$3 WHERE farm_id=$1 AND user_id=$2',[f.owner.farmId,f.actor.userId,scenario.nextRole]);
      if(scenario.operation==='grant')await blocker.query('SELECT user_id FROM memberships WHERE farm_id=$1 AND user_id=$2 FOR UPDATE',[f.owner.farmId,f.recipient.userId]);
      else if(scenario.operation==='revoke')await blocker.query('SELECT user_id FROM camera_access WHERE asset_id=$1 AND user_id=$2 FOR UPDATE',[f.assetId,f.recipient.userId]);
      else if(['incident','assignment'].includes(scenario.operation))await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['camera-incident:'+id]);
      else if(scenario.operation!=='retention')await blocker.query('SELECT id FROM assets WHERE id=$1 FOR UPDATE',[f.assetId]);
      const unchanged=await f.snapshot(blocker); // Includes legitimate membership-cascade removals only.
      pending=f.request(method,path,body,f.actor);
      const wait=await waitForBlock(f.db,pid);
      assert.match(wait.query,/farms|assets|memberships|camera_access|pg_advisory_xact_lock/);
      await blocker.query('COMMIT');open=false;
      const response=await pending,expected=scenario.operation==='assignment'?403:404;
      assert.deepEqual({status:response.statusCode,state:await f.snapshot()},{status:expected,state:unchanged},response.body);
      assert.equal(response.json().error,scenario.operation==='assignment'?'assignment_permission_required':'not_found');
      const current=await f.request(method,path,body,f.owner);
      assert.equal(current.statusCode,['event','incident','assignment'].includes(scenario.operation)?201:200,current.body);
      if(['event','incident','assignment'].includes(scenario.operation)){
        const once=await f.snapshot(),replay=await f.request(method,path,body,f.owner);
        assert.equal(replay.statusCode,200,replay.body);assert.equal(replay.json().id,id);
        assert.deepEqual(await f.snapshot(),once,'Authorized replay must not duplicate private events or incident effects');
      }
    }finally{
      if(open&&blocker)await blocker.query('ROLLBACK');blocker?.release();
      if(pending)await pending.catch(()=>{});await f.close();
    }
  });
}

test('camera configuration and simulated event storage complete concurrently without a farm/asset lock cycle',async()=>{
  const f=await fixture();let blocker:pg.PoolClient|undefined,open=false,eventRequest:Promise<any>|undefined,configureRequest:Promise<any>|undefined;
  try{
    const id=randomUUID();blocker=await f.db.connect();await blocker.query('BEGIN');open=true;
    const pid=Number((await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['camera:'+id]);
    eventRequest=f.request('POST','/camera-events',{id,assetId:f.assetId,kind:'motion',observedAt:new Date().toISOString()});
    const eventWait=await waitForBlock(f.db,pid);assert.match(eventWait.query,/pg_advisory_xact_lock/);
    configureRequest=f.request('POST',f.camera+'/configure',{...f.configuration,version:2,retentionDays:2});
    await waitForBlock(f.db,eventWait.pid);
    await blocker.query('COMMIT');open=false;
    const event=await eventRequest,configuration=await configureRequest;
    assert.equal(event.statusCode,201,event.body);assert.equal(configuration.statusCode,200,configuration.body);
    assert.equal((await f.snapshot()).camera_segments,1);
  }finally{
    if(open&&blocker)await blocker.query('ROLLBACK');blocker?.release();
    await Promise.all([eventRequest,configureRequest].filter(Boolean).map(p=>p!.catch(()=>{})));await f.close();
  }
});

for(const kind of ['segments','snapshot'] as const){
  test(`camera gateway ${kind} rechecks expiry after waiting for the farm storage lock`,async()=>{
    const f=await fixture('owner','http');let blocker:pg.PoolClient|undefined,open=false,pending:Promise<any>|undefined;
    try{
      const gateway=await f.ok('POST','/assets/'+f.assetId+'/gateway-token',{});
      await f.ok('POST',f.camera+'/sessions',{confirmed:true});
      const bytes=await readFile(new URL(kind==='segments'?'../fixtures/camera-simulator.mpegts':'../fixtures/camera-simulator.jpg',import.meta.url));
      const body={id:randomUUID(),observedAt:new Date().toISOString(),dataBase64:bytes.toString('base64'),...(kind==='segments'?{sequence:1,duration:2}:{})};
      blocker=await f.db.connect();await blocker.query('BEGIN');open=true;
      const pid=Number((await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      await blocker.query('SELECT id FROM farms WHERE id=$1 FOR NO KEY UPDATE',[f.owner.farmId]);
      const expires=Date.now()+5000;
      await f.db.query('UPDATE assets SET gateway_expires_at=$2 WHERE id=$1',[f.assetId,new Date(expires)]);
      const before=await f.snapshot();
      pending=f.app.inject({method:'POST',url:'/v1/edge/camera/'+kind,headers:{authorization:'Bearer '+gateway.token},payload:body});
      assert.match((await waitForBlock(f.db,pid)).query,/farms/);
      await new Promise(resolve=>setTimeout(resolve,Math.max(0,expires-Date.now()+75)));
      await blocker.query('COMMIT');open=false;
      const response=await pending;assert.equal(response.statusCode,401,response.body);
      assert.equal(response.json().error,'unauthorized');assert.deepEqual(await f.snapshot(),before);
      const renewed=await f.ok('POST','/assets/'+f.assetId+'/gateway-token',{});
      const accepted=await f.app.inject({method:'POST',url:'/v1/edge/camera/'+kind,headers:{authorization:'Bearer '+renewed.token},payload:body});
      assert.equal(accepted.statusCode,200,accepted.body);assert.equal(accepted.json().status,'stored');
    }finally{
      if(open&&blocker)await blocker.query('ROLLBACK');blocker?.release();if(pending)await pending.catch(()=>{});await f.close();
    }
  });
}

for(const change of ['membership removed','camera grant revoked'] as const){
  test(`camera acknowledgement refuses a queued request after ${change}`,async()=>{
    const f=await fixture('worker');let blocker:pg.PoolClient|undefined,open=false,pending:Promise<any>|undefined;
    try{
      const eventId=randomUUID();
      await f.ok('POST','/camera-events',{id:eventId,assetId:f.assetId,kind:'motion',observedAt:new Date().toISOString()},201);
      blocker=await f.db.connect();await blocker.query('BEGIN');open=true;
      const pid=Number((await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      await blocker.query('SELECT id FROM farms WHERE id=$1 FOR NO KEY UPDATE',[f.owner.farmId]);
      if(change==='membership removed')await blocker.query('DELETE FROM memberships WHERE farm_id=$1 AND user_id=$2',[f.owner.farmId,f.actor.userId]);
      else await blocker.query('DELETE FROM camera_access WHERE asset_id=$1 AND user_id=$2',[f.assetId,f.actor.userId]);
      await blocker.query('SELECT id FROM camera_events WHERE id=$1 FOR UPDATE',[eventId]);
      const before=await f.snapshot(blocker);
      const alerts=(await blocker.query('SELECT id,user_id,acknowledged_at FROM notifications WHERE entity_id=$1 ORDER BY id',[eventId])).rows;
      pending=f.request('POST','/camera-events/'+eventId+'/acknowledge',{},f.actor);
      assert.match((await waitForBlock(f.db,pid)).query,/farms|camera_events/);
      await blocker.query('COMMIT');open=false;
      const response=await pending;
      assert.deepEqual({status:response.statusCode,state:await f.snapshot()},{status:404,state:before},response.body);
      assert.deepEqual((await f.db.query('SELECT id,user_id,acknowledged_at FROM notifications WHERE entity_id=$1 ORDER BY id',[eventId])).rows,alerts);
      await f.ok('POST','/camera-events/'+eventId+'/acknowledge',{});
      assert.ok((await f.db.query('SELECT acknowledged_at FROM camera_events WHERE id=$1',[eventId])).rows[0].acknowledged_at);
      assert.equal(Number((await f.db.query('SELECT count(*) AS n FROM notifications WHERE entity_id=$1 AND acknowledged_at IS NULL',[eventId])).rows[0].n),0);
    }finally{
      if(open&&blocker)await blocker.query('ROLLBACK');blocker?.release();if(pending)await pending.catch(()=>{});await f.close();
    }
  });
}

test('camera gateway event and upload complete without an asset/farm foreign-key cycle',async()=>{
  const f=await fixture('owner','http');let blocker:pg.PoolClient|undefined,open=false,eventRequest:Promise<any>|undefined,uploadRequest:Promise<any>|undefined;
  try{
    const gateway=await f.ok('POST','/assets/'+f.assetId+'/gateway-token',{});
    await f.ok('POST',f.camera+'/sessions',{confirmed:true});
    const headers={authorization:'Bearer '+gateway.token},id=randomUUID(),observedAt=new Date().toISOString();
    const bytes=await readFile(new URL('../fixtures/camera-simulator.mpegts',import.meta.url));
    blocker=await f.db.connect();await blocker.query('BEGIN');open=true;
    const pid=Number((await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['camera:'+id]);
    eventRequest=f.app.inject({method:'POST',url:'/v1/edge/camera/events',headers,payload:{id,kind:'motion',observedAt}});
    const eventWait=await waitForBlock(f.db,pid);assert.match(eventWait.query,/pg_advisory_xact_lock/);
    uploadRequest=f.app.inject({method:'POST',url:'/v1/edge/camera/segments',headers,payload:{id:randomUUID(),sequence:1,observedAt,duration:2,dataBase64:bytes.toString('base64')}});
    await waitForBlock(f.db,eventWait.pid);
    await blocker.query('COMMIT');open=false;
    const event=await eventRequest,upload=await uploadRequest;
    assert.equal(event.statusCode,200,event.body);assert.equal(upload.statusCode,200,upload.body);
    assert.equal(event.json().status,'recorded');assert.equal(upload.json().status,'stored');
    assert.equal((await f.snapshot()).camera_segments,1);
  }finally{
    if(open&&blocker)await blocker.query('ROLLBACK');blocker?.release();
    await Promise.all([eventRequest,uploadRequest].filter(Boolean).map(p=>p!.catch(()=>{})));await f.close();
  }
});
