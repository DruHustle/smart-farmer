import { setConnected } from './native';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import React, { act } from 'react';
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { completionText } from '../src/completion-i18n';
import { textFor } from '../src/i18n';
import { LocalRepository } from '../src/repository';
import { WorkspaceScreen } from '../src/screens/WorkspaceScreen';
import type { Farm, Language, Mutation, Project, Role, Session, Task } from '../src/types';
import { useWorkspace, type Workspace } from '../src/use-workspace';
import { attachment, TestDatabase } from './helpers';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const session: Session = { token: 'synthetic-token', userId: randomUUID(), username: 'synthetic worker', language: 'sn', expiresAt: '2099-01-01T00:00:00.000Z', origin: 'https://api.farm.test' };
const english = textFor('en');
const task = (title: string, more: Partial<Task> = {}): Task => ({
  id: randomUUID(), project_id: null, assignee_id: session.userId, title, instructions: '', due_at: null, status: 'planned', version: 1, evidence: '', required_evidence: '', ...more,
});

/** Switch the phone's connection, so that the app knows and requests really fail; call it inside act. */
let signal = true;
function connection(value: boolean | 'wifi') { signal = value !== false; setConnected(value); }

type Call = { method: string; path: string; body?: Record<string, unknown>; release: () => void; held: boolean };

/** A farm that keeps tasks by the same rules as the real server: version first, then permission, then a non-empty answer. */
function server(role: Role, tasks: Task[]) {
  const farm: Farm = { id: randomUUID(), name: 'Isolated test farm', timezone: 'Africa/Harare', role };
  const neighbour: Farm = { ...farm, id: randomUUID(), name: 'Second test farm' };
  const calls: Call[] = [];
  const state = { farms: [farm], tasks, loseAnswers: false, refuseRecords: '', fail: undefined as ((path: string) => [status: number, error: string] | undefined) | undefined, tooHeavy: '', records: {} as Record<string, unknown>, projects: [] as Partial<Project>[] };
  let hold: (call: Call) => boolean = () => false;
  function answer({ method, path, body = {} }: Call): Response {
    if (path === '/v1/farms') return Response.json({ items: state.farms });
    if (method === 'GET') return Response.json({ items: path === `/v1/farms/${farm.id}/tasks` ? state.tasks : path === `/v1/farms/${farm.id}/projects` ? state.projects : [] });
    if (path === '/v1/me') return Response.json({});
    const failure = state.fail?.(path);
    if (failure) return Response.json({ error: failure[1] }, { status: failure[0] });
    if (path === `/v1/farms/${farm.id}/weather/observations`) return Response.json({ id: body.id });
    if (path === `/v1/farms/${farm.id}/media`) return Response.json({ id: body.id, status: 'stored' });
    if (path === `/v1/farms/${farm.id}/activities`) {
      // It looks for the id first, and a refused record leaves nothing behind (core.test.ts of the backend proves both).
      const known = state.records[String(body.id)];
      if (known) return isDeepStrictEqual(known, body) ? Response.json({ id: body.id }) : Response.json({ error: 'idempotency_conflict' }, { status: 409 });
      if (state.refuseRecords) return Response.json({ error: state.refuseRecords }, { status: 409 });
      const named = state.tasks.find(item => item.id === body.taskId);
      if (named && named.version !== body.taskVersion) return Response.json({ error: 'version_conflict', current: named }, { status: 409 });
      if (named) Object.assign(named, { status: 'completed', evidence: `activity:${body.id}`, version: named.version + 1 });
      state.records[String(body.id)] = body;
      return Response.json({ id: body.id });
    }
    const saved = state.tasks.find(item => path === `/v1/farms/${farm.id}/tasks/${item.id}`);
    if (!saved || !['owner', 'manager', 'worker'].includes(role)) return Response.json({ error: 'not_found' }, { status: 404 });
    if (saved.version !== body.version) return Response.json({ error: 'version_conflict', current: saved }, { status: 409 });
    if (role === 'worker' && saved.assignee_id !== session.userId) return Response.json({ error: 'task_permission_required' }, { status: 403 });
    if (body.status === 'completed' && !String(body.evidence ?? '').trim()) return Response.json({ error: 'completion_evidence_required' }, { status: 400 });
    if (body.status === 'blocked' && !String(body.reason ?? '').trim()) return Response.json({ error: 'change_reason_required' }, { status: 400 });
    Object.assign(saved, body, { version: saved.version + 1 });
    return Response.json(saved);
  }
  globalThis.fetch = (input, init) => new Promise<Response>((resolve, reject) => {
    const call: Call = {
      method: init?.method || 'GET', path: new URL(String(input)).pathname, held: false,
      body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined,
      release() {
        call.held = false;
        if (!signal || call.body && call.body.id === state.tooHeavy) { reject(new TypeError('Network request failed')); return; }
        const response = answer(call);
        if (state.loseAnswers && call.method !== 'GET') reject(new TypeError('Network request failed')); else resolve(response);
      },
    };
    calls.push(call);
    if (hold(call)) call.held = true; else call.release();
  });
  // Files go out through XMLHttpRequest, because only that tells how far an upload is.
  globalThis.XMLHttpRequest = class {
    upload = {}; status = 0; responseText = ''; onload = () => undefined; onerror = () => undefined; url = '';
    open(_method: string, url: string) { this.url = url; }
    setRequestHeader() {}
    send(body: string) {
      void fetch(this.url, { method: 'POST', body }).then(async response => { this.status = response.status; this.responseText = await response.text(); this.onload(); }, () => this.onerror());
    }
  } as unknown as typeof XMLHttpRequest;
  return {
    farm, neighbour, state, calls,
    hold(matches: (call: Call) => boolean) { hold = matches; },
    get held() { return calls.filter(call => call.held); },
    sent: (end: string) => calls.filter(call => call.method === 'POST' && call.path.endsWith(end)).map(call => call.body),
    get changes() { return calls.filter(call => call.method === 'PATCH' && call.path.includes('/tasks/')).map(call => call.body); },
  };
}
type Server = ReturnType<typeof server>;

