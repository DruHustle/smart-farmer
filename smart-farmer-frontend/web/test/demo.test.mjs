import {test, before} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {demoPage, demoPagePath, demoPages, demoPath, destination, isDemoAddress, pages, signInAddress} from '../src/lib/destination.ts';
import {animalsNeedingCare, weatherToday} from '../src/lib/farm-glance.ts';
import {hasAlertLevel, isLowStock} from '../src/lib/low-stock.ts';
import {farmDate} from '../src/lib/time.ts';
import {catalog} from '../src/locales.ts';
import {createBackend} from '../src/demo/backend.ts';
import {farmId, ids, timezone} from '../src/demo/sample.ts';

const source = path => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
const files = folder => readdirSync(new URL(`../src/${folder}`, import.meta.url), {recursive: true}).filter(name => /\.tsx?$/.test(name)).map(name => `${folder}${name}`);
const base = `/v1/farms/${farmId}`;
const json = (body, method = 'POST') => ({method, body: JSON.stringify(body)});
const needsAccount = {message: 'demo_account_required', status: 422};

test('the demo has its own address, opens on Today and leaves account and device pages out', () => {
  assert.equal(demoPath, '/demo');
  for (const path of ['/demo', '/demo/']) assert.ok(isDemoAddress(path), path);
  for (const path of ['/', '/demos', '/demo/x', '/v1/demo', '/account-deletion']) assert.ok(!isDemoAddress(path), path);
  for (const page of demoPages) {
    const url = new URL(demoPagePath(page), 'https://farmer.example.test');
    assert.ok(isDemoAddress(url.pathname), page);
    assert.equal(demoPage(url.search), page);
    // Signing in from a demo screen returns to the same screen of the real farm.
    const real = new URL(signInAddress(page), url);
    assert.equal(real.hash, '#sign-in');
    assert.equal(destination(real).page, page);
  }
  const closed = pages.filter(page => !demoPages.includes(page));
  assert.deepEqual(closed.toSorted(), ['account-deletion', 'basic-phone', 'equipment', 'notifications', 'people', 'security', 'settings', 'support', 'sync']);
  for (const page of [...closed, 'nonsense', '']) assert.equal(demoPage(`?page=${page}`), 'today', page);
  const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.deepEqual(config.rewrites.find(rule => rule.source === demoPath), {source: demoPath, destination: '/index.html'});
});

