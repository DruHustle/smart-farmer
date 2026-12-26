import type {Lang} from '../types';

/** A sample text in every language of the app. The sn/nd wording is a draft; fluent review is tracked separately. */
export class SampleText {
  readonly en: string; readonly sn: string; readonly nd: string;
  constructor(en: string, sn: string, nd: string) {this.en = en; this.sn = sn; this.nd = nd;}
}
export const tx = (en: string, sn: string, nd: string) => new SampleText(en, sn, nd);

/** A copy in one language. Nothing the screens hold can reach back into the sample. */
export function inLanguage(value: unknown, language: Lang): unknown {
  if (value instanceof SampleText) return value[language];
  if (Array.isArray(value)) return value.map(item => inLanguage(item, language));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, inLanguage(item, language)]));
  return value;
}
/** An edit form sends back every field: a text the visitor left alone stays translated. */
export const keepText = (before: unknown, sent: unknown, language: Lang): unknown =>
  before instanceof SampleText && before[language] === sent ? before : sent;
