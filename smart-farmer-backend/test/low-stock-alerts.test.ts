import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {readFile, readdir} from 'node:fs/promises';
import pg from 'pg';
import {buildApp} from '../src/app.js';
import {digest, sealSecret} from '../src/operations/common.js';
import {deliverNotifications, notificationText, queueNotifications} from '../src/operations/notifications.js';

const keys = ['NODE_ENV', 'NOTIFICATION_MODE', 'PROVIDER_SECRET_KEY', 'RESEND_API_KEY', 'NOTIFICATION_FROM', 'RESEND_API_URL'];
async function fixture(t: TestContext) {
  const url = process.env.TEST_DATABASE_URL; assert.ok(url && new URL(url).pathname.endsWith('_test'), 'Isolated *_test PostgreSQL database required');
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  Object.assign(process.env, {NODE_ENV: 'test', NOTIFICATION_MODE: 'live', PROVIDER_SECRET_KEY: randomBytes(32).toString('hex'), RESEND_API_KEY: 'fixture-only-resend-key',
    NOTIFICATION_FROM: 'Onesa Farmer <notifications-farmer@onesa.eu>', RESEND_API_URL: 'https://resend.fixture.invalid/emails'});
  const admin = new pg.Pool({connectionString: url}), schema = 'lowstock_' + randomUUID().replaceAll('-', '');
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new pg.Pool({connectionString: url, options: `-c search_path=${schema}`});
  for (const name of (await readdir(new URL('../migrations/', import.meta.url))).filter(n => n.endsWith('.sql')).sort()) await db.query(await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8'));
  const app = buildApp(db, 'http://localhost:5173'); app.log.level = 'silent';
  t.after(async () => {await app.close(); await db.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;});
  const actors: any[] = [];
  async function actor(role?: string) {
    const username = 'lowstock_' + randomUUID().slice(0, 12), password = 'synthetic-low-stock-2026';
    const registration = await app.inject({method: 'POST', url: '/v1/register', payload: {username, password, language: 'sn', farmName: 'Synthetic stock farm'}}); assert.equal(registration.statusCode, 201, registration.body);
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {username, password}}); assert.equal(session.statusCode, 200, session.body);
    const result = {...registration.json(), token: session.json().token};
    if (role) await db.query('INSERT INTO memberships(user_id,farm_id,role) VALUES($1,$2,$3)', [result.userId, actors[0].farmId, role]);
    actors.push(result); return result;
  }
  const owner = await actor(), base = '/v1/farms/' + owner.farmId;
  const send = (method: any, path: string, payload?: any, who = owner) => app.inject({method, url: base + path, headers: {authorization: 'Bearer ' + who.token}, ...(payload === undefined ? {} : {payload})});
  const queue = async () => {const c = await db.connect(); try {await queueNotifications(c);} finally {c.release();}};
  const alerts = async () => (await db.query("SELECT user_id,arguments FROM notifications WHERE farm_id=$1 AND kind='stock' ORDER BY created_at", [owner.farmId])).rows;
  return {app, db, owner, base, actor, send, queue, alerts};
}

test('managers set a reorder level; workers cannot; count units need whole numbers', async t => {
  const f = await fixture(t), worker = await f.actor('worker');
  const seed = randomUUID(), eggs = randomUUID();
  assert.equal((await f.send('POST', '/stock', {id: seed, name: 'Maize seed', unit: 'kg', quantity: 10})).statusCode, 201);
  assert.equal((await f.send('POST', '/stock', {id: eggs, name: 'Eggs', unit: 'egg', quantity: 30})).statusCode, 201);
  assert.equal((await f.send('PUT', `/stock/${seed}/reorder-level`, {reorderLevel: 4}, worker)).statusCode, 404);
  assert.equal((await f.send('PUT', `/stock/${eggs}/reorder-level`, {reorderLevel: 2.5})).statusCode, 400);
  assert.equal((await f.send('PUT', `/stock/${randomUUID()}/reorder-level`, {reorderLevel: 1})).statusCode, 404);
  assert.equal((await f.send('PUT', `/stock/${seed}/reorder-level`, {reorderLevel: 4})).statusCode, 200);
  const items = (await f.send('GET', '/stock', undefined, worker)).json().items;
  assert.equal(Number(items.find((i: any) => i.id === seed).reorder_level), 4, 'every member sees the level');
  assert.equal(items.find((i: any) => i.id === eggs).reorder_level, null);
  assert.equal((await f.send('PUT', `/stock/${seed}/reorder-level`, {reorderLevel: null})).statusCode, 200);
  assert.equal((await f.send('GET', '/stock')).json().items.find((i: any) => i.id === seed).reorder_level, null);
});

