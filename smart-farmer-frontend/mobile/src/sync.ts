import { ApiError, type ApiClient } from './api';
import { afterFailure, undecided } from './outbox';
import { LocalRepository, validateMutation } from './repository';
import type { Mutation } from './types';

export function mutationRequest(mutation: Mutation): { path: string; method: string } {
  validateMutation(mutation);
  const base = `/v1/farms/${mutation.farmId}`;
  switch (mutation.kind) {
    case 'activity': return { path: `${base}/activities`, method: 'POST' };
    case 'animal-event': return { path: `${base}/projects/${mutation.resourceId}/events`, method: 'POST' };
    case 'task-status': return { path: `${base}/tasks/${mutation.resourceId}`, method: 'PATCH' };
    case 'project-record': return { path: `${base}/projects/${mutation.resourceId}/records`, method: 'POST' };
    case 'weather-observation': return { path: `${base}/weather/observations`, method: 'POST' };
    case 'asset-usage': return { path: `${base}/assets/${mutation.resourceId}/usage`, method: 'POST' };
    case 'incident-create': return { path: `${base}/incidents`, method: 'POST' };
    default: throw new Error('unsafe_offline_action');
  }
}

/** The answer to an earlier try was lost on the way back: the task already carries exactly this change. */
function alreadySaved(mutation: Mutation, error: unknown): boolean {
  if (mutation.kind !== 'task-status' || !(error instanceof ApiError) || error.code !== 'version_conflict') return false;
  const { body } = mutation, current = (error.current ?? {}) as Record<string, unknown>;
  return current.id === mutation.resourceId && current.version === Number(body.version) + 1
    && ['status', 'evidence', 'reason'].every(key => body[key] === undefined || current[key] === body[key]);
}

/** review: the server refused something, or had nothing but errors for it. It does not go out again by itself. */
export type SyncResult = { accepted: number; failed: number; review: boolean; unauthorized: boolean; mediaUploaded: number };
/** unasked: a try that the app makes by itself. */
type SendOptions = { media?: boolean; unasked?: boolean; onProgress?: (id: string, percent: number) => void };
export class Synchronizer {
  private readonly running = new Map<string, Promise<SyncResult>>();
  constructor(private readonly repository: LocalRepository, private readonly api: ApiClient) {}

  flush(farmId: string, options: SendOptions = {}): Promise<SyncResult> {
    const current = this.running.get(farmId);
    if (current) return current;
    const work = this.run(farmId, options).finally(() => { this.running.delete(farmId); });
    this.running.set(farmId, work);
    return work;
  }

  private async run(farmId: string, options: SendOptions): Promise<SyncResult> {
    const result: SyncResult = { accepted: 0, failed: 0, review: false, unauthorized: false, mediaUploaded: 0 };
    const revision = this.repository.farmRevision(farmId);
    const accessChanged = () => revision !== this.repository.farmRevision(farmId);
    const mutations = await this.repository.mutations(farmId);
    for (const mutation of mutations) {
      if (accessChanged()) return result;
      if (mutation.state !== 'pending') continue;
      try {
        const { path, method } = mutationRequest(mutation);
        const receipt = await this.api.request<{ id?: string }>(path, method, mutation.body);
        const expectedId = mutation.kind === 'task-status' ? mutation.resourceId : mutation.id;
        if (receipt?.id !== expectedId) throw new ApiError(502, 'invalid_response');
        if (accessChanged()) return result;
        await this.repository.accept(mutation);
        result.accepted++;
      } catch (error) {
        if (accessChanged()) return result;
        if (alreadySaved(mutation, error)) { await this.repository.accept(mutation); result.accepted++; continue; }
        const status = error instanceof ApiError ? error.status : 0;
        const failure = afterFailure(mutation.attempts, error, !options.unasked);
        await this.repository.updateMutation({ ...mutation, ...failure });
        result.failed++; result.review ||= failure.state !== 'pending';
        if (status === 401) { result.unauthorized = true; return result; }
        if (status === 0 || status === 429 || status >= 500) return result;
      }
    }
    if (!options.media) return result;
    // Two files in a row without a proper answer: more than one file is in trouble. The try ends and only the first one counts.
    let missed = false;
    for (const original of await this.repository.attachments(farmId)) {
      if (original.state !== 'pending' || !original.accountingDocument && !original.assetId && (!original.activityId || !await this.repository.accepted(farmId, original.activityId))) continue;
      if (accessChanged()) return result;
      const attachment = { ...original, attempts: Math.min(5, original.attempts + 1) };
      try {
        const uploaded = await this.api.upload<{ id?: string; status?: string; document?: { id?: string } }>(`/v1/farms/${farmId}/${attachment.accountingDocument ? 'accounting/documents' : 'media'}`, {
          id: attachment.id, ...(attachment.accountingDocument ? {} : attachment.assetId ? { assetId: attachment.assetId } : { activityId: attachment.activityId }), mimeType: attachment.mimeType,
          filename: attachment.filename, dataBase64: attachment.dataBase64, ...(!attachment.accountingDocument && attachment.financial ? { financial: true } : {}),
        }, percent => options.onProgress?.(attachment.id, percent));
        if (accessChanged()) return result;
        if (!attachment.accountingDocument && (uploaded?.id !== attachment.id || uploaded.status !== 'stored')) throw new ApiError(502, 'invalid_response');
        if (attachment.accountingDocument && (!uploaded?.document?.id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uploaded.document.id))) throw new ApiError(502, 'invalid_response');
        await this.repository.updateAttachment({ ...attachment, ...(attachment.accountingDocument ? { documentId: uploaded.document!.id } : {}), state: 'synced', dataBase64: '', lastError: null });
        result.mediaUploaded++; missed = false;
      } catch (cause) {
        if (accessChanged()) return result;
        // Does nothing get through, or only this file?
        const farmAnswers = !undecided(cause) || await this.api.request('/v1/farms').then(() => true, () => false);
        if (accessChanged()) return result;
        const status = cause instanceof ApiError ? cause.status : 0;
        const error = farmAnswers && status === 0 ? new ApiError(408, 'request_failed') : cause;
        const again = missed && undecided(error);
        const { state, attempts, lastError } = afterFailure(original.attempts, error, farmAnswers && !again);
        await this.repository.updateAttachment({ ...original, state, attempts, lastError });
        result.failed++; result.review ||= state !== 'pending';
        if (status === 401) { result.unauthorized = true; return result; }
        if (!farmAnswers || again) return result;
        missed = undecided(error);
      }
    }
    return result;
  }
}
