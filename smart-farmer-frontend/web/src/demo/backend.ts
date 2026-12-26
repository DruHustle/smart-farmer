import {accountRequired, ApiError, type DemoAnswer} from '../lib/api.ts';
import type {Lang} from '../types';
import {accountingInvoices, accountingReports, accountingSettings, accountingSummary} from './accounts.ts';
import {createSample, farmId, ids, managerId, sampleForecast, soilMoisture, timezone, type Money, type Row, type Sample} from './sample.ts';
import {inLanguage, keepText, tx, type SampleText} from './text.ts';

type Body = Record<string, unknown>;
type Request = {ids: string[]; query: URLSearchParams; body: Body; id: string};
type Route = [method: string, path: RegExp, answer: (request: Request) => unknown];
const farm = `/v1/farms/${farmId}`;
/** Farm paths, where `:id` stands for one path segment. */
const at = (path: string) => new RegExp(`^${farm}${path.replaceAll(':id', '([^/]+)')}$`);
const open = (path: string) => new RegExp(`^/v1${path.replaceAll(':id', '([^/]+)')}$`);
const list = (items: unknown[]) => ({items, nextCursor: null});
const refuse = (code: string, status = 409) => new ApiError(code, status);
const number = (value: unknown) => Number(value ?? 0);
const newest = (rows: Row[], key = 'observed_at') => [...rows].sort((a, b) => String(b[key]).localeCompare(String(a[key])));
const sum = (rows: Money[]) => Math.round(rows.reduce((total, row) => total + row.amount, 0) * 100) / 100;

/**
 * Answers the API paths of the open pages from the sample farm in memory. A write that is not listed here is
 * refused with one sentence saying that it needs an account; nothing ever pretends to have been sent.
 */
