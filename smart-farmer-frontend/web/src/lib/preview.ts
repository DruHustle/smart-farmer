import {pagePath, type Page} from './destination.ts';

export type PreviewFeature = {page: Page; icon: string; title: string; text: string; pending?: string; guest?: true};

/**
 * Static descriptions of existing app destinations, without farm data or API calls.
 * Sign-in actions return to `page`; only public market and service offers allow guest browsing.
 */
export const previewFeatures: PreviewFeature[] = [
  {page: 'today', icon: 'tasks', title: 'previewTodayTitle', text: 'previewToday'},
  {page: 'farm', icon: 'farm', title: 'previewFarmTitle', text: 'previewFarm'},
  {page: 'advisor', icon: 'leaf', title: 'previewAdviceTitle', text: 'previewAdvice', pending: 'previewAdvicePending'},
  {page: 'weather', icon: 'weather', title: 'previewWeatherTitle', text: 'previewWeather', pending: 'previewWeatherPending'},
  {page: 'market', icon: 'market', title: 'market', text: 'previewMarket', guest: true},
  {page: 'services', icon: 'equipment', title: 'services', text: 'previewServices', guest: true},
  {page: 'accounting', icon: 'accounting', title: 'previewAccountingTitle', text: 'previewAccounting'},
  {page: 'reports', icon: 'reports', title: 'previewRecordsTitle', text: 'previewReports'},
  {page: 'forum', icon: 'forum', title: 'forum', text: 'previewForum'},
];

/** Public offers that guests may browse without signing in (the API serves these without a token). */
export type GuestTab = 'market' | 'services';
export const guestTabs: GuestTab[] = ['market', 'services'];
export const isGuestTab = (page: string): page is GuestTab => (guestTabs as string[]).includes(page);
export const guestPaths = {market: '/v1/market/listings', services: '/v1/services'} as const;
export const guestPageSize = 24;

/** The URL that sign-in returns to for a feature: the same recognised route the signed-in app uses. */
export const previewDestination = (page: Page) => pagePath(page);
