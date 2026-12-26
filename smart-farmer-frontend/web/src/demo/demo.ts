import type {Demo} from '../App';
import type {Lang, Snapshot} from '../types';
import {answerFromDemo} from '../lib/api.ts';
import {createBackend} from './backend.ts';
import {farmId, managerId} from './sample.ts';
import {memoryVault} from './vault.ts';

/**
 * Opens the demo for this page load: the API client answers from the sample farm and the workspace lives in
 * memory. The identity has no token and stands for nobody; it only tells the screens which role to show.
 */
export function openDemo(language: Lang): Demo {
  const backend = createBackend(language);
  answerFromDemo(backend.answer);
  const accountLanguage = language === 'en' ? 'sn' : language;
  const snapshot: Snapshot = {
    version: 1, identity: {token: '', userId: managerId, username: 'demo', language: accountLanguage, expiresAt: '9999-12-31T00:00:00.000Z'},
    farms: [], currentFarmId: farmId, data: {}, outbox: [], language: accountLanguage, preferences: {automaticMedia: false, compactPhotos: true},
  };
  return {vault: memoryVault(snapshot), setLanguage: backend.setLanguage};
}
