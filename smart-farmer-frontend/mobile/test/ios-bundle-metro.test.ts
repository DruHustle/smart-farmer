import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { test } from 'node:test';

// Run 49034318880: Expo's launcher HEAD probe times out after 10 s, and the
// shortcut that answers it had forgotten the bundle type after the app's own
// multipart GET. The exact bundle path is fixed before the module loads.
const BUNDLE = '/index.bundle?platform=ios&dev=true&hot=false&lazy=true&transform.engine=hermes&transform.bytecode=1&transform.routerRoot=app&unstable_transformProfile=hermes-stable';
process.env.ONESA_IOS_ACCEPTANCE_BUNDLE_PATH = BUNDLE;
const require = createRequire(import.meta.url);
const { enhanceMiddleware, rememberedType } = require('../acceptance/ios-bundle-metro.cjs');

type Reply = { statusCode: number; type?: string };

function fakeMetro(replies: Reply[]) {
  const calls: string[] = [];
  const metro = (request: { method: string; url: string }, response: any) => {
    calls.push(`${request.method} ${request.url}`);
    const reply = replies.shift();
    assert.ok(reply, 'Metro was reached without a scripted reply');
    response.statusCode = reply.statusCode;
    if (reply.type) response.headers['content-type'] = reply.type;
    response.emit('finish');
  };
  return { metro, calls };
}

function fakeResponse() {
  const response: any = new EventEmitter();
  response.statusCode = 0;
  response.headers = {};
  response.written = null;
  response.getHeader = (name: string) => response.headers[name.toLowerCase()];
  response.writeHead = (statusCode: number, headers: Record<string, string>) => { response.written = { statusCode, headers }; };
  response.end = () => { response.ended = true; };
  return response;
}

function send(handler: any, method: string, url: string) {
  const response = fakeResponse();
  handler({ method, url }, response, () => { throw new Error('next() must not be reached'); });
  return response;
}

test('a launcher HEAD after the app multipart GET is answered without Metro', () => {
  const { metro, calls } = fakeMetro([
    { statusCode: 200, type: 'application/javascript; charset=UTF-8' },
    { statusCode: 200, type: 'multipart/mixed; boundary=3beqjf3laaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
  ]);
  const handler = enhanceMiddleware(metro);
  send(handler, 'GET', BUNDLE);
  send(handler, 'GET', BUNDLE);
  const head = send(handler, 'HEAD', BUNDLE);
  assert.deepEqual(head.written, { statusCode: 200, headers: { 'Content-Type': 'application/javascript; charset=UTF-8', 'Cache-Control': 'no-store' } });
  assert.equal(head.ended, true);
  assert.deepEqual(calls, [`GET ${BUNDLE}`, `GET ${BUNDLE}`]);
});

test('the first HEAD, a failed GET and any other URL still reach Metro', () => {
  const { metro, calls } = fakeMetro([
    { statusCode: 200, type: 'application/javascript' },
    { statusCode: 200, type: 'application/javascript' },
    { statusCode: 500, type: 'application/json' },
    { statusCode: 200, type: 'application/javascript' },
    { statusCode: 200, type: 'application/javascript' },
    { statusCode: 200, type: 'application/javascript' },
  ]);
  const handler = enhanceMiddleware(metro);
  assert.equal(send(handler, 'HEAD', BUNDLE).written, null);
  send(handler, 'GET', BUNDLE);
  assert.notEqual(send(handler, 'HEAD', BUNDLE).written, null);
  send(handler, 'GET', BUNDLE);
  assert.equal(send(handler, 'HEAD', BUNDLE).written, null, 'a failed build clears the shortcut');
  send(handler, 'GET', '/index.bundle?platform=android');
  assert.equal(send(handler, 'HEAD', '/index.bundle?platform=android').written, null);
  assert.equal(calls.length, 6);
});

test('the remembered type survives multipart and dies on failure', () => {
  assert.equal(rememberedType(undefined, 200, 'application/javascript; charset=UTF-8'), 'application/javascript; charset=UTF-8');
  assert.equal(rememberedType('text/javascript', 200, 'multipart/mixed; boundary=x'), 'text/javascript');
  assert.equal(rememberedType(undefined, 200, 'multipart/mixed; boundary=x'), undefined);
  assert.equal(rememberedType('text/javascript', 500, 'application/javascript'), undefined);
  assert.equal(rememberedType('text/javascript', 200, 'text/html'), undefined);
  assert.equal(rememberedType('text/javascript', 200, undefined), undefined);
});
