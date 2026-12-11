import type {FastifyInstance} from 'fastify';
import type pg from 'pg';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {ApiError,audit,checkReplay,manageRoles,writeRoles,type Context} from './context.js';
import {sha256} from './security.js';
import {propagateRestrictions} from './product/restrictions.js';
import {guardAccountingEntry} from './accounting/bridge.js';
import {decimalScaled,decimalFromMinor} from './accounting/money.js';

export const uuid=z.string().uuid();
export const when=z.iso.datetime({offset:true});
const params=z.object({farmId:uuid});
const projectParams=params.extend({projectId:uuid});
export const units=z.enum(['kg','g','l','ml','count','egg','bird','rabbit','fish']);
export const quantity=z.number().finite().min(0).max(1_000_000_000).multipleOf(0.000001);
export const money=z.number().finite().nonnegative().max(1_000_000_000).multipleOf(0.01);
export const currency=z.string().regex(/^[A-Z]{3}$/);
export const enterpriseTypes=z.enum(['crop','broiler','layer','breeder','hatchery','rabbit_breeding','rabbit_growout','fish','fish_nursery','fish_breeder','fish_hatchery']);
const projectInput=z.object({
  id:uuid.optional(),
  name:z.string().trim().min(1).max(100),enterpriseType:enterpriseTypes.default('crop'),
  crop:z.string().trim().min(1).max(80).nullable().default(null),irrigation:z.boolean().default(false),
  plantingDate:z.iso.date().nullable().default(null),variety:z.string().trim().max(100).nullable().default(null),
  objective:z.string().trim().max(200).nullable().default(null),areaHa:z.number().finite().positive().max(1e8).nullable().default(null),
  stage:z.string().trim().max(100).nullable().default(null),asOfDate:z.iso.date().nullable().default(null),
  openingCount:z.number().int().min(0).max(1e9).nullable().default(null),countBasis:z.enum(['unknown','verified','estimated']).default('unknown'),
  locationId:uuid.nullable().default(null),onboardingMode:z.enum(['new','existing']).default('existing'),
  details:z.record(z.string().max(80),z.union([z.string().max(1000),z.number().finite(),z.boolean(),z.null()])).default({})
}).strict().superRefine((p,c)=>{
  if(p.enterpriseType==='crop'&&!p.crop)c.addIssue({code:'custom',path:['crop'],message:'crop_required'});
  if(p.enterpriseType==='crop'&&(p.openingCount!==null||p.countBasis!=='unknown'))c.addIssue({code:'custom',path:['openingCount'],message:'not_an_animal_project'});
  if((p.openingCount===null)!==(p.countBasis==='unknown'))c.addIssue({code:'custom',path:['countBasis'],message:'count_basis_required'});
  if(p.openingCount!==null&&!p.asOfDate)c.addIssue({code:'custom',path:['asOfDate'],message:'opening_date_required'});
});
const activityInput=z.object({
  id:uuid,projectId:uuid,kind:z.enum(['work','rain','irrigation','observation','harvest','cost','input_use']),observedAt:when,
  note:z.string().max(4000).default(''),quantity:quantity.nullable().default(null),unit:z.string().trim().min(1).max(40).nullable().default(null),
  stockItemId:uuid.nullable().default(null),amount:money.nullable().default(null),currency:currency.nullable().default(null),
  taskId:uuid.nullable().default(null),taskVersion:z.number().int().positive().nullable().default(null)
}).strict().superRefine((a,c)=>{
  if((a.quantity===null)!==(a.unit===null))c.addIssue({code:'custom',path:['unit'],message:'quantity_unit_pair_required'});
  if((a.amount===null)!==(a.currency===null))c.addIssue({code:'custom',path:['currency'],message:'amount_currency_pair_required'});
  if(['input_use','harvest'].includes(a.kind)&&(!a.stockItemId||!a.quantity))c.addIssue({code:'custom',path:['stockItemId'],message:'stock_and_positive_quantity_required'});
  if(a.stockItemId&&!['input_use','harvest'].includes(a.kind))c.addIssue({code:'custom',path:['stockItemId'],message:'stock_not_supported_for_kind'});
  if(a.kind==='cost'&&a.amount===null)c.addIssue({code:'custom',path:['amount'],message:'cost_amount_required'});
  if(a.amount!==null&&a.kind!=='cost')c.addIssue({code:'custom',path:['amount'],message:'cost_kind_required'});
  if((a.taskId===null)!==(a.taskVersion===null))c.addIssue({code:'custom',path:['taskVersion'],message:'task_version_required'});
});

