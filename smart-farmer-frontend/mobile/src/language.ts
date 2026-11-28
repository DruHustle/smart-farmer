import type { AccountLanguage, Language } from './types';

export const defaultLanguage: Language = 'en';
export const languageOptions: { value: Language; label: string }[] = [
  { value: 'en', label: 'English' },
  { value: 'sn', label: 'Shona' },
  { value: 'nd', label: 'isiNdebele' },
];

/** A missing preference means a new installation; explicit existing choices are retained. */
export function storedLanguage(value: unknown): Language {
  return value === 'en' || value === 'sn' || value === 'nd' ? value : defaultLanguage;
}

export function isAccountLanguage(value: unknown): value is AccountLanguage {
  return value === 'sn' || value === 'nd';
}

/** English is a device UI choice; keep the account's supported content language. */
export function accountLanguage(language: Language, current: AccountLanguage = 'sn'): AccountLanguage {
  return isAccountLanguage(language) ? language : current;
}
