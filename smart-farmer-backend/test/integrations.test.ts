import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import pg from 'pg';
import {buildApp} from '../src/app.js';
import {runMaintenance} from '../src/worker.js';
import {sha256,token} from '../src/security.js';

const url=process.env.TEST_DATABASE_URL;
async function fixture() {
  assert.ok(url,'TEST_DATABASE_URL is required for integration verification');
  const schema=`integration_${randomUUID().replaceAll('-','')}`;
  const admin=new pg.Pool({connectionString:url});await admin.query(`CREATE SCHEMA ${schema}`);
  const db=new pg.Pool({connectionString:url,options:`-c search_path=${schema}`});
  for(const migration of (await readdir(new URL('../migrations',import.meta.url))).filter(p=>p.endsWith('.sql')).sort())await db.query(await readFile(new URL(`../migrations/${migration}`,import.meta.url),'utf8'));
  const media=await mkdtemp(join(tmpdir(),'smart-farmer-media-'));process.env.MEDIA_ROOT=media;
  const app=buildApp(db,'http://localhost:5173');app.log.level='silent';
  const register=async(name:string)=>{
    const username=`${name}_${randomUUID().slice(0,8)}`;const password='isolated-fixture-password';
    const created=await app.inject({method:'POST',url:'/v1/register',payload:{username,password,language:'sn',farmName:`${name} test farm`}});
    assert.equal(created.statusCode,201,created.body);
    const signed=await app.inject({method:'POST',url:'/v1/sessions',payload:{username,password}});assert.equal(signed.statusCode,200,signed.body);
    return {...created.json(),headers:{authorization:`Bearer ${signed.json().token}`}};
  };
  const owner=await register('owner');
  const request=async(method:any,path:string,payload?:object,actor=owner)=>app.inject({method,url:path,headers:actor.headers,...(payload?{payload}: {})});
  const prefix=`/v1/farms/${owner.farmId}`;
  const project=async()=>{const r=await request('POST',`${prefix}/projects`,{name:'Recorded maize',crop:'maize',irrigation:true});assert.equal(r.statusCode,201,r.body);return r.json().id;};
  return {app,db,owner,register,request,prefix,project,close:async()=>{await app.close();await db.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();await rm(media,{recursive:true,force:true});}};
}

test('equipment: capability gates, freshness, interlocks, command replay, feedback and lost acknowledgements',async()=>{
  const f=await fixture();try{
    const unknown=randomUUID(),asset=randomUUID();
    assert.equal((await f.request('POST',`${f.prefix}/assets`,{id:unknown,name:'Unknown pump',category:'pump'})).statusCode,201);
    assert.equal((await f.request('POST',`${f.prefix}/assets`,{id:asset,name:'Simulator pump',category:'pump',protocol:'simulator'})).statusCode,201);
    const command=()=>({id:randomUUID(),command:'start',confirmed:true,expiresAt:new Date(Date.now()+60000).toISOString()});
    assert.equal((await f.request('POST',`${f.prefix}/assets/${unknown}/commands`,command())).json().error,'control_not_commissioned');
    assert.equal((await f.request('POST',`${f.prefix}/assets/${asset}/commands`,command())).json().error,'telemetry_stale');
    await f.request('POST',`${f.prefix}/assets/${asset}/simulate`,{running:false,interlockOk:false});
    assert.equal((await f.request('POST',`${f.prefix}/assets/${asset}/commands`,command())).json().error,'interlock_open');
    await f.request('POST',`${f.prefix}/assets/${asset}/simulate`,{running:false,interlockOk:true});
    const c=command();assert.equal((await f.request('POST',`${f.prefix}/assets/${asset}/commands`,c)).statusCode,201);
    assert.equal((await f.request('POST',`${f.prefix}/assets/${asset}/commands`,c)).statusCode,200);
    assert.equal((await f.request('POST',`${f.prefix}/assets/${asset}/commands`,{...c,command:'stop'})).statusCode,409);
    const gateway=await f.request('POST',`${f.prefix}/assets/${asset}/gateway-token`,{});assert.equal(gateway.statusCode,200);
    const edge={headers:{authorization:`Bearer ${gateway.json().token}`}};
    assert.equal((await f.request('POST',`/v1/edge/commands/${c.id}/result`,{status:'confirmed',feedback:{running:true,interlock_ok:true}},edge)).json().error,'command_not_dispatched');
    const dispatched=await f.request('POST','/v1/edge/commands/next',{},edge);assert.equal(dispatched.json().command.id,c.id);
    assert.equal((await f.request('POST','/v1/edge/commands/next',{},edge)).json().command,null,'never redeliver dispatched commands');
    assert.equal((await f.request('POST',`/v1/edge/commands/${c.id}/result`,{status:'acknowledged'},edge)).json().status,'acknowledged');
    assert.equal((await f.request('POST',`/v1/edge/commands/${c.id}/result`,{status:'confirmed'},edge)).json().error,'feedback_required');
    assert.equal((await f.request('POST',`/v1/edge/commands/${c.id}/result`,{status:'confirmed',feedback:{running:true,interlock_ok:true}},edge)).json().status,'confirmed');
    const lost={...command(),command:'stop'};await f.request('POST',`${f.prefix}/assets/${asset}/commands`,lost);await f.request('POST','/v1/edge/commands/next',{},edge);
    await f.db.query("UPDATE equipment_commands SET expires_at=now()-interval '1 second' WHERE id=$1",[lost.id]);await runMaintenance(f.db);
    assert.equal((await f.db.query('SELECT status FROM equipment_commands WHERE id=$1',[lost.id])).rows[0].status,'outcome_unknown');
    assert.equal((await f.request('POST','/v1/edge/commands/next',{},edge)).json().command,null);
    const expires=command();await f.request('POST',`${f.prefix}/assets/${asset}/commands`,expires);await f.db.query("UPDATE equipment_commands SET expires_at=now()-interval '1 second' WHERE id=$1",[expires.id]);await runMaintenance(f.db);
    assert.equal((await f.db.query('SELECT status FROM equipment_commands WHERE id=$1',[expires.id])).rows[0].status,'expired');
    const first=(await f.request('GET',`${f.prefix}/assets/${asset}/commands?limit=1`)).json();
    const second=(await f.request('GET',`${f.prefix}/assets/${asset}/commands?limit=1&cursor=${first.nextCursor}`)).json();
    const third=(await f.request('GET',`${f.prefix}/assets/${asset}/commands?limit=1&cursor=${second.nextCursor}`)).json();
    assert.deepEqual([first.items[0].id,second.items[0].id,third.items[0].id],[expires.id,lost.id,c.id]);
    assert.equal(third.nextCursor,null);
    const firstAsset=(await f.request('GET',`${f.prefix}/assets?limit=1`)).json();
    const nextAsset=(await f.request('GET',`${f.prefix}/assets?limit=1&cursor=${firstAsset.nextCursor}`)).json();
    assert.equal(firstAsset.items.length,1);assert.equal(nextAsset.items.length,1);
    assert.notEqual(firstAsset.items[0].id,nextAsset.items[0].id);assert.equal(nextAsset.nextCursor,null);
    const outsider=await f.register('outsider');assert.equal((await f.request('GET',`${f.prefix}/assets`,undefined,outsider)).statusCode,404);
    await f.request('POST',`${f.prefix}/assets/${asset}/gateway-token`,{});assert.equal((await f.request('POST','/v1/edge/commands/next',{},edge)).statusCode,401,'rotation invalidates prior device credential');
  }finally{await f.close();}
});

