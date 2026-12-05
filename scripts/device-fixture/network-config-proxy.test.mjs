import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createDeviceNetworkEvidence, deviceNetworkStage } from './network-evidence.mjs';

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

test('records only the exact Portal authorize request lifecycle', () => {
  const path = '/api/v1/identity/auth';
  assert.equal(deviceNetworkStage('GET', path, true), 'authorize');
  assert.equal(deviceNetworkStage('POST', path, true), null);
  assert.equal(deviceNetworkStage('GET', path, false), null);
  assert.equal(deviceNetworkStage('GET', path + '?state=private', true), null);

  const values = [], downstream = Object.assign(new EventEmitter(), { statusCode: 303 });
  const times = [10, 30];
  const receipt = createDeviceNetworkEvidence('portal', line => values.push(line), () => times.shift());
  receipt.request('unknown', downstream);
  receipt.request('authorize', downstream);
  downstream.emit('close');
  downstream.emit('finish');
  assert.deepEqual(values, ['ONESA_DEVICE_NETWORK authorize start 0 0', 'ONESA_DEVICE_NETWORK authorize close 0 20']);
});

test('distinguishes the Portal resume redirect, token exchange and session check', () => {
  const issuer = '/api/v1/identity/';
  const values = [];
  const receipt = createDeviceNetworkEvidence('portal', line => values.push(line), () => 0);
  for (const [method, path, phase, status] of [
    ['GET', 'auth/public_case', 'authorize-resume', 303],
    ['POST', 'token', 'issuer-token', 400],
    ['POST', 'session', 'issuer-session', 200],
  ]) {
    assert.equal(deviceNetworkStage(method, issuer + path, true), phase);
    assert.equal(deviceNetworkStage(method, issuer + path, false), null);
    assert.equal(deviceNetworkStage(method, issuer + path + '/extra', true), null);
    const response = Object.assign(new EventEmitter(), { statusCode: status });
    receipt.request(phase, response);
    response.emit('finish');
    response.emit('close');
  }
  assert.equal(deviceNetworkStage('GET', issuer + 'token', true), null);
  assert.equal(deviceNetworkStage('POST', issuer + 'auth/public_case', true), null);
  assert.equal(deviceNetworkStage('GET', issuer + 'auth/short', true), null);
  assert.deepEqual(values, [
    'ONESA_DEVICE_NETWORK authorize-resume start 0 0', 'ONESA_DEVICE_NETWORK authorize-resume finish 303 0',
    'ONESA_DEVICE_NETWORK issuer-token start 0 0', 'ONESA_DEVICE_NETWORK issuer-token finish 400 0',
    'ONESA_DEVICE_NETWORK issuer-session start 0 0', 'ONESA_DEVICE_NETWORK issuer-session finish 200 0',
  ]);
});
