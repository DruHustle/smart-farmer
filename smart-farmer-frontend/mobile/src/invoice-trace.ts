// Isolated acceptance observations only. Never pass document, account, event,
// database or error values to this interface.
const stages = ['trace', 'touch', 'press', 'queue', 'queue_entry', 'queue_read', 'queue_write', 'reload', 'sync', 'panel_reload'] as const;
const phases = ['ready', 'start', 'complete', 'received', 'cancelled', 'failed', 'limit'] as const;
export type InvoiceStage = typeof stages[number];
export type InvoicePhase = typeof phases[number];
export type InvoiceTrace = (stage: InvoiceStage, phase: InvoicePhase) => void;
export const INVOICE_TRACE_PREFIX = 'SF_INVOICE_TRACE ';
export const INVOICE_TRACE_LIMIT = 64;
const allowed: Record<InvoiceStage, readonly InvoicePhase[]> = {
  trace: ['ready', 'limit'], touch: ['start', 'complete', 'cancelled'],
  press: ['start', 'complete', 'received'], queue: ['start', 'complete', 'failed'],
  queue_entry: ['start'], queue_read: ['start', 'complete'], queue_write: ['start', 'complete'],
  reload: ['start', 'complete', 'failed'], sync: ['start', 'complete', 'failed'], panel_reload: ['start', 'complete', 'failed'],
};

export function invoiceTraceEnabled(flag: string | undefined, origin: string | undefined): boolean {
  return flag === '1' && origin === 'http://127.0.0.1:3001';
}

export function createInvoiceTrace({ enabled, sink = (line: string) => console.info(line), now = Date.now }: {
  enabled: boolean; sink?: (line: string) => void; now?: () => number;
}): InvoiceTrace {
  let sequence = 0; let started: number | undefined;
  return (stage, phase) => {
    if (!enabled || sequence >= INVOICE_TRACE_LIMIT || !stages.includes(stage) || !phases.includes(phase) || !allowed[stage].includes(phase)) return;
    try {
      const time = now();
      if (!Number.isSafeInteger(time) || time < 0 || time > 9_999_999_999_999) return;
      started ??= time;
      sequence++;
      const limit = sequence === INVOICE_TRACE_LIMIT;
      sink(INVOICE_TRACE_PREFIX + JSON.stringify({ at_ms: time, sequence,
        elapsed_ms: Math.max(0, Math.min(3_600_000, time - started)),
        stage: limit ? 'trace' : stage, phase: limit ? 'limit' : phase }));
    } catch { /* Observations must never change input delivery or local writes. */ }
  };
}

// Expo substitutes these explicit public variables in either Debug or Release.
// No production origin or ordinary development session enables this observer.
export const INVOICE_TRACE_ENABLED = invoiceTraceEnabled(process.env.EXPO_PUBLIC_NATIVE_INVOICE_TRACE, process.env.EXPO_PUBLIC_API_URL);
export const traceInvoice = createInvoiceTrace({ enabled: INVOICE_TRACE_ENABLED });
traceInvoice('trace', 'ready');
