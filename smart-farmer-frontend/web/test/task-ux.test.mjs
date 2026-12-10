import {test} from 'node:test';
import assert from 'node:assert/strict';
import {dueDay, isOverdue, orderTasks} from '../src/lib/task-priority.ts';
import {displayBytes, displayNumber} from '../src/lib/time.ts';
import {catalog} from '../src/locales.ts';

const now = Date.parse('2026-12-10T13:00:00Z'); // 15:00 in Harare

test('only open work that is past its due time counts as overdue', () => {
  assert.equal(isOverdue({status: 'planned', due_at: '2026-12-10T12:59:00Z'}, now), true);
  assert.equal(isOverdue({status: 'started', due_at: '2026-12-09T08:00:00Z'}, now), true);
  assert.equal(isOverdue({status: 'planned', due_at: '2026-12-10T13:01:00Z'}, now), false);
  assert.equal(isOverdue({status: 'completed', due_at: '2026-12-01T08:00:00Z'}, now), false);
  assert.equal(isOverdue({status: 'cancelled', due_at: '2026-12-01T08:00:00Z'}, now), false);
  assert.equal(isOverdue({status: 'planned', due_at: null}, now), false);
});

test('the task list leads with overdue work and keeps finished work last', () => {
  const tasks = [
    {id: 'later', status: 'planned', due_at: '2026-12-12T08:00:00Z'},
    {id: 'done-old', status: 'completed', due_at: '2026-12-01T08:00:00Z'},
    {id: 'undated', status: 'planned', due_at: null},
    {id: 'overdue', status: 'planned', due_at: '2026-12-09T08:00:00Z'},
    {id: 'done-recent', status: 'completed', due_at: '2026-12-08T08:00:00Z'},
    {id: 'soon', status: 'started', due_at: '2026-12-10T15:00:00Z'},
    {id: 'done-undated', status: 'cancelled', due_at: null},
  ];
  assert.deepEqual(orderTasks(tasks).map(task => task.id), ['overdue', 'soon', 'later', 'undated', 'done-recent', 'done-old', 'done-undated']);
  assert.equal(tasks[0].id, 'later', 'ordering must not mutate the cached list');
});

test('due days follow the farm calendar, not the device clock', () => {
  const at = new Date(now);
  assert.equal(dueDay('2026-12-10T20:00:00Z', 'Africa/Harare', at), 'today');
  assert.equal(dueDay('2026-12-10T22:30:00Z', 'Africa/Harare', at), 'tomorrow', '00:30 on 11 December in Harare');
  assert.equal(dueDay('2026-12-11T21:59:00Z', 'Africa/Harare', at), 'tomorrow');
  assert.equal(dueDay('2026-12-11T22:00:00Z', 'Africa/Harare', at), null);
  assert.equal(dueDay('2026-12-31T10:00:00Z', 'Africa/Harare', new Date('2026-12-30T10:00:00Z')), 'tomorrow');
  assert.equal(dueDay(null, 'Africa/Harare', at), null);
  assert.equal(dueDay('not-a-date', 'Africa/Harare', at), null);
});

test('counts and storage sizes are shown without database padding', () => {
  assert.equal(displayNumber('500.000000', 'en', 0), '500');
  assert.equal(displayNumber('2.500000', 'en'), '2.5');
  assert.equal(displayBytes(262144000, 'en'), '250 MB');
  assert.equal(displayBytes('0', 'en'), '0 B');
  assert.equal(displayBytes(1536, 'en'), '1.5 KB');
  assert.equal(displayBytes(null, 'en'), '—');
  assert.equal(displayBytes(-1, 'en'), '—');
});

test('new workflow labels exist in every language', () => {
  for (const key of ['overdue', 'tomorrow', 'markDone', 'doneEvidence', 'marketIntro', 'servicesSearchHint', 'noServicesYet', 'noServicesYetHint', 'hardwareIntro', 'farmSettings', 'mainNavigation', 'storageUsed']) {
    for (const lang of ['en', 'sn', 'nd']) assert.ok(catalog[lang][key]?.trim(), `${lang}.${key}`);
  }
});
