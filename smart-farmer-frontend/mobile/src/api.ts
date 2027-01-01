export class ApiError extends Error {
  /** current: the record as the server holds it now, sent with a version conflict. */
  constructor(public readonly status: number, public readonly code: string, public readonly current?: unknown) { super(code); }
}

export function isLocalApiHost(hostname: string): boolean {
  return ['localhost', '127.0.0.1', '10.0.2.2', '[::1]'].includes(hostname);
}

export function apiOrigin(value: string | undefined, development: boolean): string {
  if (!value) throw new Error('api_unconfigured');
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('api_unconfigured'); }
  const local = isLocalApiHost(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) throw new Error('api_unconfigured');
  if (url.protocol !== 'https:' && !(development && local && url.protocol === 'http:')) throw new Error('https_required');
  return url.origin;
}

export interface ApiClient {
  request<T>(path: string, method?: string, body?: unknown): Promise<T>;
  upload<T>(path: string, body: unknown, onProgress?: (percent: number) => void): Promise<T>;
}

// A read that stalls is reported after 20 seconds. Submitted writes normally
// wait a full minute, as uploads already do. Invitation acceptance gets two
// minutes because a hosted iPhone run observed the server commit after the
// generic write deadline. The app must never replay that consequential POST.
export function requestTimeoutMs(method: string, path?: string): number {
  if (method === 'POST' && path === '/v1/invitations/accept') return 120_000;
  return method === 'GET' || method === 'HEAD' ? 20_000 : 60_000;
}

export function createApi(origin: string, token?: string): ApiClient {
  const headers = (json = true) => ({ ...(json ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) });
  const checkPath = (path: string) => { if (!path.startsWith('/v1/') || path.includes('://')) throw new Error('invalid_request'); };
  return {
    async request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
      checkPath(path);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), requestTimeoutMs(method, path));
      try {
        const response = await fetch(origin + path, { method, headers: headers(body !== undefined), body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal, redirect: 'error' });
        if (response.status === 204) return undefined as T;
        let result: { error?: string; current?: unknown };
        try { result = await response.json(); } catch { throw new ApiError(response.status, 'invalid_response'); }
        if (!response.ok) throw new ApiError(response.status, result.error || 'request_failed', result.current);
        return result as T;
      } finally { clearTimeout(timer); }
    },
    upload<T>(path: string, body: unknown, onProgress?: (percent: number) => void): Promise<T> {
      checkPath(path);
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', origin + path);
        for (const [name, value] of Object.entries(headers())) xhr.setRequestHeader(name, value);
        xhr.timeout = 60_000;
        xhr.upload.onprogress = event => { if (event.lengthComputable) onProgress?.(Math.min(99, Math.floor(event.loaded * 100 / event.total))); };
        xhr.onerror = () => reject(new ApiError(0, 'network_error'));
        xhr.ontimeout = () => reject(new ApiError(0, 'network_error'));
        xhr.onload = () => {
          let data: { error?: string };
          try { data = JSON.parse(xhr.responseText); } catch { reject(new ApiError(xhr.status, 'invalid_response')); return; }
          if (xhr.status < 200 || xhr.status >= 300) { reject(new ApiError(xhr.status, data.error || 'request_failed')); return; }
          onProgress?.(100);
          resolve(data as T);
        };
        xhr.send(JSON.stringify(body));
      });
    },
  };
}
