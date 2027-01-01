import { setConnected } from './native';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import React, { act, useLayoutEffect } from 'react';
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import type { BlockedAuthor, ForumEntry, ForumPage, ForumReport, ForumThread } from '../src/forum';
import { errorText } from '../src/i18n';
import { LocalRepository } from '../src/repository';
import { WorkspaceScreen } from '../src/screens/WorkspaceScreen';
import type { Farm, Role, Session } from '../src/types';
import { useWorkspace, type Workspace } from '../src/use-workspace';
import { TestDatabase } from './helpers';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const farm: Farm = { id: randomUUID(), name: 'Isolated test farm', timezone: 'Africa/Harare', role: 'owner' };
const session: Session = { token: 'synthetic-token', userId: randomUUID(), username: 'synthetic farmer', language: 'sn', expiresAt: '2099-01-01T00:00:00.000Z', origin: 'https://api.farm.test' };
const forum = `/v1/farms/${farm.id}/forum`;
const entry = (title: string, more: Partial<ForumEntry> = {}): ForumEntry => ({
  id: randomUUID(), kind: 'discussion', displayName: 'Synthetic author', title, topic: 'crops', body: 'Synthetic post.', status: 'visible', version: 1,
  createdAt: '2026-12-01T08:00:00.000Z', updatedAt: '2026-12-01T08:00:00.000Z', replyCount: 0, mine: false, canEdit: false, canModerate: false, ...more,
});

type Call = { method: string; path: string; query: URLSearchParams; body: Record<string, unknown> | undefined; held: boolean; release: (status?: number, error?: string) => void };

/** Answers the app's real API client. Calls that match hold() wait until the test releases them. */
function server() {
  const first = entry('Maize after the rain'), second = entry('Goat shelter');
  const neighbour: BlockedAuthor = { id: randomUUID(), displayName: 'Blocked neighbour' };
  const state = { role: 'owner' as Role, first, second, neighbour, blocked: [neighbour], replies: [] as ForumEntry[], blockedNext: null as string | null };
  const calls: Call[] = [];
  let hold: (call: Call) => boolean = () => false;
  function answer(call: Call): unknown {
    if (call.path === '/v1/farms') return { items: [{ ...farm, role: state.role }] };
    if (!call.path.startsWith(forum)) return { items: [] };
    const path = call.path.slice(forum.length);
    if (call.method === 'DELETE' && path.startsWith('/blocked-authors/')) { state.blocked = []; return undefined; }
    if (call.method === 'POST' && path === '/discussions') return entry(String(call.body?.title), { id: String(call.body?.id), mine: true });
    if (call.method !== 'GET') return undefined;
    if (path === '/blocked-authors') return (call.query.get('cursor') ? { items: [{ id: randomUUID(), displayName: 'Next neighbour' }], nextCursor: null } : { items: state.blocked, nextCursor: state.blockedNext }) satisfies ForumPage<BlockedAuthor>;
    if (path === '/reports') return { items: [], nextCursor: null } satisfies ForumPage<ForumReport>;
    if (path === '/discussions') return (call.query.get('cursor') ? { items: [second], nextCursor: null } : { items: [first], nextCursor: 'next-page' }) satisfies ForumPage<ForumEntry>;
    const id = path.slice('/discussions/'.length);
    return { discussion: id === first.id ? first : entry('Shared during the refresh', { id, mine: true }), replies: { items: state.replies, nextCursor: null } } satisfies ForumThread;
  }
  globalThis.fetch = (input, init) => new Promise<Response>(resolve => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method || 'GET', path: url.pathname, query: url.searchParams, held: false,
      body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined,
      release(status = 200, error = 'request_failed') {
        call.held = false;
        if (status >= 400) { resolve(Response.json({ error }, { status })); return; }
        const value = answer(call);
        resolve(value === undefined ? new Response(null, { status: 204 }) : Response.json(value));
      },
    };
    calls.push(call);
    if (hold(call)) call.held = true; else call.release();
  });
  return {
    state, calls,
    hold(matches: (call: Call) => boolean) { hold = matches; },
    sent: (method: string, path: string) => calls.filter(call => call.method === method && call.path === path),
    get held() { return calls.filter(call => call.held); },
  };
}
type Server = ReturnType<typeof server>;
const farmDownload = (call: Call) => call.path === `/v1/farms/${farm.id}/projects`;

