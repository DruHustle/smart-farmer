import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.js';

const preservedFields = ['terms', 'resource_asset_id', 'minimum_charge', 'mobilisation_charge', 'cancellation_terms', 'capability', 'availability_note'] as const;
const configuredValues = (value: any) => Object.fromEntries(preservedFields.map(key => [key, value[key]]));

async function fixture(confirmed: boolean) {
  const connectionString = process.env.TEST_DATABASE_URL;
  assert.ok(connectionString, 'TEST_DATABASE_URL must name an isolated PostgreSQL test database');
  const schema = 'service_patch_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString });
  await admin.query('CREATE SCHEMA ' + schema);
  const db = new pg.Pool({ connectionString, options: '-c search_path=' + schema });
  const media = await mkdtemp(join(tmpdir(), 'service-patch-'));
  const previousMedia = process.env.MEDIA_ROOT;
  process.env.MEDIA_ROOT = media;
  const app = buildApp(db, 'http://localhost:5173');
  app.log.level = 'silent';
  const close = async () => {
    await app.close(); await db.end(); await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); await admin.end();
    if (previousMedia === undefined) delete process.env.MEDIA_ROOT; else process.env.MEDIA_ROOT = previousMedia;
    await rm(media, { recursive: true, force: true });
  };
  try {
    for (const name of (await readdir(new URL('../migrations/', import.meta.url))).filter(name => name.endsWith('.sql')).sort())
      await db.query(await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8'));
    async function register(name: string) {
      const username = name + '_' + randomUUID().slice(0, 8), password = 'Synthetic-service-patch-password';
      const registered = await app.inject({ method: 'POST', url: '/v1/register', payload: { username, password, language: 'sn', farmName: name + ' fixture' } });
      assert.equal(registered.statusCode, 201, registered.body);
      const signed = await app.inject({ method: 'POST', url: '/v1/sessions', payload: { username, password } });
      assert.equal(signed.statusCode, 200, signed.body);
      return { ...registered.json(), headers: { authorization: 'Bearer ' + signed.json().token } };
    }
    const provider = await register('provider'), customer = await register('customer');
    const request = async (actor: any, method: any, path: string, body: any, expected: number) => {
      const response = await app.inject({ method, url: path, headers: actor.headers, payload: body });
      assert.equal(response.statusCode, expected, response.body);
      return response.json();
    };
    const pp = '/v1/farms/' + provider.farmId, cp = '/v1/farms/' + customer.farmId;
    const resourceId = randomUUID(), otherResourceId = randomUUID();
    for (const id of [resourceId, otherResourceId])
      await request(provider, 'POST', pp + '/assets', { id, name: 'Synthetic service resource', category: 'other' }, 201);
    const creation = {
      id: randomUUID(), name: 'Configured service', description: 'Synthetic agreed work', serviceArea: 'Fixture district',
      rate: 10, currency: 'USD', rateBasis: 'hour', operatorIncluded: true, fuelIncluded: true,
    };
    const service = await request(provider, 'POST', pp + '/services', {
      ...creation, resourceAssetId: resourceId, terms: 'Reviewed service terms', minimumCharge: 25, mobilisationCharge: 5,
      cancellationTerms: 'Cancel by agreement', capability: 'Known fixture capacity', availabilityNote: 'By appointment',
    }, 201);
    let booking: any;
    if (confirmed) {
      booking = await request(customer, 'POST', '/v1/services/' + service.id + '/bookings', {
        id: randomUUID(), farmId: customer.farmId, startsAt: new Date(Date.now() + 3600000).toISOString(), endsAt: new Date(Date.now() + 7200000).toISOString(),
      }, 201);
      booking = await request(provider, 'POST', pp + '/bookings/' + booking.id + '/status', { status: 'quoted', version: booking.version, amount: 40, currency: 'USD' }, 200);
      booking = await request(customer, 'POST', cp + '/bookings/' + booking.id + '/status', { status: 'confirmed', version: booking.version }, 200);
    }
    return {
      db, service, booking, otherResourceId, close,
      patch: (body: any, status = 200) => request(provider, 'PATCH', pp + '/services/' + service.id, body, status),
      read: async () => (await db.query('SELECT * FROM service_listings WHERE id=$1', [service.id])).rows[0],
      createWithDefaults: () => request(provider, 'POST', pp + '/services', { ...creation, id: randomUUID(), name: 'Creation defaults fixture' }, 201),
      cancel: () => request(customer, 'POST', cp + '/bookings/' + booking.id + '/status', { status: 'cancelled', version: booking.version }, 200),
    };
  } catch (error) { await close(); throw error; }
}

