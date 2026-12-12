import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createApi, requestTimeoutMs } from '../src/api';

test('reads give up after twenty seconds and submitted writes after a minute', () => {
  assert.equal(requestTimeoutMs('GET'), 20_000);
  assert.equal(requestTimeoutMs('HEAD'), 20_000);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.equal(requestTimeoutMs(method), 60_000);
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
  const read = api.request('/v1/farms').catch(error => error);
  const [writeSignal, readSignal] = signals;
  assert.ok(writeSignal && readSignal && signals.length === 2);
  mock.timers.tick(20_000);
  assert.equal(writeSignal.aborted, false, 'the write still waits at 20 seconds');
  assert.equal(readSignal.aborted, true, 'the read has given up at 20 seconds');
  mock.timers.tick(39_999);
  assert.equal(writeSignal.aborted, false, 'the write still waits just short of a minute');
  mock.timers.tick(1);
  assert.equal(writeSignal.aborted, true, 'the write gives up after a minute');
  await Promise.all([write, read]);
});
