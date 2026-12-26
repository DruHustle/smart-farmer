import type {Farm, FarmData} from '../types.ts';
import type {FarmVault} from './vault';

export const commissioningChecks = ['identityVerified', 'mappingVerified', 'localInterlocksVerified', 'manualOverrideVerified', 'networkLossVerified', 'feedbackVerified'] as const;
export type CommissioningMethod = 'managed_mfa' | 'password';
export type CommissioningDraft = {
  id: string; version: number; mode: 'read_only' | 'control';
  checks: Record<typeof commissioningChecks[number], boolean>; evidence: string;
};
export type CommissioningReview = {payload: CommissioningDraft; submitted: boolean};
const draftKey = (assetId: string) => 'commissioning-draft:' + assetId;
export function commissioningMethod(value: unknown): CommissioningMethod {
  if (value !== 'managed_mfa' && value !== 'password') throw new Error('onesa_unavailable');
  return value;
}
export function commissioningReview(data: FarmData | undefined, assetId: string): CommissioningReview | undefined {
  const record = data?.resources?.[draftKey(assetId)];
  return record?.role === 'owner' ? record.value as CommissioningReview : undefined;
}
export function commissioningDraft(data: FarmData, assetId: string): CommissioningDraft | undefined {
  return commissioningReview(data, assetId)?.payload;
}
/** Select only review fields: passwords and confirmation never enter the draft. */
export function buildCommissioningDraft(form: FormData, id: string, version: number): CommissioningDraft {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('invalid_input');
  return {id, version, mode: form.get('mode') === 'control' ? 'control' : 'read_only',
    checks: Object.fromEntries(commissioningChecks.map(key => [key, form.has(key)])) as CommissioningDraft['checks'],
    evidence: String(form.get('evidence') ?? '')};
}
/** This encrypted draft is never put in the outbox or submitted on return. */
export async function saveCommissioningDraft(vault: FarmVault, farm: Farm, assetId: string, draft: CommissioningDraft, submitted = false) {
  await vault.mutate(next => {
    if (farm.role !== 'owner' || next.farms.find(item => item.id === farm.id)?.role !== 'owner') throw new Error('forbidden');
    const data = next.data[farm.id];
    if (!data) throw new Error('storage_failed');
    const previous = commissioningReview(data, assetId);
    if (previous?.submitted) {
      if (JSON.stringify(previous.payload) !== JSON.stringify(draft)) throw new Error('commissioning_pending_review');
      return;
    }
    data.resources ??= {};
    data.resources[draftKey(assetId)] = {value: {payload: structuredClone(draft), submitted}, savedAt: new Date().toISOString(), role: 'owner'};
  });
}
export function definiteCommissioningRejection(error: unknown, earlierUncertain: boolean, draft?: CommissioningDraft): boolean {
  const status = Number((error as {status?: number}).status);
  if (error instanceof Error && ['idempotency_conflict', 'retry_transaction', 'invalid_response'].includes(error.message)) return false;
  // A later mutable interlock/capability rejection cannot settle an earlier
  // request that may still acquire its locks. Only the monotonic version check
  // or a false required check proves this exact payload can never commit.
  const incompleteChecks = !!draft && (!draft.checks.identityVerified || !draft.checks.mappingVerified || !draft.checks.feedbackVerified ||
    draft.mode === 'control' && commissioningChecks.some(key => !draft.checks[key]));
  if (earlierUncertain) return status === 409 && error instanceof Error && (error.message === 'version_conflict' ||
    error.message === 'commissioning_incomplete' && incompleteChecks);
  return [400, 401, 403, 404, 409, 422].includes(status);
}
export async function allowCommissioningReview(vault: FarmVault, farmId: string, assetId: string, id: string) {
  await vault.mutate(next => {
    const review = commissioningReview(next.data[farmId], assetId);
    if (review?.payload.id === id) review.submitted = false;
  });
}
export async function clearCommissioningDraft(vault: FarmVault, farmId: string, assetId: string, id: string) {
  await vault.mutate(next => {
    const data = next.data[farmId];
    if (data?.resources && commissioningDraft(data, assetId)?.id === id) delete data.resources[draftKey(assetId)];
  });
}