/** Let the phone's clock run, as it does while the app is open. */
async function pass(t: TestContext, minutes: number) {
  for (let half = 0; half < minutes * 2; half++) { await act(async () => { t.mock.timers.tick(30_000); }); await settle(); }
}
async function settle() { await act(async () => { for (let turn = 0; turn < 25; turn++) await new Promise(done => setImmediate(done)); }); }

async function phone() {
  const repository = new LocalRepository(new TestDatabase(':memory:'));
  await repository.initialize();
  return repository;
}

/** The real workspace on its Today screen. Opening it again on the same repository is the app after a restart. */
async function open(repository: LocalRepository, language: Language = 'en', connected = true, expired: () => void = () => assert.fail('no request here is unauthorized')) {
  const ignore = () => undefined;
  let root!: ReactTestRenderer;
  await act(async () => {
    connection(connected);
    root = create(React.createElement(WorkspaceScreen, {
      session, repository, language, nativeBusy: false, onLanguage: ignore, onLogout: ignore, onLock: ignore, onNativePrompt: ignore,
      onExpired: expired,
      onReauthenticate: async () => assert.fail('no action in these tests asks for a fresh sign-in'),
    }));
  });
  await settle();
  const host = (match: (props: ReactTestInstance['props'], type: string) => boolean) => root.root.findAll(node => typeof node.type === 'string' && match(node.props, node.type as string));
  const find = (name: string) => host((props, type) => props.testID === name || type === 'Pressable' && props.accessibilityLabel === name);
  const control = (name: string) => { const [node] = find(name); assert.ok(node, `${name} is on screen`); return node; };
  return {
    shows: (name: string) => find(name).length > 0,
    control,
    says: (value: string) => host((props, type) => type === 'Text' && [props.children].flat(9).join('') === value).length > 0,
    async press(name: string, touches = 1) {
      const { props } = control(name);
      await act(async () => { if (!props.disabled) for (let touch = 0; touch < touches; touch++) props.onPress(); });
      await settle();
    },
    async type(name: string, value: string) { await act(async () => { control(name).props.onChangeText(value); }); },
    async connect(value: boolean | 'wifi') { await act(async () => { connection(value); }); await settle(); },
    /** The texts of the sheet that is open. */
    get sheet() { return host((_, type) => type === 'Modal').flatMap(node => node.findAll(item => String(item.type) === 'Text').map(item => [item.props.children].flat(9).join(''))); },
    async pullToRefresh() { await act(async () => { host((_, type) => type === 'RefreshControl')[0]!.props.onRefresh(); }); await settle(); },
    async close() { await settle(); await act(async () => { root.unmount(); }); },
  };
}
const done = (item: Task) => `task-done-${item.id}`;
/** A field record, as the Record screen saves it, that names the task it finishes. */
function workRecord(farmId: string, item: Task): Mutation {
  const id = randomUUID();
  return { id, farmId, kind: 'activity', body: { id, projectId: randomUUID(), kind: 'work', observedAt: '2026-12-01T08:00:00.000Z', note: 'Weeded', taskId: item.id, taskVersion: item.version }, state: 'pending', attempts: 0, lastError: null, createdAt: '2026-12-01T08:00:00.000Z' };
}
const answers = ['task-done-as-planned', 'task-done-partly'];

test('a worker finishes a planned task in two taps, and a nervous double tap saves it once', async () => {
  const weeding = task('Weed the rows'), api = server('worker', [weeding]), view = await open(await phone());
  try {
    assert.equal(view.control(done(weeding)).props.accessibilityLabel, 'Done: Weed the rows');
    await view.press(done(weeding));
    await view.press('task-done-as-planned', 3);
    assert.deepEqual(api.changes, [{ version: 1, status: 'completed', evidence: 'Done as planned' }]);
    assert.equal(api.state.tasks[0]!.status, 'completed');
    assert.equal(view.shows('task-done-as-planned'), false, 'the sheet is closed');
    assert.equal(view.says('Weed the rows'), false, 'a finished task leaves the list of open work');
    assert.ok(view.says('Saved.'));
    assert.equal(view.says(english.savedLocally), false, 'nothing is left to be sent later');
  } finally { await view.close(); }
});

test('without signal the answer waits on the phone and is sent when the signal is back', async () => {
  const weeding = task('Weed the rows'), api = server('worker', [weeding]), repository = await phone();
  const view = await open(repository);
  await view.connect(false);
  await view.press(done(weeding));
  await view.press('task-done-as-planned', 2);
  assert.ok(view.says(english.savedLocally));
  assert.ok(view.says(english.taskPending), 'the task itself says that it is waiting');
  assert.ok(view.says('Offline · 1 Pending'));
  assert.equal(view.shows(done(weeding)), false, 'a waiting task cannot be finished again');
  assert.equal(api.changes.length, 0);
  await view.connect(true);
  assert.equal(api.changes.length, 1);
  assert.ok(view.says('Saved.') && !view.says(english.savedLocally), 'the promise to send it later ends when it is sent');
  await view.close();
});

test('an answer survives a restart without signal and is sent once', async () => {
  const weeding = task('Weed the rows'), api = server('worker', [weeding]), repository = await phone();
  const view = await open(repository);
  await view.connect(false);
  await view.press(done(weeding));
  await view.press('task-done-as-planned');
  await view.close();

  const later = await open(repository, 'en', false);
  try {
    assert.ok(later.says(english.taskPending));
    await later.connect(true);
    assert.deepEqual(api.changes, [{ version: 1, status: 'completed', evidence: 'Done as planned' }]);
    assert.equal(later.says('Weed the rows'), false);
    await later.connect(false);
    await later.connect(true);
    assert.equal(api.changes.length, 1);
  } finally { await later.close(); }
});