/** Let every answer that is not held back reach React. */
async function settle() { await act(async () => { for (let turn = 0; turn < 25; turn++) await new Promise(done => setImmediate(done)); }); }

async function localFarm() {
  const database = new TestDatabase(':memory:'), repository = new LocalRepository(database);
  await repository.initialize();
  return { repository, close: () => repository.close() };
}

/** The real workspace with its real hook, opened on the community tab, after its first load. */
async function openCommunity(api: Server) {
  const local = await localFarm();
  await local.repository.setPreference('workspaceTab', 'forum');
  const ignore = () => undefined;
  const view = (nativeBusy: boolean) => React.createElement(WorkspaceScreen, {
    session, repository: local.repository, language: 'en', nativeBusy, onLanguage: ignore, onLogout: ignore, onLock: ignore, onNativePrompt: ignore,
    onExpired: () => assert.fail('no request in these tests is unauthorized'),
    onReauthenticate: async () => assert.fail('no action in these tests asks for a fresh sign-in'),
  });
  let root!: ReactTestRenderer;
  await act(async () => { setConnected(true); root = create(view(false)); });
  await settle();
  const host = (match: (props: ReactTestInstance['props'], type: string) => boolean) => root.root.findAll(node => typeof node.type === 'string' && match(node.props, node.type as string));
  const says = (node: ReactTestInstance, value: string) => node.findAll(({ type, props }) => type as unknown === 'Text' && [props.children].flat(9).join('') === value).length > 0;
  const find = (name: string) => host((props, type) => props.testID === name || type === 'Pressable' && props.accessibilityLabel === name);
  const control = (name: string) => { const [node] = find(name); assert.ok(node, `${name} is on screen`); return node; };
  const enabled = (name: string) => { const { props } = control(name); return !props.disabled && props.editable !== false; };
  const screen = {
    find, control, enabled,
    get syncBusy() { return control('workspace-sync').props.accessibilityState.busy as boolean; },
    text: (value: string) => says(root.root, value),
    formText: (value: string) => host((_, type) => type === 'Modal').some(sheet => says(sheet, value)),
    /** Like a finger: a disabled control does not hear it. Two touches can arrive before React has drawn the first. */
    async press(name: string, touches = 1) {
      const { props } = control(name);
      await act(async () => { if (!props.disabled) for (let touch = 0; touch < touches; touch++) props.onPress(); });
      await settle();
    },
    async type(name: string, value: string) { assert.ok(enabled(name), `${name} accepts text`); await act(async () => { control(name).props.onChangeText(value); }); },
    async agree(name: string) { assert.ok(enabled(name), `${name} can be switched`); await act(async () => { control(name).props.onValueChange(true); }); },
    async choose(name: string, option: string) { await screen.press(name); assert.ok(enabled(`${name}-option-${option}`), `${name} opened`); await screen.press(`${name}-option-${option}`); },
    async pullToRefresh() { await act(async () => { host((_, type) => type === 'RefreshControl')[0]!.props.onRefresh(); }); await settle(); },
    async connect(value: boolean) { await act(async () => { setConnected(value); }); await settle(); },
    async nativePrompt(value: boolean) { await act(async () => { root.update(view(value)); }); },
    async release(call: Call | undefined, status?: number, error?: string) { assert.ok(call?.held, 'the request is still waiting'); call.release(status, error); await settle(); },
    async writeDiscussion() {
      await screen.press('forum-new');
      await screen.type('forum-compose-name', 'Synthetic farmer');
      await screen.type('forum-compose-title', 'Shared during the refresh');
      await screen.type('forum-compose-body', 'Synthetic post.');
      await screen.agreeToShare();
    },
    async writeReply() {
      await screen.press('forum-reply');
      await screen.type('forum-compose-name', 'Synthetic farmer');
      await screen.type('forum-compose-body', 'Synthetic reply.');
      await screen.agreeToShare();
    },
    async agreeToShare() { await screen.agree('forum-accept-rules'); await screen.agree('forum-compose-consent'); },
    async close() {
      api.hold(() => false); for (const call of api.held) call.release();
      await settle(); await act(async () => { root.unmount(); }); await local.close();
    },
  };
  return screen;
}

