import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {readPublicOnesaConfig} from '../src/onesa-config';

const origin = 'https://farmer.example.test';
const config = {clientId: 'fixture', issuer: 'https://id.example.test/', callback: origin + '/auth/onesa/callback'};
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status});

test('a real discovery GET that returns 503 recovers once the fixture is ready', async () => {
  const calls: string[] = [];
  const server = createServer((request, reply) => {
    calls.push(request.method + ' ' + request.url);
    const status = calls.length === 1 ? 503 : 200;
    reply.writeHead(status, {'content-type': 'application/json'});
    reply.end(JSON.stringify(status === 200 ? config : {error: 'warming_up'}));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    assert.deepEqual(await readPublicOnesaConfig('http://127.0.0.1:' + port, () => true), config);
    assert.deepEqual(calls, ['GET /v1/onesa/config', 'GET /v1/onesa/config']);
  } finally {server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));}
});

test('startup recovers from one network failure or temporary gateway response with public GET only', async t => {
  for (const first of [new TypeError('Network request failed'), new DOMException('timeout', 'AbortError'), response({}, 503)]) {
    let count = 0;
    const mock = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      assert.equal(url, origin + '/v1/onesa/config');
      assert.equal(init.method, 'GET'); assert.equal(init.body, undefined);
      assert.equal(new Headers(init.headers).get('authorization'), null);
      if (++count === 1) {if (first instanceof Error) throw first; return first;}
      return response(config);
    });
    try {assert.deepEqual(await readPublicOnesaConfig(origin, () => true), config); assert.equal(count, 2);}
    finally {mock.mock.restore();}
  }
});

test('denial, throttling, malformed configuration and a disabled authority are never retried', async t => {
  for (const result of [response({}, 401), response({}, 403), response({}, 429), new Response('invalid json'),
    response({enabled: false}), response({clientId: 'malformed'})]) {
    const mock = t.mock.method(globalThis, 'fetch', async () => result);
    try {
      const expected = await result.clone().text();
      if (!result.ok || expected === 'invalid json') await assert.rejects(readPublicOnesaConfig(origin, () => true));
      else assert.deepEqual(await readPublicOnesaConfig(origin, () => true), JSON.parse(expected));
      assert.equal(mock.mock.callCount(), 1);
    } finally {mock.mock.restore();}
  }
});

test('persistent network failure stops after the second attempt; leaving the screen stops pending discovery', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('Network request failed'); });
  await assert.rejects(readPublicOnesaConfig(origin, () => true)); assert.equal(mock.mock.callCount(), 2);
  let current = true;
  const reading = readPublicOnesaConfig(origin, () => current);
  await Promise.resolve(); current = false;
  await assert.rejects(reading); assert.equal(mock.mock.callCount(), 3);
});