test('a record does not name a task whose own change is still waiting, because the server would refuse it', async () => {
  const project = { id: randomUUID(), name: 'Maize', enterprise_type: 'crop' as const, version: 1 };
  const weeding = task('Weed the rows', { project_id: project.id }), api = server('worker', [weeding]);
  api.state.projects.push(project);
  const view = await open(await phone());
  const offered = 'Weed the rows · Planned';
  try {
    await view.press('tab-record');
    await view.type('record-note', 'Two rows left');
    await view.press('—');
    await view.press(offered);
    await view.connect(false);
    await view.press('tab-today');
    await view.press(done(weeding));
    await view.press('task-done-partly');
    await view.press('tab-record');
    assert.equal(view.shows(offered), false, 'the task chosen before is not on screen any more');
    await view.press('record-save');
    await view.connect(true);
    assert.deepEqual(api.sent('/activities').map(body => [body!.note, body!.taskId]), [['Two rows left', undefined]]);
    assert.equal(api.state.tasks[0]!.evidence, 'Done partly');
    assert.ok(view.says('Online'), 'both were accepted');
    // With nothing waiting the task can be named again.
    await view.press('—');
    await view.press('Weed the rows · Started');
    await view.press('record-save');
    assert.deepEqual([api.state.tasks[0]!.status, api.state.tasks[0]!.version], ['completed', 3]);
  } finally { await view.close(); }
});

test('partly done keeps the task open and can be finished later', async () => {
  const weeding = task('Weed the rows'), api = server('worker', [weeding]), view = await open(await phone());
  try {
    await view.press(done(weeding));
    assert.deepEqual(view.sheet.filter(text => text !== 'Close' && text !== 'Hide keyboard'), ['Weed the rows', 'Note (optional)', 'Done as planned', 'Done partly'], 'the sheet needs no explanation');
    await view.type('task-note', ' Two rows left ');
    await view.press('task-done-partly');
    assert.deepEqual(api.changes, [{ version: 1, status: 'started', evidence: 'Done partly: Two rows left' }]);
    assert.ok(view.says('Weed the rows') && view.says('Started'));
    await view.press(done(weeding));
    assert.equal(view.control('task-note').props.value, '', 'a new answer starts without the old note');
    await view.press('task-done-as-planned');
    assert.deepEqual(api.changes.at(-1), { version: 2, status: 'completed', evidence: 'Done as planned' });
  } finally { await view.close(); }
});

test('a task that asks for something to be written down is not finished without it', async () => {
  const scouting = task('Walk the field', { required_evidence: 'Number of plants' }), api = server('worker', [scouting]), view = await open(await phone());
  try {
    await view.press(done(scouting));
    assert.ok(view.says('Required evidence') && view.says('Number of plants'));
    await view.press('task-done-as-planned');
    assert.ok(view.says(english.required));
    assert.equal(api.changes.length, 0);
    await view.type('task-note', '420 plants');
    await view.press('task-done-as-planned');
    assert.deepEqual(api.changes, [{ version: 1, status: 'completed', evidence: 'Done as planned: 420 plants' }]);
  } finally { await view.close(); }
});

for (const [role, expected] of [['owner', [true, true]], ['manager', [true, true]], ['worker', [true, false]], ['adviser', [false, false]], ['veterinarian', [false, false]]] as const) {
  test(`${role}: Done is offered only where the server accepts it`, async () => {
    const own = task('Own task'), other = task('Task of someone else', { assignee_id: randomUUID() }), closed = task('Finished task', { status: 'completed', evidence: 'Done' });
    server(role, [own, other, closed]);
    const view = await open(await phone());
    try {
      await view.press('History');
      assert.ok(view.says('Finished task'));
      assert.deepEqual([own, other, closed].map(item => view.shows(done(item))), [...expected, false]);
    } finally { await view.close(); }
  });
}

test('an answer that the server took but the phone never heard of is not reported as a conflict', async () => {
  const weeding = task('Weed the rows'), api = server('worker', [weeding]), view = await open(await phone());
  try {
    api.state.loseAnswers = true;
    await view.press(done(weeding));
    await view.press('task-done-as-planned');
    assert.equal(api.state.tasks[0]!.status, 'completed', 'the server has it');
    assert.ok(view.says('Online · 1 Pending'), 'the phone does not know yet');
    assert.ok(view.says(english.savedLocally) && !view.says(english.conflictHint), 'there is nothing to review');
    await view.connect(false);
    api.state.loseAnswers = false;
    await view.connect(true);
    assert.equal(api.state.tasks[0]!.version, 2, 'it was saved once');
    assert.ok(view.says('Online'), 'nothing is waiting any more');
    assert.ok(view.says('Saved.') && !view.says(english.savedLocally));
  } finally { await view.close(); }
});

test('partly done leaves a blocked task blocked and keeps the reason, even when the answer is lost on the way', async () => {
  const repair = task('Repair the pump', { status: 'blocked', reason: 'Waiting for a spare part', version: 4 }), api = server('worker', [repair]), view = await open(await phone());
  try {
    await view.press(done(repair));
    await view.type('task-note', 'Pump is open');
    api.state.loseAnswers = true;
    await view.press('task-done-partly');
    assert.deepEqual(api.changes, [{ version: 4, evidence: 'Done partly: Pump is open' }]);
    await view.connect(false);
    api.state.loseAnswers = false;
    await view.connect(true);
    const { status, reason, evidence, version } = api.state.tasks[0]!;
    assert.deepEqual({ status, reason, evidence, version }, { status: 'blocked', reason: 'Waiting for a spare part', evidence: 'Done partly: Pump is open', version: 5 });
    assert.ok(view.says('Repair the pump') && view.says('Blocked') && view.says('Online'));
    await view.press(done(repair));
    await view.press('task-done-as-planned');
    assert.equal(api.state.tasks[0]!.status, 'completed');
  } finally { await view.close(); }
});