test('every way to the API goes through the one client that the demo switches off', () => {
  const direct = /\bfetch\b(?!')|XMLHttpRequest|sendBeacon|EventSource|WebSocket/;
  const all = [...files(''), 'main.tsx'];
  assert.deepEqual([...new Set(all.filter(path => direct.test(source(path).replace("'Failed to fetch'", ''))))].toSorted(), ['lib/api.ts']);
  const opened = all.filter(path => /answerFromDemo\(/.test(source(path)) && path !== 'lib/api.ts');
  assert.deepEqual([...new Set(opened)], ['demo/demo.ts']);
  // Only the entry file loads the sample farm, and only on the demo address.
  assert.deepEqual([...new Set(all.filter(path => /demo\/demo'|\.\/demo\//.test(source(path))))], ['main.tsx']);
  assert.match(source('main.tsx'), /if \(demo\) \{[\s\S]*import\('\.\/demo\/demo'\)[\s\S]*\} else root\.render/);
  for (const path of files('demo/')) assert.doesNotMatch(source(path), /localStorage|sessionStorage|indexedDB|document\.cookie|\/vault'\)|openDatabase|outbox\.push/, path);
});

test('the sample farm is invented: no address, phone number, e-mail or coordinates', () => {
  for (const path of ['demo/sample.ts', 'demo/accounts.ts']) {
    const text = source(path);
    assert.doesNotMatch(text, /[\w.]+@[\w.]+\.\w+|\+\d{6,}|https?:\/\/|latitude|longitude/, path);
  }
});

let requests = [], opened = [];
let demo, api;
before(async () => {
  // Anything that reaches for the network or for browser storage is recorded and fails.
  globalThis.fetch = async url => {requests.push(String(url)); throw new Error('network');};
  globalThis.XMLHttpRequest = class {constructor() {requests.push('xhr'); throw new Error('network');}};
  globalThis.indexedDB = {open: name => {opened.push(name); throw new Error('storage');}};
  api = await import('../src/lib/api.ts');
  const {openDemo} = await import('../src/demo/demo.ts');
  assert.equal(api.inDemo(), false);
  demo = openDemo('en');
});

test('a demo tab answers from the sample, sends nothing, and cannot be switched back or opened twice', async () => {
  assert.equal(api.inDemo(), true);
  assert.equal(demo.vault.snapshot().identity.token, '');
  const farms = await api.request('/v1/farms', 'a-real-session-token');
  assert.deepEqual(farms.items.map(farm => farm.id), [farmId]);
  await assert.rejects(api.apiFetch(`${base}/reports.csv`, {}), needsAccount);
  await assert.rejects(api.uploadRecord('/v1/media', 'token', {}, () => {}), needsAccount);
  await assert.rejects(api.request('/v1/sessions', '', json({username: 'a', password: 'b'})), needsAccount);
  assert.throws(() => api.answerFromDemo(async () => ({})), /demo_already_open/);
  assert.deepEqual(Object.keys(api).filter(name => /demo/i.test(name)).toSorted(), ['answerFromDemo', 'inDemo']);
  assert.deepEqual(requests, []);
});

test('the demo workspace never touches the encrypted vault or the waiting changes of a real account', async () => {
  const {Vault, browserStorage} = await import('../src/lib/vault.ts');
  await demo.vault.mutate(next => {next.data[farmId] = {activityDrafts: {farm: {id: 'draft', fields: {note: 'demo'}}}};});
  await demo.vault.storeAttachment('photo', {mimeType: 'image/png', dataBase64: '', filename: 'demo.png'});
  assert.equal(demo.vault.snapshot().data[farmId].activityDrafts.farm.id, 'draft');
  assert.deepEqual(demo.vault.snapshot().outbox, []);
  assert.equal(demo.vault instanceof Vault, false);
  // Even code that asks for the real storage directly is refused before the database is opened.
  await assert.rejects(browserStorage.get('https://farmer.example|owner'), /storage_failed/);
  await assert.rejects(browserStorage.set('https://farmer.example|owner', {}), /storage_failed/);
  assert.deepEqual(opened, []);
  const app = source('App.tsx');
  const queue = app.slice(app.indexOf('async function enqueue('), app.indexOf('await queueRecords('));
  assert.match(queue, /if \(demo\) \{[\s\S]*return;\s*\}/, 'the demo leaves enqueue before anything is queued');
});

const pagePaths = [
  '/v1/farms', ...['projects', 'activities', 'tasks', 'stock', 'incidents', 'members', 'assets', 'bookings', 'locations', 'weather', 'weather/observations', 'monitoring', 'monitoring/rules', 'monitoring/alerts', 'expenses', 'reports/summary?period=season', 'reconciliation', 'record-review', 'media', 'references', 'templates', 'trials', 'growing-systems', 'market-prices?commodity=&market=', 'listings', 'services', 'accounting/settings', 'accounting/summary', 'accounting/invoices', 'accounting/reports?', 'accounting/ledger?', 'forum/discussions?limit=20&mine=false'].map(path => `${base}/${path}`),
  ...Object.values(ids).slice(0, 8).flatMap(id => ['events', 'animals', 'restrictions', 'cohort-births', 'records', 'plans', 'comparisons', 'budgets', 'opening-balances', 'ledger', 'payments', 'performance', 'companion?language=en'].map(path => `${base}/projects/${id}/${path}`)),
  ...['market/listings?q=', 'market/favorites', 'market/follows', 'market/saved-searches', 'market/alerts', 'market/orders', 'market/requests', 'market/my-requests', 'services?q='].map(path => `/v1/${path}`),
];
test('every read of the open pages is answered in every language, with no text left untranslated', async () => {
  for (const language of ['en', 'sn', 'nd']) {
    const {answer} = createBackend(language);
    for (const path of pagePaths) {
      const value = await answer(path, {});
      assert.doesNotMatch(JSON.stringify(value), /"en":|"sn":|undefined|NaN/, `${language} ${path}`);
    }
  }
  const [en, sn, nd] = await Promise.all(['en', 'sn', 'nd'].map(async language => (await createBackend(language).answer(`${base}/tasks`, {})).items.map(task => task.title)));
  en.forEach((title, index) => assert.equal(new Set([title, sn[index], nd[index]]).size, 3, title));
});

test('the sample farm leads with what a farmer looks for, whatever the hour', async () => {
  // Just before and after the farm's midnight, and in the middle of the day.
  for (const now of ['2027-02-28T21:55:00Z', '2027-02-28T22:05:00Z', '2027-07-01T10:20:00Z'].map(value => new Date(value))) {
    const {answer} = createBackend('en', () => now), read = async path => (await answer(`${base}/${path}`, {})).items;
    const [projects, tasks, incidents, stock, activities] = await Promise.all(['projects', 'tasks', 'incidents', 'stock', 'activities'].map(read));
    const fields = projects.filter(project => project.enterprise_type === 'crop');
    assert.equal(fields.length, 5);
    assert.ok(fields.filter(field => field.irrigation).length >= 2 && fields.filter(field => !field.irrigation).length >= 2, 'irrigated and rain-fed fields');
    assert.ok(fields.every(field => field.crop && field.stage && field.area_ha > 0 && field.planting_date < farmDate(now, timezone)));
    assert.equal(tasks.filter(task => task.status === 'planned' && farmDate(task.due_at, timezone) === farmDate(now, timezone)).length, 3);
    assert.equal(stock.filter(isLowStock).length, 2);
    assert.deepEqual(animalsNeedingCare(projects, tasks, incidents, timezone, now).map(item => [item.project.id, item.urgent]), [[ids.layers, false], [ids.broilers, true]]);
    assert.ok(activities.every(row => new Date(row.observed_at) <= now), 'nothing is recorded in the future');
    const {forecast} = await answer(`${base}/weather`, {});
    const today = weatherToday(forecast.hourly, timezone, now);
    assert.ok(today.low < today.high && today.rain === 0 && today.wind > 0);
    assert.match(forecast.attribution, /not a real one/);
    assert.equal(forecast.fetchedAt, now.toISOString());
  }
  assert.equal(weatherToday({}, timezone), null);
  assert.equal(weatherToday({time: ['2020-01-01T00:00:00Z'], temperature_2m: [20]}, timezone), null);
});

test('an unknown rain amount is unknown, not 0 mm', () => {
  const now = new Date('2027-01-10T08:00:00Z'), time = ['2027-01-10T06:00:00Z', '2027-01-10T07:00:00Z', '2027-01-11T07:00:00Z'], temperature_2m = [20, 24, 30];
  const rain = precipitation => weatherToday({time, temperature_2m, precipitation}, timezone, now).rain;
  for (const unknown of [[null, null, 3], [1.5, null, 3], [1.5], undefined]) assert.equal(rain(unknown), null, JSON.stringify(unknown));
  assert.equal(rain([0, 0, null]), 0);
  assert.equal(rain([1.5, 0.5, null]), 2);
  // The other values of the day do not depend on it.
  assert.deepEqual(weatherToday({time, temperature_2m, precipitation: [null, null]}, timezone, now), {low: 20, high: 24, rain: null, wind: null});
});

test('only an item with an alert level can be said to be running low or not', () => {
  for (const reorder_level of [null, undefined, '']) {
    assert.equal(hasAlertLevel({reorder_level}), false);
    assert.equal(isLowStock({quantity: 0, reserved_quantity: 0, reorder_level}), false);
  }
  for (const reorder_level of [0, '0', 25]) assert.equal(hasAlertLevel({reorder_level}), true);
});

test('changes stay in this one copy, follow the usual rules and keep the money screens in step', async () => {
  const {answer, setLanguage} = createBackend('en'), other = createBackend('en');
  const get = async (path, from = answer) => {const value = await from(`${base}/${path}`, {}); return value.items ?? value;};
  const task = (await get('tasks'))[0];
  await answer(`${base}/tasks/${task.id}`, json({version: task.version, status: 'completed', evidence: 'Done', title: task.title}, 'PATCH'));
  await assert.rejects(answer(`${base}/tasks/${task.id}`, json({version: task.version, status: 'planned'}, 'PATCH')), {message: 'version_conflict'});
  const added = {id: crypto.randomUUID(), title: 'Mend the gate'};
  for (let twice = 0; twice < 2; twice++) await answer(`${base}/tasks`, json(added));
  assert.equal((await get('tasks')).filter(row => row.id === added.id).length, 1);
  assert.equal((await get('tasks')).find(row => row.id === task.id).status, 'completed');
  // A title nobody edited still follows the language.
  setLanguage('sn');
  assert.notEqual((await get('tasks')).find(row => row.id === task.id).title, task.title);
  assert.equal((await get('tasks')).find(row => row.id === added.id).title, 'Mend the gate');
  setLanguage('en');
  const costs = async () => (await get('reports/summary')).totals.find(row => row.kind === 'cost').amount;
  const before = await costs();
  await answer(`${base}/activities`, json({id: crypto.randomUUID(), projectId: ids.river, kind: 'cost', observedAt: new Date().toISOString(), note: 'Twine', quantity: null, unit: null, amount: 12.5, currency: 'USD'}));
  assert.equal(await costs(), before + 12.5);
  assert.ok((await get('expenses')).some(row => row.note === 'Twine' && row.amount === 12.5));
  await assert.rejects(answer(`${base}/expenses`, json({category: 'fuel', amount: 1, currency: 'EUR', observedAt: new Date().toISOString()})), {message: 'demo_one_currency'});
  await answer(`${base}/projects/${ids.layers}/events`, json({id: crypto.randomUUID(), type: 'feed', observedAt: new Date().toISOString(), stockItemId: ids.layerFeed, quantity: 40, unit: 'kg', note: '', metadata: {}}));
  assert.equal((await get('stock')).find(row => row.id === ids.layerFeed).quantity, 100);
  await assert.rejects(answer(`${base}/projects/${ids.layers}/events`, json({type: 'feed', observedAt: new Date().toISOString(), stockItemId: ids.layerFeed, quantity: 4000, unit: 'kg', note: ''})), {message: 'insufficient_stock'});
  await assert.rejects(answer(`${base}/projects/${ids.layers}/events`, json({type: 'mortality', observedAt: new Date().toISOString(), count: 9999, note: ''})), {message: 'insufficient_animals'});
  // Another visitor, or the same one after a reload, starts from the untouched sample.
  assert.equal((await get('tasks', other.answer)).find(row => row.id === task.id).status, 'planned');
  assert.equal((await get('stock', other.answer)).find(row => row.id === ids.layerFeed).quantity, 140);
});

test('a refused record changes nothing, so the corrected one counts once', async () => {
  const observedAt = new Date().toISOString();
  /** Sends the same record twice: refused as it is, then corrected. Between the two the whole farm must be as before. */
  const correct = async ({path, method = 'POST', body, wrong, refused, watch}) => {
    const {answer} = createBackend('en'), look = async () => structuredClone(await Promise.all(watch.map(item => answer(`${base}/${item}`, {}))));
    const before = await look();
    await assert.rejects(answer(`${base}/${path}`, json({...body, ...wrong}, method)), {message: refused}, path);
    assert.deepEqual(await look(), before, `${path} left nothing behind`);
    await answer(`${base}/${path}`, json(body, method));
    const read = async item => {const value = await answer(`${base}/${item}`, {}); return value.items ?? value;};
    return {read, item: async (list, id) => (await read(list)).find(row => row.id === id), before: (list, id) => before[watch.indexOf(list)].items.find(row => row.id === id)};
  };
  const watch = ['tasks', 'stock', 'expenses', 'projects', 'activities', 'reports/summary'];
  const task = (await createBackend('en').answer(`${base}/tasks`, {})).items.find(row => row.status === 'planned');
  const linked = {taskId: task.id, taskVersion: task.version};

  const cost = {id: crypto.randomUUID(), projectId: ids.river, kind: 'cost', observedAt, note: 'Hired pump', amount: 77, currency: 'USD', ...linked};
  let farm = await correct({path: 'activities', body: cost, wrong: {currency: 'ZWG'}, refused: 'demo_one_currency', watch});
  assert.equal((await farm.item('tasks', task.id)).status, 'completed');
  assert.equal((await farm.read('expenses')).filter(row => row.note === 'Hired pump').length, 1);

  const feed = {id: crypto.randomUUID(), projectId: ids.layers, kind: 'input_use', observedAt, note: 'Fed', stockItemId: ids.layerFeed, quantity: 50, unit: 'kg', ...linked};
  farm = await correct({path: 'activities', body: feed, wrong: {quantity: 5000}, refused: 'insufficient_stock', watch});
  assert.equal((await farm.item('tasks', task.id)).status, 'completed');
  assert.equal((await farm.item('stock', ids.layerFeed)).quantity, 90);

  const sale = {id: crypto.randomUUID(), type: 'egg_sale', observedAt, count: 300, stockItemId: ids.eggs, amount: 40, currency: 'USD', note: 'Ten trays', metadata: {}};
  farm = await correct({path: `projects/${ids.layers}/events`, body: sale, wrong: {currency: 'ZWG'}, refused: 'demo_one_currency', watch: [...watch, `stock/${ids.eggs}/movements`, `projects/${ids.layers}/events`]});
  assert.deepEqual([farm.before('stock', ids.eggs).quantity, (await farm.item('stock', ids.eggs)).quantity], [1260, 960]);
  // The other way round: the price is right, the store is too small.
  farm = await correct({path: `projects/${ids.layers}/events`, body: {...sale, id: crypto.randomUUID()}, wrong: {count: 9000}, refused: 'insufficient_stock', watch});
  assert.equal((await farm.item('stock', ids.eggs)).quantity, 960);

  const work = (await createBackend('en').answer(`${base}/assets/${ids.pump}/maintenance`, {})).items.find(row => row.status !== 'completed');
  farm = await correct({path: `maintenance/${work.id}`, method: 'PATCH', body: {version: work.version, status: 'completed', amount: 30, currency: 'USD', performedAt: observedAt, note: 'New seal'}, wrong: {currency: 'ZWG'}, refused: 'demo_one_currency', watch: [...watch, `assets/${ids.pump}/maintenance`]});
  assert.equal((await farm.item(`assets/${ids.pump}/maintenance`, work.id)).status, 'completed');
  assert.equal((await farm.read('expenses')).filter(row => row.note === 'New seal').length, 1);

  const packs = {kind: 'consumption', packCount: 2, observedAt, reason: 'Opened two bags', amount: 77, currency: 'USD'};
  farm = await correct({path: `stock/${ids.layerFeed}/packs`, body: packs, wrong: {packCount: 9}, refused: 'insufficient_stock', watch: [...watch, `stock/${ids.layerFeed}/movements`]});
  assert.deepEqual((await farm.read('expenses')).filter(row => row.note === 'Opened two bags').map(row => row.amount), [77]);
  assert.equal((await farm.item('stock', ids.layerFeed)).quantity, 40);
  farm = await correct({path: `stock/${ids.layerFeed}/movements`, body: {kind: 'consumption', quantity: 40, observedAt, reason: 'Loose feed', amount: 5, currency: 'USD'}, wrong: {quantity: 400}, refused: 'insufficient_stock', watch});
  assert.deepEqual([(await farm.item('stock', ids.layerFeed)).quantity, (await farm.read('expenses')).filter(row => row.note === 'Loose feed').length], [100, 1]);
});

test('sensors stay with their fields when a visitor adds a project', async () => {
  const {answer} = createBackend('en'), named = async () => (await answer(`${base}/monitoring`, {})).sensors.map(sensor => [sensor.name, sensor.assetId]);
  const before = await named();
  assert.deepEqual(before, [['River Field', ids.river], ['Well Garden', ids.garden], ['Tilapia pond', ids.fish]]);
  await answer(`${base}/projects`, json({id: crypto.randomUUID(), name: 'My new hens', enterpriseType: 'layer', openingCount: 20, countBasis: 'verified'}));
  assert.deepEqual(await named(), before);
});

test('only recorded deaths count as losses, and the rate follows the same rules as a real farm', async () => {
  const {answer} = createBackend('en'), observedAt = new Date().toISOString();
  const herd = async id => {const {recordedMortality, mortalityRate, currentCount} = await answer(`${base}/projects/${id}/performance`, {}); return [recordedMortality, mortalityRate, currentCount];};
  const record = (id, body) => answer(`${base}/projects/${id}/events`, json({id: crypto.randomUUID(), observedAt, note: '-', metadata: {}, ...body}));
  assert.deepEqual(await herd(ids.broilers), [38, 0.038, 962]);
  await record(ids.broilers, {type: 'sale', count: 500, amount: 2500, currency: 'USD'});
  assert.deepEqual(await herd(ids.broilers), [38, 0.038, 462], 'a sold bird is not a dead one');
  await record(ids.broilers, {type: 'mortality', count: 2});
  assert.deepEqual(await herd(ids.broilers), [40, 0.04, 460]);
  await record(ids.broilers, {type: 'mortality', count: 7, historicalOnly: true});
  assert.deepEqual(await herd(ids.broilers), [40, 0.04, 460], 'history from before the count changes nothing');
  await record(ids.broilers, {type: 'acquisition', count: 200});
  assert.deepEqual(await herd(ids.broilers), [40, 40 / 1200, 660], 'bought birds join the group the rate is about');

  // A new herd starts without losses; birds moved into it are counted there and lost nowhere.
  const hens = crypto.randomUUID();
  await answer(`${base}/projects`, json({id: hens, name: 'My new hens', enterpriseType: 'broiler', openingCount: 0, countBasis: 'verified'}));
  assert.deepEqual(await herd(hens), [0, null, 0], 'no animals, no rate');
  await record(ids.broilers, {type: 'transfer', count: 50, destinationProjectId: hens});
  await record(hens, {type: 'mortality', count: 5});
  assert.deepEqual(await herd(hens), [5, 0.1, 45]);
  assert.deepEqual(await herd(ids.broilers), [40, 40 / 1200, 610]);
  await record(ids.broilers, {type: 'adjustment', count: 600, metadata: {reason: 'Recount', countBasis: 'verified'}});
  assert.deepEqual(await herd(ids.broilers), [40, null, 600], 'after a recount the rate is unknown');
});

test('a total sample weight is shared among the animals that were weighed', async () => {
  const {answer} = createBackend('en'), observedAt = new Date().toISOString();
  await answer(`${base}/projects/${ids.broilers}/events`, json({id: crypto.randomUUID(), type: 'sale', count: 500, observedAt, amount: 2500, currency: 'USD', note: '', metadata: {}}));
  for (const [quantity, unit, measurementBasis] of [[45, 'kg', 'total_sample_weight'], [45000, 'g', 'total_sample_weight'], [1.5, 'kg', 'mean_weight'], [1500, 'g', 'mean_weight']]) {
    await answer(`${base}/projects/${ids.broilers}/events`, json({id: crypto.randomUUID(), type: 'growth_sample', observedAt: new Date().toISOString(), quantity, unit, note: '', metadata: {sampleSize: 30, measurementBasis}}));
    const {latestWeightSample, estimatedBiomassKg} = await answer(`${base}/projects/${ids.broilers}/performance`, {});
    assert.deepEqual([latestWeightSample.averageKg, latestWeightSample.sampleSize, estimatedBiomassKg], [1.5, 30, 693], `${quantity} ${unit} ${measurementBasis}`);
    await new Promise(done => setTimeout(done, 2));
  }
});

test('the sample books balance and agree with each other', async () => {
  const {answer} = createBackend('en');
  const [report, summary, invoices, ledger] = await Promise.all(['reports/summary', 'accounting/reports', 'accounting/invoices', 'accounting/ledger'].map(path => answer(`${base}/${path}`, {})));
  const [totals] = report.byCurrency, [trial] = summary.trialBalance, [sheet] = summary.balanceSheet, [profit] = summary.profitLoss;
  assert.equal(totals.recordedMargin, totals.recordedSales - totals.recordedCosts);
  assert.equal(trial.totalDebitMinor, trial.totalCreditMinor);
  assert.equal(BigInt(sheet.assetsMinor), BigInt(sheet.liabilitiesMinor) + BigInt(sheet.equityMinor));
  assert.equal(profit.resultMinor, sheet.equityMinor);
  // The unpaid egg invoice is what the farm reports show as still owed.
  assert.equal(totals.outstandingRecordedSales * 100, Number(summary.summary.byCurrency[0].receivableMinor));
  for (const invoice of invoices.items) {
    const total = invoice.lines.reduce((sum, line) => sum + Math.round(Number(line.quantity) * Number(line.unitPrice) * 100), 0);
    assert.equal(String(total), invoice.totals.totalMinor, invoice.id);
  }
  for (const entry of ledger.items) assert.equal(entry.lines.reduce((sum, line) => sum + Number(line.debitMinor) - Number(line.creditMinor), 0), 0, entry.id);
});

test('what only an account can do is refused with a sentence, never answered as done', async () => {
  const {answer} = createBackend('en');
  const refused = [
    [`${base}/projects/${ids.river}/companion/chat`, 'POST'], [`${base}/media`, 'POST'], [`${base}/listings`, 'POST'], [`${base}/services`, 'POST'], [`${base}/forum/discussions`, 'POST'], [`${base}/monitoring/rules`, 'POST'],
    [`${base}/accounting/invoices`, 'POST'], [`${base}/invitations`, 'POST'], [`${base}/members/x`, 'DELETE'], [`${base}/settings`, 'PATCH'], [`${base}/assets`, 'POST'], ['/v1/farms', 'POST'], ['/v1/me', 'PATCH'], ['/v1/me', 'DELETE'],
    ['/v1/market/requests', 'POST'], ['/v1/market/saved-searches', 'POST'], ['/v1/services/x/bookings', 'POST'], ['/v1/onesa/sessions', 'POST'],
  ];
  for (const [path, method] of refused) await assert.rejects(answer(path, json({}, method)), needsAccount, `${method} ${path}`);
  for (const language of ['en', 'sn', 'nd']) assert.match(catalog[language].demo_account_required, /\.$/);
});