export function convertQuantity(value:number,from:string,to:string) {
  if(from===to)return value;
  const unitFamilies:Record<string,[string,number]>={kg:['mass',1000],g:['mass',1],l:['volume',1000],ml:['volume',1]};
  const a=unitFamilies[from],b=unitFamilies[to];
  if(!a||!b||a[0]!==b[0])throw new ApiError('incompatible_units',400);
  if(a[1]<b[1]&&Math.round(value*1e6)%(b[1]/a[1])!==0)throw new ApiError('unit_precision_exceeded');
  return Math.round(value*a[1]/b[1]*1e6)/1e6;
}
export async function assertReleaseAllowed(client:pg.PoolClient,farmId:string,projectId:string|null,scope:'sale'|'harvest'|'transfer'='sale') {
  if(!projectId)return;
  // NO KEY UPDATE serializes restriction changes without conflicting with FK key-share locks.
  const p=await client.query('SELECT id FROM projects WHERE farm_id=$1 AND id=$2 FOR NO KEY UPDATE',[farmId,projectId]);
  if(!p.rowCount)throw new ApiError('project_not_found',404);
  const r=await client.query("SELECT id,ends_at FROM treatment_restrictions WHERE farm_id=$1 AND project_id=$2 AND starts_at<=clock_timestamp() AND ends_at>clock_timestamp() AND (scope='all' OR scope=$3) LIMIT 1",[farmId,projectId,scope]);
  if(r.rowCount)throw new ApiError('treatment_restriction',409,{until:r.rows[0].ends_at});
}
export async function stockMovement(client:pg.PoolClient,o:{farmId:string,itemId:string,projectId:string|null,actorId:string,kind:string,quantity:number,unit:string,sourceType:string,sourceId:string,observedAt:string,note?:string,requireProject?:boolean}) {
  const r=await client.query('SELECT * FROM stock_items WHERE farm_id=$1 AND id=$2 FOR NO KEY UPDATE',[o.farmId,o.itemId]);
  if(!r.rowCount)throw new ApiError('stock_not_found',404);const item=r.rows[0];
  if(o.requireProject&&item.project_id!==o.projectId)throw new ApiError('stock_project_mismatch',409);
  const delta=convertQuantity(o.quantity,o.unit,item.unit);
  if(!['kg','g','l','ml'].includes(item.unit)&&!Number.isInteger(delta))throw new ApiError('whole_count_required');
  if(delta<0&&Number(item.quantity)-Number(item.reserved_quantity)+delta < -0.0000001)throw new ApiError('insufficient_stock',409);
  const movement = await client.query(
    'UPDATE stock_items SET quantity=quantity+$3,version=version+1 WHERE farm_id=$1 AND id=$2 RETURNING round(abs($3::numeric)*unit_cost,2) AS value',
    [o.farmId,o.itemId,delta],
  );
  await client.query('INSERT INTO stock_movements(id,farm_id,stock_item_id,project_id,actor_id,kind,quantity,unit,source_type,source_id,observed_at,note) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',[randomUUID(),o.farmId,o.itemId,o.projectId,o.actorId,o.kind,delta,item.unit,o.sourceType,o.sourceId,o.observedAt,o.note??'']);
  return {...item,delta,movementValue: movement.rows[0].value as string | null};
}
export async function finance(client:pg.PoolClient,o:{farmId:string,projectId:string|null,actorId:string,kind:'expense'|'input_consumption'|'revenue'|'payment'|'cash_out',amount:number|string,currency:string,sourceType:string,sourceId:string,observedAt:string,note?:string}) {
  await client.query('INSERT INTO financial_entries(id,farm_id,project_id,actor_id,kind,amount,currency,source_type,source_id,observed_at,note) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[randomUUID(),o.farmId,o.projectId,o.actorId,o.kind,o.amount,o.currency,o.sourceType,o.sourceId,o.observedAt,o.note??'']);
}
const pageQuery=z.object({limit:z.coerce.number().int().min(1).max(100).default(100),cursor:uuid.optional()});
function page(rows:Record<string,unknown>[],limit:number) {const hasMore=rows.length>limit;const items=rows.slice(0,limit);return {items,nextCursor:hasMore?items.at(-1)?.id:null};}

async function lockCoreMembership(client:pg.PoolClient,farmId:string,actorId:string,roles:string[]) {
  // Hold current authority before replay, source writes or resource locks.
  const role:string|undefined=(await client.query('SELECT role FROM memberships WHERE farm_id=$1 AND user_id=$2 FOR SHARE',[farmId,actorId])).rows[0]?.role;
  if(role===undefined||!roles.includes(role))throw new ApiError('not_found',404);
  return role;
}

export function registerCore(app:FastifyInstance,ctx:Context) {
  const {db,user,member,transaction}=ctx;
  app.get('/v1/farms/:farmId/projects',async(req,reply)=>{
    const actor=await user(req,reply);if(!actor)return;const {farmId}=params.parse(req.params);if(!await member(farmId,actor))throw new ApiError('not_found',404);
    const q=pageQuery.parse(req.query);const r=await db.query('SELECT * FROM projects WHERE farm_id=$1 AND ($2::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM projects WHERE farm_id=$1 AND id=$2)) ORDER BY created_at DESC,id DESC LIMIT $3',[farmId,q.cursor??null,q.limit+1]);return page(r.rows,q.limit);
  });
  app.post('/v1/farms/:farmId/projects',async(req,reply)=>{
    const actor=await user(req,reply);if(!actor)return;const {farmId}=params.parse(req.params);if(!await member(farmId,actor,manageRoles))throw new ApiError('not_found',404);const p=projectInput.parse(req.body);const id=p.id??randomUUID(),hash=sha256(JSON.stringify(p));
    const outcome=await transaction(async c=>{
      await lockCoreMembership(c,farmId,actor,manageRoles);
      const inserted=await c.query('INSERT INTO projects(id,farm_id,name,crop,irrigation,planting_date,variety,objective,area_ha,stage,enterprise_type,as_of_date,opening_count,current_count,count_basis,details,created_by,payload_hash,location_id,onboarding_mode) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13,$14,$15,$16,$17,$18,$19) ON CONFLICT(id) DO NOTHING RETURNING id,version',[id,farmId,p.name,p.crop,p.irrigation,p.plantingDate,p.variety,p.objective,p.areaHa,p.stage,p.enterpriseType,p.asOfDate,p.openingCount,p.countBasis,JSON.stringify(p.details),actor,hash,p.locationId,p.onboardingMode]);
      if(inserted.rowCount)return {created:true,body:inserted.rows[0]};
      const previous=await c.query('SELECT payload_hash,created_by,version FROM projects WHERE farm_id=$1 AND id=$2',[farmId,id]);if(!previous.rowCount)throw new ApiError('idempotency_conflict',409);checkReplay(previous.rows[0],hash,actor);return {created:false,body:{id,version:previous.rows[0].version}};
    });return reply.code(outcome.created?201:200).send(outcome.body);
  });
  app.patch('/v1/farms/:farmId/projects/:projectId',async(req,reply)=>{
    const actor=await user(req,reply);if(!actor)return;const {farmId,projectId}=projectParams.parse(req.params);if(!await member(farmId,actor,manageRoles))throw new ApiError('not_found',404);
    const p=z.object({version:z.number().int().positive(),reason:z.string().trim().min(1).max(1000),name:z.string().trim().min(1).max(100).optional(),crop:z.string().trim().min(1).max(80).optional(),irrigation:z.boolean().optional(),plantingDate:z.iso.date().nullable().optional(),variety:z.string().max(100).nullable().optional(),objective:z.string().max(200).nullable().optional(),areaHa:z.number().finite().positive().max(1e8).nullable().optional(),stage:z.string().max(100).nullable().optional(),locationId:uuid.nullable().optional(),details:z.record(z.string().max(80),z.union([z.string().max(1000),z.number().finite(),z.boolean(),z.null()])).optional(),status:z.enum(['active','closed']).optional()}).strict().parse(req.body);
    return transaction(async c=>{
      await lockCoreMembership(c,farmId,actor,manageRoles);
      const r=await c.query('SELECT * FROM projects WHERE farm_id=$1 AND id=$2 FOR NO KEY UPDATE',[farmId,projectId]);if(!r.rowCount)throw new ApiError('project_not_found',404);const old=r.rows[0];
      if(old.version!==p.version)throw new ApiError('version_conflict',409,{current:old});
      if(p.status==='closed'&&old.enterprise_type!=='crop')throw new ApiError('animal_close_event_required',409);
      const mapping:Record<string,string>={name:'name',crop:'crop',irrigation:'irrigation',plantingDate:'planting_date',variety:'variety',objective:'objective',areaHa:'area_ha',stage:'stage',status:'status',locationId:'location_id',details:'details'};
      const values:unknown[]=[farmId,projectId];const assignments:string[]=[];
      for(const [key,col]of Object.entries(mapping))if(key in p){values.push(p[key as keyof typeof p]);assignments.push(`${col}=$${values.length}`);}
      if(!assignments.length)throw new ApiError('no_changes');
      const out=await c.query(`UPDATE projects SET ${assignments.join(',')},version=version+1,updated_at=now() WHERE farm_id=$1 AND id=$2 RETURNING *`,values);
      await audit(c,farmId,actor,'project',projectId,'updated',p.reason,old,out.rows[0]);return out.rows[0];
    });
  });
  app.get('/v1/farms/:farmId/activities',async(req,reply)=>{
    const actor=await user(req,reply);if(!actor)return;const {farmId}=params.parse(req.params);if(!await member(farmId,actor))throw new ApiError('not_found',404);const canFinance=await member(farmId,actor,manageRoles);
    const q=pageQuery.parse(req.query);const r=await db.query('SELECT id,project_id,actor_id,kind,observed_at,recorded_at,note,quantity,unit,stock_item_id,task_id,amount,currency FROM activities WHERE farm_id=$1 AND ($4::boolean OR (kind<>\'cost\' AND NOT EXISTS(SELECT 1 FROM financial_entries f WHERE f.farm_id=activities.farm_id AND f.receipt_activity_id=activities.id))) AND ($2::uuid IS NULL OR (observed_at,id)<(SELECT observed_at,id FROM activities WHERE farm_id=$1 AND id=$2)) ORDER BY observed_at DESC,id DESC LIMIT $3',[farmId,q.cursor??null,q.limit+1,canFinance]);return page(r.rows,q.limit);
  });
  app.post('/v1/farms/:farmId/activities',async(req,reply)=>{
    const actor=await user(req,reply);if(!actor)return;const {farmId}=params.parse(req.params);if(!await member(farmId,actor,[...writeRoles,'adviser']))throw new ApiError('not_found',404);
    const a=activityInput.parse(req.body);
    const hash=sha256(JSON.stringify(a));const outcome=await transaction(async c=>{
      const role=await lockCoreMembership(c,farmId,actor,[...writeRoles,'adviser']);const manager=manageRoles.includes(role);
      if(role==='adviser'&&(!['observation','rain'].includes(a.kind)||a.stockItemId!==null||a.amount!==null||a.taskId!==null))throw new ApiError('adviser_observation_only',403);if(a.kind==='cost'&&!manager)throw new ApiError('financial_permission_required',403);
      const inserted=await c.query('INSERT INTO activities(id,farm_id,project_id,actor_id,kind,observed_at,note,quantity,unit,payload_hash,stock_item_id,amount,currency,task_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT(farm_id,id) DO NOTHING RETURNING id',[a.id,farmId,a.projectId,actor,a.kind,a.observedAt,a.note,a.quantity,a.unit,hash,a.stockItemId,a.amount,a.currency,a.taskId]);
      if(!inserted.rowCount){const prev=await c.query('SELECT payload_hash,actor_id FROM activities WHERE farm_id=$1 AND id=$2',[farmId,a.id]);checkReplay(prev.rows[0],hash,actor);return false;}
      const sourceProjectId=a.stockItemId?(await c.query('SELECT project_id FROM stock_items WHERE farm_id=$1 AND id=$2',[farmId,a.stockItemId])).rows[0]?.project_id:null;const locked=await c.query('SELECT * FROM projects WHERE farm_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR NO KEY UPDATE',[farmId,[...new Set([a.projectId,sourceProjectId].filter(Boolean))]]);const target=locked.rows.find(p=>p.id===a.projectId);if(!target)throw new ApiError('project_not_found',404);const pr={rows:[target]};if(target.status!=='active')throw new ApiError('project_closed',409);if(a.kind==='input_use'&&sourceProjectId&&sourceProjectId!==a.projectId){await assertReleaseAllowed(c,farmId,sourceProjectId,'transfer');await propagateRestrictions(c,farmId,sourceProjectId,a.projectId,actor);}
      if(a.kind==='harvest'&&pr.rows[0].enterprise_type!=='crop')throw new ApiError('animal_harvest_event_required',409);
      if(['harvest','input_use'].includes(a.kind)){
        if(a.kind==='harvest')await assertReleaseAllowed(c,farmId,a.projectId,'harvest');
        const item=await stockMovement(c,{farmId,itemId:a.stockItemId!,projectId:a.projectId,actorId:actor,kind:a.kind,quantity:a.kind==='input_use'?-a.quantity!:a.quantity!,unit:a.unit!,sourceType:'activity',sourceId:a.id,observedAt:a.observedAt,requireProject:a.kind==='harvest'});
        if(a.kind==='input_use'&&item.movementValue!==null)await finance(c,{farmId,projectId:a.projectId,actorId:actor,kind:'input_consumption',amount:item.movementValue,currency:item.currency,sourceType:'activity',sourceId:a.id,observedAt:a.observedAt});
      }
      if(a.kind==='cost')await finance(c,{farmId,projectId:a.projectId,actorId:actor,kind:'expense',amount:a.amount!,currency:a.currency!,sourceType:'activity',sourceId:a.id,observedAt:a.observedAt,note:a.note});
      if(a.taskId){
        const task=await c.query('SELECT * FROM tasks WHERE farm_id=$1 AND id=$2 FOR UPDATE',[farmId,a.taskId]);const t=task.rows[0];if(!t||t.project_id!==a.projectId)throw new ApiError('task_project_mismatch',409);
        if(t.version!==a.taskVersion)throw new ApiError('version_conflict',409,{current:t});if(!manager&&t.assignee_id!==actor)throw new ApiError('task_permission_required',403);
        if(t.status==='cancelled'||t.status==='completed')throw new ApiError('task_already_final',409);
        await c.query("UPDATE tasks SET status='completed',evidence=$3,version=version+1,updated_at=now() WHERE farm_id=$1 AND id=$2",[farmId,a.taskId,`activity:${a.id}`]);await audit(c,farmId,actor,'task',a.taskId,'completed','activity_recorded',t,{activityId:a.id});
      }
      return true;
    });return reply.code(outcome?201:200).send({id:a.id});
  });
  app.get('/v1/farms/:farmId/stock',async(req,reply)=>{
    const actor=await user(req,reply);if(!actor)return;const {farmId}=params.parse(req.params);if(!await member(farmId,actor))throw new ApiError('not_found',404);const financial=await member(farmId,actor,manageRoles);
    const q=pageQuery.parse(req.query);const r=await db.query(`SELECT s.id,s.project_id,s.name,s.unit,s.quantity,s.reserved_quantity,s.version,s.grade,s.location_id,s.pack_size,s.pack_unit,r.reorder_level${financial?',s.unit_cost,s.currency':''} FROM stock_items s LEFT JOIN stock_reorder_levels r ON r.farm_id=s.farm_id AND r.stock_item_id=s.id WHERE s.farm_id=$1 AND ($2::uuid IS NULL OR s.id<$2) ORDER BY s.id DESC LIMIT $3`,[farmId,q.cursor??null,q.limit+1]);return page(r.rows,q.limit);
  });
  app.post('/v1/farms/:farmId/stock',async(req,reply)=>{
    const actor=await user(req,reply);if(!actor)return;const {farmId}=params.parse(req.params);if(!await member(farmId,actor,manageRoles))throw new ApiError('not_found',404);
    const b=z.object({id:uuid,name:z.string().trim().min(1).max(100),unit:units,quantity,projectId:uuid.nullable().default(null),unitCost:quantity.nullable().default(null),currency:currency.nullable().default(null),grade:z.string().max(100).default(''),locationId:uuid.nullable().default(null),packSize:quantity.refine(v=>v>0).nullable().default(null),packUnit:units.nullable().default(null)}).strict().refine(b=>(b.unitCost===null)===(b.currency===null),'amount_currency_pair_required').parse(req.body);const hash=sha256(JSON.stringify(b));
    if((b.packSize===null)!==(b.packUnit===null))throw new ApiError('pack_pair_required');if(b.packSize!==null)convertQuantity(b.packSize,b.packUnit!,b.unit);if(!['kg','g','l','ml'].includes(b.unit)&&!Number.isInteger(b.quantity))throw new ApiError('whole_count_required');const created=await transaction(async c=>{
      await lockCoreMembership(c,farmId,actor,manageRoles);
      const ins=await c.query('INSERT INTO stock_items(id,farm_id,project_id,name,unit,quantity,unit_cost,currency,created_by,payload_hash,grade,location_id,pack_size,pack_unit) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT(id) DO NOTHING RETURNING id',[b.id,farmId,b.projectId,b.name,b.unit,b.quantity,b.unitCost,b.currency,actor,hash,b.grade,b.locationId,b.packSize,b.packUnit]);
      if(!ins.rowCount){const old=await c.query('SELECT payload_hash,created_by FROM stock_items WHERE farm_id=$1 AND id=$2',[farmId,b.id]);if(!old.rowCount)throw new ApiError('idempotency_conflict',409);checkReplay(old.rows[0],hash,actor);return false;}
      await c.query("INSERT INTO stock_movements(id,farm_id,stock_item_id,project_id,actor_id,kind,quantity,unit,source_type,source_id,observed_at) VALUES($1,$2,$3,$4,$5,'opening',$6,$7,'stock_opening',$3,now())",[randomUUID(),farmId,b.id,b.projectId,actor,b.quantity,b.unit]);return true;
    });return reply.code(created?201:200).send({id:b.id});
  });
  app.get('/v1/farms/:farmId/stock/:itemId/movements',async(req,reply)=>{
    const actor=await user(req,reply);if(!actor)return;const {farmId,itemId}=params.extend({itemId:uuid}).parse(req.params);if(!await member(farmId,actor))throw new ApiError('not_found',404);const q=pageQuery.parse(req.query);const r=await db.query('SELECT * FROM stock_movements WHERE farm_id=$1 AND stock_item_id=$2 AND ($3::uuid IS NULL OR (recorded_at,id)<(SELECT recorded_at,id FROM stock_movements WHERE farm_id=$1 AND stock_item_id=$2 AND id=$3)) ORDER BY recorded_at DESC,id DESC LIMIT $4',[farmId,itemId,q.cursor??null,q.limit+1]);return page(r.rows,q.limit);
  });
  app.post('/v1/farms/:farmId/stock/:itemId/movements',async(req,reply)=>{
    const actor=await user(req,reply);if(!actor)return;const {farmId,itemId}=params.extend({itemId:uuid}).parse(req.params);if(!await member(farmId,actor,manageRoles))throw new ApiError('not_found',404);
    const b=z.object({id:uuid,kind:z.enum(['purchase','loss','consumption','adjustment']),quantity:z.number().finite().min(-1e9).max(1e9).multipleOf(0.000001).refine(n=>n!==0),unit:units,observedAt:when,reason:z.string().trim().min(1).max(1000),amount:money.nullable().default(null),currency:currency.nullable().default(null)}).strict().refine(b=>(b.amount===null)===(b.currency===null),'amount_currency_pair_required').parse(req.body);
    if(b.kind!=='adjustment'&&b.quantity<0)throw new ApiError('positive_quantity_required');if(b.amount!==null&&b.kind!=='purchase')throw new ApiError('purchase_amount_only');const hash=sha256(JSON.stringify(b));
    const created=await transaction(async c=>{
      await lockCoreMembership(c,farmId,actor,manageRoles);
      const ins=await c.query('INSERT INTO stock_record_requests(id,farm_id,stock_item_id,created_by,payload_hash) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING RETURNING id',[b.id,farmId,itemId,actor,hash]);
      if(!ins.rowCount){const prev=await c.query('SELECT * FROM stock_record_requests WHERE farm_id=$1 AND id=$2',[farmId,b.id]);if(!prev.rowCount||prev.rows[0].stock_item_id!==itemId)throw new ApiError('idempotency_conflict',409);checkReplay(prev.rows[0],hash,actor);return false;}
      const item=await c.query('SELECT project_id FROM stock_items WHERE farm_id=$1 AND id=$2',[farmId,itemId]);if(!item.rowCount)throw new ApiError('stock_not_found',404);const projectId=item.rows[0].project_id;
      if(projectId){await c.query('SELECT id FROM projects WHERE farm_id=$1 AND id=$2 FOR NO KEY UPDATE',[farmId,projectId]);if(b.kind==='consumption')await assertReleaseAllowed(c,farmId,projectId,'sale');}
      const delta=['loss','consumption'].includes(b.kind)?-b.quantity:b.quantity;
      const valuation=await stockMovement(c,{farmId,itemId,projectId,actorId:actor,kind:b.kind,quantity:delta,unit:b.unit,sourceType:'stock_record',sourceId:b.id,observedAt:b.observedAt,note:b.reason});if(b.kind==='purchase'){const known=b.amount!==null&&(Number(valuation.quantity)===0||(valuation.unit_cost!==null&&valuation.currency===b.currency));const cost=known?(Number(valuation.quantity)*Number(valuation.unit_cost??0)+b.amount!)/(Number(valuation.quantity)+valuation.delta):null;await c.query('UPDATE stock_items SET unit_cost=$3,currency=$4 WHERE farm_id=$1 AND id=$2',[farmId,itemId,cost===null?null:Math.round(cost*1e6)/1e6,cost===null?null:b.currency]);}
      if(b.amount!==null)await finance(c,{farmId,projectId,actorId:actor,kind:'expense',amount:b.amount,currency:b.currency!,sourceType:'stock_record',sourceId:b.id,observedAt:b.observedAt,note:b.reason});if(['consumption','loss'].includes(b.kind)&&valuation.movementValue!==null)await finance(c,{farmId,projectId,actorId:actor,kind:'input_consumption',amount:valuation.movementValue,currency:valuation.currency,sourceType:'stock_record',sourceId:b.id,observedAt:b.observedAt,note:b.reason});return true;
    });return reply.code(created?201:200).send({id:b.id});
  });
  app.get('/v1/farms/:farmId/tasks',async(req,reply)=>{const actor=await user(req,reply);if(!actor)return;const {farmId}=params.parse(req.params);if(!await member(farmId,actor))throw new ApiError('not_found',404);const q=pageQuery.parse(req.query);const r=await db.query('SELECT * FROM tasks WHERE farm_id=$1 AND ($2::uuid IS NULL OR id<$2) ORDER BY id DESC LIMIT $3',[farmId,q.cursor??null,q.limit+1]);return page(r.rows,q.limit);});
  app.post('/v1/farms/:farmId/tasks',async(req,reply)=>{
    const actor=await user(req,reply);if(!actor)return;const {farmId}=params.parse(req.params);if(!await member(farmId,actor,manageRoles))throw new ApiError('not_found',404);
    const b=z.object({id:uuid,title:z.string().trim().min(1).max(200),projectId:uuid.nullable().default(null),assigneeId:uuid.nullable().default(null),dueAt:when.nullable().default(null),instructions:z.string().max(4000).default('')}).strict().parse(req.body);const hash=sha256(JSON.stringify(b));
    const created=await transaction(async c=>{
      await lockCoreMembership(c,farmId,actor,manageRoles);
      const r=await c.query('INSERT INTO tasks(id,farm_id,project_id,title,instructions,assignee_id,due_at,created_by,payload_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(id) DO NOTHING RETURNING id',[b.id,farmId,b.projectId,b.title,b.instructions,b.assigneeId,b.dueAt,actor,hash]);
      if(!r.rowCount){const p=await c.query('SELECT payload_hash,created_by FROM tasks WHERE farm_id=$1 AND id=$2',[farmId,b.id]);if(!p.rowCount)throw new ApiError('idempotency_conflict',409);checkReplay(p.rows[0],hash,actor);}return !!r.rowCount;
    });return reply.code(created?201:200).send({id:b.id,version:1});
  });
  app.patch('/v1/farms/:farmId/tasks/:taskId',async(req,reply)=>{
    const actor=await user(req,reply);if(!actor)return;const {farmId,taskId}=params.extend({taskId:uuid}).parse(req.params);if(!await member(farmId,actor,writeRoles))throw new ApiError('not_found',404);
    const b=z.object({version:z.number().int().positive(),status:z.enum(['planned','started','completed','blocked','cancelled']).optional(),evidence:z.string().max(4000).optional(),reason:z.string().max(1000).optional(),assigneeId:uuid.nullable().optional(),dueAt:when.nullable().optional(),instructions:z.string().max(4000).optional(),title:z.string().trim().min(1).max(200).optional()}).strict().parse(req.body);
    return transaction(async c=>{
      const role=await lockCoreMembership(c,farmId,actor,writeRoles);const manager=manageRoles.includes(role);
      const r=await c.query('SELECT * FROM tasks WHERE farm_id=$1 AND id=$2 FOR UPDATE',[farmId,taskId]);if(!r.rowCount)throw new ApiError('not_found',404);const old=r.rows[0];if(old.version!==b.version)throw new ApiError('version_conflict',409,{current:old});
      if(!manager&&(old.assignee_id!==actor||['assigneeId','dueAt','instructions','title'].some(k=>k in b)))throw new ApiError('task_permission_required',403);
      if(b.status==='completed'&&!b.evidence?.trim())throw new ApiError('completion_evidence_required');
      if((b.status==='blocked'||b.status==='cancelled'||b.dueAt!==undefined)&&!b.reason?.trim())throw new ApiError('change_reason_required');
      if(['completed','cancelled'].includes(old.status)&&(!manager||!b.reason?.trim()))throw new ApiError('task_final',409);
      const r2=await c.query('UPDATE tasks SET status=$3,evidence=$4,reason=$5,assignee_id=$6,due_at=$7,instructions=$8,title=$9,version=version+1,updated_at=now() WHERE farm_id=$1 AND id=$2 RETURNING *',[farmId,taskId,b.status??old.status,b.evidence??old.evidence,b.reason??old.reason,b.assigneeId===undefined?old.assignee_id:b.assigneeId,b.dueAt===undefined?old.due_at:b.dueAt,b.instructions??old.instructions,b.title??old.title]);
      await audit(c,farmId,actor,'task',taskId,'updated',b.reason??'task_progress',old,r2.rows[0]);return r2.rows[0];
    });
  });
  app.get('/v1/farms/:farmId/incidents',async(req,reply)=>{const actor=await user(req,reply);if(!actor)return;const {farmId}=params.parse(req.params);if(!await member(farmId,actor))throw new ApiError('not_found',404);const q=pageQuery.parse(req.query);const r=await db.query('SELECT * FROM incidents WHERE farm_id=$1 AND ($2::uuid IS NULL OR id<$2) ORDER BY id DESC LIMIT $3',[farmId,q.cursor??null,q.limit+1]);return page(r.rows,q.limit);});
  app.post('/v1/farms/:farmId/incidents',async(req,reply)=>{
    const actor=await user(req,reply);if(!actor)return;const {farmId}=params.parse(req.params);if(!await member(farmId,actor,[...writeRoles,'adviser']))throw new ApiError('not_found',404);
    const b=z.object({id:uuid,projectId:uuid.nullable().default(null),title:z.string().trim().min(1).max(200),description:z.string().max(4000).default(''),severity:z.enum(['low','medium','high','urgent']),assigneeId:uuid.nullable().default(null)}).strict().parse(req.body);const hash=sha256(JSON.stringify(b));
    const created=await transaction(async c=>{
      const role=await lockCoreMembership(c,farmId,actor,[...writeRoles,'adviser']);if(b.assigneeId&&!manageRoles.includes(role))throw new ApiError('assignment_permission_required',403);
      const r=await c.query('INSERT INTO incidents(id,farm_id,project_id,title,description,severity,assignee_id,created_by,payload_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(id) DO NOTHING RETURNING id',[b.id,farmId,b.projectId,b.title,b.description,b.severity,b.assigneeId,actor,hash]);
      if(!r.rowCount){const p=await c.query('SELECT payload_hash,created_by FROM incidents WHERE farm_id=$1 AND id=$2',[farmId,b.id]);if(!p.rowCount)throw new ApiError('idempotency_conflict',409);checkReplay(p.rows[0],hash,actor);}return !!r.rowCount;
    });return reply.code(created?201:200).send({id:b.id,version:1});
  });
  app.patch('/v1/farms/:farmId/incidents/:incidentId',async(req,reply)=>{
    const actor=await user(req,reply);if(!actor)return;const {farmId,incidentId}=params.extend({incidentId:uuid}).parse(req.params);if(!await member(farmId,actor,[...writeRoles,'adviser']))throw new ApiError('not_found',404);
    const b=z.object({version:z.number().int().positive(),status:z.enum(['open','acknowledged','resolved']),note:z.string().max(4000).default(''),assigneeId:uuid.nullable().optional()}).strict().parse(req.body);
    return transaction(async c=>{
      const role=await lockCoreMembership(c,farmId,actor,[...writeRoles,'adviser']);const manager=manageRoles.includes(role);
      const r=await c.query('SELECT * FROM incidents WHERE farm_id=$1 AND id=$2 FOR UPDATE',[farmId,incidentId]);if(!r.rowCount)throw new ApiError('not_found',404);const old=r.rows[0];if(old.version!==b.version)throw new ApiError('version_conflict',409,{current:old});
      if(!manager&&(old.assignee_id!==actor&&old.created_by!==actor||b.assigneeId!==undefined))throw new ApiError('incident_permission_required',403);if(b.status==='resolved'&&!b.note.trim())throw new ApiError('resolution_note_required');
      const next=await c.query('UPDATE incidents SET status=$3,note=$4,assignee_id=$5,version=version+1,updated_at=now() WHERE farm_id=$1 AND id=$2 RETURNING *',[farmId,incidentId,b.status,b.note,b.assigneeId===undefined?old.assignee_id:b.assigneeId]);await audit(c,farmId,actor,'incident',incidentId,b.status,b.note||'incident_progress',old,next.rows[0]);return next.rows[0];
    });
  });
  app.get('/v1/farms/:farmId/reports',async(req,reply)=>{
    const actor=await user(req,reply);if(!actor)return;const {farmId}=params.parse(req.params);if(!await member(farmId,actor,manageRoles))throw new ApiError('not_found',404);
    const {reportSummary,reportQuery}=await import('./product/finance.js');const q=reportQuery.parse(req.query);return transaction(async c=>{await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');const summary=await reportSummary(c,farmId,q);const allocations=await c.query('SELECT source_project_id,destination_project_id,currency,sum(amount)::text AS amount FROM project_cost_transfers WHERE farm_id=$1 AND ($2::uuid IS NULL OR source_project_id=$2 OR destination_project_id=$2) GROUP BY source_project_id,destination_project_id,currency',[farmId,q.projectId??null]);return {...summary,costTransfers:allocations.rows,unpricedInputMovements:summary.missing.unpricedInputs,paymentProvider:'manual'};});
  });
  app.get('/v1/farms/:farmId/projects/:projectId/ledger',async(req,reply)=>{
    const actor=await user(req,reply);if(!actor)return;const {farmId,projectId}=projectParams.parse(req.params);if(!await member(farmId,actor,manageRoles))throw new ApiError('not_found',404);const q=pageQuery.parse(req.query);const r=await db.query(`SELECT f.id,f.kind,f.amount,f.currency,f.source_type,f.source_id,f.observed_at,f.note,f.category,CASE WHEN f.kind='revenue' THEN CASE f.source_type WHEN 'animal_event' THEN COALESCE((SELECT sum(amount) FROM manual_payment_records WHERE revenue_id=f.id),0) WHEN 'market_order' THEN COALESCE((SELECT sum(amount) FROM commerce_payments WHERE order_id=f.source_id),0) WHEN 'service_booking' THEN COALESCE((SELECT sum(CASE WHEN kind='refund' THEN -amount ELSE amount END) FROM service_payment_records WHERE booking_id=f.source_id AND status='recorded'),0) ELSE 0 END ELSE NULL END AS paid FROM financial_entries f WHERE farm_id=$1 AND project_id=$2 AND ($3::uuid IS NULL OR (observed_at,id)<(SELECT observed_at,id FROM financial_entries WHERE farm_id=$1 AND project_id=$2 AND id=$3)) ORDER BY observed_at DESC,id DESC LIMIT $4`,[farmId,projectId,q.cursor??null,q.limit+1]);const managed=(await db.query(`SELECT i.id,i.source_entry_id,i.financial_entry_id,i.status,i.kind,i.minor_unit,i.total_minor::text,COALESCE((SELECT sum(p.amount_minor) FROM accounting_payments p WHERE p.farm_id=i.farm_id AND p.invoice_id=i.id),0)::text AS paid,COALESCE((SELECT sum(c.total_minor) FROM accounting_invoices c WHERE c.farm_id=i.farm_id AND c.corrects_invoice_id=i.id AND c.status IN('posted','issued')),0)::text AS credited FROM accounting_invoices i WHERE i.farm_id=$1 AND i.finalized_at IS NOT NULL AND (i.source_entry_id=ANY($2::uuid[]) OR i.financial_entry_id=ANY($2::uuid[]))`,[farmId,r.rows.map(f=>f.id)])).rows;
    return page(r.rows.map(f=>{const i=managed.find(i=>i.source_entry_id===f.id||i.financial_entry_id===f.id);if(i){const balance=i.status==='void'||!['sale','purchase'].includes(i.kind)?0n:BigInt(i.total_minor)-BigInt(i.paid)-BigInt(i.credited);return {...f,paid:decimalFromMinor(i.paid,i.minor_unit),credited:decimalFromMinor(i.credited,i.minor_unit),outstanding:f.kind==='revenue'?Number(decimalFromMinor(balance,i.minor_unit)):null,accountingInvoiceId:i.id,accountingManaged:true};}const outstanding=f.kind==='revenue'?decimalScaled(f.amount,3,true)-decimalScaled(String(f.paid??'0'),3,true):0n;return {...f,outstanding:f.kind==='revenue'?Number(decimalFromMinor(outstanding>0n?outstanding:0n,3)):null,accountingInvoiceId:null,accountingManaged:false};}),q.limit);
  });
  app.post('/v1/farms/:farmId/projects/:projectId/payments',async(req,reply)=>{
    const actor=await user(req,reply);if(!actor)return;const {farmId,projectId}=projectParams.parse(req.params);if(!await member(farmId,actor,manageRoles))throw new ApiError('not_found',404);
    const b=z.object({id:uuid,revenueId:uuid,amount:money.refine(v=>v>0),currency,observedAt:when,note:z.string().max(1000).default('')}).strict().parse(req.body);const hash=sha256(JSON.stringify(b));
    const created=await transaction(async c=>{
      await lockCoreMembership(c,farmId,actor,manageRoles);
      const replay=await c.query('SELECT * FROM manual_payment_records WHERE id=$1',[b.id]);if(replay.rowCount){if(replay.rows[0].farm_id!==farmId||replay.rows[0].revenue_id!==b.revenueId)throw new ApiError('idempotency_conflict',409);checkReplay(replay.rows[0],hash,actor);return false;}
      await guardAccountingEntry(c,farmId,b.revenueId);
      const r=await c.query("SELECT * FROM financial_entries WHERE farm_id=$1 AND project_id=$2 AND id=$3 AND kind='revenue' AND source_type='animal_event' FOR UPDATE",[farmId,projectId,b.revenueId]);if(!r.rowCount)throw new ApiError('animal_revenue_not_found',404);const revenue=r.rows[0];
      const prior=await c.query('SELECT * FROM manual_payment_records WHERE id=$1',[b.id]);if(prior.rowCount){if(prior.rows[0].farm_id!==farmId||prior.rows[0].revenue_id!==b.revenueId)throw new ApiError('idempotency_conflict',409);checkReplay(prior.rows[0],hash,actor);return false;}
      if(revenue.currency!==b.currency)throw new ApiError('currency_mismatch',409);const paid=await c.query('SELECT coalesce(sum(amount),0) AS amount FROM manual_payment_records WHERE revenue_id=$1',[b.revenueId]);if(Math.round((Number(paid.rows[0].amount)+b.amount)*100)>Math.round(Number(revenue.amount)*100))throw new ApiError('payment_exceeds_balance',409);
      await c.query('INSERT INTO manual_payment_records(id,farm_id,revenue_id,created_by,amount,currency,payload_hash) VALUES($1,$2,$3,$4,$5,$6,$7)',[b.id,farmId,b.revenueId,actor,b.amount,b.currency,hash]);await finance(c,{farmId,projectId,actorId:actor,kind:'payment',amount:b.amount,currency:b.currency,sourceType:'manual_animal_payment',sourceId:b.id,observedAt:b.observedAt,note:b.note});return true;
    });return reply.code(created?201:200).send({id:b.id,provenance:'manual',providerVerified:false});
  });
  app.get('/v1/farms/:farmId/reports.csv',async(req,reply)=>{
    const actor=await user(req,reply);if(!actor)return;const {farmId}=params.parse(req.params);if(!await member(farmId,actor,manageRoles))throw new ApiError('not_found',404);const lang=z.object({language:z.enum(['sn','nd']).default('sn')}).parse(req.query).language;
    const r=await db.query('SELECT kind,amount,currency,observed_at,source_type FROM financial_entries WHERE farm_id=$1 ORDER BY observed_at,id',[farmId]);const escape=(v:unknown)=>{let s=String(v??'');if(/^[=+\-@\t\r]/.test(s))s="'"+s;return '"'+s.replaceAll('"','""')+'"';};
    const headers=lang==='sn'?['Rudzi','Mari','Rudzi rwemari','Nguva yakaonekwa','Kwakabva']:['Uhlobo','Inani lemali','Uhlobo lwemali','Isikhathi sokubona','Umthombo'];
    const text=[headers.map(escape).join(','),...r.rows.map(a=>[a.kind,a.amount,a.currency,new Date(a.observed_at).toISOString(),a.source_type].map(escape).join(','))].join('\r\n');reply.header('Content-Type','text/csv; charset=utf-8').header('Content-Disposition','attachment; filename="smart-farmer-records.csv"').header('Cache-Control','no-store');return '\uFEFF'+text;
  });
  app.get('/v1/farms/:farmId/projects/:projectId/companion',async(req,reply)=>{
    const actor=await user(req,reply);if(!actor)return;const {farmId,projectId}=projectParams.parse(req.params);if(!await member(farmId,actor))throw new ApiError('not_found',404);const p=await db.query('SELECT * FROM projects WHERE farm_id=$1 AND id=$2',[farmId,projectId]);if(!p.rowCount)throw new ApiError('project_not_found',404);
    const {language}=z.object({language:z.enum(['en','sn','nd']).optional()}).parse(req.query);
    const {companionSnapshot}=await import('./product/companion.js');return companionSnapshot(ctx,farmId,actor,projectId,language);
  });
}