for(const revocation of ['membership','role'] as const)test(`equipment: ${revocation} revocation refuses a pre-write acknowledgement but retains late physical feedback`,async()=>{
  const f=await fixture();try{
    const manager=await f.register('revoked_operator');
    await f.db.query("INSERT INTO memberships(user_id,farm_id,role) VALUES($1,$2,'manager')",[manager.userId,f.owner.farmId]);
    const asset=randomUUID();
    assert.equal((await f.request('POST',`${f.prefix}/assets`,{id:asset,name:'Revocation fixture',category:'pump',protocol:'simulator'})).statusCode,201);
    assert.equal((await f.request('POST',`${f.prefix}/assets/${asset}/simulate`,{running:false,interlockOk:true})).statusCode,200);
    const credential=await f.request('POST',`${f.prefix}/assets/${asset}/gateway-token`,{});
    assert.equal(credential.statusCode,200,credential.body);
    const edge={headers:{authorization:`Bearer ${credential.json().token}`}};
    const command={id:randomUUID(),command:'start',confirmed:true,expiresAt:new Date(Date.now()+60000).toISOString()};
    assert.equal((await f.request('POST',`${f.prefix}/assets/${asset}/commands`,command,manager)).statusCode,201);
    assert.equal((await f.request('POST','/v1/edge/commands/next',{},edge)).json().command.id,command.id);
    const revoked=revocation==='membership'
      ?await f.request('DELETE',`${f.prefix}/members/${manager.userId}`)
      :await f.request('PATCH',`${f.prefix}/members/${manager.userId}`,{role:'worker'});
    assert.equal(revoked.statusCode,revocation==='membership'?204:200,revoked.body);
    const read=async()=>(await f.db.query('SELECT status,reason,completed_at,acknowledged_at FROM equipment_commands WHERE id=$1',[command.id])).rows[0];
    const before=await read();
    assert.equal(before.status,'outcome_unknown');
    assert.equal(before.reason,revocation==='membership'?'actor_membership_revoked':'actor_role_revoked');
    assert.ok(before.completed_at);
    assert.equal(before.acknowledged_at,null);
    const ack=await f.request('POST',`/v1/edge/commands/${command.id}/result`,{status:'acknowledged'},edge);
    assert.equal(ack.statusCode,409,ack.body);
    assert.equal(ack.json().error,'command_terminal');
    assert.deepEqual(await read(),before,'Refused acknowledgement must not reopen or rewrite revoked command state');
    assert.equal((await f.db.query("SELECT count(*) FROM command_audit WHERE command_id=$1 AND status='acknowledged'",[command.id])).rows[0].count,'0');
    const feedback={status:'confirmed',feedback:{running:true,interlock_ok:true}};
    const late=await f.request('POST',`/v1/edge/commands/${command.id}/result`,feedback,edge);
    assert.equal(late.statusCode,200,late.body);
    assert.equal(late.json().status,'confirmed');
    assert.equal(late.json().reason,before.reason);
    assert.equal((await f.request('POST',`/v1/edge/commands/${command.id}/result`,feedback,edge)).statusCode,200,'Identical terminal feedback remains replayable');
    assert.equal((await f.request('POST',`/v1/edge/commands/${command.id}/result`,{status:'acknowledged'},edge)).statusCode,409);
    assert.equal((await f.request('POST','/v1/edge/commands/next',{},edge)).json().command,null);
  }finally{await f.close();}
});

