import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createApi, requestTimeoutMs } from '../src/api';

test('reads, ordinary writes and invitation acceptance keep separate deadlines', () => {
  assert.equal(requestTimeoutMs('GET', '/v1/farms'), 20_000);
  assert.equal(requestTimeoutMs('HEAD', '/v1/farms'), 20_000);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.equal(requestTimeoutMs(method, '/v1/sessions'), 60_000);
  }
  assert.equal(requestTimeoutMs('POST', '/v1/invitations/accept'), 120_000);
});

test('a submitted write is not abandoned while the server may still answer it', async t => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const signals: AbortSignal[] = [];
  // The server never answers; like real fetch, the fake rejects once aborted.
  const fetchMock = mock.method(globalThis, 'fetch', (_input: string | URL | Request, init?: RequestInit) => {
    const signal = init?.signal;
    if (signal) signals.push(signal);
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  });
  t.after(() => { fetchMock.mock.restore(); mock.timers.reset(); });
  const api = createApi('https://api.example.test');
  const write = api.request('/v1/sessions', 'POST', { username: 'synthetic' }).catch(error => error);
  const invitation = api.request('/v1/invitations/accept', 'POST', { token: 'synthetic' }).catch(error => error);
  const read = api.request('/v1/farms').catch(error => error);
  const [writeSignal, invitationSignal, readSignal] = signals;
  assert.ok(writeSignal && invitationSignal && readSignal && signals.length === 3);
  mock.timers.tick(20_000);
  assert.equal(writeSignal.aborted, false, 'the ordinary write still waits at 20 seconds');
  assert.equal(invitationSignal.aborted, false, 'invitation acceptance still waits at 20 seconds');
  assert.equal(readSignal.aborted, true, 'the read has given up at 20 seconds');
  mock.timers.tick(39_999);
  assert.equal(writeSignal.aborted, false, 'the ordinary write still waits just short of a minute');
  assert.equal(invitationSignal.aborted, false, 'invitation acceptance still waits just short of a minute');
  mock.timers.tick(1);
  assert.equal(writeSignal.aborted, true, 'the ordinary write gives up after a minute');
  assert.equal(invitationSignal.aborted, false, 'invitation acceptance keeps waiting after a minute');
  mock.timers.tick(59_999);
  assert.equal(invitationSignal.aborted, false, 'invitation acceptance still waits just short of two minutes');
  mock.timers.tick(1);
  assert.equal(invitationSignal.aborted, true, 'invitation acceptance gives up after two minutes');
  await Promise.all([write, invitation, read]);
});
