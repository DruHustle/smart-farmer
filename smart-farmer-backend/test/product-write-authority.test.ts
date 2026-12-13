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
  const schema = 'product_authority_' + randomUUID().replaceAll('-', '');
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new pg.Pool({connectionString:url, options:`-c search_path=${schema}`});
  for (const name of (await readdir(new URL('../migrations/', import.meta.url))).filter(name => name.endsWith('.sql')).sort())
    await db.query(await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8'));
  const app = buildApp(db, 'http://localhost:5173');
  async function register(label: string) {
    const username = label + '_' + randomUUID().slice(0,8), password = 'isolated-product-authority-password';
    const created = await app.inject({method:'POST',url:'/v1/register',payload:{username,password,language:'sn',farmName:label+' fixture'}});
    assert.equal(created.statusCode,201,created.body);
    const login = await app.inject({method:'POST',url:'/v1/sessions',payload:{username,password}});
    assert.equal(login.statusCode,200,login.body);
    return {...created.json(),headers:{authorization:'Bearer '+login.json().token}};
  }
  const owner = await register('owner'), manager = await register('manager');
  await db.query("INSERT INTO memberships(farm_id,user_id,role) VALUES($1,$2,'manager')",[owner.farmId,manager.userId]);
  const prefix = '/v1/farms/' + owner.farmId;
  const send = (method: any, path: string, payload: any, actor = owner) =>
    app.inject({method,url:path.startsWith('/v1/')?path:prefix+path,headers:actor.headers,...(payload===undefined?{}:{payload})});
  async function post(path: string, payload: any, actor = owner) {
    const response = await send('POST',path,payload,actor);
    assert.equal(response.statusCode,201,response.body);
    return response.json();
  }
  const project = await post('/projects',{name:'Authority test maize',crop:'maize'});
  const stock = await post('/stock',{id:randomUUID(),name:'Stored grain',unit:'kg',quantity:20,grade:'Grade A',packSize:5,packUnit:'kg'});
  const template = await post('/templates',{
    id:randomUUID(),name:'Sourced plan',enterpriseType:'crop',source:'Approved synthetic reference',sourceDate:'2026-11-01',language:'sn',
    steps:[{key:'observe',title:'Observe field',instructions:'Record the actual observation',offsetDays:0,requiredEvidence:'Field note'}],
  });
  const balance = await post('/projects/'+project.id+'/opening-balances',{
    id:randomUUID(),asOfDate:'2026-11-01',kind:'cost',amount:30,currency:'USD',source:'Synthetic opening receipt',
  });
  async function snapshot() {
    const result: Record<string,any[]> = {};
    for (const table of ['stock_items','task_templates','task_template_versions','opening_financial_balances','project_records','product_requests','audit_events']) {
      const order = table==='task_template_versions'?'template_id,version':'id';
      result[table] = (await db.query('SELECT * FROM '+table+' ORDER BY '+order)).rows;
    }
    return result;
  }
  async function close() {await app.close();await db.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
  return {db,owner,manager,project,stock,template,balance,send,post,snapshot,close};
}

type BlockedQuery = {pid:number; query:string};

async function stableBlockedQueries(sample: () => Promise<BlockedQuery[]>, count: number) {
  // pg_stat_activity can show the previous statement (e.g. BEGIN) while
  // pg_blocking_pids already sees the lock. Recheck the same PID and SQL in
  // a fresh statement. Leave the expected lock target to the caller.
  let previous: BlockedQuery[] = [];
  for (let attempt=0;attempt<150;attempt++) {
    const rows = await sample();
    if (rows.length===count && previous.length===count &&
        rows.every((row,i)=>row.pid===previous[i].pid && row.query===previous[i].query))
      return rows.map(row=>row.query);
    previous = rows;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.fail('Each request must reach a stable lock wait on the exact controlled transaction');
}

async function waitForBlocked(db: pg.Pool, blockerPid: number, count = 1) {
  return stableBlockedQueries(async () => {
    const r = await db.query<BlockedQuery>(
      "WITH RECURSIVE waiting(pid) AS (SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid=ANY(pg_blocking_pids(a.pid))) SELECT a.pid,a.query FROM pg_stat_activity a JOIN waiting w USING(pid) WHERE a.pid<>pg_backend_pid() AND a.wait_event_type='Lock' ORDER BY a.pid",
      [blockerPid],
    );
    return r.rows;
  },count);
}

test('lock observation rejects stale SQL, changed backends and interrupted waits',async ()=>{
  const query = 'SELECT id FROM stock_items FOR UPDATE';
  const waiter = {pid:17,query};
  const samples = [[{pid:17,query:'BEGIN'}],[waiter],[{pid:18,query}],[waiter],[],[waiter],[waiter]];
  const observed = await stableBlockedQueries(async ()=>samples.shift()!,1);
  assert.deepEqual(observed,[query]);
  assert.equal(samples.length,0);
});

test('a stable unexpected lock is still reported to the assertion',async ()=>{
  const other = {pid:9,query:'SELECT id FROM farms FOR UPDATE'};
  const stock = {pid:17,query:'SELECT id FROM stock_items FOR UPDATE'};
  const samples = [[other],[other,stock],[other,stock]];
  assert.deepEqual(await stableBlockedQueries(async ()=>samples.shift()!,2),[other.query,stock.query]);
  assert.equal(samples.length,0);
});

for (const kind of ['stock','template','opening balance'] as const) {
  for (const change of ['demotion','removal'] as const) {
    test(`product PATCH refuses ${kind} after concurrent manager ${change}`,async t=>{
      const f = await fixture();
      let blocker: pg.PoolClient|undefined, open = false, pending: Promise<any>|undefined;
      try {
        const resource = kind==='stock'
          ? {table:'stock_items',id:f.stock.id,path:'/stock/'+f.stock.id,patch:{name:'Updated grain'},preserved:['grade','location_id','pack_size','pack_unit','unit','quantity','unit_cost','currency']}
          : kind==='template'
            ? {table:'task_templates',id:f.template.id,path:'/templates/'+f.template.id,patch:{name:'Updated plan'},preserved:['enterprise_type','source','source_date','language','steps']}
            : {table:'opening_financial_balances',id:f.balance.id,path:'/projects/'+f.project.id+'/opening-balances/'+f.balance.id,patch:{amount:25,asOfDate:'2026-11-02',source:'Corrected synthetic receipt'},preserved:['farm_id','project_id','kind','currency']};
        const before = await f.snapshot(), old = before[resource.table].find(row=>row.id===resource.id);
        const body = {version:old.version,reason:'Documented correction',...resource.patch};
        blocker = await f.db.connect();await blocker.query('BEGIN');open = true;
        const pid = Number((await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
        await blocker.query('SELECT id FROM farms WHERE id=$1 FOR NO KEY UPDATE',[f.owner.farmId]);
        await blocker.query(change==='demotion'?"UPDATE memberships SET role='worker' WHERE farm_id=$1 AND user_id=$2":'DELETE FROM memberships WHERE farm_id=$1 AND user_id=$2',[f.owner.farmId,f.manager.userId]);
        await blocker.query('SELECT id FROM '+resource.table+' WHERE id=$1 FOR UPDATE',[resource.id]);
        pending = f.send('PATCH',resource.path,body,f.manager);
        const [waited] = await waitForBlocked(f.db,pid);
        assert.match(waited,/memberships.*FOR SHARE|(?:stock_items|task_templates|opening_financial_balances).*FOR (?:NO KEY )?UPDATE/);
        await blocker.query('COMMIT');open = false;
        const response = await pending, after = await f.snapshot();
        t.diagnostic(JSON.stringify({kind,change,waitedAt:waited.includes('memberships')?'membership':'resource',status:response.statusCode,
          versionBefore:old.version,versionAfter:after[resource.table].find(row=>row.id===resource.id).version,
          auditDelta:after.audit_events.length-before.audit_events.length,templateHistoryDelta:after.task_template_versions.length-before.task_template_versions.length}));
        assert.deepEqual({status:response.statusCode,state:after},{status:404,state:before},response.body);
        assert.equal(response.json().error,'not_found');
        await f.db.query("INSERT INTO memberships(farm_id,user_id,role) VALUES($1,$2,'manager') ON CONFLICT(farm_id,user_id) DO UPDATE SET role='manager'",[f.owner.farmId,f.manager.userId]);
        const allowed = await f.send('PATCH',resource.path,body,f.manager);
        assert.equal(allowed.statusCode,200,allowed.body);
        const current = (await f.db.query('SELECT * FROM '+resource.table+' WHERE id=$1',[resource.id])).rows[0];
        assert.equal(current.version,old.version+1);
        for (const field of resource.preserved) assert.deepEqual(current[field],old[field],'Omitted or immutable '+field+' must survive');
        const completed = await f.snapshot();
        assert.equal(completed.audit_events.length,before.audit_events.length+1);
        assert.equal(completed.task_template_versions.length,before.task_template_versions.length+(kind==='template'?1:0));
        assert.equal((await f.send('PATCH',resource.path,body,f.manager)).statusCode,409,'Stale version still refuses a repeated PATCH');
        assert.deepEqual(await f.snapshot(),completed);
        const wrongFarm = '/v1/farms/'+f.manager.farmId+resource.path;
        assert.equal((await f.send('PATCH',wrongFarm,{...body,version:current.version},f.manager)).statusCode,404,'Own-farm role cannot edit a foreign resource');
        assert.deepEqual(await f.snapshot(),completed);
      } finally {
        if(open&&blocker)await blocker.query('ROLLBACK');
        blocker?.release();
        if(pending)await pending.catch(()=>{});
        await f.close();
      }
    });
  }
}

for (const replay of [false,true]) {
  test(`project record ${replay?'replay':'creation'} rechecks the adviser observation-only boundary after waiting`,async t=>{
    const f = await fixture();
    let blocker: pg.PoolClient|undefined, open = false, pending: Promise<any>|undefined;
    try {
      const path = '/projects/'+f.project.id+'/records';
      const body = {id:randomUUID(),type:'fuel',observedAt:new Date().toISOString(),details:{quantity:2,unit:'l',source:'Synthetic fuel log'}};
      const initial = replay?await f.post(path,body,f.manager):null;
      const before = await f.snapshot();
      blocker = await f.db.connect();await blocker.query('BEGIN');open = true;
      const pid = Number((await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      await blocker.query('SELECT id FROM farms WHERE id=$1 FOR NO KEY UPDATE',[f.owner.farmId]);
      await blocker.query("UPDATE memberships SET role='adviser' WHERE farm_id=$1 AND user_id=$2",[f.owner.farmId,f.manager.userId]);
      await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['product:'+body.id]);
      pending = f.send('POST',path,body,f.manager);
      const [waited] = await waitForBlocked(f.db,pid);assert.match(waited,/pg_advisory_xact_lock/);
      await blocker.query('COMMIT');open = false;
      const response = await pending, after = await f.snapshot();
      t.diagnostic(JSON.stringify({kind:'record',replay,change:'manager_to_adviser',waitedAt:'product_advisory',status:response.statusCode,
        recordDelta:after.project_records.length-before.project_records.length,receiptDelta:after.product_requests.length-before.product_requests.length,auditDelta:after.audit_events.length-before.audit_events.length}));
      assert.deepEqual({status:response.statusCode,state:after},{status:404,state:before},response.body);
      await f.db.query("UPDATE memberships SET role='manager' WHERE farm_id=$1 AND user_id=$2",[f.owner.farmId,f.manager.userId]);
      const allowed = await f.send('POST',path,body,f.manager);
      assert.equal(allowed.statusCode,replay?200:201,allowed.body);
      if(initial)assert.deepEqual(allowed.json(),initial);
      const completed = await f.snapshot();
      const again = await f.send('POST',path,body,f.manager);
      assert.equal(again.statusCode,200,again.body);assert.deepEqual(again.json(),allowed.json());
      assert.equal((await f.send('POST',path,{...body,note:'Changed payload'},f.manager)).statusCode,409);
      assert.equal((await f.send('POST',path,body,f.owner)).statusCode,409);
      assert.deepEqual(await f.snapshot(),completed);
      assert.deepEqual((await f.db.query('SELECT farm_id,actor_id FROM product_requests WHERE id=$1',[body.id])).rows[0],{farm_id:f.owner.farmId,actor_id:f.manager.userId});
    } finally {
      if(open&&blocker)await blocker.query('ROLLBACK');
      blocker?.release();
      if(pending)await pending.catch(()=>{});
      await f.close();
    }
  });
}

test('project record rules retain adviser observations, worker usage and ordinary role denials',async()=>{
  const f = await fixture();
  try {
    const path = '/projects/'+f.project.id+'/records', observedAt = new Date().toISOString();
    await f.db.query("UPDATE memberships SET role='adviser' WHERE farm_id=$1 AND user_id=$2",[f.owner.farmId,f.manager.userId]);
    const observation = {id:randomUUID(),type:'assessment',observedAt,details:{source:'Synthetic adviser observation',soilType:'Observed soil'}};
    const created = await f.post(path,observation,f.manager);
    const replay = await f.send('POST',path,observation,f.manager);
    assert.equal(replay.statusCode,200,replay.body);assert.deepEqual(replay.json(),created);
    const before = await f.snapshot();
    const fuel = {id:randomUUID(),type:'fuel',observedAt,details:{quantity:2,unit:'l',source:'Synthetic fuel log'}};
    const forbidden = await f.send('POST',path,fuel,f.manager);
    assert.equal(forbidden.statusCode,403,forbidden.body);assert.equal(forbidden.json().error,'adviser_observation_only');
    assert.deepEqual(await f.snapshot(),before);
    await f.db.query("UPDATE memberships SET role='worker' WHERE farm_id=$1 AND user_id=$2",[f.owner.farmId,f.manager.userId]);
    await f.post(path,fuel,f.manager);
    await f.db.query("UPDATE memberships SET role='viewer' WHERE farm_id=$1 AND user_id=$2",[f.owner.farmId,f.manager.userId]);
    assert.equal((await f.send('POST',path,{...observation,id:randomUUID()},f.manager)).statusCode,404);
  }finally{await f.close();}
});

test('simultaneous saved searches cannot exceed thirty or hide an older saved search',async t=>{
  const f = await fixture();
  let blocker: pg.PoolClient|undefined, open = false, pending: Promise<any>[] = [];
  try {
    const ids:string[] = [];
    for(let i=0;i<29;i++){
      const id = randomUUID();ids.push(id);
      await f.post('/v1/market/saved-searches',{id,query:'Grain '+i},f.manager);
    }
    blocker = await f.db.connect();await blocker.query('BEGIN');open = true;
    const pid = Number((await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    // Both original INSERTs reach their real user foreign-key wait after reading
    // count 29. Correct serialization waits on this user's row before the count.
    await blocker.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[f.manager.userId]);
    pending = [0,1].map(i=>f.send('POST','/v1/market/saved-searches',{id:randomUUID(),query:'Competing search '+i},f.manager));
    const waits = await waitForBlocked(f.db,pid,2);
    for(const query of waits)assert.match(query,/INSERT INTO market_saved_searches|SELECT id FROM users.*FOR NO KEY UPDATE/);
    const independent = await f.send('POST','/v1/market/saved-searches',{id:randomUUID(),query:'Independent user'},f.owner);
    assert.equal(independent.statusCode,201,independent.body);
    await blocker.query('COMMIT');open = false;
    const responses = await Promise.all(pending), statuses = responses.map(r=>r.statusCode).sort();
    const stored = (await f.db.query('SELECT id FROM market_saved_searches WHERE user_id=$1',[f.manager.userId])).rows;
    const visible = (await f.send('GET','/v1/market/saved-searches',undefined,f.manager)).json().items;
    const originalVisible = ids.filter(id=>visible.some((row:any)=>row.id===id)).length;
    t.diagnostic(JSON.stringify({kind:'saved_search_limit',waitedAt:waits.map(q=>q.includes('INSERT')?'user_fk':'user_serialization'),statuses,stored:stored.length,visible:visible.length,originalVisible}));
    assert.deepEqual({statuses,stored:stored.length,visible:visible.length,originalVisible},{statuses:[201,409],stored:30,visible:30,originalVisible:29});
    assert.equal(responses.find(r=>r.statusCode===409).json().error,'saved_search_limit');
    const full = await f.send('POST','/v1/market/saved-searches',{id:randomUUID(),query:'Still full'},f.manager);
    assert.equal(full.statusCode,409,full.body);assert.equal(full.json().error,'saved_search_limit');
  }finally{
    if(open&&blocker)await blocker.query('ROLLBACK');
    blocker?.release();
    await Promise.all(pending.map(p=>p.catch(()=>{})));
    await f.close();
  }
});

test('saved-search duplicate IDs and private account mutations retain their existing contract',async()=>{
  const f = await fixture();
  try {
    const body = {id:randomUUID(),query:'Private grain search',notify:true};
    await f.post('/v1/market/saved-searches',body,f.manager);
    const before = (await f.db.query('SELECT * FROM market_saved_searches ORDER BY id')).rows;
    for(const [payload,actor] of [[body,f.manager],[{...body,query:'Different'},f.manager],[body,f.owner]] as const){
      const duplicate = await f.send('POST','/v1/market/saved-searches',payload,actor);
      assert.equal(duplicate.statusCode,409,duplicate.body);assert.equal(duplicate.json().error,'record_conflict');
      assert.deepEqual((await f.db.query('SELECT * FROM market_saved_searches ORDER BY id')).rows,before);
    }
    const path = '/v1/market/saved-searches/'+body.id;
    assert.equal((await f.send('PATCH',path,{notify:false},f.owner)).statusCode,404);
    assert.equal((await f.send('DELETE',path,undefined,f.owner)).statusCode,204);
    assert.deepEqual((await f.db.query('SELECT * FROM market_saved_searches ORDER BY id')).rows,before);
    const updated = await f.send('PATCH',path,{notify:false},f.manager);
    assert.equal(updated.statusCode,200,updated.body);assert.equal(updated.json().notify,false);
    assert.equal((await f.send('DELETE',path,undefined,f.manager)).statusCode,204);
    assert.equal((await f.db.query('SELECT id FROM market_saved_searches')).rowCount,0);
  }finally{await f.close();}
});
