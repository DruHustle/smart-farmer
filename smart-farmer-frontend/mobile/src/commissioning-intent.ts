import { ApiError } from './api';
import type { Row } from './product';

export const commissioningChecks = ['identityVerified', 'mappingVerified', 'localInterlocksVerified', 'manualOverrideVerified', 'networkLossVerified', 'feedbackVerified'] as const;
export type CommissioningIntent = {
  id: string; mode: 'read_only' | 'control'; checks: Record<typeof commissioningChecks[number], boolean>; evidence: string; version: number;
};
export type PendingCommissioning = { attemptId: string; intent: CommissioningIntent };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Persist review data only: no password, bearer, MFA claim or confirmation. */
export function readCommissioningIntent(value: unknown): CommissioningIntent | null {
  if (value === null) return null;
  if (!value || typeof value !== 'object') throw new Error('invalid_response');
  const row = value as Record<string, unknown>;
  const checks = row.checks as Record<string, unknown> | null;
  if (Object.keys(row).sort().join(',') !== 'checks,evidence,id,mode,version' || typeof row.id !== 'string' || !uuid.test(row.id)
    || !['read_only', 'control'].includes(String(row.mode)) || typeof row.evidence !== 'string' || !row.evidence.length || row.evidence.length > 5000
    || !Number.isSafeInteger(row.version) || Number(row.version) < 1 || !checks || typeof checks !== 'object'
    || Object.keys(checks).sort().join(',') !== [...commissioningChecks].sort().join(',') || commissioningChecks.some(key => typeof checks[key] !== 'boolean')) throw new Error('invalid_response');
  return { id: row.id, mode: row.mode as CommissioningIntent['mode'], evidence: row.evidence, version: Number(row.version),
    checks: Object.fromEntries(commissioningChecks.map(key => [key, checks[key]])) as CommissioningIntent['checks'] };
}

export function newCommissioningIntent(body: Row, version: unknown): CommissioningIntent {
  return readCommissioningIntent({ id: body.id, mode: body.mode, evidence: body.evidence, version,
    checks: Object.fromEntries(commissioningChecks.map(key => [key, body[key]])) })!;
}

export function readPendingCommissioning(value: unknown): PendingCommissioning | null {
  if (value === null) return null;
  if (!value || typeof value !== 'object') throw new Error('invalid_response');
  const row = value as Record<string, unknown>;
  if (Object.keys(row).sort().join(',') !== 'attemptId,intent' || typeof row.attemptId !== 'string' || !uuid.test(row.attemptId)) throw new Error('invalid_response');
  const intent = readCommissioningIntent(row.intent);
  if (!intent) throw new Error('invalid_response');
  return { attemptId: row.attemptId, intent };
}

export function commissioningValues(intent: CommissioningIntent): Row {
  return { mode: intent.mode, evidence: intent.evidence, ...intent.checks };
}

/** Background refresh cannot silently rebase checks entered for an older asset. */
export function createCommissioningReview(version: number | undefined) {
  let reviewed = version; let settled = false;
  return {
    get version() { return reviewed; },
    settle() { settled = true; },
    review(currentVersion: number | undefined) {
      if (settled) { reviewed = currentVersion; settled = false; }
    },
  };
}

/** An explicit retry always sends the original request, including its version. */
export async function submitCommissioning(options: {
  retained: CommissioningIntent | null; proposed: () => CommissioningIntent;
  persist: (intent: CommissioningIntent) => Promise<void>;
  send: (intent: CommissioningIntent) => Promise<{ id?: unknown }>;
  clear: (newReview: boolean) => Promise<void>; cleanupError: (error: unknown) => void;
}): Promise<{ id?: unknown }> {
  const intent = options.retained ?? options.proposed();
  await options.persist(intent);
  let receipt: { id?: unknown };
  try {
    receipt = await options.send(intent);
    if (receipt?.id !== intent.id) throw new Error('invalid_response');
  } catch (error) {
    // The route checks an exact prior receipt before the asset version under
    // its operation lock. A version conflict, or immutable false required
    // checks, cannot later commit this original intent. Auth, transport and
    // mutable hardware-feedback refusals do not establish that boundary.
    const incompleteChecks = !intent.checks.identityVerified || !intent.checks.mappingVerified || !intent.checks.feedbackVerified
      || intent.mode === 'control' && Object.values(intent.checks).some(value => !value);
    const settled = error instanceof ApiError && error.status === 409
      && (error.code === 'version_conflict' || error.code === 'commissioning_incomplete' && incompleteChecks);
    const newRefusal = !options.retained && error instanceof ApiError && error.status >= 400 && error.status < 500
      && error.status !== 408 && !['invalid_response', 'idempotency_conflict'].includes(error.code);
    if (settled || newRefusal) {
      await options.clear(settled).catch(options.cleanupError);
    }
    throw error;
  }
  // A storage cleanup failure cannot turn an acknowledged mutation into failure.
  await options.clear(false).catch(options.cleanupError);
  return receipt;
}
