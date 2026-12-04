import test from 'node:test';
import assert from 'node:assert/strict';
import {Vault} from '../src/lib/vault.ts';
import {emptyFarmData} from '../src/types.ts';
import {prioritiseTasks} from '../src/lib/task-priority.ts';
import {updateActivityDraft} from '../src/lib/activity-draft.ts';
import {queueRecords} from '../src/lib/sync.ts';

test('Today orders open tasks by due time and keeps undated work after dated work', () => {
  const tasks = [
    {id: 'closed', status: 'completed', due_at: '2026-01-01'}, {id: 'undated', status: 'open', due_at: null},
    {id: 'later', status: 'open', due_at: '2026-12-03'}, {id: 'first', status: 'open', due_at: '2026-12-01'},
    {id: 'cancelled', status: 'cancelled', due_at: '2026-03-01'},
  ];
  assert.deepEqual(prioritiseTasks(tasks).map(task => task.id), ['first', 'later', 'undated']);
  assert.equal(tasks[0].id, 'closed');
});

test('a field draft reopens from encrypted storage and clears atomically when queued', async () => {
  const farm = {id: 'farm', role: 'owner'}, values = new Map();
  const storage = {async get(key) {return structuredClone(values.get(key));},
    async set(key, value) {values.set(key, structuredClone(value));}, async remove(key) {values.delete(key);}};
  const identity = {userId: 'owner', token: 'test', username: 'owner', expiresAt: '2099-01-01', language: 'sn'};
  const snapshot = {version: 1, identity, language: 'sn', farms: [farm], currentFarmId: farm.id, data: {farm: emptyFarmData()}, outbox: []};
  const origin = 'https://farmer.example.test', password = 'test-fixture-only';
  let vault = await Vault.unlock(origin, 'owner', password, snapshot, storage);
  const draft = {id: crypto.randomUUID(), fields: {projectId: 'field-a', kind: 'harvest', note: 'fixture-only', quantity: '120'}};
  await vault.mutate(next => updateActivityDraft(next, farm, 'farm', draft));
  vault = await Vault.unlock(origin, 'owner', password, undefined, storage);
  assert.deepEqual(vault.snapshot().data.farm.activityDrafts.farm, draft);
  assert.ok(!JSON.stringify([...values.values()]).includes('fixture-only'));
  await assert.rejects(vault.mutate(next => updateActivityDraft(next, {...farm, role: 'worker'}, 'farm', draft)), /forbidden/);
  await assert.rejects(vault.mutate(next => updateActivityDraft(next, {...farm, id: 'other'}, 'farm', draft)), /forbidden/);
  await queueRecords(vault, [{id: draft.id, farmId: farm.id, path: '/v1/farms/farm/activities', method: 'POST', payload: {id: draft.id}, label: 'harvest'}]);
  assert.equal(vault.snapshot().data.farm.activityDrafts.farm, undefined);
  assert.deepEqual(vault.snapshot().outbox.map(entry => entry.id), [draft.id]);
});
