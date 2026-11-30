import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import Fastify from 'fastify';
import type pg from 'pg';
import {createContext} from '../src/context.js';
import {registerLivestockTracking} from '../src/tracking.js';

const farmId = '00000000-0000-4000-8000-000000000001';
const actorId = '00000000-0000-4000-8000-000000000002';
const fenceId = '00000000-0000-4000-8000-000000000003';
const path = `/v1/farms/${farmId}/geofences`;
const payload = {id: fenceId, name: 'Synthetic grazing circle', projectId: null, latitude: 0, longitude: 0, radiusMeters: 200};

function heldCommit(t: TestContext) {
  // Exercise the actual route, Fastify reply and transaction wrapper. This
  // database boundary deterministically holds COMMIT; auth/SQL integration is
  // covered separately by tracking-discovery.test.ts with real PostgreSQL.
  const commitStarted = Promise.withResolvers<void>();
  const finishCommit = Promise.withResolvers<void>();
  const stored: Array<Record<string, unknown>> = [];
  let inserted: Record<string, unknown>;
  let rolledBack = false;
  const client = {
    async query(sql: string, args: unknown[] = []) {
      if (sql === 'BEGIN') return {rows: [], rowCount: 0};
      if (sql === 'COMMIT') {
        commitStarted.resolve();
        await finishCommit.promise;
        stored.push(inserted);
        return {rows: [], rowCount: 0};
      }
      if (sql === 'ROLLBACK') {rolledBack = true; return {rows: [], rowCount: 0};}
      if (sql.startsWith('SELECT role FROM memberships')) return {rows: [{role: 'owner'}], rowCount: 1};
      if (sql.startsWith('INSERT INTO livestock_geofences')) {
        inserted = {id: args[0], name: args[2], project_id: args[3], latitude: args[4], longitude: args[5], radius_m: args[6], active: true};
        return {rows: [inserted], rowCount: 1};
      }
      if (sql.startsWith('INSERT INTO audit_events')) return {rows: [], rowCount: 1};
      throw new Error('Unexpected transaction query: ' + sql);
    },
    release() {},
  };
  const db = {
    async connect() {return client;},
    async query(sql: string) {
      assert.match(sql, /^SELECT id,name,project_id,latitude,longitude,radius_m,active,created_at FROM livestock_geofences /);
      return {rows: [...stored], rowCount: stored.length};
    },
  };
  const ctx = createContext(db as unknown as pg.Pool, null, true);
  ctx.user = async () => actorId;
  ctx.member = async () => true;
  const app = Fastify({logger: false});
  registerLivestockTracking(app, ctx);
  t.after(async () => {finishCommit.resolve(); await app.close();});
  return {app, commitStarted, finishCommit, stored, rolledBack: () => rolledBack};
}

test('a boundary success waits for COMMIT and its immediate list refresh includes the boundary', {timeout: 5000}, async t => {
  const f = heldCommit(t);
  let delivered = false;
  const pending = f.app.inject({method: 'POST', url: path, payload}).then(response => {delivered = true; return response;});
  await f.commitStarted.promise;
  await setImmediate();
  assert.equal(delivered, false, 'success must not be observable while COMMIT is held');
  assert.deepEqual((await f.app.inject({method: 'GET', url: path})).json().items, []);
  f.finishCommit.resolve();
  const response = await pending;
  assert.equal(response.statusCode, 201, response.body);
  assert.equal(response.json().id, fenceId);
  const list = await f.app.inject({method: 'GET', url: path});
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().items[0].name, payload.name);
});

test('a boundary COMMIT rejection returns an error without announcing or retaining success', {timeout: 5000}, async t => {
  const f = heldCommit(t);
  let delivered = false;
  const pending = f.app.inject({method: 'POST', url: path, payload}).then(response => {delivered = true; return response;});
  await f.commitStarted.promise;
  await setImmediate();
  assert.equal(delivered, false, 'the caller must still be waiting when COMMIT can fail');
  f.finishCommit.reject(new Error('Synthetic COMMIT rejection'));
  const response = await pending;
  assert.equal(response.statusCode, 500, response.body);
  assert.equal(f.rolledBack(), true);
  assert.deepEqual(f.stored, []);
  assert.deepEqual((await f.app.inject({method: 'GET', url: path})).json().items, []);
});
