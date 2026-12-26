export const apiOrigin = (import.meta.env?.VITE_API_URL || 'http://localhost:3000').replace(/\/$/, '');
export class ApiError extends Error {
  status: number;
  details: Record<string, unknown>;
  constructor(code: string, status: number, details: Record<string, unknown> = {}) {super(code); this.status = status; this.details = details;}
}
/** Answers API paths from the sample farm in this tab; it is never given a session token. */
export type DemoAnswer = (path: string, options: RequestInit) => Promise<unknown>;
let demoAnswer: DemoAnswer | null = null;
/**
 * Turns this page load into the open demo. Only `/demo` does this, before anything is rendered.
 * There is deliberately no way back: a tab that shows sample data can never reach the API, and a
 * tab that works with a real session never loads the sample data. Leaving the demo is a page load.
 */
export function answerFromDemo(answer: DemoAnswer): void {
  if (demoAnswer) throw new Error('demo_already_open');
  demoAnswer = answer;
}
export const inDemo = (): boolean => demoAnswer !== null;
/** Something only an account can do. 422 is a definite refusal: nothing is retried or kept as pending. */
export const accountRequired = () => new ApiError('demo_account_required', 422);
/** Files, images and exports: the only other way to the API. The demo has none of them. */
export function apiFetch(path: string, options: RequestInit): Promise<Response> {
  return demoAnswer ? Promise.reject(accountRequired()) : fetch(apiOrigin + path, options);
}
export async function request<T = Record<string, unknown>>(path: string, token: string = '', options: RequestInit = {}): Promise<T> {
  if (demoAnswer) return await demoAnswer(path, options) as T;
  const response = await fetch(apiOrigin + path, {...options, signal: options.signal ?? AbortSignal.timeout(20_000), credentials: 'omit', cache: 'no-store', headers: {'Accept': 'application/json', ...(options.body ? {'Content-Type': 'application/json'} : {}), ...(token ? {Authorization: `Bearer ${token}`} : {}), ...options.headers}});
  if (response.status === 204) return undefined as T;
  let body: any;
  try {body = await response.json();}
  catch {if (response.ok) throw new ApiError('invalid_response', response.status); body = {};}
  if (!response.ok) throw new ApiError(typeof body?.error === 'string' ? body.error : 'request_failed', response.status, body ?? {});
  return body as T;
}
export function jsonBody(value: unknown, method = 'POST'): RequestInit {return {method, body: JSON.stringify(value)};}
/** XMLHttpRequest exposes actual upload bytes; metadata and evidence remain separate queue entries. */
export function uploadRecord(path: string, token: string, body: Record<string, unknown>, progress: (percent: number) => void): Promise<unknown> {
  if (demoAnswer) return Promise.reject(accountRequired());
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest(); xhr.open('POST', apiOrigin + path); xhr.timeout = 30000;
    xhr.setRequestHeader('Content-Type', 'application/json'); xhr.setRequestHeader('Accept', 'application/json'); xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.upload.onprogress = event => {if (event.lengthComputable) progress(Math.round(event.loaded / event.total * 100));};
    xhr.onerror = () => reject(new ApiError('network_error', 0)); xhr.ontimeout = () => reject(new ApiError('network_error', 0));
    xhr.onload = () => {
      let response;
      try {response = JSON.parse(xhr.responseText);} catch {response = null;}
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new ApiError(typeof response?.error === 'string' ? response.error : 'request_failed', xhr.status, response ?? {}));
        return;
      }
      if (typeof body.id !== 'string' || response?.id !== body.id || response?.status !== 'stored') {
        reject(new ApiError('invalid_response', xhr.status));
        return;
      }
      progress(100);
      resolve(response);
    };
    xhr.send(JSON.stringify(body));
  });
}
