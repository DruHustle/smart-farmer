import {ApiError, createApi} from './api';
import type {OnesaConfig} from './onesa-authorization';

type PublicConfig = (OnesaConfig | {enabled: false}) & {local_credentials?: boolean};

// Retry only public discovery. Authorization, code exchange and session operations
// have separate user actions and ownership checks.
export async function readPublicOnesaConfig(origin: string, active: () => boolean): Promise<PublicConfig> {
  const read = () => createApi(origin).request<PublicConfig>('/v1/onesa/config');
  try {
    return await read();
  } catch (error) {
    const transient = error instanceof ApiError
      ? [408, 502, 503, 504].includes(error.status)
      : error instanceof TypeError || (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name));
    if (!transient || !active()) throw error;
    await new Promise(resolve => setTimeout(resolve, 500));
    if (!active()) throw error;
    return read();
  }
}