test('service PATCH preserves omitted configuration while explicit null, zero and empty values remain meaningful', async () => {
  const f = await fixture(false);
  try {
    const defaults = await f.createWithDefaults();
    assert.equal(defaults.resource_asset_id, null);
    assert.equal(Number(defaults.minimum_charge), 0);
    assert.equal(Number(defaults.mobilisation_charge), 0);
    for (const field of ['terms', 'cancellation_terms', 'capability', 'availability_note']) assert.equal(defaults[field], '');

    const updated = await f.patch({ version: f.service.version, name: 'Reviewed new name', active: false, reason: 'Edit only name and visibility' });
    assert.equal(updated.name, 'Reviewed new name');
    assert.equal(updated.active, false);
    assert.deepEqual(configuredValues(updated), configuredValues(f.service), 'Omitted PATCH fields must not apply service creation defaults');
    const cleared = await f.patch({
      version: updated.version, resourceAssetId: null, terms: '', minimumCharge: 0, mobilisationCharge: 0,
      cancellationTerms: '', capability: '', availabilityNote: '', operatorIncluded: false, fuelIncluded: false, reason: 'Explicit permitted clearing',
    });
    assert.equal(cleared.resource_asset_id, null);
    assert.equal(Number(cleared.minimum_charge), 0);
    assert.equal(Number(cleared.mobilisation_charge), 0);
    for (const field of ['terms', 'cancellation_terms', 'capability', 'availability_note']) assert.equal(cleared[field], '');
    assert.equal(cleared.operator_included, false);
    assert.equal(cleared.fuel_included, false);
    assert.equal(cleared.name, updated.name);
    assert.equal(cleared.active, false);
    const beforeEmpty = await f.read();
    assert.equal((await f.patch({ version: cleared.version, reason: 'No supplied changes' }, 400)).error, 'no_changes');
    assert.deepEqual(await f.read(), beforeEmpty);
  } finally { await f.close(); }
});

test('service PATCH permits name and visibility edits during a confirmed booking while guarding explicit resource changes', async () => {
  const f = await fixture(true);
  try {
    const renamed = await f.patch({ version: f.service.version, name: 'Reviewed booked service name', reason: 'Name only' });
    assert.deepEqual(configuredValues(renamed), configuredValues(f.service));
    const hidden = await f.patch({ version: renamed.version, active: false, reason: 'Visibility only' });
    assert.equal(hidden.active, false);
    assert.equal(hidden.name, renamed.name);
    assert.deepEqual(configuredValues(hidden), configuredValues(f.service));
    const beforeResourceChange = await f.read();
    for (const resourceAssetId of [f.otherResourceId, null])
      assert.equal((await f.patch({ version: hidden.version, resourceAssetId, reason: 'Blocked booked-resource change' }, 409)).error, 'resource_has_bookings');
    assert.deepEqual(await f.read(), beforeResourceChange);
    assert.equal((await f.cancel()).status, 'cancelled');
    const detached = await f.patch({ version: hidden.version, resourceAssetId: null, reason: 'Explicit detachment after cancellation' });
    assert.equal(detached.resource_asset_id, null);
    assert.deepEqual(configuredValues(detached), { ...configuredValues(f.service), resource_asset_id: null });
    assert.equal((await f.db.query('SELECT count(*) FROM financial_entries WHERE source_id=$1', [f.booking.id])).rows[0].count, '0');
    const booking = (await f.db.query('SELECT status,amount,currency FROM service_bookings WHERE id=$1', [f.booking.id])).rows[0];
    assert.deepEqual(booking, { status: 'cancelled', amount: '40.00', currency: 'USD' });
  } finally { await f.close(); }
});
