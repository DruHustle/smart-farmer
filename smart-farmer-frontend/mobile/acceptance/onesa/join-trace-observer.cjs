'use strict';

// Optional synthetic-simulator observation. Raw OS/JS text is never written.
const { spawn } = require('node:child_process');
const PREFIX = 'SF_SESSION_TRACE ';
const LIMIT = 128;
const MAX_LINE = 4096;
const MAX_INPUT = 8 * 1024 * 1024;
const MAX_DURATION_MS = 15 * 60 * 1000;
const UUID = /^[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}$/;
const allowed = {
  join_touch: ['start', 'complete', 'cancelled'],
  join_press: ['start', 'complete', 'received'],
  join_action: ['start', 'complete', 'failed', 'blocked'],
  join_request: ['start', 'complete', 'failed'],
  // Existing workspace effect proves console delivery before a missing Join.
  tab_today: ['committed'],
  // Separates a lost Forum tap from a Forum that opened without its content.
  tab_forum: ['committed'],
  // Onesa callback handoff: which step stopped before a signed-in screen.
  onesa_browser: ['start', 'complete', 'cancelled', 'failed'],
  onesa_callback: ['received', 'fallback'],
  onesa_claim: ['complete', 'blocked'],
  onesa_exchange: ['start', 'complete', 'failed'],
  onesa_exchange_retryable: ['failed'],
  trace: ['limit'],
};

function parseTrace(line) {
  if (line.length > MAX_LINE) return;
  const offset = line.indexOf(PREFIX);
  if (offset < 0) return;
  let value;
  try { value = JSON.parse(line.slice(offset + PREFIX.length)); } catch { return; }
  if (!value || Object.keys(value).sort().join() !== 'at,elapsed_ms,phase,sequence,stage'
    || typeof value.stage !== 'string' || typeof value.phase !== 'string'
    || !Object.hasOwn(allowed, value.stage) || !allowed[value.stage].includes(value.phase)
    || typeof value.at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.at)
    || !Number.isFinite(Date.parse(value.at)) || new Date(value.at).toISOString() !== value.at
    || !Number.isInteger(value.sequence) || value.sequence < 1 || value.sequence > LIMIT
    || !Number.isInteger(value.elapsed_ms) || value.elapsed_ms < 0 || value.elapsed_ms > 86_400_000) return;
  // Reconstruct the record; preceding OS text and unknown fields cannot escape.
  return { at: value.at, sequence: value.sequence, elapsed_ms: value.elapsed_ms, stage: value.stage, phase: value.phase };
}

function traceLines(emit) {
  let partial = '', dropping = false, total = 0, count = 0, stopped;
  return {
    get count() { return count; },
    push(chunk) {
      if (stopped) return stopped;
      total += chunk.length;
      if (total > MAX_INPUT) return stopped = 'input-limit';
      for (const part of chunk.toString('utf8').split(/(?<=\n)/)) {
        const complete = part.endsWith('\n');
        if (!dropping) {
          partial += part;
          if (partial.length > MAX_LINE) { partial = ''; dropping = true; }
        }
        if (!complete) continue;
        const value = dropping ? undefined : parseTrace(partial);
        partial = ''; dropping = false;
        if (value) {
          emit(PREFIX + JSON.stringify(value));
          if (++count === LIMIT) return stopped = 'record-limit';
        }
      }
    },
  };
}

async function observe(device, { input = process.stdin, emit = line => process.stdout.write(line + '\n'),
  launch = spawn, environment = process.env, platform = process.platform, durationMs = MAX_DURATION_MS,
  stopGraceMs = 1000 } = {}) {
  const write = line => { try { emit(line); } catch { /* Optional output cannot affect acceptance. */ } };
  const result = reason => write('ONESA_JOIN_OBSERVER ' + reason);
  if (!UUID.test(device) || platform !== 'darwin' || environment.NATIVE_SUITE !== 'onesa'
    || environment.EXPO_PUBLIC_NATIVE_SESSION_TRACE !== '1'
    || environment.EXPO_PUBLIC_API_URL !== 'https://127.0.0.1:46502') {
    result('unavailable'); return;
  }
  let child, timer, killTimer, finishTimer, settled = false;
  const parser = traceLines(write);
  let finish;
  const stopped = new Promise(resolve => { finish = reason => { if (!settled) { settled = true; resolve(reason); } }; });
  const stop = () => finish('stopped');
  const terminate = signal => {
    // Only this observer's newly detached log-reader group can receive signals.
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, signal); } catch { /* Already exited. */ }
    }
  };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  input.once('data', stop); input.once('end', stop); input.once('error', stop); input.resume();
  try {
    child = launch('/usr/bin/xcrun', ['simctl', 'spawn', device, 'log', 'stream', '--style', 'syslog',
      '--level', 'debug', '--predicate', 'process == "SmartFarmer" AND eventMessage CONTAINS "SF_SESSION_TRACE "'],
    { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    child.once('error', () => finish('unavailable'));
    child.once('close', () => finish('reader-ended'));
    child.stdout.on('data', chunk => {
      try { const limit = parser.push(chunk); if (limit) finish(limit); } catch { finish('unavailable'); }
    });
    child.stdout.once('error', () => finish('unavailable'));
    timer = setTimeout(() => finish('time-limit'), Math.min(MAX_DURATION_MS, Math.max(1, durationMs)));
    result('started');
    result(await stopped);
  } catch { result('unavailable'); }
  finally {
    clearTimeout(timer);
    process.off('SIGTERM', stop); process.off('SIGINT', stop);
    input.off('data', stop); input.off('end', stop); input.off('error', stop); input.pause();
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      // Never wait indefinitely for a log utility that ignores termination.
      await new Promise(resolve => {
        const closed = () => { clearTimeout(killTimer); clearTimeout(finishTimer); resolve(); };
        child.once('close', closed);
        terminate('SIGTERM');
        killTimer = setTimeout(() => terminate('SIGKILL'), stopGraceMs);
        finishTimer = setTimeout(() => { child.off('close', closed); resolve(); }, stopGraceMs + 1000);
      });
    }
    child?.stdout?.destroy(); child?.unref();
    result(parser.count ? 'records-retained' : 'no-records');
  }
}

module.exports = { parseTrace, traceLines, observe, LIMIT, MAX_LINE, MAX_INPUT, MAX_DURATION_MS };
if (require.main === module) observe(process.argv.length === 3 ? process.argv[2] : '').catch(() => {
  // This optional observer must never replace the native journey's exit code.
});