test('reviewing a partly done answer keeps the reason that someone else gave meanwhile', async () => {
  const repair = task('Repair the pump', { status: 'blocked', reason: 'Waiting for a spare part' }), api = server('worker', [repair]), view = await open(await phone());
  try {
    await view.connect(false);
    await view.press(done(repair));
    await view.press('task-done-partly');
    Object.assign(api.state.tasks[0]!, { version: 2, reason: 'The part comes on Friday' });
    await view.connect(true);
    assert.ok(view.says(english.conflictHint));
    await view.press('tab-more');
    await view.press('more-sync');
    await view.press(english.resolve);
    assert.ok(view.says('Done partly'));
    await view.press(english.applyReviewed);
    const { status, reason, evidence, version } = api.state.tasks[0]!;
    assert.deepEqual({ status, reason, evidence, version }, { status: 'blocked', reason: 'The part comes on Friday', evidence: 'Done partly', version: 3 });
    assert.ok(view.says('Online'));
  } finally { await view.close(); }
});

test('a finished task stays finished on the phone when the farm cannot be loaded again', async () => {
  const weeding = task('Weed the rows'), api = server('worker', [weeding]), view = await open(await phone());
  try {
    api.hold(call => call.method === 'GET' && call.path.startsWith(`/v1/farms/${api.farm.id}/`));
    await view.press(done(weeding));
    await view.press('task-done-as-planned');
    assert.equal(api.changes.length, 1);
    assert.ok(api.held.length, 'the fresh list has not arrived');
    assert.equal(view.says('Weed the rows'), false, 'the old list does not offer it a second time');
    await view.connect(false);
    api.hold(() => false);
    await act(async () => { for (const call of api.held) call.release(); });
    await settle();
    assert.equal(view.says('Weed the rows'), false);
  } finally { await view.close(); }
});

test('a task that someone else changed meanwhile still asks for a review', async () => {
  const weeding = task('Weed the rows'), api = server('worker', [weeding]), view = await open(await phone());
  try {
    await view.connect(false);
    await view.press(done(weeding));
    await view.press('task-done-as-planned');
    Object.assign(api.state.tasks[0]!, { version: 2, status: 'blocked', evidence: '' });
    await view.connect(true);
    assert.equal(api.state.tasks[0]!.status, 'blocked', 'nobody is overwritten');
    assert.ok(view.says(english.conflictHint));
    assert.ok(view.says('Online · 1 Pending'));
  } finally { await view.close(); }
});

test('another farm does not ask for the review of a change that belongs to the first one', async () => {
  const weeding = task('Weed the rows'), api = server('worker', [weeding]);
  api.state.farms.push(api.neighbour);
  const view = await open(await phone());
  try {
    api.hold(call => call.method === 'PATCH' && call.path.includes('/tasks/'));
    await view.press(done(weeding));
    await view.press('task-done-as-planned');
    Object.assign(api.state.tasks[0]!, { version: 2, status: 'blocked', reason: 'Too wet' });
    await view.press('Isolated test farm');
    await view.press('Second test farm');
    api.hold(() => false);
    for (const call of api.held) call.release();
    await settle();
    assert.equal(view.says(english.conflictHint), false);
    await view.press('Second test farm');
    await view.press('Isolated test farm');
    assert.ok(view.says('Online · 1 Pending'), 'the change itself is kept');
  } finally { await view.close(); }
});

test('the sheet closes when the task is finished by someone else or another farm is opened', async () => {
  const weeding = task('Weed the rows'), api = server('worker', [weeding]);
  api.state.farms.push(api.neighbour);
  const view = await open(await phone());
  try {
    await view.press(done(weeding));
    await view.press('Isolated test farm');
    await view.press('Second test farm');
    assert.deepEqual(answers.map(view.shows), [false, false], 'the other farm does not inherit the open sheet');
    await view.press('Second test farm');
    await view.press('Isolated test farm');
    assert.deepEqual(answers.map(view.shows), [false, false]);

    await view.press(done(weeding));
    assert.deepEqual(answers.map(view.shows), [true, true]);
    Object.assign(api.state.tasks[0]!, { version: 2, status: 'completed', evidence: 'Done' });
    await view.pullToRefresh();
    assert.deepEqual(answers.map(view.shows), [false, false]);
    // Opened again by a manager, the task waits for a new tap.
    Object.assign(api.state.tasks[0]!, { version: 3, status: 'started' });
    await view.pullToRefresh();
    assert.ok(view.shows(done(weeding)));
    assert.deepEqual(answers.map(view.shows), [false, false]);
    assert.equal(api.changes.length, 0);
  } finally { await view.close(); }
});

test('an answer given while the farm is still loading goes out as soon as that ends', async () => {
  const weeding = task('Weed the rows'), api = server('worker', [weeding]), view = await open(await phone());
  try {
    api.hold(call => call.path.endsWith('/projects'));
    await view.pullToRefresh();
    await view.press(done(weeding));
    await view.press('task-done-as-planned');
    assert.equal(api.changes.length, 0);
    api.hold(() => false);
    for (const call of api.held) call.release();
    await settle();
    assert.deepEqual(api.changes, [{ version: 1, status: 'completed', evidence: 'Done as planned' }]);
    assert.ok(view.says('Online'));
  } finally { await view.close(); }
});

test('a record that already names the task counts as its answer', async () => {
  const weeding = task('Weed the rows'), api = server('worker', [weeding]), repository = await phone(), record = workRecord(api.farm.id, weeding);
  await (await open(repository)).close();
  await repository.enqueue(record);
  const view = await open(repository, 'en', false);
  try {
    assert.equal(view.shows(done(weeding)), false);
    assert.ok(view.says(english.taskPending));
    // The server takes the record and finishes the task with it, but the fresh list does not arrive.
    api.hold(call => call.method === 'GET' && call.path.endsWith('/tasks'));
    await view.connect(true);
    assert.equal(api.state.tasks[0]!.evidence, `activity:${record.id}`);
    assert.ok(api.held.length && view.says('Online'));
    assert.equal(view.says('Weed the rows'), false, 'the finished task is not offered a second time');
    const saved = (await repository.snapshot(api.farm.id))!.tasks[0]!;
    assert.deepEqual([saved.status, saved.evidence, saved.version], ['completed', `activity:${record.id}`, 2]);
  } finally { api.hold(() => false); for (const call of api.held) call.release(); await view.close(); }
});

