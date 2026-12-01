import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.js';

type Scenario = {
  name: string;
  side: 'provider' | 'customer';
  action: 'acknowledge' | 'quote' | 'confirm' | 'complete' | 'cancel' | 'accept' | 'reject' | 'listing';
  initial: 'requested' | 'quoted' | 'confirmed';
  amendment?: boolean;
};
const scenarios: Scenario[] = [
  { name: 'provider manual payment acknowledgement', side: 'provider', action: 'acknowledge', initial: 'confirmed' },
  { name: 'customer completion and its task/ledger effects', side: 'customer', action: 'complete', initial: 'confirmed' },
  { name: 'provider quote', side: 'provider', action: 'quote', initial: 'requested' },
  { name: 'customer confirmation', side: 'customer', action: 'confirm', initial: 'quoted' },
  { name: 'provider cancellation', side: 'provider', action: 'cancel', initial: 'confirmed', amendment: true },
  { name: 'customer cancellation', side: 'customer', action: 'cancel', initial: 'confirmed', amendment: true },
  { name: 'customer amendment acceptance', side: 'customer', action: 'accept', initial: 'confirmed', amendment: true },
  { name: 'customer amendment rejection', side: 'customer', action: 'reject', initial: 'confirmed', amendment: true },
  { name: 'provider listing edit/archive', side: 'provider', action: 'listing', initial: 'requested' },
];

