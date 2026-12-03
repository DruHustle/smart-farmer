import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createDeviceNetworkEvidence } from './network-evidence.mjs';

const fixture = (stage = 'config') => {
  const values = [], downstream = new EventEmitter(), upstream = new EventEmitter();
  createDeviceNetworkEvidence('farmer', line => values.push(line)).configProxy(stage, downstream, upstream);
  return { values, downstream, upstream };
};

test('distinguishes downstream closure before and after upstream headers', () => {
  const prior = fixture();
  prior.downstream.emit('close');
  assert.deepEqual(prior.values, ['ONESA_DEVICE_CONFIG_PROXY client-close pending']);
  const after = fixture();
  after.upstream.emit('response', Object.assign(new EventEmitter(), { statusCode: 200 }));
  after.downstream.emit('close');
  assert.deepEqual(after.values, ['ONESA_DEVICE_CONFIG_PROXY headers 200', 'ONESA_DEVICE_CONFIG_PROXY client-close headers']);
});

test('emits sanitized error categories and never records fabricated values', () => {
  const x = fixture();
  x.upstream.emit('error', { code: 'private value', message: 'never print' });
  x.downstream.emit('close');
  assert.deepEqual(x.values, ['ONESA_DEVICE_CONFIG_PROXY upstream-error other', 'ONESA_DEVICE_CONFIG_PROXY client-close error']);
  for (const [code, category] of [['ECONNRESET', 'reset'], ['ECONNREFUSED', 'refused'], ['ETIMEDOUT', 'timeout']]) {
    const y = fixture();
    y.upstream.emit('error', { code });
    assert.deepEqual(y.values, [`ONESA_DEVICE_CONFIG_PROXY upstream-error ${category}`]);
  }
});

test('retains partial response failure without falsely labeling successful completion', () => {
  const x = fixture(), reply = Object.assign(new EventEmitter(), { statusCode: 502 });
  x.upstream.emit('response', reply);
  reply.emit('aborted');
  x.downstream.writableFinished = true;
  x.downstream.emit('close');
  assert.deepEqual(x.values, ['ONESA_DEVICE_CONFIG_PROXY headers 502', 'ONESA_DEVICE_CONFIG_PROXY upstream-aborted']);
});

test('does not attach observers to unrelated requests', () => {
  const x = fixture('forum-feed'), reply = Object.assign(new EventEmitter(), { statusCode: 200 });
  x.upstream.emit('response', reply);
  reply.emit('aborted');
  x.downstream.emit('close');
  assert.deepEqual(x.values, []);
});