// What a person can touch on the list of discussions. "Show more" is last: it goes away with the last page.
const listControls = ['forum-new', 'forum-mode', 'forum-filter-topic', 'forum-search', 'forum-search-submit', 'Show more'];
type Community = Awaited<ReturnType<typeof openCommunity>>;
const states = (view: Community, names = listControls) => names.map(name => view.enabled(name));
const all = (value: boolean, names = listControls) => names.map(() => value);

for (const [name, start] of [
  ['pull to refresh', (view: Community) => view.pullToRefresh()],
  ['the sync button', (view: Community) => view.press('workspace-sync')],
] as const) {
  test(`${name} reloads the farm without blocking the community`, async () => {
    const api = server(), view = await openCommunity(api);
    try {
      api.hold(farmDownload);
      await start(view);
      assert.equal(api.held.length, 1, 'the farm download is still running');
      assert.equal(view.syncBusy, true, 'the workspace still shows that it is busy');
      assert.deepEqual(states(view), all(true));

      await view.choose('forum-mode', 'mine');
      assert.equal(api.calls.at(-1)!.query.get('mine'), 'true');
      await view.choose('forum-filter-topic', 'crops');
      assert.equal(api.calls.at(-1)!.query.get('topic'), 'crops');
      await view.type('forum-search', ' maize ');
      await view.press('forum-search-submit');
      assert.equal(api.calls.at(-1)!.query.get('search'), 'maize');
      await view.press('Show more');
      assert.equal(api.calls.at(-1)!.query.get('cursor'), 'next-page');
      assert.ok(view.text(api.state.second.title!), 'the next page is shown');
      await view.press(`forum-open-${api.state.first.id}`);
      assert.deepEqual(states(view, ['forum-back', 'forum-reply']), [true, true]);
      await view.press('forum-back');

      await view.writeDiscussion();
      await view.press('forum-compose-submit', 2);
      assert.equal(api.sent('POST', `${forum}/discussions`).length, 1, 'one press or two, the post is sent once');
      assert.equal(view.find('forum-compose-submit').length, 0);
      assert.ok(view.text('Shared during the refresh'), 'the new discussion is open');
      assert.equal(api.held.length, 1, 'all of this happened before the farm finished loading');
    } finally { await view.close(); }
  });
}

test('the community waits for its own read, offline and native prompts as before', async () => {
  const api = server(), view = await openCommunity(api);
  try {
    api.hold(call => call.path === `${forum}/discussions`);
    await view.press('Show more');
    assert.deepEqual(states(view), all(false));
    await view.release(api.held[0]);
    assert.deepEqual(states(view, listControls.slice(0, -1)), all(true, listControls.slice(0, -1)));
    await view.nativePrompt(true);
    assert.equal(view.enabled('forum-new'), false);
    await view.nativePrompt(false);
    assert.equal(view.enabled('forum-new'), true);
  } finally { await view.close(); }
});

test('a farm refresh that ends first does not switch the controls back on during a community read', async () => {
  const api = server(), view = await openCommunity(api);
  try {
    api.hold(call => farmDownload(call) || call.path === `${forum}/discussions`);
    await view.press('Show more');
    await view.pullToRefresh();
    await view.release(api.held.find(farmDownload));
    assert.deepEqual(states(view), all(false));
    await view.release(api.held[0]);
    assert.equal(view.enabled('forum-new'), true);
  } finally { await view.close(); }
});