test('a record that the server refuses leaves its task open to be finished or edited', async () => {
  const weeding = task('Weed the rows'), api = server('worker', [weeding]), repository = await phone();
  await (await open(repository)).close();
  await repository.enqueue(workRecord(api.farm.id, weeding));
  api.state.refuseRecords = 'insufficient_stock';
  const view = await open(repository);
  try {
    assert.ok(view.says('Online · 1 Pending') && view.says(english.conflictHint), 'the record asks for a review');
    assert.equal(view.says(english.taskPending), false, 'nothing about the task is waiting');
    assert.ok(view.shows('Edit'));
    await view.press(done(weeding));
    await view.press('task-done-as-planned');
    assert.equal(api.state.tasks[0]!.status, 'completed');
    assert.equal((await repository.mutations(api.farm.id)).length, 1, 'the refused record is still there');
  } finally { await view.close(); }
});

test('files that somebody asked to send while the farm was loading are sent too, saved work alone leaves them', async () => {
  const weeding = task('Weed the rows'), api = server('worker', [weeding]), repository = await phone(), record = workRecord(api.farm.id, weeding);
  let work!: Workspace, root!: ReactTestRenderer;
  const Probe = () => { work = useWorkspace(session, repository, 'en', () => assert.fail('no request in these tests is unauthorized')); return null; };
  await repository.attach(attachment(record));
  await repository.enqueue(record);
  await act(async () => { connection(true); root = create(React.createElement(Probe)); });
  await settle();
  const whileLoading = async (action: () => Promise<unknown>) => {
    api.hold(call => call.path.endsWith('/projects'));
    await act(async () => { void work.refresh(); });
    await settle();
    let ended = false;
    await act(async () => { void action().then(() => { ended = true; }); });
    api.hold(() => false);
    for (const call of api.held) call.release();
    await settle();
    assert.ok(ended);
  };
  try {
    assert.equal(work.dataSaver, true);
    await whileLoading(() => work.sync());
    assert.equal(api.sent('/media').length, 0, 'mobile data is not used for files unasked');
    let sentBefore = -1;
    await whileLoading(async () => { await work.sync(true); sentBefore = api.sent('/media').length; });
    assert.equal(sentBefore, 1, 'whoever asked can read the list of files again');
    assert.equal((await repository.attachments(api.farm.id))[0]!.state, 'synced');

    // Another farm is opened meanwhile: nobody asked for its files.
    api.state.farms.push(api.neighbour);
    await act(async () => { await work.refresh(); });
    await repository.attach({ ...attachment(record), farmId: api.neighbour.id, activityId: undefined, assetId: randomUUID(), state: 'pending' });
    await whileLoading(async () => { const asked = work.sync(true); void work.selectFarm(api.neighbour.id); await asked; });
    assert.equal(work.farmId, api.neighbour.id);
    assert.equal(api.sent('/media').length, 1);

    await whileLoading(async () => { const asked = work.sync(true); connection(false); await asked; });
    assert.equal((work.error as Error).message, 'onlineRequired', 'the files were asked for, so the person hears that they stay here');
  } finally { await settle(); await act(async () => { root.unmount(); }); await repository.close(); }
});

test('a record saved on a good connection is not said to be sent later', async () => {
  const api = server('owner', []), view = await open(await phone());
  api.state.projects.push({ id: randomUUID(), name: 'Maize', enterprise_type: 'crop', version: 1 });
  try {
    await view.pullToRefresh();
    await view.press('tab-record');
    await view.type('record-note', 'Weeded');
    await view.press('record-save');
    assert.equal(api.sent('/activities').length, 1);
    assert.ok(view.says('Saved.') && !view.says(english.savedLocally));
    await view.connect(false);
    await view.type('record-note', 'Watered');
    await view.press('record-save');
    assert.ok(view.says(english.savedLocally) && !view.says('Saved.'));

    // A form that also works offline says so under its button only once it has saved something, and until that is sent.
    await view.press('tab-more');
    await view.press('more-weather');
    assert.ok(!view.sheet.includes(english.savedLocally), 'nothing of this form is saved yet, although a record waits');
    await view.press('form-kind'); await view.press('Rainfall');
    await view.type('form-value', '12');
    await view.type('form-unit', 'mm');
    assert.ok(!view.sheet.includes(english.savedLocally));
    await view.press('Save');
    assert.ok(view.sheet.includes(english.savedLocally));
    await view.connect(true);
    assert.equal(api.sent('/activities').length, 2);
    assert.deepEqual(api.sent('/weather/observations').map(body => [body!.kind, body!.value]), [['rainfall', 12]]);
    assert.ok(view.shows('Close') && !view.says(english.savedLocally));
  } finally { await view.close(); }
});

test('tasks finished on a weak signal reach the farm by themselves, once and in order, and a dead connection is left in peace', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tasks = ['Weed', 'Water', 'Feed', 'Scout', 'Mulch', 'Prune'].map(title => task(title)), api = server('worker', tasks), view = await open(await phone());
  try {
    signal = false; // Nothing gets through, but the phone goes on saying that it is online.
    for (const item of tasks) { await view.press(done(item)); await view.press('task-done-as-planned'); }
    assert.ok(view.says('Online · 6 Pending') && view.says(english.savedLocally) && view.says(english.request_failed));
    await view.press('tab-record');
    const before = api.calls.length;
    await pass(t, 60);
    const tried = api.calls.slice(before);
    assert.ok(tried.length >= 5 && tried.length <= 10, `${tried.length} requests in an hour`);
    assert.ok(tried.every(call => call.path.endsWith(tasks[0]!.id)), 'a try ends with the first change that does not get through');
    assert.ok(!view.says(english.savedLocally), 'these tries say nothing');

    signal = true;
    const back = api.calls.length;
    await pass(t, 8);
    assert.deepEqual(api.calls.slice(back).filter(call => call.method === 'PATCH').map(call => call.path.split('/').at(-1)), tasks.map(item => item.id));
    assert.deepEqual(api.state.tasks.map(item => [item.status, item.version]), tasks.map(() => ['completed', 2]));
    assert.ok(api.calls.slice(back).some(call => call.method === 'GET' && call.path.endsWith('/tasks')), 'the farm is loaded again');
    assert.ok(view.says('Online') && !view.says(english.request_failed));
    const sent = api.calls.length;
    await pass(t, 60);
    assert.equal(api.calls.length, sent, 'with nothing left to send the phone is quiet');
  } finally { await view.close(); }
});

