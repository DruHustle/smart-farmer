import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, symlinkSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInvoiceTrace, invoiceTraceEnabled, INVOICE_TRACE_LIMIT, type InvoiceStage, type InvoicePhase } from '../src/invoice-trace';

const require = createRequire(import.meta.url);
const { parseTrace, collect, LIMIT, MAX_FILE_INPUT, MAX_LINE } = require('../acceptance/invoice-phases.cjs');
const record = { at_ms: 1796181966000, sequence: 1, elapsed_ms: 0, stage: 'press', phase: 'received' };
const line = (value: unknown = record) => 'SF_INVOICE_TRACE ' + JSON.stringify(value);

test('invoice diagnostics require the exact isolated origin and explicit flag in either build mode', () => {
  assert.equal(invoiceTraceEnabled('1', 'http://127.0.0.1:3001'), true);
  for (const flag of [undefined, '', '0', 'true', '1 ']) assert.equal(invoiceTraceEnabled(flag, 'http://127.0.0.1:3001'), false);
  for (const origin of [undefined, 'https://farmer.example', 'https://127.0.0.1:3001', 'http://localhost:3001', 'http://127.0.0.1:3001/', 'http://127.0.0.1:3001?private=1']) assert.equal(invoiceTraceEnabled('1', origin), false);
  const code = `globalThis.__DEV__ = false; await import('./src/invoice-trace.ts');`;
  const run = (origin: string) => execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
    encoding: 'utf8', timeout: 5000, maxBuffer: 4096,
    env: { ...process.env, EXPO_PUBLIC_NATIVE_INVOICE_TRACE: '1', EXPO_PUBLIC_API_URL: origin },
  });
  assert.equal(parseTrace(run('http://127.0.0.1:3001').trim()).phase, 'ready');
  assert.equal(run('https://farmer.example'), '');
});

test('producer admits only fixed categories, caps output, bounds time and cannot throw into writes', () => {
  const output: string[] = []; let time = record.at_ms;
  const trace = createInvoiceTrace({ enabled: true, now: () => time, sink: value => output.push(value) });
  trace('private-document-value' as InvoiceStage, 'start');
  trace('press', 'private-error-value' as InvoicePhase);
  trace('press', 'received'); time += 9_000_000; trace('queue', 'start');
  time -= 10_000_000; trace('queue_read', 'complete');
  assert.deepEqual(parseTrace(output[0]), record);
  assert.equal(parseTrace(output[1]).elapsed_ms, 3_600_000);
  assert.equal(parseTrace(output[2]).elapsed_ms, 0);
  for (let i = 0; i < INVOICE_TRACE_LIMIT + 10; i++) trace('sync', 'complete');
  assert.equal(output.length, INVOICE_TRACE_LIMIT);
  assert.equal(parseTrace(output.at(-1)).phase, 'limit');
  assert.ok(!output.join('\n').includes('private-'));
  const failedSink = createInvoiceTrace({ enabled: true, sink: () => { throw Error('private-native-error'); } });
  assert.doesNotThrow(() => failedSink('queue', 'failed'));
  assert.doesNotThrow(() => createInvoiceTrace({ enabled: true, now: () => { throw Error('private-clock'); } })('queue', 'start'));
  for (const bad of [NaN, Infinity, -1, 10_000_000_000_000, 1.5]) createInvoiceTrace({ enabled: true, now: () => bad, sink: () => assert.fail('invalid clock emitted') })('queue', 'start');
  createInvoiceTrace({ enabled: false, now: () => assert.fail('disabled clock read'), sink: () => assert.fail('disabled output') })('press', 'received');
});

test('receipt parser rejects sensitive fields, invalid categories/bounds and surrounding raw content', () => {
  const secret = 'private-document-account-sql-and-event';
  assert.deepEqual(parseTrace(secret + " '" + line() + "'"), record);
  const variants = [
    { ...record, document: secret }, { ...record, error: secret }, { ...record, event: { value: secret } },
    { ...record, stage: secret }, { ...record, stage: ['press'] }, { ...record, phase: secret },
    { ...record, stage: 'queue_entry', phase: 'received' }, { ...record, stage: '__proto__' },
    { ...record, sequence: 0 }, { ...record, sequence: 65 }, { ...record, elapsed_ms: -1 },
    { ...record, elapsed_ms: 3_600_001 }, { ...record, at_ms: secret }, { ...record, at_ms: 1.5 },
  ];
  for (const value of variants) assert.equal(parseTrace(line(value)), undefined);
  for (const value of [line() + secret, line() + '\n' + secret, 'x'.repeat(MAX_LINE) + line(), line([record])]) assert.equal(parseTrace(value), undefined);
});