test('a read that hangs through a short connection loss does not hold the fresh list up', async () => {
  const api = server(), view = await openCommunity(api);
  try {
    api.hold(call => call.query.get('cursor') !== null);
    await view.press('Show more');
    await view.connect(false);
    await view.connect(true);
    assert.equal(api.held.length, 1, 'the old read still hangs');
    assert.ok(view.text(api.state.first.title!), 'the fresh list is shown');
    assert.deepEqual(states(view), all(true));
    assert.equal(view.syncBusy, false, 'it does not hold the rest of the workspace up either');
    await view.release(api.held[0]);
    assert.equal(view.text(api.state.second.title!), false, 'its late answer is not added');
    assert.deepEqual(states(view), all(true));
  } finally { await view.close(); }
});

test('another screen that still waits for its own request does not hold the community up', async () => {
  const api = server(), view = await openCommunity(api);
  try {
    api.hold(call => call.method === 'POST');
    await view.press('tab-more');
    await view.press('more-team');
    await view.press('Invite someone');
    await view.press('sheet-close');
    await view.press('tab-forum');
    assert.equal(api.held.length, 1, 'the invitation is still being sent');
    assert.deepEqual(states(view), all(true));
    await view.press(`forum-open-${api.state.first.id}`);
    assert.equal(view.enabled('forum-reply'), true);
  } finally { await view.close(); }
});

test('reading in the community does not end the sync button while the farm still loads', async () => {
  const api = server(), view = await openCommunity(api);
  try {
    api.hold(farmDownload);
    await view.press('workspace-sync');
    await view.press(`forum-open-${api.state.first.id}`);
    assert.equal(view.syncBusy, true);
    await view.press('workspace-sync');
    assert.equal(api.held.length, 1, 'no second farm download starts');
    await view.release(api.held[0]);
    assert.equal(view.syncBusy, false);
  } finally { await view.close(); }
});

test('the newest read wins: an older answer cannot undo a reply or repeat a page', async () => {
  const api = server(), view = await openCommunity(api), id = api.state.first.id, path = `${forum}/discussions/${id}`;
  try {
    await view.press(`forum-open-${id}`);
    await view.writeReply();
    api.hold(call => call.method === 'POST');
    await view.press('forum-compose-submit');
    await view.connect(false);
    api.hold(call => call.method === 'POST' || call.path === path);
    await view.connect(true);
    const before = api.held.find(call => call.path === path)!, old = before.release;
    await view.release(api.held.find(call => call.method === 'POST'));
    const after = api.held.find(call => call.path === path && call !== before)!;
    assert.ok(after, 'the discussion is read again after the reply');
    api.state.replies = [entry('', { kind: 'reply', body: 'Synthetic reply.', mine: true })];
    await view.release(after);
    assert.ok(view.text('Synthetic reply.'));
    api.state.replies = [];
    await act(async () => old());
    await settle();
    assert.ok(view.text('Synthetic reply.'), 'the older answer arrives last and is not shown');
    assert.equal(view.enabled('forum-reply'), true);

    api.hold(() => false);
    await view.press('forum-back');
    api.state.blockedNext = 'next-page';
    await view.choose('forum-mode', 'blocked');
    await view.press('Show more', 2);
    assert.equal(view.find('Unblock author').length, 2, 'two touches on "Show more" add the next page once');
  } finally { await view.close(); }
});

test('once a reply is sent, a read that hangs through a short connection loss does not hold the controls up', async () => {
  const api = server(), view = await openCommunity(api), id = api.state.first.id, controls = ['forum-new', 'forum-back', 'forum-reply'];
  try {
    await view.press(`forum-open-${id}`);
    await view.writeReply();
    api.hold(call => call.path === `${forum}/discussions/${id}`);
    await view.press('forum-compose-submit');
    assert.equal(view.find('forum-compose-submit').length, 0, 'the reply was accepted');
    assert.deepEqual(states(view, controls), all(false, controls), 'the discussion is being read again');
    assert.ok(view.text('Loading…'));
    await view.connect(false);
    api.hold(() => false);
    await view.connect(true);
    assert.equal(api.held.length, 1, 'the old read still hangs');
    assert.deepEqual(states(view, controls), all(true, controls));
    api.hold(call => call.method === 'POST');
    await view.writeReply();
    await view.press('forum-compose-submit');
    await view.release(api.held.find(call => call.method === 'GET'));
    assert.equal(view.enabled('forum-compose-submit'), false, 'the old read does not release the next reply');
  } finally { await view.close(); }
});