test('a server in trouble is asked again seldom, its errors do not use up the five tries, and the work arrives when it is well', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tasks = ['Weed', 'Water'].map(title => task(title)), api = server('worker', tasks), repository = await phone(), view = await open(repository);
  const tries = async () => (await repository.mutations(api.farm.id)).map(item => [item.state, item.attempts]);
  try {
    api.state.fail = path => path.includes('/tasks/') ? [503, 'unavailable'] : undefined;
    for (const item of tasks) { await view.press(done(item)); await view.press('task-done-as-planned'); }
    assert.ok(view.says('Online · 2 Pending') && view.says(english.savedLocally));
    const before = api.changes.length, counted = await tries();
    await pass(t, 7);
    assert.equal(api.changes.length, before, 'it is left in peace at first');
    await pass(t, 73);
    assert.equal(api.changes.length, before + 10, 'once in eight minutes, and only the oldest change');
    assert.deepEqual(await tries(), counted);
    assert.ok(view.says(english.savedLocally), 'and that is still true');
    api.state.fail = undefined;
    await pass(t, 8);
    assert.deepEqual(api.state.tasks.map(item => [item.status, item.version]), tasks.map(() => ['completed', 2]));
    assert.ok(view.says('Online') && view.says('Saved.'));
  } finally { await view.close(); }
});

/**
 * Every state that unsent work can be in, reached the way it happens on a phone, once for a field record that names a task
 * and once for a tap on Done. "older" rows were written by an app that did not note down a refusal.
 */