async function fixture(scenario: Scenario) {
  const connectionString = process.env.TEST_DATABASE_URL;
  assert.ok(connectionString, 'TEST_DATABASE_URL must name an isolated PostgreSQL test database');
  const schema = 'service_authority_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString });
  await admin.query('CREATE SCHEMA ' + schema);
  const db = new pg.Pool({ connectionString, options: '-c search_path=' + schema });
  for (const name of (await readdir(new URL('../migrations/', import.meta.url))).filter(name => name.endsWith('.sql')).sort())
    await db.query(await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8'));
  const media = await mkdtemp(join(tmpdir(), 'service-authority-'));
  const previousMedia = process.env.MEDIA_ROOT;
  process.env.MEDIA_ROOT = media;
  const app = buildApp(db, 'http://localhost:5173');
  app.log.level = 'silent';
  async function register(name: string) {
    const username = name + '_' + randomUUID().slice(0, 8), password = 'Synthetic-service-authority-password';
    const registered = await app.inject({ method: 'POST', url: '/v1/register', payload: { username, password, language: 'sn', farmName: name + ' fixture' } });
    assert.equal(registered.statusCode, 201, registered.body);
    const signed = await app.inject({ method: 'POST', url: '/v1/sessions', payload: { username, password } });
    assert.equal(signed.statusCode, 200, signed.body);
    return { ...registered.json(), headers: { authorization: 'Bearer ' + signed.json().token } };
  }
  const provider = await register('provider'), customer = await register('customer'), manager = await register('manager');
  for (const owner of [provider, customer])
    await db.query("INSERT INTO memberships(user_id,farm_id,role) VALUES($1,$2,'manager')", [manager.userId, owner.farmId]);
  const send = async (actor: any, method: any, path: string, body?: any) => app.inject({ method, url: path, headers: actor.headers, ...(body === undefined ? {} : { payload: body }) });
  const post = async (actor: any, path: string, body: any, expected = 201) => {
    const result = await send(actor, 'POST', path, body);
    assert.equal(result.statusCode, expected, result.body);
    return result.json();
  };
  const pp = '/v1/farms/' + provider.farmId, cp = '/v1/farms/' + customer.farmId;
  const resourceId = randomUUID();
  await post(provider, pp + '/assets', { id: resourceId, name: 'Synthetic shared service resource', category: 'other' });
  const project = await post(customer, cp + '/projects', { name: 'Recorded fixture field', crop: 'maize', irrigation: false });
  const task = await post(customer, cp + '/tasks', { id: randomUUID(), projectId: project.id, title: 'Recorded service work' });
  const service = await post(provider, pp + '/services', {
    id: randomUUID(), name: 'Fixture field service', description: 'Synthetic agreed work', serviceArea: 'Fixture district',
    rate: 10, currency: 'USD', rateBasis: 'hour', operatorIncluded: true, fuelIncluded: true, resourceAssetId: resourceId,
  });
  let booking = await post(customer, '/v1/services/' + service.id + '/bookings', {
    id: randomUUID(), farmId: customer.farmId, projectId: project.id, taskId: task.id,
    startsAt: new Date(Date.now() + 3600000).toISOString(), endsAt: new Date(Date.now() + 7200000).toISOString(),
    requestedQuantity: 2, requestedUnit: 'hour',
  });
  if (scenario.initial !== 'requested')
    booking = await post(provider, pp + '/bookings/' + booking.id + '/status', { status: 'quoted', version: booking.version, amount: 30, currency: 'USD', workDescription: 'Agreed synthetic work', depositRequired: 5 }, 200);
  if (scenario.initial === 'confirmed')
    booking = await post(customer, cp + '/bookings/' + booking.id + '/status', { status: 'confirmed', version: booking.version }, 200);
  let payment: any, amendment: any;
  if (scenario.action === 'acknowledge') {
    payment = await post(customer, cp + '/bookings/' + booking.id + '/payments', { id: randomUUID(), kind: 'deposit', amount: 5, currency: 'USD', note: 'Synthetic customer declaration only' });
    assert.equal(payment.status, 'declared');
  }
  if (scenario.action === 'complete')
    await post(provider, pp + '/bookings/' + booking.id + '/work', { id: randomUUID(), observedAt: new Date().toISOString(), quantity: 2, unit: 'hour', note: 'Synthetic recorded work evidence' });
  if (scenario.amendment)
    amendment = await post(provider, pp + '/bookings/' + booking.id + '/amendments', { id: randomUUID(), version: booking.version, amount: 35, currency: 'USD', reason: 'Synthetic proposal', workDescription: 'Proposed additional work' });
  const actingOwner = scenario.side === 'provider' ? provider : customer;
  const prefix = '/v1/farms/' + actingOwner.farmId;
  let method = 'POST', path = prefix + '/bookings/' + booking.id + '/status', body: any;
  if (scenario.action === 'acknowledge') {
    path = prefix + '/bookings/' + booking.id + '/payments/' + payment.id + '/acknowledge';
    body = {};
  } else if (scenario.action === 'accept' || scenario.action === 'reject') {
    path = prefix + '/bookings/' + booking.id + '/amendments/' + amendment.id + '/' + scenario.action;
    body = { version: booking.version, confirmed: true };
  } else if (scenario.action === 'listing') {
    method = 'PATCH'; path = prefix + '/services/' + service.id;
    body = { version: service.version, name: 'Reviewed updated service', active: false, reason: 'Synthetic owner-approved update' };
  } else {
    const status = { quote: 'quoted', confirm: 'confirmed', complete: 'completed', cancel: 'cancelled' }[scenario.action];
    body = { status, version: booking.version, ...(scenario.action === 'quote' ? { amount: 30, currency: 'USD', workDescription: 'Reviewed synthetic quote' } : {}) };
  }
  const ids = [service.id, booking.id, task.id, payment?.id, amendment?.id].filter(Boolean);
  const snapshot = async () => ({
    service: (await db.query('SELECT name,rate,currency,active,resource_asset_id,version FROM service_listings WHERE id=$1', [service.id])).rows,
    booking: (await db.query('SELECT status,amount,currency,version,work_description,deposit_required,updated_at FROM service_bookings WHERE id=$1', [booking.id])).rows,
    task: (await db.query('SELECT status,evidence,version FROM tasks WHERE id=$1', [task.id])).rows,
    payments: (await db.query('SELECT * FROM service_payment_records WHERE booking_id=$1 ORDER BY id', [booking.id])).rows,
    amendments: (await db.query('SELECT * FROM service_amendments WHERE booking_id=$1 ORDER BY id', [booking.id])).rows,
    finance: (await db.query('SELECT farm_id,project_id,actor_id,kind,amount,currency,source_type,source_id FROM financial_entries WHERE source_id=ANY($1::uuid[]) ORDER BY id', [ids])).rows,
    bookingAudit: (await db.query('SELECT * FROM booking_audit WHERE booking_id=$1 ORDER BY id', [booking.id])).rows,
    audit: (await db.query('SELECT entity_type,entity_id,action,actor_id,previous,current FROM audit_events WHERE entity_id=ANY($1::uuid[]) ORDER BY id', [ids])).rows,
    requestReceipts: (await db.query('SELECT id,farm_id,actor_id,payload_hash,response FROM product_requests ORDER BY id')).rows,
  });
  return {
    db, provider, customer, manager, actingOwner, resourceId, service, booking, payment, amendment, task, send, snapshot,
    act: () => send(manager, method, path, body),
    unrelatedScope: () => send(manager, method, path.replace(prefix, '/v1/farms/' + manager.farmId), body),
    close: async () => {
      await app.close(); await db.end(); await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); await admin.end();
      if (previousMedia === undefined) delete process.env.MEDIA_ROOT; else process.env.MEDIA_ROOT = previousMedia;
      await rm(media, { recursive: true, force: true });
    },
  };
}