test('a post that is accepted while the phone is offline opens after the connection returns', async () => {
  const api = server(), view = await openCommunity(api);
  try {
    await view.writeDiscussion();
    api.hold(call => call.method === 'POST');
    await view.press('forum-compose-submit');
    await view.connect(false);
    await view.release(api.held[0]);
    assert.equal(view.find('forum-compose-submit').length, 0);
    assert.equal(view.text('Shared during the refresh'), false, 'nothing is shown while offline');
    await view.connect(true);
    assert.ok(view.text('Shared during the refresh'), 'the new discussion is open');
    assert.equal(view.enabled('forum-back'), true);
    assert.equal(api.sent('POST', `${forum}/discussions`).length, 1);
  } finally { await view.close(); }
});

test('an invitation is sent once, also when the connection returns and the farm reloads in between', async () => {
  const api = server(), view = await openCommunity(api), path = `/v1/farms/${farm.id}/invitations`;
  try {
    api.hold(call => farmDownload(call) || call.method === 'POST');
    await view.press('tab-more');
    await view.press('more-team');
    await view.press('Invite someone');
    await view.connect(false);
    await view.connect(true);
    await view.release(api.held.find(farmDownload));
    await view.press('Invite someone');
    assert.equal(api.sent('POST', path).length, 1);
    await view.release(api.held.find(call => call.method === 'POST'));
    assert.equal(view.enabled('Invite someone'), true);
  } finally { await view.close(); }
});

test('a farm refresh that ends first does not release a discussion that is still being sent', async () => {
  const api = server(), view = await openCommunity(api);
  try {
    // The connection returns while a post is being written: the farm and the
    // community load together and the community is ready first.
    await view.writeDiscussion();
    await view.connect(false);
    api.hold(farmDownload);
    await view.connect(true);
    await view.agreeToShare();
    api.hold(call => farmDownload(call) || call.method === 'POST');
    await view.press('forum-compose-submit');
    const post = api.held.find(call => call.method === 'POST');
    await view.release(api.held.find(farmDownload));
    assert.deepEqual(states(view), all(false));
    assert.equal(view.enabled('forum-compose-submit'), false);
    await view.press('sheet-close');
    assert.equal(view.find('forum-compose-submit').length, 1, 'the form stays open while it is being sent');
    await view.release(post);
    assert.equal(view.find('forum-compose-submit').length, 0);
    assert.equal(api.sent('POST', `${forum}/discussions`).length, 1);
  } finally { await view.close(); }
});

test('unblocking an author is sent once, also when a farm refresh ends in between', async () => {
  const api = server(), view = await openCommunity(api), path = `${forum}/blocked-authors/${api.state.neighbour.id}`;
  try {
    await view.choose('forum-mode', 'blocked');
    await view.connect(false);
    api.hold(farmDownload);
    await view.connect(true);
    api.hold(call => farmDownload(call) || call.method === 'DELETE');
    await view.press('Unblock author');
    const request = api.held.find(call => call.method === 'DELETE');
    await view.release(api.held.find(farmDownload));
    await view.press('Unblock author');
    assert.equal(api.sent('DELETE', path).length, 1);
    await view.release(request);
    assert.ok(view.text('You haven’t blocked anyone.'), 'the list was read again');
  } finally { await view.close(); }
});

test('a double press unblocks once, and a failed unblock can be tried again', async () => {
  const api = server(), view = await openCommunity(api), path = `${forum}/blocked-authors/${api.state.neighbour.id}`;
  try {
    await view.choose('forum-mode', 'blocked');
    api.hold(call => call.method === 'DELETE');
    await view.press('Unblock author', 2);
    assert.equal(api.sent('DELETE', path).length, 1);
    await view.release(api.held[0], 503);
    assert.equal(view.enabled('Unblock author'), true);
    api.hold(() => false);
    await view.press('Unblock author', 2);
    assert.equal(api.sent('DELETE', path).length, 2);
    assert.ok(view.text('You haven’t blocked anyone.'));
  } finally { await view.close(); }
});