type Place = { api: Server; save: () => Promise<void>; connect: (value: boolean) => Promise<void>; press: (name: string) => Promise<void>; reopen: (connected: boolean) => Promise<void>; older: (lastError: string, attempts: number) => Promise<void> };
const failing = (status: number, error: string) => async ({ api, save }: Place) => { api.state.fail = path => /activities$|tasks\//.test(path) ? [status, error] : undefined; await save(); };
const older = (lastError: string, attempts: number) => async (place: Place) => { await place.connect(false); await place.save(); await place.older(lastError, attempts); };
const states: [state: string, reach: (place: Place) => Promise<void>, expected: { waiting: boolean; recordHolds: boolean; changeHolds: boolean; byItself: boolean; note: 'savedLocally' | 'conflictHint' | 'none' }][] = [
  ['pending, no signal', async place => { await place.connect(false); await place.save(); },
    { waiting: true, recordHolds: true, changeHolds: true, byItself: true, note: 'savedLocally' }],
  ['pending, never answered', async place => { signal = false; await place.save(); },
    { waiting: true, recordHolds: true, changeHolds: true, byItself: true, note: 'savedLocally' }],
  ['pending after a server error', failing(503, 'unavailable'),
    { waiting: true, recordHolds: true, changeHolds: true, byItself: true, note: 'savedLocally' }],
  ['pending after the session ended', async place => { await failing(401, 'unauthorized')(place); await place.reopen(false); },
    { waiting: true, recordHolds: true, changeHolds: true, byItself: true, note: 'none' }],
  ['blocked after five server errors', async place => { await failing(500, 'internal_error')(place); for (let turn = 0; turn < 4; turn++) await place.press('Synchronize now'); },
    { waiting: true, recordHolds: true, changeHolds: true, byItself: false, note: 'conflictHint' }],
  ['blocked, refused', failing(403, 'forbidden'),
    { waiting: true, recordHolds: false, changeHolds: true, byItself: false, note: 'conflictHint' }],
  ['conflict', failing(409, 'version_conflict'),
    { waiting: true, recordHolds: false, changeHolds: true, byItself: false, note: 'conflictHint' }],
  ['resolved', async place => { await failing(409, 'version_conflict')(place); for (const name of ['tab-more', 'more-sync', english.resolve, english.keepServer, 'Close', 'tab-today']) await place.press(name); },
    { waiting: false, recordHolds: false, changeHolds: false, byItself: false, note: 'none' }],
  ['blocked, access revoked', async place => { await place.connect(false); await place.save(); place.api.state.farms = []; await place.connect(true); place.api.state.farms = [place.api.farm]; await place.reopen(true); },
    { waiting: true, recordHolds: false, changeHolds: false, byItself: false, note: 'none' }],
  ['older row, no connection', older('network_error', 5),
    { waiting: true, recordHolds: true, changeHolds: true, byItself: true, note: 'none' }],
  ['older row, session ended', older('unauthorized', 1),
    { waiting: true, recordHolds: true, changeHolds: true, byItself: true, note: 'none' }],
  ['older row, five server errors', older('internal_error', 5),
    { waiting: true, recordHolds: true, changeHolds: true, byItself: false, note: 'none' }],
  ['older row, refused', older('invalid_input', 1),
    { waiting: true, recordHolds: false, changeHolds: true, byItself: false, note: 'none' }],
];
for (const [state, reach, expected] of states) for (const kind of ['record', 'change'] as const) {
  test(`unsent ${kind}, ${state}: on screen, for its task and when everything is well again`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const project = { id: randomUUID(), name: 'Maize', enterprise_type: 'crop' as const, version: 1 };
    const weeding = task('Weed the rows', { project_id: project.id }), api = server('worker', [weeding]), repository = await phone();
    api.state.projects.push(project);
    let ended = false, view = await open(repository, 'en', true, () => { ended = true; });
    const reopen = async (connected: boolean) => { await view.close(); view = await open(repository, 'en', connected); };
    try {
      await reach({
        api, reopen, connect: value => view.connect(value), press: name => view.press(name),
        async save() {
          if (kind === 'change') { await view.press(done(weeding)); await view.press('task-done-as-planned'); return; }
          await view.press('tab-record');
          await view.type('record-note', 'Weeded');
          await view.press('—');
          await view.press('Weed the rows · Planned');
          await view.press('record-save');
        },
        /** The app is updated: the same saved work is opened by this version. */
        async older(lastError, attempts) {
          const { refused, ...row } = (await repository.mutations(api.farm.id))[0]!;
          await repository.updateMutation({ ...row, state: 'blocked', attempts, lastError });
          await repository.initialize();
          await reopen(false);
        },
      });
      assert.equal(ended, state.endsWith('the session ended') && !state.startsWith('older'));
      assert.equal(view.says('Online · 1 Pending') || view.says('Offline · 1 Pending'), expected.waiting);
      assert.deepEqual([english.savedLocally, english.conflictHint, 'Saved.'].filter(view.says), expected.note === 'none' ? [] : [english[expected.note]]);
      if (kind === 'record') await view.press('tab-today'); // Another tab starts without the note.
      const holds = kind === 'record' ? expected.recordHolds : expected.changeHolds;
      assert.deepEqual([view.says(english.taskPending), view.shows(done(weeding)), view.shows('Edit')], [holds, !holds, !holds]);

      // Everything is well again, and nobody touches the phone.
      api.state.fail = undefined;
      const before = api.calls.length;
      await view.connect(true);
      await pass(t, 10);
      assert.equal(api.calls.slice(before).filter(call => /activities$|tasks\//.test(call.path) && call.method !== 'GET').length, expected.byItself ? 1 : 0);
      assert.deepEqual([view.says('Online'), api.state.tasks[0]!.status], [expected.byItself || !expected.waiting, expected.byItself ? 'completed' : 'planned']);
      if (kind === 'change') assert.equal(view.says('Saved.'), expected.byItself && expected.note === 'savedLocally');
    } finally { await view.close(); }
  });
}

/** Open the list of unsent work under More and tap Retry there. */
async function retry(view: Awaited<ReturnType<typeof open>>) {
  await view.press('tab-more');
  await view.press('more-sync');
  await view.press('Retry');
  await view.press('Close');
  await view.press('tab-today');
}

/** Five server errors in a row. */
async function outage(view: Awaited<ReturnType<typeof open>>, api: Server) {
  api.state.fail = path => path.endsWith('/activities') ? [500, 'internal_error'] : undefined;
  for (let turn = 0; turn < 6; turn++) await view.press('Synchronize now');
  api.state.fail = undefined;
}

test('a record that got no answer from the server keeps its task until Retry delivers it', async () => {
  const weeding = task('Weed the rows'), api = server('worker', [weeding]), repository = await phone(), record = workRecord(api.farm.id, weeding);
  await (await open(repository)).close();
  await repository.enqueue(record);
  signal = false;
  const view = await open(repository, 'en', false);
  try {
    api.state.fail = () => [500, 'internal_error'];
    await view.connect(true);
    await outage(view, api);
    assert.equal((await repository.mutations(api.farm.id))[0]!.state, 'blocked');
    assert.ok(view.says(english.taskPending));
    assert.deepEqual([done(weeding), 'Edit'].map(view.shows), [false, false], 'for all the phone knows the record is on the farm');
    await retry(view);
    assert.equal(api.sent('/activities').length, 6, 'five tries and Retry');
    assert.equal(api.state.tasks[0]!.evidence, `activity:${record.id}`);
    assert.ok(view.says('Online'));
  } finally { await view.close(); }
});

test('a record that arrived without the phone hearing of it is repeated word for word, whatever happened to its task', async () => {
  const weeding = task('Weed the rows'), api = server('worker', [weeding]), repository = await phone(), record = workRecord(api.farm.id, weeding);
  await repository.enqueue(record);
  api.state.loseAnswers = true;
  const view = await open(repository);
  try {
    api.state.loseAnswers = false;
    await outage(view, api);
    assert.equal((await repository.mutations(api.farm.id))[0]!.state, 'blocked');
    await retry(view);
    assert.equal(api.sent('/activities').length, 7);
    assert.ok(api.sent('/activities').every(body => isDeepStrictEqual(body, record.body)));
    assert.equal(api.state.tasks[0]!.version, 2, 'it was saved once');
    assert.ok(view.says('Online'), 'and nobody is asked about it');
  } finally { await view.close(); }
});

for (const [signalNow, where] of [[true, 'online'], [false, 'without signal']] as const) {
  test(`a refused record whose task is finished meanwhile is delivered without the task, ${where}`, async () => {
    const weeding = task('Weed the rows'), api = server('worker', [weeding]), repository = await phone(), record = workRecord(api.farm.id, weeding);
    await repository.enqueue(record);
    api.state.refuseRecords = 'insufficient_stock';
    const view = await open(repository);
    try {
      await view.connect(signalNow);
      await view.press(done(weeding));
      await view.press('task-done-as-planned');
      api.state.refuseRecords = '';
      await retry(view);
      await view.connect(true);
      const { taskId, taskVersion, ...rest } = record.body;
      assert.ok(taskId && taskVersion);
      assert.deepEqual(api.sent('/activities'), [record.body, rest]);
      assert.deepEqual([api.state.tasks[0]!.evidence, api.state.tasks[0]!.version], ['Done as planned', 2], 'the answer stands');
      assert.deepEqual(await repository.mutations(api.farm.id), []);
      assert.ok(view.says('Online'));
    } finally { await view.close(); }
  });
}

test('a record whose task somebody else changed is delivered by Retry and leaves the task alone', async () => {
  const weeding = task('Weed the rows'), api = server('worker', [weeding]), repository = await phone(), record = workRecord(api.farm.id, weeding);
  await repository.enqueue(record);
  Object.assign(api.state.tasks[0]!, { version: 2, status: 'blocked', reason: 'Too wet' });
  const view = await open(repository);
  try {
    assert.ok(view.says(english.conflictHint) && view.shows(done(weeding)));
    await retry(view);
    assert.deepEqual(Object.keys(api.state.records), [record.id]);
    assert.deepEqual([api.state.tasks[0]!.status, api.state.tasks[0]!.version], ['blocked', 2]);
    assert.ok(view.says('Online'));
  } finally { await view.close(); }
});

test('a refused record still finishes its task by Retry when nothing else did', async () => {
  const weeding = task('Weed the rows'), api = server('worker', [weeding]), repository = await phone(), record = workRecord(api.farm.id, weeding);
  await repository.enqueue(record);
  api.state.refuseRecords = 'insufficient_stock';
  const view = await open(repository);
  try {
    api.state.refuseRecords = '';
    await retry(view);
    assert.equal(api.state.tasks[0]!.evidence, `activity:${record.id}`);
    assert.ok(view.says('Online'));
  } finally { await view.close(); }
});

/** Save a field record with a photo on the Record screen. */
async function recordWithPhoto(view: Awaited<ReturnType<typeof open>>, repository: LocalRepository, farmId: string) {
  await view.press('tab-record');
  await view.type('record-note', 'Weeded');
  const draft = (await repository.draft(farmId))!;
  await repository.attach(attachment({ ...workRecord(farmId, task('Weed')), id: draft.id }));
  await view.press('record-save');
}

test('the note tells the truth about photos that wait for Wi-Fi, and they go out when it is there', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const api = server('owner', []), repository = await phone(), view = await open(repository);
  api.state.projects.push({ id: randomUUID(), name: 'Maize', enterprise_type: 'crop', version: 1 });
  try {
    await view.pullToRefresh();
    signal = false;
    await recordWithPhoto(view, repository, api.farm.id);
    assert.ok(view.says(english.savedLocally));
    signal = true;
    await pass(t, 1);
    assert.deepEqual([Object.keys(api.state.records).length, api.sent('/media').length], [1, 0], 'the record goes out by itself, its photo does not use mobile data');
    assert.ok(view.says('Saved. Photos and voice notes are sent on Wi-Fi.') && !view.says('Saved.'));
    await pass(t, 10);
    assert.equal(api.sent('/media').length, 0, 'mobile data is not used for files unasked');
    await view.connect('wifi');
    await pass(t, 1);
    assert.equal(api.sent('/media').length, 1);
    assert.ok(view.says('Saved.'));
  } finally { await view.close(); }
});

test('a file that is too much for the Wi-Fi stops after five tries and keeps no other file waiting', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const api = server('owner', []), repository = await phone(), view = await open(repository);
  api.state.projects.push({ id: randomUUID(), name: 'Maize', enterprise_type: 'crop', version: 1 });
  const uploads = (id: string) => api.sent('/media').filter(body => body!.id === id).length;
  try {
    const invoice = { ...attachment(workRecord(api.farm.id, task('Weed'))), activityId: undefined, assetId: randomUUID(), state: 'pending' as const };
    await repository.attach(invoice);
    api.state.tooHeavy = invoice.id;
    await view.connect('wifi');
    await view.pullToRefresh();
    await recordWithPhoto(view, repository, api.farm.id);
    const photo = (await repository.attachments(api.farm.id))[1]!;
    assert.deepEqual([uploads(invoice.id), uploads(photo.id), photo.state], [2, 1, 'synced']);
    assert.ok(!view.says(english.conflictHint));
    await pass(t, 120);
    assert.deepEqual([uploads(invoice.id), uploads(photo.id)], [5, 1]);
    assert.ok(view.says(english.conflictHint), 'now somebody has to look at it');
    const calls = api.calls.length;
    await pass(t, 60);
    assert.equal(api.calls.length, calls, 'then the phone is quiet');
    // On a better connection Retry sends it.
    api.state.tooHeavy = '';
    await view.press('tab-more');
    await view.press('more-sync');
    await view.press('Retry');
    await pass(t, 1);
    assert.deepEqual((await repository.attachments(api.farm.id)).map(item => item.state), ['synced', 'synced']);
  } finally { await view.close(); }
});