for (const scenario of scenarios) test('service authority: ' + scenario.name + ' rejects a demotion that wins before resource access', { timeout: 25000 }, async () => {
  const f = await fixture(scenario);
  let resourceLocker: pg.PoolClient | undefined, membershipLocker: pg.PoolClient | undefined;
  let mutation: ReturnType<typeof f.act> | undefined, demotion: ReturnType<typeof f.send> | undefined;
  try {
    assert.equal((await f.unrelatedScope()).statusCode, 404, 'Being manager of another farm never authorizes this service interaction');
    const before = await f.snapshot();
    resourceLocker = await f.db.connect(); await resourceLocker.query('BEGIN');
    await resourceLocker.query('SELECT id FROM assets WHERE id=$1 FOR UPDATE', [f.resourceId]);
    const resourcePid = Number((await resourceLocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    membershipLocker = await f.db.connect(); await membershipLocker.query('BEGIN');
    await membershipLocker.query('SELECT role FROM memberships WHERE farm_id=$1 AND user_id=$2 FOR UPDATE', [f.actingOwner.farmId, f.manager.userId]);
    const membershipPid = Number((await membershipLocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    const waitFor = async (predicate: (row: any) => boolean, message: string) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const rows = (await f.db.query("SELECT pid,query,pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock'")).rows;
        const found = rows.find(predicate); if (found) return found;
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      assert.fail(message);
    };
    const memberPath = '/v1/farms/' + f.actingOwner.farmId + '/members/' + f.manager.userId;
    demotion = f.send(f.actingOwner, 'PATCH', memberPath, { role: 'worker' });
    const ownerWait = await waitFor(row => String(row.query).includes('SELECT role FROM memberships') && String(row.query).includes('FOR UPDATE') && row.blockers.includes(membershipPid), 'Actual owner demotion must be queued before the stale service request');
    mutation = f.act();
    // Corrected code waits for current membership; baseline code reaches the
    // held resource directly. Either observation proves the HTTP precheck passed.
    await waitFor(row => (String(row.query).includes('SELECT role FROM memberships') && String(row.query).includes('FOR SHARE') && (row.blockers.includes(membershipPid) || row.blockers.includes(Number(ownerWait.pid)))) || (String(row.query).includes('SELECT id FROM assets') && row.blockers.includes(resourcePid)), 'Service request must pass its HTTP precheck and reach the transactional lock');
    await membershipLocker.query('COMMIT'); membershipLocker.release(); membershipLocker = undefined;
    const changedRole = await demotion; assert.equal(changedRole.statusCode, 200, changedRole.body);
    assert.equal((await f.db.query('SELECT role FROM memberships WHERE farm_id=$1 AND user_id=$2', [f.actingOwner.farmId, f.manager.userId])).rows[0].role, 'worker');
    await resourceLocker.query('COMMIT'); resourceLocker.release(); resourceLocker = undefined;
    const result = await mutation, after = await f.snapshot();
    assert.equal(result.statusCode, 404, JSON.stringify({ response: result.json(), financialEntriesBefore: before.finance.length, financialEntriesAfter: after.finance.length, taskBefore: before.task[0].status, taskAfter: after.task[0].status, bookingAfter: after.booking[0], amendmentsAfter: after.amendments.map(row => row.status) }));
    assert.deepEqual(after, before, 'Rejected stale authority must leave money, task, booking, listing, amendment, audit and request receipts unchanged');

    const restored = await f.send(f.actingOwner, 'PATCH', memberPath, { role: 'manager' });
    assert.equal(restored.statusCode, 200, restored.body);
    const authorized = await f.act(); assert.equal(authorized.statusCode, 200, authorized.body);
    const completed = await f.snapshot();
    if (scenario.action === 'acknowledge') {
      assert.equal(authorized.json().providerVerified, false);
      assert.equal(authorized.json().provenance, 'manual');
      assert.equal(completed.payments[0].status, 'recorded');
      assert.deepEqual(completed.finance.map(row => row.kind).sort(), ['cash_out', 'payment']);
      assert.ok(completed.finance.every(row => Number(row.amount) === 5));
    }
    if (scenario.action === 'complete') {
      assert.equal(completed.task[0].status, 'completed');
      assert.equal(completed.task[0].evidence, 'service_booking:' + f.booking.id);
      assert.deepEqual(completed.finance.map(row => row.kind).sort(), ['expense', 'revenue']);
      assert.ok(completed.finance.every(row => Number(row.amount) === 30));
    }
    const replay = await f.act();
    const replayable = ['acknowledge', 'accept', 'reject'].includes(scenario.action);
    assert.equal(replay.statusCode, replayable ? 200 : 409, replay.body);
    if (!replayable) assert.equal(replay.json().error, 'version_conflict');
    assert.deepEqual(await f.snapshot(), completed, 'Applicable replay or stale-version refusal must not duplicate effects');
  } finally {
    for (const locker of [membershipLocker, resourceLocker]) if (locker) { await locker.query('ROLLBACK').catch(() => {}); locker.release(); }
    await Promise.allSettled([mutation, demotion].filter(Boolean));
    await f.close();
  }
});