test('a double press on a decision sends one request', async () => {
  const api = server(), view = await openCommunity(api), id = api.state.first.id;
  try {
    api.hold(farmDownload);
    await view.pullToRefresh();
    await view.press(`forum-block-${id}`);
    await view.agree('forum-action-consent');
    await view.press('forum-action-submit', 2);
    assert.equal(api.sent('PUT', `${forum}/entries/${id}/author-block`).length, 1);
    assert.equal(view.find('forum-action-submit').length, 0);
  } finally { await view.close(); }
});

test('both sheets close during a farm refresh, but not while they send', async () => {
  const api = server(), view = await openCommunity(api), id = api.state.first.id;
  try {
    api.hold(call => farmDownload(call) || call.method !== 'GET');
    for (const [open, submit] of [
      [() => view.press('forum-new'), 'forum-compose-submit'],
      [() => view.press(`forum-report-${id}`), 'forum-action-submit'],
    ] as const) {
      await open();
      await view.pullToRefresh();
      assert.equal(view.find(submit).length, 1);
      await view.press('sheet-close');
      assert.equal(view.find(submit).length, 0, `${submit} closed during the refresh`);
      await view.release(api.held[0]);
    }
    await view.writeDiscussion();
    await view.press('forum-compose-submit');
    await view.press('sheet-close');
    assert.equal(view.find('forum-compose-submit').length, 1);
    await view.release(api.held[0], 503);
    assert.equal(view.find('forum-compose-error').length, 1);
    await view.press('sheet-close');
    assert.equal(view.find('forum-compose-submit').length, 0, 'after a failure the form can be closed again');
    await view.press(`forum-report-${id}`);
    await view.agree('forum-action-consent');
    await view.press('forum-action-submit');
    await view.press('sheet-close');
    assert.equal(view.find('forum-action-submit').length, 1);
  } finally { await view.close(); }
});

test('a farm refresh that fails does not look like a failed post, and a refused post keeps its reason', async () => {
  const api = server(), view = await openCommunity(api), id = api.state.first.id;
  const refreshFailed = errorText('en', new Error('request_failed')), refused = errorText('en', new Error('rate_limited'));
  try {
    api.hold(call => farmDownload(call) || call.method !== 'GET');
    for (const [fill, submit] of [
      [() => view.writeDiscussion(), 'forum-compose-submit'],
      [async () => { await view.press(`forum-report-${id}`); await view.agree('forum-action-consent'); }, 'forum-action-submit'],
    ] as const) {
      await view.pullToRefresh();
      await fill();
      await view.release(api.held[0], 503);
      assert.ok(view.text(refreshFailed), 'the workspace says that the refresh failed');
      assert.equal(view.formText(refreshFailed), false, 'nothing was sent from the form yet');
      await view.press('sheet-close');

      await view.pullToRefresh();
      await fill();
      await view.press(submit);
      await view.release(api.held.find(call => call.method === 'POST'), 429, 'rate_limited');
      assert.ok(view.formText(refused));
      await view.release(api.held[0], 503);
      assert.ok(view.formText(refused), 'the reason is still there when the refresh fails too');
      assert.equal(view.formText(refreshFailed), false);
      await view.press('sheet-close');
      await view.press('forum-new');
      assert.equal(view.formText(refused), false, 'the next form starts without it');
      await view.press('sheet-close');
    }
  } finally { await view.close(); }
});

test('offline still hides the community and every control waits for the fresh read', async () => {
  const api = server(), view = await openCommunity(api), id = api.state.first.id;
  try {
    await view.press(`forum-open-${id}`);
    assert.ok(view.text(api.state.first.body));
    await view.connect(false);
    assert.equal(view.text(api.state.first.body), false);
    assert.equal(view.find('forum-reply').length, 0);
    assert.deepEqual(states(view, listControls.slice(0, -1)), all(false, listControls.slice(0, -1)));
    const before = api.sent('GET', `${forum}/discussions/${id}`).length;
    api.hold(call => farmDownload(call) || call.path === `${forum}/discussions/${id}`);
    await view.connect(true);
    assert.equal(api.sent('GET', `${forum}/discussions/${id}`).length, before + 1, 'the same discussion is asked for again');
    assert.equal(view.text(api.state.first.body), false, 'nothing is shown from memory');
    await view.release(api.held.find(farmDownload));
    assert.equal(view.enabled('forum-new'), false, 'the farm being ready does not make the community ready');
    await view.release(api.held[0]);
    assert.ok(view.text(api.state.first.body));
    assert.deepEqual(states(view, ['forum-new', 'forum-back', 'forum-reply']), [true, true, true]);
  } finally { await view.close(); }
});

