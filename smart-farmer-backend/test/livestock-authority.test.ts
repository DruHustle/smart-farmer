import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile, readdir} from 'node:fs/promises';
import pg from 'pg';
import {buildApp} from '../src/app.js';

async function fixture(role = 'manager') {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.endsWith('_test'), 'An isolated *_test PostgreSQL database is required');
  const schema = 'livestock_authority_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({connectionString:url});
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new pg.Pool({connectionString:url,options:`-c search_path=${schema}`});
  for (const name of (await readdir(new URL('../migrations/',import.meta.url))).filter(name => name.endsWith('.sql')).sort())
    await db.query(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8'));
  const app = buildApp(db,'http://localhost:5173');
  async function register(label:string) {
    const username = label+'_'+randomUUID().slice(0,8), password = 'isolated-livestock-authority-password';
    const created = await app.inject({method:'POST',url:'/v1/register',payload:{username,password,language:'sn',farmName:label+' fixture'}});
    assert.equal(created.statusCode,201,created.body);
    const login = await app.inject({method:'POST',url:'/v1/sessions',payload:{username,password}});
    assert.equal(login.statusCode,200,login.body);
    return {...created.json(),headers:{authorization:'Bearer '+login.json().token}};
  }
  const owner = await register('owner'), operator = await register('operator');
  await db.query('INSERT INTO memberships(farm_id,user_id,role) VALUES($1,$2,$3)',[owner.farmId,operator.userId,role]);
  const prefix = '/v1/farms/'+owner.farmId;
  const send = (path:string,payload:unknown,actor=owner) => app.inject({method:'POST',url:prefix+path,headers:actor.headers,payload});
  const response = await send('/projects',{id:randomUUID(),name:'Fixture flock',enterpriseType:'broiler',openingCount:10,countBasis:'verified',asOfDate:'2026-11-01'});
  assert.equal(response.statusCode,201,response.body);
  const project = response.json();
  async function snapshot() {
    const result:Record<string,unknown> = {project:(await db.query('SELECT current_count,version,status FROM projects WHERE id=$1',[project.id])).rows[0]};
    for (const table of ['animal_events','animal_identities','treatment_restrictions','financial_entries','audit_events','stock_movements','tasks','project_cost_transfers'])
      result[table] = Number((await db.query(`SELECT count(*) AS n FROM ${table} WHERE farm_id=$1`,[owner.farmId])).rows[0].n);
    return result;
  }
  async function close() {await app.close();await db.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
  return {db,owner,operator,project,send,snapshot,close};
}

async function waitForBlock(db:pg.Pool,blockerPid:number) {
  for (let n=0;n<100;n++) {
    const rows=await db.query("SELECT a.query FROM pg_stat_activity a WHERE a.pid<>pg_backend_pid() AND $1=ANY(pg_blocking_pids(a.pid)) AND a.wait_event_type='Lock'",[blockerPid]);
    if(rows.rowCount) return rows.rows[0].query as string;
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  assert.fail('The HTTP request must reach a real PostgreSQL lock wait');
}

const cases = [
  {operation:'sale',role:'manager',nextRole:'worker',path:'events'},
  {operation:'priced acquisition',role:'manager',nextRole:'worker',path:'events'},
  {operation:'acquisition',role:'worker',nextRole:null,path:'events'},
  {operation:'acquisition',role:'manager',nextRole:'adviser',path:'events'},
  {operation:'observation',role:'adviser',nextRole:'viewer',path:'events'},
  {operation:'identity',role:'manager',nextRole:'worker',path:'animals'},
  {operation:'restriction',role:'manager',nextRole:'worker',path:'restrictions'},
] as const;

for (const scenario of cases) {
  test(`livestock authority refuses ${scenario.operation} after ${scenario.role} becomes ${scenario.nextRole ?? 'removed'}`,async()=>{
    const f=await fixture(scenario.role);
    let blocker:pg.PoolClient|undefined, open=false, pending:Promise<any>|undefined;
    try {
      const id=randomUUID(), observedAt='2026-11-30T12:00:00.000Z';
      const body = scenario.operation==='identity' ? {id,identifier:'Fixture bird'}
        : scenario.operation==='restriction' ? {id,startsAt:observedAt,endsAt:'2027-01-01T12:00:00.000Z',scope:'sale',reason:'Recorded fixture instruction',authorizedBy:'Fixture professional'}
        : scenario.operation==='observation' ? {id,type:'observation',observedAt,note:'Fixture observation'}
        : {id,type:scenario.operation==='sale'?'sale':'acquisition',observedAt,count:1,...(['sale','priced acquisition'].includes(scenario.operation)?{amount:2,currency:'USD'}:{})};
      const path=`/projects/${f.project.id}/${scenario.path}`;
      const before=await f.snapshot();
      blocker=await f.db.connect();await blocker.query('BEGIN');open=true;
      const pid=Number((await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      await blocker.query('SELECT id FROM farms WHERE id=$1 FOR NO KEY UPDATE',[f.owner.farmId]);
      if(scenario.nextRole===null) await blocker.query('DELETE FROM memberships WHERE farm_id=$1 AND user_id=$2',[f.owner.farmId,f.operator.userId]);
      else await blocker.query('UPDATE memberships SET role=$3 WHERE farm_id=$1 AND user_id=$2',[f.owner.farmId,f.operator.userId,scenario.nextRole]);
      await blocker.query('SELECT id FROM projects WHERE id=$1 FOR NO KEY UPDATE',[f.project.id]);
      pending=f.send(path,body,f.operator);
      assert.match(await waitForBlock(f.db,pid),/memberships|projects/);
      await blocker.query('COMMIT');open=false;
      const response=await pending;
      assert.deepEqual({status:response.statusCode,state:await f.snapshot()},{status:404,state:before},response.body);
      assert.equal(response.json().error,'not_found');
      const current=await f.send(path,body,f.owner);
      assert.equal(current.statusCode,201,current.body);
      const once=await f.snapshot();
      const replay=await f.send(path,body,f.owner);
      assert.equal(replay.statusCode,scenario.path==='events'?200:201,replay.body);
      assert.deepEqual(replay.json(),current.json());
      assert.deepEqual(await f.snapshot(),once,'Authorized retry must not duplicate farm or financial effects');
    } finally {
      if(open&&blocker)await blocker.query('ROLLBACK');
      blocker?.release();
      if(pending)await pending.catch(()=>{});
      await f.close();
    }
  });
}

test('livestock authority preserves current adviser observations and worker acquisitions',async()=>{
  const f=await fixture('adviser');
  try {
    const path=`/projects/${f.project.id}/events`, observedAt='2026-11-30T12:00:00.000Z';
    const observation={id:randomUUID(),type:'observation',observedAt,note:'Current adviser observation'};
    const accepted=await f.send(path,observation,f.operator);
    assert.equal(accepted.statusCode,201,accepted.body);
    const replay=await f.send(path,observation,f.operator);
    assert.equal(replay.statusCode,200,replay.body);
    const refused=await f.send(path,{id:randomUUID(),type:'acquisition',observedAt,count:1},f.operator);
    assert.equal(refused.statusCode,403,refused.body);
    await f.db.query("UPDATE memberships SET role='worker' WHERE farm_id=$1 AND user_id=$2",[f.owner.farmId,f.operator.userId]);
    const acquisition={id:randomUUID(),type:'acquisition',observedAt,count:1};
    const added=await f.send(path,acquisition,f.operator);
    assert.equal(added.statusCode,201,added.body);
    assert.equal((await f.send(path,acquisition,f.operator)).statusCode,200);
    assert.equal((await f.snapshot()).animal_events,2);
    assert.equal(Number((await f.snapshot()).project && ((await f.snapshot()).project as any).current_count),11);
  } finally {await f.close();}
});
