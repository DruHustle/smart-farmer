import {createContext, useContext} from 'react';
import type {Farm, FarmData, Lang, OutboxItem, Snapshot} from './types';
import type {Words} from './locales';
import type {FarmVault} from './lib/vault';
import type {Page} from './lib/destination';
export type {Page} from './lib/destination';
export type FarmContext = {
  snapshot: Snapshot; vault: FarmVault; farm: Farm; data: FarmData; t: Words; lang: Lang; online: boolean; uploadProgress: Record<string, number>; busy: boolean; manager: boolean;
  call: <T = Record<string, unknown>>(path: string, options?: RequestInit) => Promise<T>;
  run: (action: () => Promise<void>, success?: string) => Promise<boolean>;
  refresh: () => Promise<void>;
  enqueue: (entry: Omit<OutboxItem, 'status' | 'attempts' | 'createdAt'> | Array<Omit<OutboxItem, 'status' | 'attempts' | 'createdAt'>>) => Promise<void>;
  sync: (includeMedia?: boolean) => Promise<void>;
  navigate: (page: Page, options?: {invoiceId?: string; projectId?: string}) => void;
  /** The open demo with sample data; never true together with a real session. */
  demo: boolean;
  /** Whether a page can be opened here. The demo leaves out account, people and device set-up pages. */
  opens: (page: Page) => boolean;
  record: (projectId?: string) => void;
  notify: (message: string) => void;
  /** The message now on the page. A dialog covers the page, so a form inside one repeats why it was refused. */
  notice: string;
};
export const Context = createContext<FarmContext | null>(null);
export function useFarm(): FarmContext {const value = useContext(Context); if (!value) throw new Error('Farm context missing'); return value;}