for(const change of ['metadata','integration'] as const)test(`equipment: ${change} rechecks authority after an owner demotion wins the farm lock`,async()=>{
  const f=await fixture();let assetLocker:pg.PoolClient|undefined,membershipLocker:pg.PoolClient|undefined;
  let changeRequest:Promise<any>|undefined,demotionRequest:Promise<any>|undefined;
  try{
    const actor=await f.register('asset_editor');
    await f.db.query('INSERT INTO memberships(user_id,farm_id,role) VALUES($1,$2,$3)',[actor.userId,f.owner.farmId,change==='integration'?'owner':'manager']);
    const asset=randomUUID();
    assert.equal((await f.request('POST',`${f.prefix}/assets`,{id:asset,name:'Unchanged fixture',model:'Reviewed model',category:'pump',protocol:'simulator'})).statusCode,201);
    assert.equal((await f.request('POST',`${f.prefix}/assets/${asset}/simulate`,{running:false,interlockOk:true})).statusCode,200);
    assert.equal((await f.request('POST',`${f.prefix}/assets/${asset}/gateway-token`,{})).statusCode,200);
    const command={id:randomUUID(),command:'start',confirmed:true,expiresAt:new Date(Date.now()+60000).toISOString()};
    assert.equal((await f.request('POST',`${f.prefix}/assets/${asset}/commands`,command)).statusCode,201);
    const read=async()=>(await f.db.query('SELECT name,model,version,configuration,configuration_hash,integration_state,gateway_token_hash FROM assets WHERE id=$1',[asset])).rows[0];
    const before=await read();
    assetLocker=await f.db.connect();await assetLocker.query('BEGIN');
    await assetLocker.query('SELECT id FROM assets WHERE id=$1 FOR UPDATE',[asset]);
    const assetPid=Number((await assetLocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    membershipLocker=await f.db.connect();await membershipLocker.query('BEGIN');
    await membershipLocker.query('SELECT role FROM memberships WHERE farm_id=$1 AND user_id=$2 FOR UPDATE',[f.owner.farmId,actor.userId]);
    const membershipPid=Number((await membershipLocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    const waitFor=async(predicate:(row:any)=>boolean,message:string)=>{
      const deadline=Date.now()+8000;
      while(Date.now()<deadline){
        const rows=(await f.db.query("SELECT pid,query,pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND wait_event_type='Lock'")).rows;
        const row=rows.find(predicate);if(row)return row;
        await new Promise(resolve=>setTimeout(resolve,30));
      }
      assert.fail(message);
    };
    demotionRequest=f.request('PATCH',`${f.prefix}/members/${actor.userId}`,{role:'worker'});
    const demotion=await waitFor(row=>String(row.query).includes('SELECT role FROM memberships')&&row.blockers.includes(membershipPid),'Owner demotion must hold the farm lock while waiting for the target membership');
    changeRequest=change==='metadata'
      ?f.request('PATCH',`${f.prefix}/assets/${asset}`,{version:before.version,name:'Must not change',model:'Unreviewed model',reason:'Synthetic stale-authority request'},actor)
      :f.request('POST',`${f.prefix}/assets/${asset}/integration`,{version:before.version,protocol:'http',connectionRef:'fixture',telemetry:[{name:'running',unit:'boolean',address:'running'},{name:'interlock_ok',unit:'boolean',address:'interlock_ok'}],commands:[{name:'start',address:'/start',value:true}],reason:'Synthetic stale-authority request'},actor);
    // Both source versions pass the initial role check. The corrected request
    // waits on the farm; the old request incorrectly goes straight to the asset.
    await waitFor(row=>(String(row.query).includes('SELECT id FROM farms')&&row.blockers.includes(Number(demotion.pid)))||(String(row.query).includes('SELECT * FROM assets')&&row.blockers.includes(assetPid)),'Asset request must reach its transactional lock after the initial authority check');
    await membershipLocker.query('COMMIT');membershipLocker.release();membershipLocker=undefined;
    const demoted=await demotionRequest;assert.equal(demoted.statusCode,200,demoted.body);
    assert.equal((await f.db.query('SELECT role FROM memberships WHERE farm_id=$1 AND user_id=$2',[f.owner.farmId,actor.userId])).rows[0].role,'worker');
    await assetLocker.query('COMMIT');assetLocker.release();assetLocker=undefined;
    const changed=await changeRequest;
    assert.equal(changed.statusCode,404,changed.body);
    assert.deepEqual(await read(),before,'Demoted actor cannot mutate asset identity, verification, mappings or gateway credentials');
    assert.equal((await f.db.query('SELECT status FROM equipment_commands WHERE id=$1',[command.id])).rows[0].status,'authorized','Refused configuration change must not invalidate another operator\'s command');
    assert.equal((await f.db.query("SELECT count(*) FROM audit_events WHERE farm_id=$1 AND entity_id=$2 AND action IN ('updated','integration_changed')",[f.owner.farmId,asset])).rows[0].count,'0');
  }finally{
    for(const locker of [membershipLocker,assetLocker])if(locker){await locker.query('ROLLBACK').catch(()=>{});locker.release();}
    await Promise.allSettled([changeRequest,demotionRequest].filter(Boolean));
    await f.close();
  }
});

test('equipment command creation and owner revocation serialize; queued actuation is rejected',async()=>{
  const f=await fixture();let locker:pg.PoolClient|undefined;
  let commandRequest:Promise<any>|null=null,revokeRequest:Promise<any>|null=null;
  try{
    const manager=await f.register('equipment_manager');
    await f.db.query("INSERT INTO memberships(user_id,farm_id,role) VALUES($1,$2,'manager')",[manager.userId,f.owner.farmId]);
    const asset=randomUUID();
    const created=await f.request('POST',`${f.prefix}/assets`,{id:asset,name:'Revocation race simulator',category:'pump',protocol:'simulator'});
    assert.equal(created.statusCode,201,created.body);
    const simulated=await f.request('POST',`${f.prefix}/assets/${asset}/simulate`,{running:false,interlockOk:true});
    assert.equal(simulated.statusCode,200,simulated.body);
    const credential=await f.request('POST',`${f.prefix}/assets/${asset}/gateway-token`,{});
    assert.equal(credential.statusCode,200,credential.body);
    const edge={headers:{authorization:`Bearer ${credential.json().token}`}};
    const command={id:randomUUID(),command:'start',confirmed:true,expiresAt:new Date(Date.now()+60000).toISOString()};

    locker=await f.db.connect();await locker.query('BEGIN');await locker.query('SELECT id FROM assets WHERE id=$1 FOR UPDATE',[asset]);
    const lockerPid=Number((await locker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    commandRequest=f.request('POST',`${f.prefix}/assets/${asset}/commands`,command,manager);
    const waitFor=async(predicate:(rows:any[])=>boolean,message:string)=>{
      const deadline=Date.now()+8000;
      while(Date.now()<deadline){
        const result=await f.db.query(`
          SELECT pid,query,wait_event_type,wait_event,pg_blocking_pids(pid) AS blockers
          FROM pg_stat_activity
          WHERE pid<>pg_backend_pid() AND wait_event_type='Lock'
        `);
        if(predicate(result.rows))return result.rows;
        await new Promise(resolve=>setTimeout(resolve,40));
      }
      assert.fail(message);
    };
    const commandWait=await waitFor(rows=>rows.some(row=>
      String(row.query).includes('SELECT * FROM assets WHERE farm_id=$1 AND id=$2 FOR UPDATE')&&
      (row.blockers as number[]).includes(lockerPid)
    ),'Manager command must reach the asset lock after transaction-scoped authorization');
    const commandPid=Number(commandWait.find(row=>
      String(row.query).includes('SELECT * FROM assets WHERE farm_id=$1 AND id=$2 FOR UPDATE')&&
      (row.blockers as number[]).includes(lockerPid)
    )!.pid);

    revokeRequest=f.request('DELETE',`/v1/farms/${f.owner.farmId}/members/${manager.userId}`);
    await waitFor(rows=>rows.some(row=>
      String(row.query).includes('SELECT id FROM farms WHERE id=$1 FOR NO KEY UPDATE')&&
      (row.blockers as number[]).includes(commandPid)
    ),'Owner revocation must wait for the already-authorized command transaction');
    assert.equal((await f.db.query('SELECT 1 FROM memberships WHERE farm_id=$1 AND user_id=$2',[f.owner.farmId,manager.userId])).rowCount,1,
      'The manager remains authorized until the command transaction commits');

    await locker.query('ROLLBACK');locker.release();locker=undefined;
    const accepted=await commandRequest;assert.equal(accepted.statusCode,201,accepted.body);
    const revoked=await revokeRequest;assert.equal(revoked.statusCode,204,revoked.body);
    const state=(await f.db.query('SELECT status,reason FROM equipment_commands WHERE id=$1',[command.id])).rows[0];
    assert.deepEqual(state,{status:'rejected',reason:'actor_membership_revoked'});
    assert.equal((await f.db.query("SELECT count(*) FROM command_audit WHERE command_id=$1 AND status='rejected' AND detail='actor_membership_revoked'",[command.id])).rows[0].count,'1');
    assert.equal((await f.request('POST','/v1/edge/commands/next',{},edge)).json().command,null,
      'A revoked manager\'s queued command must never be delivered to the gateway');
    const afterRevocation=await f.request('POST',`${f.prefix}/assets/${asset}/commands`,{...command,id:randomUUID()},manager);
    assert.equal(afterRevocation.statusCode,404);

    const demoted=await f.register('demoted_manager');
    await f.db.query("INSERT INTO memberships(user_id,farm_id,role) VALUES($1,$2,'manager')",[demoted.userId,f.owner.farmId]);
    const demotedAsset=randomUUID();
    assert.equal((await f.request('POST',`${f.prefix}/assets`,{id:demotedAsset,name:'Demotion simulator',category:'pump',protocol:'simulator'})).statusCode,201);
    assert.equal((await f.request('POST',`${f.prefix}/assets/${demotedAsset}/simulate`,{running:false,interlockOk:true})).statusCode,200);
    const demotedCommand={id:randomUUID(),command:'start',confirmed:true,expiresAt:new Date(Date.now()+60000).toISOString()};
    assert.equal((await f.request('POST',`${f.prefix}/assets/${demotedAsset}/commands`,demotedCommand,demoted)).statusCode,201);
    const roleChange=await f.request('PATCH',`/v1/farms/${f.owner.farmId}/members/${demoted.userId}`,{role:'worker'});
    assert.equal(roleChange.statusCode,200,roleChange.body);
    assert.deepEqual((await f.db.query('SELECT status,reason FROM equipment_commands WHERE id=$1',[demotedCommand.id])).rows[0],
      {status:'rejected',reason:'actor_role_revoked'});

    const inflight=await f.register('inflight_manager');
    await f.db.query("INSERT INTO memberships(user_id,farm_id,role) VALUES($1,$2,'manager')",[inflight.userId,f.owner.farmId]);
    const inflightAsset=randomUUID();
    assert.equal((await f.request('POST',`${f.prefix}/assets`,{id:inflightAsset,name:'In-flight simulator',category:'pump',protocol:'simulator'})).statusCode,201);
    assert.equal((await f.request('POST',`${f.prefix}/assets/${inflightAsset}/simulate`,{running:false,interlockOk:true})).statusCode,200);
    const inflightGateway=await f.request('POST',`${f.prefix}/assets/${inflightAsset}/gateway-token`,{});
    assert.equal(inflightGateway.statusCode,200);
    const inflightEdge={headers:{authorization:`Bearer ${inflightGateway.json().token}`}};
    const inflightCommand={id:randomUUID(),command:'start',confirmed:true,expiresAt:new Date(Date.now()+60000).toISOString()};
    assert.equal((await f.request('POST',`${f.prefix}/assets/${inflightAsset}/commands`,inflightCommand,inflight)).statusCode,201);
    const dispatched=await f.request('POST','/v1/edge/commands/next',{},inflightEdge);
    assert.equal(dispatched.json().command.id,inflightCommand.id);
    const inFlightRevocation=await f.request('DELETE',`/v1/farms/${f.owner.farmId}/members/${inflight.userId}`);
    assert.equal(inFlightRevocation.statusCode,204,inFlightRevocation.body);
    assert.deepEqual((await f.db.query('SELECT status,reason FROM equipment_commands WHERE id=$1',[inflightCommand.id])).rows[0],
      {status:'outcome_unknown',reason:'actor_membership_revoked'},
      'A dispatched command may already have reached the device; revocation must record uncertainty, not claim it was cancelled');
    const lateFeedback=await f.request('POST',`/v1/edge/commands/${inflightCommand.id}/result`,{
      status:'confirmed',feedback:{running:true,interlock_ok:true}
    },inflightEdge);
    assert.equal(lateFeedback.statusCode,200,lateFeedback.body);
    assert.equal(lateFeedback.json().status,'confirmed');
    assert.equal(lateFeedback.json().reason,'actor_membership_revoked',
      'Authenticated device feedback resolves the physical outcome without erasing the revocation audit reason');
  }finally{
    if(locker){await locker.query('ROLLBACK').catch(()=>{});locker.release();}
    if(commandRequest)await commandRequest.catch(()=>{});
    if(revokeRequest)await revokeRequest.catch(()=>{});
    await f.close();
  }
});

test('equipment waits cannot outlive expiry or gateway rotation; manual simulation audits dispatch',async()=>{
  const f=await fixture();let locker:pg.PoolClient|undefined;
  try{
    const asset=randomUUID();await f.request('POST',`${f.prefix}/assets`,{id:asset,name:'Concurrency simulator',category:'pump',protocol:'simulator'});
    await f.request('POST',`${f.prefix}/assets/${asset}/simulate`,{running:false,interlockOk:true});
    const gateway=await f.request('POST',`${f.prefix}/assets/${asset}/gateway-token`,{});const edge={headers:{authorization:`Bearer ${gateway.json().token}`}};
    const command={id:randomUUID(),command:'start',confirmed:true,expiresAt:new Date(Date.now()+60000).toISOString()};assert.equal((await f.request('POST',`${f.prefix}/assets/${asset}/commands`,command)).statusCode,201);
    const waitForLock=async()=>{
      for(let attempt=0;attempt<100;attempt++){
        const r=await f.db.query("SELECT 1 FROM pg_stat_activity WHERE usename=current_user AND wait_event_type='Lock' AND pid<>pg_backend_pid() LIMIT 1");
        if(r.rowCount)return;await new Promise(resolve=>setTimeout(resolve,10));
      }
      throw new Error('Expected edge request to be waiting for asset lock');
    };
    locker=await f.db.connect();await locker.query('BEGIN');await locker.query('SELECT id FROM assets WHERE id=$1 FOR UPDATE',[asset]);
    const pending=f.request('POST','/v1/edge/commands/next',{},edge);await waitForLock();
    // Expiry becomes past after the edge transaction began, while it waits on another row.
    await f.db.query("UPDATE equipment_commands SET expires_at=clock_timestamp()-interval '1 millisecond' WHERE id=$1",[command.id]);
    await locker.query('COMMIT');const expired=await pending;assert.equal(expired.statusCode,200,expired.body);assert.equal(expired.json().command,null);assert.equal((await f.db.query('SELECT status FROM equipment_commands WHERE id=$1',[command.id])).rows[0].status,'expired');
    await locker.query('BEGIN');await locker.query('SELECT id FROM assets WHERE id=$1 FOR UPDATE',[asset]);
    const beforeRotation=f.request('POST','/v1/edge/commands/next',{},edge);await waitForLock();
    await locker.query('UPDATE assets SET gateway_token_hash=$2 WHERE id=$1',[asset,sha256(token())]);await locker.query('COMMIT');assert.equal((await beforeRotation).statusCode,401);
    const manual={...command,id:randomUUID(),expiresAt:new Date(Date.now()+60000).toISOString()};assert.equal((await f.request('POST',`${f.prefix}/assets/${asset}/commands`,manual)).statusCode,201);
    const confirmed=await f.request('POST',`${f.prefix}/assets/${asset}/commands/${manual.id}/simulate`,{status:'confirmed',feedback:{running:true,interlock_ok:true}});assert.equal(confirmed.statusCode,200,confirmed.body);assert.equal(confirmed.json().status,'confirmed');
    const audit=await f.db.query('SELECT status FROM command_audit WHERE command_id=$1 ORDER BY id',[manual.id]);assert.deepEqual(audit.rows.map(r=>r.status),['requested','authorized','dispatched','confirmed']);
  }finally{if(locker){await locker.query('ROLLBACK');locker.release();}await f.close();}
});

test('private media: durable upload retry, separate activity, file validation, cross-farm and financial isolation',async()=>{
  const f=await fixture();try{
    const projectId=await f.project();const activityId=randomUUID();
    assert.equal((await f.request('POST',`${f.prefix}/activities`,{id:activityId,projectId,kind:'observation',observedAt:new Date().toISOString(),note:'Isolated attachment test'})).statusCode,201);
    const dataBase64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD0cAAAAASUVORK5CYII=';
    const body={id:randomUUID(),activityId,mimeType:'image/png',dataBase64,filename:'field.png'};
    assert.equal((await f.request('POST',`${f.prefix}/media`,body)).statusCode,201);
    assert.equal((await f.request('POST',`${f.prefix}/media`,body)).statusCode,200);
    assert.equal((await f.request('POST',`${f.prefix}/media`,{...body,filename:'changed-name.png'})).json().error,'idempotency_conflict');
    const read=await f.request('GET',`${f.prefix}/media/${body.id}/content`);assert.equal(read.statusCode,200);assert.equal(read.rawPayload.toString('base64'),dataBase64);
    assert.equal((await f.db.query("SELECT count(*) FROM audit_events WHERE entity_type='media' AND entity_id=$1 AND action='content_accessed'",[body.id])).rows[0].count,'1');
    assert.equal((await f.request('POST',`${f.prefix}/media`,{...body,id:randomUUID(),dataBase64:dataBase64+'#'})).statusCode,400);
    assert.equal((await f.request('POST',`${f.prefix}/media`,{...body,id:randomUUID(),dataBase64:Buffer.from('<script>alert(1)</script>').toString('base64')})).statusCode,400);
    const outsider=await f.register('outsider');assert.equal((await f.request('GET',`${f.prefix}/media/${body.id}/content`,undefined,outsider)).statusCode,404);
    assert.equal((await f.db.query('SELECT count(*) AS n FROM activities')).rows[0].n,'1');
    assert.equal((await f.db.query('SELECT count(*) AS n FROM private_media')).rows[0].n,'1');
    const workerId=randomUUID();await f.db.query('INSERT INTO memberships(user_id,farm_id,role) VALUES($1,$2,$3)',[outsider.userId,f.owner.farmId,'worker']);
    const cost=randomUUID();await f.request('POST',`${f.prefix}/activities`,{id:cost,projectId,kind:'cost',observedAt:new Date().toISOString(),amount:5,currency:'USD'});
    const receipt={...body,id:workerId,activityId:cost};assert.equal((await f.request('POST',`${f.prefix}/media`,receipt)).statusCode,201);
    assert.equal((await f.request('GET',`${f.prefix}/media/${receipt.id}/content`,undefined,outsider)).statusCode,404);
    assert.equal((await f.request('GET',`${f.prefix}/media`,undefined,outsider)).json().items.length,1,'worker cannot list cost receipts');
  }finally{await f.close();}
});

test('market: concurrent reservations cannot oversell, cancellation releases stock and settlement is not an automatic payment',async()=>{
  const f=await fixture();try{
    const projectId=await f.project(),stockId=randomUUID(),listingId=randomUUID();
    assert.equal((await f.request('POST',`${f.prefix}/stock`,{id:stockId,projectId,name:'Harvested maize',unit:'kg',quantity:10})).statusCode,201);
    const listing={id:listingId,stockItemId:stockId,title:'Maize test fixture',quantity:10,price:2,currency:'USD',collectionArea:'Test collection area'};
    assert.equal((await f.request('POST',`${f.prefix}/listings`,listing)).statusCode,201);
    const buyer=await f.register('buyer');const one={id:randomUUID(),quantity:7},two={id:randomUUID(),quantity:7};
    const attempts=await Promise.all([f.request('POST',`/v1/market/listings/${listingId}/orders`,one,buyer),f.request('POST',`/v1/market/listings/${listingId}/orders`,two,buyer)]);
    assert.deepEqual(attempts.map(x=>x.statusCode).sort(),[201,409]);
    const accepted=attempts.find(x=>x.statusCode===201)!.json();
    assert.equal(Number((await f.db.query('SELECT reserved_quantity FROM stock_items WHERE id=$1',[stockId])).rows[0].reserved_quantity),7);
    assert.equal((await f.request('POST',`/v1/market/orders/${accepted.id}/status`,{status:'fulfilled'},buyer)).statusCode,404);
    assert.equal((await f.request('POST',`/v1/market/orders/${accepted.id}/status`,{status:'cancelled'},buyer)).statusCode,200);
    assert.equal(Number((await f.db.query('SELECT reserved_quantity FROM stock_items WHERE id=$1',[stockId])).rows[0].reserved_quantity),0);
    const final={id:randomUUID(),quantity:6};const created=await f.request('POST',`/v1/market/listings/${listingId}/orders`,final,buyer);assert.equal(created.statusCode,201);
    assert.equal((await f.request('POST',`/v1/market/listings/${listingId}/orders`,final,buyer)).statusCode,200);
    assert.equal((await f.request('POST',`/v1/market/orders/${final.id}/status`,{status:'fulfilled'})).statusCode,200);
    assert.equal((await f.request('POST',`/v1/market/orders/${final.id}/status`,{status:'fulfilled'})).statusCode,200);
    const stock=(await f.db.query('SELECT quantity,reserved_quantity FROM stock_items WHERE id=$1',[stockId])).rows[0];assert.equal(Number(stock.quantity),4);assert.equal(Number(stock.reserved_quantity),0);
    const ledger=(await f.db.query('SELECT kind,amount,currency FROM financial_entries')).rows;assert.equal(ledger.length,1);assert.equal(ledger[0].kind,'revenue');assert.equal(Number(ledger[0].amount),12);
    const payment={id:randomUUID(),amount:5,currency:'USD',note:'Manual receipt'};
    assert.equal((await f.request('POST',`/v1/market/orders/${final.id}/payments`,payment)).statusCode,201);
    assert.equal((await f.request('POST',`/v1/market/orders/${final.id}/payments`,payment)).statusCode,200);
    assert.equal((await f.request('POST',`/v1/market/orders/${final.id}/payments`,{...payment,id:randomUUID(),currency:'EUR'})).json().error,'currency_mismatch');
    const reports=(await f.request('GET',`${f.prefix}/reports`));assert.equal(reports.statusCode,200);
    await f.db.query("INSERT INTO treatment_restrictions(id,farm_id,project_id,starts_at,ends_at,scope,reason,authorized_by,created_by) VALUES($1,$2,$3,now()-interval '1 hour',now()+interval '1 day','sale','Test restriction','Test veterinarian',$4)",[randomUUID(),f.owner.farmId,projectId,f.owner.userId]);
    assert.equal((await f.request('POST',`/v1/market/listings/${listingId}/orders`,{id:randomUUID(),quantity:1},buyer)).json().error,'treatment_restriction');
  }finally{await f.close();}
});

test('services: request, quote, explicit version acceptance, concurrent overlap rejection and one project expense',async()=>{
  const f=await fixture();try{
    const provider=await f.register('provider'),serviceId=randomUUID();const projectId=await f.project();
    const listing={id:serviceId,name:'Tractor test',description:'Isolated service',serviceArea:'Test area',rate:25,currency:'USD',rateBasis:'hour',operatorIncluded:true,fuelIncluded:false};
    assert.equal((await f.request('POST',`/v1/farms/${provider.farmId}/services`,listing,provider)).statusCode,201);
    const startsAt=new Date(Date.now()+86400000).toISOString(),endsAt=new Date(Date.now()+90000000).toISOString();
    const a=randomUUID(),b=randomUUID();
    for(const id of [a,b]){
      assert.equal((await f.request('POST',`/v1/services/${serviceId}/bookings`,{id,farmId:f.owner.farmId,projectId,startsAt,endsAt})).statusCode,201);
      const quote=await f.request('POST',`/v1/farms/${provider.farmId}/bookings/${id}/status`,{status:'quoted',version:1,amount:25,currency:'USD'},provider);assert.equal(quote.statusCode,200,quote.body);
    }
    assert.equal((await f.request('POST',`${f.prefix}/bookings/${a}/status`,{status:'confirmed',version:1})).json().error,'version_conflict');
    const confirmed=await Promise.all([a,b].map(id=>f.request('POST',`${f.prefix}/bookings/${id}/status`,{status:'confirmed',version:2})));
    assert.deepEqual(confirmed.map(x=>x.statusCode).sort(),[200,409]);
    const accepted=confirmed.find(x=>x.statusCode===200)!.json();
    assert.equal((await f.request('POST',`${f.prefix}/bookings/${accepted.id}/status`,{status:'completed',version:accepted.version})).statusCode,200);
    assert.equal((await f.request('POST',`${f.prefix}/bookings/${accepted.id}/status`,{status:'completed',version:accepted.version})).statusCode,409);
    const expense=(await f.db.query("SELECT * FROM financial_entries WHERE source_type='service_booking' AND kind='expense'")).rows;assert.equal(expense.length,1);assert.equal(Number(expense[0].amount),25);assert.equal(expense[0].project_id,projectId);assert.equal(expense[0].farm_id,f.owner.farmId);const revenue=(await f.db.query("SELECT * FROM financial_entries WHERE source_type='service_booking' AND kind='revenue'")).rows;assert.equal(revenue.length,1);assert.equal(revenue[0].farm_id,provider.farmId);assert.equal(Number(revenue[0].amount),25);
    assert.equal((await f.request('POST','/v1/reviews',{id:randomUUID(),bookingId:accepted.id,rating:4,note:'Completed fixture'})).statusCode,201);
  }finally{await f.close();}
});

test('camera events stay private, preserve delayed event time, and expire through maintenance',async()=>{
  const f=await fixture();try{
    const camera=randomUUID();await f.request('POST',`${f.prefix}/assets`,{id:camera,name:'Simulated camera',category:'camera',protocol:'simulator'});
    const event={id:randomUUID(),assetId:camera,kind:'motion',observedAt:new Date(Date.now()-300000).toISOString(),retentionDays:1};
    assert.equal((await f.request('POST',`${f.prefix}/camera-events`,event)).statusCode,201);
    assert.equal((await f.request('POST',`${f.prefix}/camera-events`,event)).statusCode,200);
    const events=(await f.request('GET',`${f.prefix}/camera-events`)).json().items;assert.equal(events.length,1);assert.equal(events[0].kind,'motion');assert.equal(events[0].delayed,true);
    const outsider=await f.register('outsider');assert.equal((await f.request('GET',`${f.prefix}/camera-events`,undefined,outsider)).statusCode,404);
    await f.db.query('INSERT INTO memberships(user_id,farm_id,role) VALUES($1,$2,$3)',[outsider.userId,f.owner.farmId,'worker']);
    assert.deepEqual((await f.request('GET',`${f.prefix}/camera-events`,undefined,outsider)).json().items,[],'no events without an explicit camera grant');
    await f.db.query("UPDATE camera_events SET expires_at=now()-interval '1 second' WHERE id=$1",[event.id]);
    // Other test files use independent schemas in this database, but the worker
    // lock is database-wide. A skipped iteration has not maintained this fixture.
    const maintenanceDeadline=Date.now()+5000;
    let maintenance=await runMaintenance(f.db);
    while('skipped' in maintenance && Date.now()<maintenanceDeadline){
      await new Promise(resolve=>setTimeout(resolve,25));
      maintenance=await runMaintenance(f.db);
    }
    assert.equal('skipped' in maintenance,false,'this fixture must complete a maintenance iteration');
    assert.equal((await f.request('GET',`${f.prefix}/camera-events`)).json().items.length,0);
    assert.equal((await f.db.query("SELECT count(*) AS n FROM worker_heartbeats WHERE name='maintenance'")).rows[0].n,'1');
  }finally{await f.close();}
});

test('linked machinery listings share a resource lock and reject cross-listing overlap',async()=>{
  const f=await fixture();try{
    const provider=await f.register('provider'),assetId=randomUUID(),foreignAsset=randomUUID();
    assert.equal((await f.request('POST',`/v1/farms/${provider.farmId}/assets`,{id:assetId,name:'One physical tractor',category:'other'},provider)).statusCode,201);
    assert.equal((await f.request('POST',`${f.prefix}/assets`,{id:foreignAsset,name:'Other farm resource',category:'other'})).statusCode,201);
    const listing={id:randomUUID(),name:'Tractor service',description:'Isolated linked service',serviceArea:'Test area',rate:25,currency:'USD',rateBasis:'hour',operatorIncluded:true,fuelIncluded:false,resourceAssetId:assetId};
    assert.equal((await f.request('POST',`/v1/farms/${provider.farmId}/services`,{...listing,id:randomUUID(),resourceAssetId:foreignAsset},provider)).statusCode,404,'resource must belong to provider');
    const serviceA=listing.id,serviceB=randomUUID();
    for(const id of [serviceA,serviceB])assert.equal((await f.request('POST',`/v1/farms/${provider.farmId}/services`,{...listing,id},provider)).statusCode,201);
    const publicListings=await f.app.inject({method:'GET',url:'/v1/services'});assert.equal(publicListings.statusCode,200);assert.equal(publicListings.json().items[0].resource_asset_id,undefined,'private equipment identifier is not public');
    const startsAt=new Date(Date.now()+86400000).toISOString(),endsAt=new Date(Date.now()+90000000).toISOString();
    const bookings=[randomUUID(),randomUUID()];
    for(const [index,serviceId]of [serviceA,serviceB].entries()){
      assert.equal((await f.request('POST',`/v1/services/${serviceId}/bookings`,{id:bookings[index],farmId:f.owner.farmId,startsAt,endsAt})).statusCode,201);
      assert.equal((await f.request('POST',`/v1/farms/${provider.farmId}/bookings/${bookings[index]}/status`,{status:'quoted',version:1,amount:25,currency:'USD'},provider)).statusCode,200);
    }
    const confirmed=await Promise.all(bookings.map(id=>f.request('POST',`${f.prefix}/bookings/${id}/status`,{status:'confirmed',version:2})));
    assert.deepEqual(confirmed.map(r=>r.statusCode).sort(),[200,409]);assert.equal(confirmed.find(r=>r.statusCode===409)!.json().error,'booking_overlap');
    const accepted=confirmed.find(r=>r.statusCode===200)!.json();
    const cancelled=await f.request('POST',`${f.prefix}/bookings/${accepted.id}/status`,{status:'cancelled',version:accepted.version});assert.equal(cancelled.statusCode,200);
    const remaining=bookings.find(id=>id!==accepted.id)!;assert.equal((await f.request('POST',`${f.prefix}/bookings/${remaining}/status`,{status:'confirmed',version:2})).statusCode,200,'cancellation releases the resource across both listings');
  }finally{await f.close();}
});