test('without data saving the photos of a record follow it on mobile data as soon as the signal is back', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const api = server('owner', []), repository = await phone();
  api.state.projects.push({ id: randomUUID(), name: 'Maize', enterprise_type: 'crop', version: 1 });
  await repository.setPreference('dataSaver', false);
  const view = await open(repository);
  try {
    signal = false;
    await recordWithPhoto(view, repository, api.farm.id);
    signal = true;
    await pass(t, 1);
    assert.deepEqual([Object.keys(api.state.records).length, api.sent('/media').length], [1, 1]);
    assert.ok(view.says('Online') && view.says('Saved.') && !view.says(english.request_failed));
  } finally { await view.close(); }
});

test('a photo that loses the connection asks for no review, one that is refused does', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const api = server('owner', []), repository = await phone(), view = await open(repository);
  api.state.projects.push({ id: randomUUID(), name: 'Maize', enterprise_type: 'crop', version: 1 });
  try {
    await view.connect('wifi');
    await view.pullToRefresh();
    api.hold(call => call.path.endsWith('/media'));
    await recordWithPhoto(view, repository, api.farm.id);
    signal = false;
    api.hold(() => false);
    for (const call of api.held) call.release();
    await settle();
    assert.ok(view.says(english.savedLocally) && !view.says(english.conflictHint));
    signal = true;
    await pass(t, 1);
    assert.equal((await repository.attachments(api.farm.id))[0]!.state, 'synced');
    assert.ok(view.says('Saved.') && !view.says(english.conflictHint));

    api.state.fail = path => path.endsWith('/media') ? [400, 'invalid_media'] : undefined;
    await recordWithPhoto(view, repository, api.farm.id);
    assert.ok(view.says(english.conflictHint));
  } finally { await view.close(); }
});

test('Shona and Ndebele farms keep the answer in their own words', async () => {
  for (const language of ['sn', 'nd'] as const) {
    const weeding = task('Weed the rows'), api = server('worker', [weeding]), view = await open(await phone(), language);
    try {
      await view.press(done(weeding));
      await view.press('task-done-as-planned');
      assert.deepEqual(api.changes, [{ version: 1, status: 'completed', evidence: completionText(language, 'doneAsPlanned') }]);
    } finally { await view.close(); }
  }
});
