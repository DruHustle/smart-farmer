import type {FarmVault} from '../lib/vault.ts';
import type {Snapshot} from '../types';

/**
 * The part of the encrypted vault that the app uses, kept in memory for this tab only. It never opens browser
 * storage, so a real account's saved records and its waiting changes on this device are neither read nor changed.
 */
export function memoryVault(initial: Snapshot): FarmVault {
  let current = initial;
  const listeners = new Set<() => void>();
  const files = new Map<string, Awaited<ReturnType<FarmVault['readAttachment']>>>();
  return {
    snapshot: () => current,
    subscribe: listener => {listeners.add(listener); return () => listeners.delete(listener);},
    mutate: async change => {const next = structuredClone(current); change(next); current = next; for (const listener of listeners) listener();},
    storeAttachment: async (id, file) => {files.set(id, file);},
    readAttachment: async id => {const file = files.get(id); if (!file) throw new Error('attachment_missing'); return file;},
    removeAttachment: async id => {files.delete(id);},
    archiveCount: () => 0,
    restoreArchivedDrafts: async () => 0,
  };
}