test('receipt collection deduplicates fixed facts and retains no unrelated log data or unsafe files', t => {
  const root = mkdtempSync(join(tmpdir(), 'invoice-observation-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = join(root, 'first.log'), second = join(root, 'second.log'), alias = join(root, 'alias.log');
  const secret = 'private-unrelated-native-log';
  writeFileSync(first, secret + '\n' + line() + '\n');
  writeFileSync(second, line() + '\n' + line({ ...record, sequence: 2, phase: 'complete' }) + '\n');
  const receipt = collect([first, second]);
  assert.equal(receipt.outcome, 'observed'); assert.equal(receipt.records.length, 2);
  assert.equal(JSON.stringify(receipt).includes(secret), false); assert.equal(JSON.stringify(receipt).includes(root), false);
  symlinkSync(first, alias); assert.equal(collect([alias]).unavailable_inputs, 1);
  rmSync(alias); linkSync(first, alias); assert.equal(collect([first]).unavailable_inputs, 1);
  assert.equal(collect([join(root, 'missing')]).outcome, 'inconclusive');
});

test('receipt input and output limits remain explicit and preserve bounded recent records', t => {
  const root = mkdtempSync(join(tmpdir(), 'invoice-observation-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'bounded.log');
  writeFileSync(path, 'x'.repeat(MAX_FILE_INPUT + 100) + '\n' + line() + '\n');
  const tail = collect([path]); assert.equal(tail.input_or_record_limit, true); assert.deepEqual(tail.records, [record]);
  writeFileSync(path, Array.from({ length: LIMIT + 30 }, (_, i) => line({ ...record, at_ms: record.at_ms + i })).join('\n'));
  const capped = collect([path]); assert.equal(capped.input_or_record_limit, true); assert.equal(capped.records.length, LIMIT);
  assert.equal(capped.records.at(-1).at_ms, record.at_ms + LIMIT + 29);
});

test('actual repository observations distinguish pending serialization/read/write without changing errors or SQL', () => {
  const code = `
    import assert from 'node:assert/strict';
    const observed = []; console.info = value => observed.push(value);
    const { LocalRepository } = await import('./src/repository.ts');
    const calls = []; let release; const gate = new Promise(done => release = done);
    const failure = new Error('private-database-detail'); const mode = process.argv[1];
    const db = {
      async runAsync(sql, ...params) { calls.push(sql); if (sql.startsWith('INSERT INTO preferences')) return gate; if (mode === 'write-fails') throw failure; assert.equal(JSON.parse(params[0]).state, 'pending'); },
      async getFirstAsync(sql) { calls.push(sql); if (mode === 'read-fails') throw failure; return {value: JSON.stringify({accountingDocument:true,state:'draft'})}; },
    };
    const repository = new LocalRepository(db);
    const held = repository.setPreference('synthetic', true);
    const queued = repository.queueAccountingDocument('11111111-2222-4333-8444-555555555555', '11111111-2222-4333-8444-666666666666');
    await Promise.resolve(); await Promise.resolve();
    assert.equal(observed.length, 1, 'only readiness can be emitted before serialized entry');
    release(); await held;
    let rejected = false; try { await queued; } catch (error) { assert.equal(error, failure); rejected = true; }
    console.log(JSON.stringify({ observed, calls, rejected }));
  `;
  for (const mode of ['success', 'read-fails', 'write-fails']) {
    const result = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code, mode], {
      encoding: 'utf8', timeout: 5000, maxBuffer: 16384,
      env: { ...process.env, EXPO_PUBLIC_NATIVE_INVOICE_TRACE: '1', EXPO_PUBLIC_API_URL: 'http://127.0.0.1:3001' },
    }));
    const phases = result.observed.map((value: string) => parseTrace(value)).map((value: { stage: string; phase: string }) => value.stage + ':' + value.phase);
    assert.deepEqual(phases, ['trace:ready', 'queue_entry:start', 'queue_read:start', ...(mode === 'read-fails' ? [] : ['queue_read:complete', 'queue_write:start']), ...(mode === 'success' ? ['queue_write:complete'] : [])]);
    assert.equal(result.rejected, mode !== 'success');
    assert.equal(result.calls.length, mode === 'read-fails' ? 2 : 3);
    assert.equal(result.calls[1], 'SELECT value FROM attachments WHERE farm_id = ? AND id = ?');
    if (mode !== 'read-fails') assert.equal(result.calls[2], 'UPDATE attachments SET value = ? WHERE id = ? AND farm_id = ?');
    assert.equal(JSON.stringify(result.observed).includes('private-database-detail'), false);
  }
});
