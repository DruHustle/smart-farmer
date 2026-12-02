'use strict';

// Read existing acceptance logs only; retain neither raw lines nor file paths.
const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
const PREFIX = 'SF_INVOICE_TRACE ';
const LIMIT = 128;
const MAX_FILE_INPUT = 16 * 1024 * 1024;
const MAX_LINE = 4096;
const allowed = {
  trace: ['ready', 'limit'], touch: ['start', 'complete', 'cancelled'],
  press: ['start', 'complete', 'received'], queue: ['start', 'complete', 'failed'],
  queue_entry: ['start'], queue_read: ['start', 'complete'], queue_write: ['start', 'complete'],
  reload: ['start', 'complete', 'failed'], sync: ['start', 'complete', 'failed'], panel_reload: ['start', 'complete', 'failed'],
};

function parseTrace(line) {
  if (typeof line !== 'string' || line.length > MAX_LINE) return undefined;
  const index = line.indexOf(PREFIX);
  if (index < 0) return undefined;
  const raw = line.slice(index + PREFIX.length).trim();
  // React's OS log may quote the console string. No arbitrary trailing text.
  const match = /^(\{[^{}\r\n]{1,384}\})['"]?$/.exec(raw);
  if (!match) return undefined;
  let value;
  try { value = JSON.parse(match[1]); } catch { return undefined; }
  if (Object.keys(value).sort().join() !== 'at_ms,elapsed_ms,phase,sequence,stage'
    || typeof value.stage !== 'string' || typeof value.phase !== 'string'
    || !Object.hasOwn(allowed, value.stage) || !allowed[value.stage].includes(value.phase)
    || !Number.isSafeInteger(value.at_ms) || value.at_ms < 0 || value.at_ms > 9_999_999_999_999
    || !Number.isSafeInteger(value.sequence) || value.sequence < 1 || value.sequence > 64
    || !Number.isSafeInteger(value.elapsed_ms) || value.elapsed_ms < 0 || value.elapsed_ms > 3_600_000) return undefined;
  return { at_ms: value.at_ms, sequence: value.sequence, elapsed_ms: value.elapsed_ms, stage: value.stage, phase: value.phase };
}

function collect(files) {
  const records = new Map();
  let bounded = false, unavailable = 0;
  const started = performance.now();
  for (const file of files.slice(0, 2)) {
    let fd;
    try {
      const before = fs.lstatSync(file);
      if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid() || before.nlink !== 1) throw Error();
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.uid !== process.getuid() || opened.nlink !== 1
        || opened.ino !== before.ino || opened.dev !== before.dev || opened.size !== before.size) throw Error();
      let offset = Math.max(0, opened.size - MAX_FILE_INPUT);
      let discard = offset > 0, pending = '';
      bounded ||= discard;
      const decoder = new TextDecoder();
      const buffer = Buffer.alloc(64 * 1024);
      const accept = line => {
        const record = parseTrace(line);
        if (!record) return;
        const key = JSON.stringify(record);
        records.set(key, record);
        if (records.size > LIMIT) { records.delete(records.keys().next().value); bounded = true; }
      };
      while (offset < opened.size) {
        if (performance.now() - started > 4000) { bounded = true; break; }
        const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, opened.size - offset), offset);
        if (!count) { unavailable++; break; }
        offset += count;
        pending += decoder.decode(buffer.subarray(0, count), { stream: true });
        let newline;
        while ((newline = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
          if (!discard) accept(line);
          discard = false;
        }
        if (pending.length > MAX_LINE) { pending = ''; discard = true; bounded = true; }
      }
      if (!discard && offset === opened.size) accept(pending + decoder.decode());
    } catch { unavailable++; }
    finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { unavailable++; } } }
  }
  return { event: 'invoice_upload_observation', outcome: records.size ? 'observed' : 'inconclusive',
    input_or_record_limit: bounded, unavailable_inputs: Math.min(2, unavailable), records: [...records.values()].sort((a, b) => a.at_ms - b.at_ms || a.sequence - b.sequence) };
}

if (require.main === module) process.stdout.write(JSON.stringify(collect(process.argv.slice(2))) + '\n');
module.exports = { parseTrace, collect, LIMIT, MAX_FILE_INPUT, MAX_LINE };