export function createBackend(initial: Lang, clock: () => Date = () => new Date()): {answer: DemoAnswer; setLanguage: (language: Lang) => void} {
  let language = initial;
  const data: Sample = createSample(clock());
  const stamp = () => clock().toISOString();
  const find = (rows: Row[], id: string): Row => {const row = rows.find(item => item.id === id); if (!row) throw refuse('not_found', 404); return row;};
  const project = (id: string) => find(data.projects, id);
  /** Fields the form sent; a text that was not touched keeps its translations, and an unsent field stays as it was. */
  const change = (row: Row, body: Body, fields: Record<string, string>) => {
    if (body.version !== undefined && body.version !== row.version) throw refuse('version_conflict');
    for (const [column, field] of Object.entries(fields)) if (body[field] !== undefined) row[column] = keepText(row[column], body[field], language);
    row.version = number(row.version) + 1;
    return row;
  };
  const add = (rows: Row[], row: Row): Row => {
    const existing = rows.find(item => item.id === row.id);
    if (existing) return existing;
    rows.unshift(row);
    return row;
  };
  // Whatever can refuse a record is checked before its first change, so the corrected one starts from a clean farm.
  /** The sample farm keeps its books in one currency, as its reports show. */
  const checkCurrency = (currency: unknown) => {if (currency !== 'USD') throw refuse('demo_one_currency', 422);};
  const hasAmount = (body: Body) => body.amount !== undefined && body.amount !== null;
  /** What a movement leaves in the store; refused when there is not enough. */
  const stockAfter = (itemId: string, quantity: number) => {
    const left = Math.round((number(find(data.stock, itemId).quantity) + quantity) * 1e6) / 1e6;
    if (left < 0) throw refuse('insufficient_stock');
    return left;
  };
  const spend = (id: string, projectId: unknown, category: string, amount: unknown, currency: unknown, when: unknown, note: unknown, kind: Money['kind'] = 'cost') => {
    checkCurrency(currency);
    data.ledger.push({id, kind, projectId: typeof projectId === 'string' && projectId ? projectId : null, category, amount: number(amount), at: String(when), note: String(note ?? '')});
  };
  const move = (itemId: string, kind: string, quantity: number, when: unknown, note: unknown) => {
    const left = stockAfter(itemId, quantity), item = find(data.stock, itemId);
    item.quantity = left; item.version = number(item.version) + 1;
    data.movements.unshift({id: crypto.randomUUID(), item: itemId, kind, quantity, unit: item.unit, observed_at: String(when), note: (note ?? '') as string | SampleText});
    return item;
  };
  /** A movement and its price are booked together or not at all. */
  const movePriced = (itemId: string, quantity: number, body: Body) => {
    stockAfter(itemId, quantity);
    if (hasAmount(body)) spend(crypto.randomUUID(), find(data.stock, itemId).project_id, 'other', body.amount, body.currency, body.observedAt, body.reason);
    return move(itemId, String(body.kind), quantity, body.observedAt, body.reason);
  };

  /** The task a record finishes, still as the form knew it. */
  function linkedTask(body: Body) {
    if (!body.taskId) return null;
    const task = find(data.tasks, String(body.taskId));
    if (body.taskVersion !== task.version) throw refuse('version_conflict');
    return task;
  }
  function recordActivity(body: Body, id: string) {
    if (data.activities.some(item => item.id === id)) return {id};
    project(String(body.projectId));
    const task = linkedTask(body), used = body.kind === 'harvest' ? number(body.quantity) : -number(body.quantity);
    if (body.stockItemId) stockAfter(String(body.stockItemId), used);
    if (body.kind === 'cost') checkCurrency(body.currency);
    if (task) Object.assign(task, {status: 'completed', evidence: body.note || '—', version: number(task.version) + 1});
    if (body.stockItemId) move(String(body.stockItemId), String(body.kind), used, body.observedAt, body.note);
    if (body.kind === 'cost') spend(crypto.randomUUID(), body.projectId, 'other', body.amount, body.currency, body.observedAt, body.note);
    return add(data.activities, {id, project_id: body.projectId, kind: body.kind, observed_at: body.observedAt, recorded_at: stamp(), note: body.note ?? '', quantity: body.quantity ?? null, unit: body.unit ?? null, amount: body.amount ?? null, currency: body.currency ?? null});
  }
  /** Counts and stock follow the same rules as the real records: nothing goes below zero. */
  function recordEvent(projectId: string, body: Body, id: string) {
    if (data.events.some(item => item.id === id)) return {id};
    const herd = project(projectId), type = String(body.type), count = number(body.count), quantity = number(body.quantity);
    if (!body.historicalOnly) {
      if (['spawning', 'fish_hatch', 'hatch', 'kindling', 'mating', 'incubation', 'close', 'fostering', 'weaning', 'egg_disposition'].includes(type)) throw accountRequired();
      const before = number(herd.current_count);
      const target = body.destinationProjectId ? project(String(body.destinationProjectId)) : null;
      const after = type === 'adjustment' ? count : ['acquisition', 'stocking'].includes(type) ? before + count : ['mortality', 'sale', 'harvest', 'transfer'].includes(type) ? before - count : before;
      if (after < 0) throw refuse('insufficient_animals');
      const effect = {feed: -quantity, harvest: quantity, egg_collection: count, egg_consumption: -count, egg_loss: -count, egg_sale: -count}[type];
      if (effect && body.stockItemId) stockAfter(String(body.stockItemId), effect);
      if (hasAmount(body)) checkCurrency(body.currency);
      if (effect && body.stockItemId) move(String(body.stockItemId), type, effect, body.observedAt, body.note);
      if (hasAmount(body)) spend(crypto.randomUUID(), projectId, 'other', body.amount, body.currency, body.observedAt, body.note, ['sale', 'egg_sale'].includes(type) ? 'revenue' : 'cost');
      herd.current_count = after;
      if (target && type === 'transfer') {target.current_count = number(target.current_count) + count; target.version = number(target.version) + 1;}
    }
    herd.version = number(herd.version) + 1;
    return add(data.events, {id, project_id: projectId, type, observed_at: body.observedAt, recorded_at: stamp(), count: body.count ?? null, destination_project_id: body.destinationProjectId ?? null, stock_item_id: body.stockItemId ?? null, quantity: body.quantity ?? null, unit: body.unit ?? null, note: body.note ?? '', metadata: body.metadata ?? {}, historical_only: Boolean(body.historicalOnly)});
  }
  const counted = (events: Row[], types: string[]) => events.filter(event => types.includes(String(event.type))).reduce((total, event) => total + number(event.count), 0);
  /** Animals lost before the sample's list of events begins. Later losses are the recorded deaths; a sale also lowers the count. */
  const earlierLosses = new Map(data.projects.map(row => [row.id, number(row.opening_count) - number(row.current_count) - counted(data.events.filter(event => event.project_id === row.id), ['mortality'])]));

  const entries = (query: URLSearchParams) => data.ledger.filter(row => (!query.get('projectId') || row.projectId === query.get('projectId')) && (!query.get('from') || row.at >= query.get('from')!) && (!query.get('to') || row.at < query.get('to')!));
  function report(query: URLSearchParams) {
    const rows = entries(query), costs = sum(rows.filter(row => row.kind === 'cost')), sales = sum(rows.filter(row => row.kind === 'revenue')), received = sum(rows.filter(row => row.kind === 'payment'));
    const planned = data.budgets.filter(budget => !query.get('projectId') || budget.project === query.get('projectId')).flatMap(budget => budget.lines as Row[]).reduce((total, line) => total + number(line.amount), 0);
    const unpaid = rows.some(row => row.invoiceId === data.invoices.feed) ? 210 : 0;
    return {
      totals: [{kind: 'cost', currency: 'USD', amount: costs}, {kind: 'revenue', currency: 'USD', amount: sales}, {kind: 'payment', currency: 'USD', amount: received}].filter(row => row.amount),
      byCurrency: rows.length ? [{currency: 'USD', recordedCosts: costs, recordedSales: sales, cashReceived: received, cashPaid: costs - unpaid, unearnedServiceDeposits: 0, outstandingRecordedSales: Math.max(0, sales - received), recordedMargin: sales - costs}] : [],
      budgetByCurrency: planned ? [{currency: 'USD', budget: planned, recordedCosts: costs, variance: planned - costs}] : [],
      series: [...rows].sort((a, b) => a.at.localeCompare(b.at)).map(row => ({date: row.at, kind: row.kind, amount: row.amount, currency: 'USD'})),
      stock: data.stock.filter(item => !query.get('projectId') || item.project_id === query.get('projectId')).map(item => ({name: item.name, quantity: item.quantity, reserved_quantity: 0, unit: item.unit, recorded_value: item.unit_cost === null ? null : Math.round(number(item.unit_cost) * number(item.quantity) * 100) / 100, currency: item.currency})),
      missing: {unpricedInputs: 0, unvaluedStock: data.stock.filter(item => item.unit_cost === null).length}, projectReceivables: {},
    };
  }
  const expense = (row: Money) => ({id: row.id, project_id: row.projectId, category: row.category, note: row.note, amount: row.amount, currency: 'USD', observed_at: row.at, source_type: 'documented_expense', reversed: false, accountingManaged: Boolean(row.invoiceId), accountingInvoiceId: row.invoiceId ?? null});
  function performance(id: string) {
    const recorded = data.events.filter(event => !event.historical_only);
    const row = project(id), events = recorded.filter(event => event.project_id === id), crop = row.enterprise_type === 'crop';
    // As on the real farm: only recorded deaths are losses, animals that joined count towards the rate, and a recount leaves the rate unknown.
    const lost = (earlierLosses.get(id) ?? 0) + counted(events, ['mortality']);
    const kept = row.opening_count === null ? 0 : number(row.opening_count) + counted(events, ['acquisition', 'stocking']) + counted(recorded.filter(event => event.destination_project_id === id), ['transfer']);
    const rateKnown = kept > 0 && row.count_basis === 'verified' && !events.some(event => event.type === 'adjustment');
    const sample = newest(events.filter(event => event.type === 'growth_sample'))[0], weighed = (sample?.metadata ?? {}) as Body;
    const weight = sample ? number(sample.quantity) / (sample.unit === 'g' ? 1000 : 1) / (weighed.measurementBasis === 'total_sample_weight' ? number(weighed.sampleSize) : 1) : undefined;
    const harvest = data.activities.filter(item => item.project_id === id && item.kind === 'harvest');
    const states = [...new Set(data.tasks.filter(task => task.project_id === id).map(task => String(task.status)))];
    return {
      currentCount: crop ? undefined : row.current_count, openingCount: crop ? undefined : row.opening_count, countBasis: crop ? undefined : row.count_basis, reservedCount: crop ? undefined : 0,
      recordedMortality: crop ? undefined : lost, mortalityRate: crop ? undefined : rateKnown ? lost / kept : null, harvestKg: harvest.length ? harvest.reduce((total, item) => total + number(item.quantity), 0) : undefined,
      estimatedBiomassKg: weight ? Math.round(weight * number(row.current_count)) : undefined, output: harvest.map(item => ({kind: 'harvest', quantity: item.quantity, unit: item.unit})),
      latestWeightSample: sample ? {sampleSize: weighed.sampleSize, averageKg: weight, observedAt: sample.observed_at} : {}, tasks: states.map(status => ({status, count: data.tasks.filter(task => task.project_id === id && task.status === status).length})), restrictions: [], breeding: [], missing: crop || sample ? undefined : ['weight_sample'],
    };
  }
  function companion(id: string) {
    const row = project(id), incident = data.incidents.find(item => item.project_id === id && item.status !== 'resolved'), task = data.tasks.find(item => item.project_id === id && item.status !== 'completed' && item.status !== 'cancelled');
    const low = data.stock.find(item => item.project_id === id && item.reorder_level !== null && number(item.quantity) <= number(item.reorder_level));
    const actions: Row[] = [];
    if (incident) actions.push({id: `${id}-incident`, title: incident.title, reason: tx('This problem is still open.', 'Dambudziko iri richakavhurika.', 'Loluhlupho lulokhu luvulekile.')});
    if (low) actions.push({id: `${id}-stock`, title: low.name, reason: tx('Stock is at or below your alert level.', 'Zviripo zvasvika pakuyambira.', 'Okukhona sekufike esixwayisweni.')});
    if (task) actions.push({id: `${id}-task`, title: task.title, reason: tx('This is the next planned task.', 'Iri ndiro basa rinotevera.', 'Lo ngumsebenzi olandelayo.')});
    return {mode: 'record_based', nextActions: actions, followUpQuestions: [], templates: row.enterprise_type === 'crop' ? data.templates : [], guidance: [], missingFields: row.enterprise_type === 'crop' && !row.variety ? ['variety'] : [],
      nextTasks: task ? [{title: task.title, due_at: task.due_at, status: task.status}] : [], openIncidents: incident ? [incident] : [], recentRecords: [], relatedCycles: [], comparisons: [], readiness: {}, assessment: {}, finance: {}};
  }
  function monitoring() {
    const reading = (key: string, assetId: string, name: SampleText, metric: SampleText, unit: string, values: number[]) => {
      const history = values.map((value, index) => ({value, observedAt: new Date(clock().getTime() - (2 + index * 60) * 60_000).toISOString()}));
      return {key, source: 'asset', assetId, gatewayId: null, sourceId: null, edgeAssetId: null, name, metric, value: values[0], unit, quality: 'good', simulated: true, commissioned: false, observedAt: history[0].observedAt, receivedAt: history[0].observedAt, stale: false, staleAfterSeconds: 7200, history};
    };
    const river = project(ids.river), garden = project(ids.garden), pond = project(ids.fish);
    return {sensors: [reading('soil-river', String(river.id), river.name as SampleText, soilMoisture, '%', [24, 24, 25, 26, 27]), reading('soil-garden', String(garden.id), garden.name as SampleText, soilMoisture, '%', [31, 31, 32, 33]), reading('water-pond', String(pond.id), pond.name as SampleText, tx('Water temperature', 'Kupisa kwemvura', 'Izinga lokutshisa kwamanzi'), '°C', [25.4, 25.2, 24.8, 24.1])], gateways: [], commandCapability: false};
  }
  function trialResult(id: string) {
    const trial = find(data.trials, id), observations = newest(data.trialReadings.filter(row => row.trial === id));
    const arm = (name: string) => {const values = observations.filter(row => row.arm === name).map(row => number(row.value)); return {count: values.length, mean: values.length ? values.reduce((total, value) => total + value, 0) / values.length : null};};
    const control = arm('control'), treatment = arm('treatment'), difference = control.mean === null || treatment.mean === null ? null : treatment.mean - control.mean;
    return {trial, observations, nextCursor: null, summary: {control, treatment, difference, percentChange: difference === null || !control.mean ? null : difference / control.mean * 100, caution: tx('A few plants on one farm. It shows what happened here and proves nothing for other fields.', 'Zvirimwa zvishoma papurazi rimwe. Zvinoratidza zvaitika pano chete, hazvina kuratidza zvemimwe minda.', 'Izilimo ezilutshwana epulazini elilodwa. Kutshengisa okwenzakale lapha kuphela, hatshi kwamanye amasimu.'), shareText: ''}};
  }
  function search(rows: Row[], query: URLSearchParams, keys: string[]) {
    const wanted = (query.get('q') ?? query.get('search') ?? '').trim().toLowerCase();
    return rows.filter(row => !wanted || keys.some(key => String(inLanguage(row[key], language) ?? '').toLowerCase().includes(wanted)));
  }
  const withoutReplies = ({replies: _replies, ...entry}: Row) => entry;
  const listed = (id: string) => find(data.listings, id);

  const routes: Route[] = [
    ['GET', open('/farms'), () => list([{id: farmId, name: tx('Riverbend Farm (sample)', 'Purazi reRiverbend (muenzaniso)', 'Ipulazi leRiverbend (isibonelo)'), timezone, role: 'manager'}])],
    // Fields, herds and their records
    ['GET', at('/projects'), () => list(data.projects)],
    ['POST', at('/projects'), ({body, id}) => add(data.projects, {id, name: body.name, crop: body.crop ?? null, irrigation: Boolean(body.irrigation), planting_date: body.plantingDate ?? null, variety: body.variety ?? null, objective: body.objective ?? null, area_ha: body.areaHa ?? null, stage: body.stage ?? null, enterprise_type: body.enterpriseType, status: 'active', version: 1, as_of_date: body.asOfDate ?? null, opening_count: body.openingCount ?? null, current_count: body.openingCount ?? null, count_basis: body.countBasis ?? 'unknown', location_id: null})],
    ['PATCH', at('/projects/:id'), ({ids, body}) => change(project(ids[0]), body, {name: 'name', stage: 'stage', crop: 'crop', irrigation: 'irrigation', planting_date: 'plantingDate', variety: 'variety', area_ha: 'areaHa', objective: 'objective', status: 'status'})],
    ['GET', at('/projects/:id/events'), ({ids}) => list(newest(data.events.filter(row => row.project_id === ids[0])))],
    ['POST', at('/projects/:id/events'), ({ids, body, id}) => recordEvent(ids[0], body, id)],
    ['GET', at('/projects/:id/performance'), ({ids}) => performance(ids[0])],
    ['GET', at('/projects/:id/companion'), ({ids}) => companion(ids[0])],
    ['GET', at('/projects/:id/ledger'), ({ids}) => list(data.ledger.filter(row => row.projectId === ids[0]).sort((a, b) => b.at.localeCompare(a.at)).map(row => ({id: row.id, kind: row.kind, amount: row.amount, currency: 'USD', observed_at: row.at, note: row.note, source_type: 'documented_expense', paid: null, outstanding: null})))],
    ['GET', at('/projects/:id/budgets'), ({ids}) => list(data.budgets.filter(row => row.project === ids[0]))],
    ['POST', at('/projects/:id/budgets'), ({ids, body, id}) => add(data.budgets, {id, project: ids[0], version_name: body.versionName, reason: body.reason, lines: body.lines})],
    ['GET', at('/projects/:id/records'), ({ids}) => list(data.records.filter(row => row.project === ids[0]))],
    ['POST', at('/projects/:id/records'), ({ids, body, id}) => add(data.records, {id, project: ids[0], type: body.type, note: body.note ?? '', observed_at: body.observedAt, recorded_at: stamp(), details: body.details ?? {}})],
    ['GET', at('/projects/:id/(animals|restrictions|cohort-births|plans|comparisons|opening-balances|payments)'), () => list([])],
    ['GET', at('/activities'), ({query}) => list(newest(data.activities.filter(row => !query.get('projectId') || row.project_id === query.get('projectId'))))],
    ['POST', at('/activities'), ({body, id}) => recordActivity(body, id)],
    ['GET', at('/(bookings|media|references|expenses/[^/]+/allocations|expenses/[^/]+/allocations/history|record-review)'), () => list([])],
    ['GET', at('/members'), () => list(data.members)],
    // Work and problems
    ['GET', at('/tasks'), () => list(data.tasks)],
    ['POST', at('/tasks'), ({body, id}) => add(data.tasks, {id, title: body.title, project_id: body.projectId ?? null, assignee_id: body.assigneeId ?? null, due_at: body.dueAt ?? null, instructions: body.instructions ?? '', status: 'planned', version: 1, evidence: null})],
    ['PATCH', at('/tasks/:id'), ({ids, body}) => change(find(data.tasks, ids[0]), body, {status: 'status', evidence: 'evidence', title: 'title', instructions: 'instructions', assignee_id: 'assigneeId', due_at: 'dueAt'})],
    ['GET', at('/incidents'), () => list(data.incidents)],
    ['POST', at('/incidents'), ({body, id}) => {
      data.incidentHistory.unshift({id: crypto.randomUUID(), incident: id, action: 'open', reason: body.description ?? '', created_at: stamp()});
      return add(data.incidents, {id, created_by: managerId, project_id: body.projectId ?? null, title: body.title, description: body.description ?? '', severity: body.severity, status: 'open', version: 1, created_at: stamp(), assignee_id: body.assigneeId ?? null});
    }],
    ['PATCH', at('/incidents/:id'), ({ids, body}) => {
      const incident = change(find(data.incidents, ids[0]), body, {status: 'status', assignee_id: 'assigneeId'});
      data.incidentHistory.unshift({id: crypto.randomUUID(), incident: ids[0], action: incident.status, reason: body.note ?? '', created_at: stamp()});
      return incident;
    }],
    ['GET', at('/incidents/:id/history'), ({ids}) => list(newest(data.incidentHistory.filter(row => row.incident === ids[0]), 'created_at'))],
    // Stock
    ['GET', at('/stock'), () => list(data.stock)],
    ['POST', at('/stock'), ({body, id}) => add(data.stock, {id, version: 1, name: body.name, unit: body.unit, quantity: body.quantity, reserved_quantity: 0, reorder_level: null, project_id: body.projectId ?? null, unit_cost: body.unitCost ?? null, currency: body.currency ?? null, grade: body.grade || null, location_id: body.locationId ?? null, pack_size: body.packSize ?? null, pack_unit: body.packUnit ?? null})],
    ['PATCH', at('/stock/:id'), ({ids, body}) => change(find(data.stock, ids[0]), body, {name: 'name', grade: 'grade', location_id: 'locationId', pack_size: 'packSize', pack_unit: 'packUnit'})],
    ['PUT', at('/stock/:id/reorder-level'), ({ids, body}) => Object.assign(find(data.stock, ids[0]), {reorder_level: body.reorderLevel ?? null})],
    ['GET', at('/stock/:id/movements'), ({ids}) => list(newest(data.movements.filter(row => row.item === ids[0])))],
    ['POST', at('/stock/:id/movements'), ({ids, body}) => {
      const quantity = number(body.quantity);
      return movePriced(ids[0], ['loss', 'consumption'].includes(String(body.kind)) ? -quantity : quantity, body);
    }],
    ['POST', at('/stock/:id/packs'), ({ids, body}) => {
      const quantity = number(body.packCount) * number(find(data.stock, ids[0]).pack_size);
      return movePriced(ids[0], body.kind === 'purchase' ? quantity : -quantity, body);
    }],
    ['GET', at('/stock/:id/transfers'), ({ids}) => list(data.transfers.filter(row => row.source_item_id === ids[0] || row.destination_item_id === ids[0]))],
    ['POST', at('/stock/:id/transfers'), ({ids, body, id}) => {
      const from = find(data.stock, ids[0]), to = find(data.stock, String(body.destinationStockItemId));
      if (from.unit !== to.unit) throw refuse('incompatible_unit', 422);
      move(ids[0], 'transfer', -number(body.quantity), body.observedAt, body.reason); move(to.id, 'transfer', number(body.quantity), body.observedAt, body.reason);
      return add(data.transfers, {id, source_item_id: from.id, destination_item_id: to.id, source_quantity: body.quantity, source_unit: from.unit, observed_at: body.observedAt, reason: body.reason});
    }],
    ['GET', at('/stock/:id/valuations'), ({ids}) => list(data.valuations.filter(row => row.item === ids[0]))],
    ['POST', at('/stock/:id/valuations'), ({ids, body, id}) => {
      const item = find(data.stock, ids[0]);
      if (body.version !== item.version) throw refuse('version_conflict');
      Object.assign(item, {unit_cost: body.unitCost ?? null, currency: body.currency ?? null, version: number(item.version) + 1});
      return add(data.valuations, {id, item: item.id, unit_cost: body.unitCost ?? null, currency: body.currency ?? null, source: body.source, reason: body.reason, created_at: stamp()});
    }],
    // Places, machines and weather
    ['GET', at('/locations'), () => list(data.locations)],
    ['POST', at('/locations'), ({body, id}) => add(data.locations, {id, name: body.name, kind: body.kind, area_ha: body.areaHa ?? null, parent_id: body.parentId ?? null, latitude: body.latitude ?? null, longitude: body.longitude ?? null, description: body.note ?? '', version: 1})],
    ['PATCH', at('/locations/:id'), ({ids, body}) => change(find(data.locations, ids[0]), body, {name: 'name', kind: 'kind', area_ha: 'areaHa', parent_id: 'parentId', latitude: 'latitude', longitude: 'longitude', description: 'note'})],
    ['GET', at('/assets'), () => list(data.assets)],
    ['GET', at('/assets/:id/maintenance'), ({ids}) => list(data.maintenance.filter(row => row.asset === ids[0]))],
    ['POST', at('/assets/:id/maintenance'), ({ids, body, id}) => add(data.maintenance, {id, asset: ids[0], title: body.title, status: 'planned', due_at: body.dueAt, interval_days: body.intervalDays ?? null, instructions: body.instructions ?? '', version: 1})],
    ['PATCH', at('/maintenance/:id'), ({ids, body}) => {
      if (hasAmount(body)) checkCurrency(body.currency);
      const work = change(find(data.maintenance, ids[0]), body, {status: 'status'});
      if (hasAmount(body)) spend(crypto.randomUUID(), null, 'equipment', body.amount, body.currency, body.performedAt ?? stamp(), body.note || work.title);
      return work;
    }],
    ['GET', at('/assets/:id/usage'), ({ids}) => list(newest(data.usage.filter(row => row.asset === ids[0])))],
    ['POST', at('/assets/:id/usage'), ({ids, body, id}) => add(data.usage, {id, asset: ids[0], kind: body.kind, quantity: body.quantity, unit: body.unit, observed_at: body.observedAt, note: body.note ?? ''})],
    ['GET', at('/assets/:id/telemetry'), () => list([])],
    ['GET', at('/weather'), () => ({forecast: sampleForecast(clock()), configured: true, stale: false, locationMatched: true, observations: []})],
    ['POST', at('/weather/refresh'), () => ({forecast: sampleForecast(clock()), configured: true, stale: false, locationMatched: true, observations: []})],
    ['GET', at('/weather/observations'), () => list(newest(data.weatherObservations))],
    ['POST', at('/weather/observations'), ({body, id}) => add(data.weatherObservations, {id, kind: body.kind, value: body.value, unit: body.unit, source: body.source, calibration: body.calibration ?? '', note: body.note ?? '', observed_at: body.observedAt, recorded_at: stamp()})],
    ['GET', at('/monitoring'), () => monitoring()],
    ['GET', at('/monitoring/rules'), () => list(data.alertRules)],
    ['PATCH', at('/monitoring/rules/:id'), ({ids, body}) => change(find(data.alertRules, ids[0]), body, {enabled: 'enabled'})],
    ['GET', at('/monitoring/alerts'), () => list([])],
    // Money
    ['GET', at('/expenses'), () => list(data.ledger.filter(row => row.kind === 'cost').sort((a, b) => b.at.localeCompare(a.at)).map(expense))],
    ['POST', at('/expenses'), ({body, id}) => {spend(id, body.projectId, String(body.category), body.amount, body.currency, body.observedAt, body.note); return {id};}],
    ['GET', at('/reports/summary'), ({query}) => report(query)],
    ['GET', at('/reconciliation'), () => ({balanced: true, stock: data.stock.map(item => ({name: item.name, quantity: item.quantity, movement_quantity: item.quantity, reserved_quantity: 0, order_reserved: 0})), animals: data.projects.filter(row => row.enterprise_type !== 'crop').map(row => ({name: row.name, current_count: row.current_count, identified_count: 0, reserved_count: 0, order_reserved: 0}))})],
    ['GET', at('/accounting/settings'), () => accountingSettings()],
    ['GET', at('/accounting/summary'), () => accountingSummary(data, clock())],
    ['GET', at('/accounting/reports'), () => accountingReports(data, clock())],
    ['GET', at('/accounting/ledger'), () => list(accountingReports(data, clock()).journals)],
    ['GET', at('/accounting/invoices'), ({query}) => list(accountingInvoices(data, clock()).filter(row => (!query.get('kind') || row.kind === query.get('kind')) && (!query.get('status') || row.status === query.get('status'))))],
    ['GET', at('/accounting/invoices/:id'), ({ids}) => find(accountingInvoices(data, clock()) as unknown as Row[], ids[0])],
    ['GET', at('/accounting/(accounts|documents|sources)'), () => list([])],
    // Farm tools
    ['GET', at('/templates'), () => list(data.templates)],
    ['GET', at('/templates/:id/versions'), ({ids}) => list(data.templates.filter(row => row.id === ids[0]))],
    ['GET', at('/trials'), () => list(data.trials)],
    ['POST', at('/trials'), ({body, id}) => add(data.trials, {id, name: body.name, project_id: body.projectId, practice: body.practice, metric: body.metric, unit: body.unit, control_label: body.controlLabel, treatment_label: body.treatmentLabel, started_on: body.startedOn})],
    ['GET', at('/trials/:id'), ({ids}) => trialResult(ids[0])],
    ['POST', at('/trials/:id/observations'), ({ids, body, id}) => {find(data.trials, ids[0]); return add(data.trialReadings, {id, trial: ids[0], arm: body.arm, value: body.value, observed_at: body.observedAt, source: body.source, note: body.note ?? '', media_ids: []});}],
    ['GET', at('/growing-systems'), () => list(data.systems)],
    ['POST', at('/growing-systems'), ({body, id}) => add(data.systems, {id, name: body.name, type: body.type, crop_project_id: body.cropProjectId || null, fish_project_id: body.fishProjectId ?? null, location_id: body.locationId ?? null, volume_litres: body.volumeLitres ?? null, notes: body.notes ?? ''})],
    ['GET', at('/growing-systems/:id'), ({ids}) => ({system: find(data.systems, ids[0]), logs: newest(data.systemLogs.filter(row => row.system === ids[0])), nextCursor: null})],
    ['POST', at('/growing-systems/:id/logs'), ({ids, body, id}) => {
      find(data.systems, ids[0]);
      return add(data.systemLogs, {id, system: ids[0], observed_at: body.observedAt, ph: body.ph ?? null, ec_ms_cm: body.ecMsCm ?? null, temperature_c: body.temperatureC ?? null, dissolved_oxygen_mg_l: body.dissolvedOxygenMgL ?? null, ammonia_mg_l: body.ammoniaMgL ?? null, nitrite_mg_l: body.nitriteMgL ?? null, nitrate_mg_l: body.nitrateMgL ?? null, source: body.source, note: body.note ?? ''});
    }],
    ['GET', at('/market-prices'), ({query}) => list(newest(data.prices).filter(row => ['commodity', 'market'].every(key => !query.get(key) || String(inLanguage(row[key], language)).toLowerCase().includes(query.get(key)!.toLowerCase()))))],
    ['POST', at('/market-prices'), ({body, id}) => add(data.prices, {id, commodity: body.commodity, market: body.market, price: body.price, currency: body.currency, unit: body.unit, observed_at: body.observedAt, source: body.source, source_url: body.sourceUrl ?? null, note: body.note ?? ''})],
    // Market, services and forum: reading only, apart from what the visitor saves
    ['GET', open('/market/listings'), ({query}) => list(search(data.listings, query, ['title', 'collection_area']))],
    ['GET', open('/market/listings/:id'), ({ids}) => listed(ids[0])],
    ['GET', at('/listings'), () => list(data.listings.filter(row => row.own))],
    ['GET', open('/market/favorites'), () => list(data.listings.filter(row => data.favourites.has(row.id)))],
    ['PUT', open('/market/favorites/:id'), ({ids}) => {data.favourites.add(listed(ids[0]).id); return {};}],
    ['DELETE', open('/market/favorites/:id'), ({ids}) => {data.favourites.delete(ids[0]); return {};}],
    ['GET', open('/market/(saved-searches|follows|alerts|orders|requests|my-requests|listings/[^/]+/(enquiries|offers|reviews)|requests/[^/]+/responses)'), () => list([])],
    ['GET', open('/services'), ({query}) => list(search(data.services, query, ['name', 'description']))],
    ['GET', open('/services/:id/reviews'), () => list([])],
    ['GET', at('/services'), () => list([])],
    ['GET', at('/forum/discussions'), ({query}) => list(search(data.discussions, query, ['title', 'body']).filter(row => (!query.get('topic') || row.topic === query.get('topic')) && (query.get('mine') !== 'true' || row.mine)).map(withoutReplies))],
    ['GET', at('/forum/discussions/:id'), ({ids}) => {const entry = find(data.discussions, ids[0]); return {discussion: withoutReplies(entry), replies: list(entry.replies as Row[])};}],
    ['GET', at('/forum/(blocked-authors|reports|hidden)'), () => list([])],
  ];

  const answer: DemoAnswer = async (path, options) => {
    const url = new URL(path, 'https://demo.invalid'), method = (options.method ?? 'GET').toUpperCase();
    for (const [verb, pattern, respond] of routes) {
      const match = verb === method ? pattern.exec(url.pathname) : null;
      if (!match) continue;
      const body = (typeof options.body === 'string' ? JSON.parse(options.body) : {}) as Body;
      return inLanguage(respond({ids: match.slice(1).map(decodeURIComponent), query: url.searchParams, body, id: typeof body.id === 'string' ? body.id : crypto.randomUUID()}), language);
    }
    throw accountRequired();
  };
  return {answer, setLanguage: value => {language = value;}};
}