test('one alert per low episode reaches owners and managers, and a restock re-arms it', async t => {
  const f = await fixture(t), manager = await f.actor('manager'), worker = await f.actor('worker'), item = randomUUID();
  assert.equal((await f.send('POST', '/stock', {id: item, name: 'Layer feed', unit: 'kg', quantity: 50})).statusCode, 201);
  assert.equal((await f.send('PUT', `/stock/${item}/reorder-level`, {reorderLevel: 20})).statusCode, 200);
  await f.queue();
  assert.deepEqual(await f.alerts(), [], 'above the level: no alert');
  await f.db.query('UPDATE stock_items SET quantity=18 WHERE id=$1', [item]);
  await f.queue(); await f.queue();
  const first = await f.alerts();
  assert.deepEqual(first.map(r => r.user_id).sort(), [f.owner.userId, manager.userId].sort(), 'owners and managers only, once');
  assert.ok(!first.some(r => r.user_id === worker.userId));
  assert.equal(first[0].arguments.title, 'Layer feed');
  assert.equal(first[0].arguments.note, '18 kg ≤ 20 kg');
  await f.db.query('UPDATE stock_items SET quantity=60 WHERE id=$1', [item]);
  await f.queue();
  assert.equal((await f.db.query('SELECT low_since FROM stock_reorder_levels WHERE stock_item_id=$1', [item])).rows[0].low_since, null, 'restock ends the episode');
  await f.db.query('UPDATE stock_items SET quantity=5 WHERE id=$1', [item]);
  await f.queue();
  assert.equal((await f.alerts()).length, 4, 'the next drop alerts again');
});

test('reserved stock counts as unavailable', async t => {
  const f = await fixture(t), item = randomUUID();
  assert.equal((await f.send('POST', '/stock', {id: item, name: 'Fertiliser', unit: 'kg', quantity: 30})).statusCode, 201);
  assert.equal((await f.send('PUT', `/stock/${item}/reorder-level`, {reorderLevel: 10})).statusCode, 200);
  await f.db.query('UPDATE stock_items SET reserved_quantity=25 WHERE id=$1', [item]);
  await f.queue();
  assert.equal((await f.alerts())[0].arguments.note, '5 kg ≤ 10 kg');
});

test('the email goes out in the language saved with the notification settings', async t => {
  const f = await fixture(t), item = randomUUID(), channelId = randomUUID(), address = `manager-${channelId}@example.org`;
  const calls: any[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {calls.push({url: String(input), body: JSON.parse(String(init?.body))}); return Response.json({id: 'fixture-receipt'});});
  assert.equal((await f.send('PATCH', '/notification-preferences', {inApp: true, push: false, email: true, sms: false, language: 'en'})).statusCode, 200);
  assert.equal((await f.send('GET', '/notification-preferences')).json().language, 'en');
  await f.db.query("INSERT INTO notification_channels(id,user_id,channel,address_cipher,address_hash,masked_address,verified_at) VALUES($1,$2,'email',$3,$4,'m***@example.org',now())", [channelId, f.owner.userId, sealSecret(address, channelId), digest(address)]);
  assert.equal((await f.send('POST', '/stock', {id: item, name: 'Broiler feed', unit: 'kg', quantity: 3})).statusCode, 201);
  assert.equal((await f.send('PUT', `/stock/${item}/reorder-level`, {reorderLevel: 5})).statusCode, 200);
  await f.queue(); await f.queue();
  await deliverNotifications(f.db);
  const sent = calls.filter(c => c.url === 'https://resend.fixture.invalid/emails');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body.to, [address]);
  assert.equal(sent[0].body.subject, 'Stock is low');
  assert.match(sent[0].body.text, /Broiler feed · 3 kg ≤ 5 kg/);
  // Saving settings without a language keeps the saved one.
  assert.equal((await f.send('PATCH', '/notification-preferences', {inApp: true, push: false, email: true, sms: false})).statusCode, 200);
  assert.equal((await f.send('GET', '/notification-preferences')).json().language, 'en');
});

test('notification text exists in English, Shona and Ndebele', () => {
  const row = {message_key: 'stock_low', arguments: {title: 'Seed', note: '1 kg ≤ 2 kg'}};
  assert.equal(notificationText(row, 'en').title, 'Stock is low');
  assert.equal(notificationText(row, 'en').language, 'en');
  assert.equal(notificationText(row, 'sn').title, 'Zviri mudura zvaderera');
  assert.equal(notificationText(row, 'nd').title, 'Okusesitolo sekuphansi');
  assert.equal(notificationText(row, 'xx').language, 'sn', 'unknown languages keep the Shona fallback');
});
