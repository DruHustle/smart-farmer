import assert from 'node:assert/strict';
import { test } from 'node:test';
import React, { act, useLayoutEffect, useState } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';
import type { LocalRepository } from '../src/repository';
import { useWorkspaceTab } from '../src/use-workspace-tab';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
type Tab = ReturnType<typeof useWorkspaceTab>[0];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function preferences() {
  const reads: ReturnType<typeof deferred<Tab | null>>[] = [];
  const writes: { key: string; value: unknown }[] = [];
  const repository = {
    preference(key: string) {
      assert.equal(key, 'workspaceTab');
      const read = deferred<Tab | null>(); reads.push(read);
      return read.promise;
    },
    async setPreference(key: string, value: unknown) { writes.push({ key, value }); },
  } as unknown as LocalRepository;
  return { repository, reads, writes };
}

// Only the preference I/O is controlled. React itself runs the real hook,
// effects, cleanup and conditional form mounting used by WorkspaceScreen.
async function mount(repository: LocalRepository, onError: (error: unknown) => void) {
  const committed: Tab[] = [];
  const forms = { mounted: 0, unmounted: 0 };
  let current!: ReturnType<typeof useWorkspaceTab>;
  let root!: ReactTestRenderer;
  function Form() {
    const [draft, setDraft] = useState('unsaved field work');
    useLayoutEffect(() => {
      forms.mounted++;
      return () => { forms.unmounted++; };
    }, []);
    return React.createElement('draft-form', { testID: 'workspace-draft', draft, onEdit: setDraft });
  }
  function Workspace(props: { repository: LocalRepository; onError: (error: unknown) => void }) {
    const state = useWorkspaceTab(props.repository, props.onError);
    useLayoutEffect(() => { current = state; committed.push(state[0]); });
    return state[0] === 'record' || state[0] === 'more'
      ? React.createElement(Form, { key: state[0] }) : null;
  }
  await act(async () => { root = create(React.createElement(Workspace, { repository, onError })); });
  return {
    committed, forms,
    get tab() { return current[0]; },
    get draft() { return root.root.findByProps({ testID: 'workspace-draft' }).props.draft as string; },
    async select(tab: Tab) { await act(async () => { current[1](tab); }); },
    async edit(draft: string) {
      await act(async () => { root.root.findByProps({ testID: 'workspace-draft' }).props.onEdit(draft); });
    },
    async update(nextRepository: LocalRepository, nextError: (error: unknown) => void) {
      await act(async () => { root.update(React.createElement(Workspace, { repository: nextRepository, onError: nextError })); });
    },
    async unmount() { await act(async () => { root.unmount(); }); },
  };
}

test('callback churn during native prompts preserves the mounted Record form and one hydration read', async () => {
  const local = preferences(); const errors: unknown[] = [];
  const view = await mount(local.repository, error => errors.push(error));
  try {
    await act(async () => { local.reads[0]!.resolve('record'); });
    await view.edit('unsaved camera note');
    const committed = view.committed.length;
    // nativeBusy true/false each re-render the parent with a fresh error callback.
    await view.update(local.repository, error => errors.push(error));
    await view.update(local.repository, error => errors.push(error));
    assert.equal(view.tab, 'record');
    assert.equal(view.draft, 'unsaved camera note');
    assert.equal(local.reads.length, 1, 'callback changes must not restart encrypted preference hydration');
    assert.deepEqual(view.forms, { mounted: 1, unmounted: 0 });
    assert.ok(view.committed.slice(committed).every(tab => tab === 'record'));
    assert.deepEqual(errors, []);
  } finally { await view.unmount(); }
});

test('same-account session-token replacement retains the open commissioning review', async () => {
  const local = preferences(); const expiredTokens: string[] = [];
  const oldToken = 'synthetic-old-token'; const nextToken = 'synthetic-new-token';
  const view = await mount(local.repository, () => expiredTokens.push(oldToken));
  try {
    await act(async () => { local.reads[0]!.resolve('more'); });
    await view.edit('reviewed checks and original request ID');
    // App retains this repository and workspace key while binding expiry to the new token.
    await view.update(local.repository, () => expiredTokens.push(nextToken));
    assert.equal(view.tab, 'more');
    assert.equal(view.draft, 'reviewed checks and original request ID');
    assert.equal(local.reads.length, 1);
    assert.deepEqual(view.forms, { mounted: 1, unmounted: 0 });
    assert.deepEqual(expiredTokens, [], 'a token change itself is not an expiry');
  } finally { await view.unmount(); }
});

test('a pending hydration failure reaches the current error handler without restarting its read', async () => {
  const local = preferences(); const previous: unknown[] = []; const current: unknown[] = [];
  const view = await mount(local.repository, error => previous.push(error));
  try {
    await view.update(local.repository, error => current.push(error));
    const failure = new Error('synthetic encrypted preference read failure');
    await act(async () => { local.reads[0]!.reject(failure); });
    assert.equal(local.reads.length, 1);
    assert.deepEqual(previous, []);
    assert.deepEqual(current, [failure]);
    assert.equal(view.tab, 'today');
  } finally { await view.unmount(); }
});

test('an explicit user selection wins over delayed hydration and a changed callback', async () => {
  const local = preferences(); const view = await mount(local.repository, () => undefined);
  try {
    await view.select('record');
    await view.edit('new unsaved draft');
    await view.update(local.repository, () => undefined);
    await act(async () => { local.reads[0]!.resolve('farm'); });
    assert.equal(view.tab, 'record');
    assert.equal(view.draft, 'new unsaved draft');
    assert.equal(local.reads.length, 1);
    assert.deepEqual(local.writes, [{ key: 'workspaceTab', value: 'record' }]);
    assert.deepEqual(view.forms, { mounted: 1, unmounted: 0 });
  } finally { await view.unmount(); }
});

test('a repository change resets and hydrates the new account while discarding old completion', async () => {
  const old = preferences(); const next = preferences(); const errors: unknown[] = [];
  const view = await mount(old.repository, error => errors.push(error));
  try {
    await view.select('more');
    await view.edit('private old-account review');
    await view.update(next.repository, error => errors.push(error));
    assert.equal(view.tab, 'today');
    assert.deepEqual(view.forms, { mounted: 1, unmounted: 1 });
    await act(async () => { old.reads[0]!.resolve('record'); });
    assert.equal(view.tab, 'today', 'late old-account preference must not select a new-account tab');
    await act(async () => { next.reads[0]!.resolve('farm'); });
    assert.equal(view.tab, 'farm');
    assert.equal(old.reads.length, 1); assert.equal(next.reads.length, 1);
    assert.deepEqual(errors, []);
  } finally { await view.unmount(); }
});

test('old-repository rejection and unmounted hydration cannot report into a current workspace', async () => {
  const old = preferences(); const next = preferences(); const errors: unknown[] = [];
  const view = await mount(old.repository, error => errors.push(error));
  await view.update(next.repository, error => errors.push(error));
  await act(async () => { old.reads[0]!.reject(new Error('stale account read')); });
  assert.deepEqual(errors, []);
  await view.unmount();
  const commits = view.committed.length;
  await act(async () => { next.reads[0]!.reject(new Error('unmounted account read')); });
  assert.deepEqual(errors, []);
  assert.equal(view.committed.length, commits);
});