/** The hook alone, as the other screens see it. */
async function openWorkspace() {
  const local = await localFarm(), seen: boolean[] = [];
  let work!: Workspace, root!: ReactTestRenderer;
  function Screen() {
    const value = useWorkspace(session, local.repository, 'en', () => assert.fail('no request in these tests is unauthorized'));
    useLayoutEffect(() => { work = value; seen.push(value.busy); });
    return null;
  }
  await act(async () => { setConnected(true); root = create(React.createElement(Screen)); });
  await settle();
  const waiting: { resolve: () => void; reject: (error: Error) => void }[] = [];
  return {
    seen, waiting,
    get work() { return work; },
    async run(start: () => unknown) { await act(async () => { void start(); }); await settle(); },
    action: (options?: { background?: boolean }) => work.onlineAction(() => new Promise<void>((resolve, reject) => { waiting.push({ resolve, reject }); }), options),
    unmount: () => act(async () => { root.unmount(); }),
    close: local.close,
  };
}

test('busy ends with the last of a refresh, a sync and the online actions that overlap', async () => {
  const api = server(), view = await openWorkspace();
  try {
    assert.equal(view.work.busy, false);
    api.hold(farmDownload);
    for (const start of [() => view.work.refresh(), () => view.work.sync()]) {
      await view.run(start);
      assert.equal(view.work.busy, true);
      await view.run(() => api.held[0]!.release());
      assert.equal(view.work.busy, false);
    }
    // Whichever of the two ends first, the other one still counts.
    for (const refreshFirst of [true, false]) {
      await view.run(() => view.action());
      await view.run(() => view.work.refresh());
      const ends = [() => api.held[0]!.release(), () => view.waiting.at(-1)!.resolve()];
      await view.run(ends[refreshFirst ? 0 : 1]!);
      assert.equal(view.work.busy, true);
      await view.run(ends[refreshFirst ? 1 : 0]!);
      assert.equal(view.work.busy, false);
    }
    // A refresh inside an action, as after joining or creating a farm.
    api.hold(() => false);
    await view.run(() => view.work.onlineAction(() => view.work.refresh()));
    assert.equal(view.work.busy, false);
  } finally { await view.unmount(); await view.close(); }
});

test('busy survives a failed action, and a refused or background one does not start it', async () => {
  server(); const view = await openWorkspace();
  try {
    await view.run(() => view.action()); await view.run(() => view.action());
    await view.run(() => view.waiting[1]!.reject(new Error('synthetic failure')));
    assert.equal(view.work.busy, true);
    await view.run(() => view.waiting[0]!.resolve());
    assert.equal(view.work.busy, false);
    await view.run(() => view.action({ background: true }));
    assert.equal(view.waiting.length, 3);
    assert.equal(view.work.busy, false);
    await view.run(() => view.waiting[2]!.reject(new Error('synthetic failure')));
    assert.equal((view.work.error as Error).message, 'synthetic failure', 'a background read still reports why it failed');
    assert.equal(view.work.busy, false);
    await view.run(() => setConnected(false));
    await view.run(() => view.action());
    assert.equal(view.waiting.length, 3, 'an action refused offline never starts');
    assert.equal(view.work.busy, false);
  } finally { await view.unmount(); await view.close(); }
});

test('an action that ends after the workspace has closed changes nothing', async () => {
  server(); const view = await openWorkspace();
  await view.run(() => view.action());
  await view.unmount();
  const renders = view.seen.length;
  await view.run(() => view.waiting[0]!.resolve());
  assert.equal(view.seen.length, renders);
  await view.close();
});
