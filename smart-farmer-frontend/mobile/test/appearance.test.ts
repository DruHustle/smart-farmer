import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openingTheme, palettes } from '../src/palette';
import { decimalText } from '../src/product';
import { label, textFor } from '../src/i18n';

const source = (path: string) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url).href), 'utf8');
function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map(at => { const value = parseInt(hex.slice(at, at + 2), 16) / 255; return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

test('text stays readable on every surface in light and dark appearance', () => {
  for (const [scheme, colors] of Object.entries(palettes)) {
    const pairs: [string, string][] = [
      ...(['ink', 'muted', 'green', 'greenDark'] as const).flatMap(text => [[colors[text], colors.paper], [colors[text], colors.surface], [colors[text], colors.pale]] as [string, string][]),
      [colors.leaf, colors.paper], [colors.brand, colors.paper], [colors.onFill, colors.fill], [colors.onFill, colors.fillPressed],
      [colors.ink, colors.warningSurface], [colors.orange, colors.warningSurface], [colors.ink, colors.errorSurface], [colors.red, colors.errorSurface],
    ];
    for (const [text, surface] of pairs) assert.ok(contrast(text, surface) >= 4.5, `${scheme}: ${text} on ${surface} is ${contrast(text, surface).toFixed(2)}`);
    assert.ok(contrast(colors.fieldBorder, colors.surface) >= 3, `${scheme} field border`);
  }
  assert.ok(contrast(openingTheme.text, openingTheme.ink) >= 7);
  assert.ok(contrast(openingTheme.soft, openingTheme.ink) >= 7);
  assert.ok(contrast(openingTheme.onAccent, openingTheme.accent) >= 4.5);
});

test('tab labels and the lockup never break a word at large text sizes', () => {
  const workspace = source('src/screens/WorkspaceScreen.tsx');
  const label = workspace.match(/<Text numberOfLines=\{1\} maxFontSizeMultiplier=\{1\.3\}[^>]*>\{t\[value\]\}<\/Text>/g);
  assert.equal(label?.length, 1);
  const lockup = source('src/ui.tsx').split('export function FarmerBrand')[1]!.split('export function Button')[0]!;
  assert.equal(lockup.match(/maxFontSizeMultiplier=\{1\.25\}/g)?.length, 2);
});

test('the signed-out screen offers sign in, sign up, language and the privacy policy', () => {
  const auth = source('src/screens/AuthScreen.tsx');
  const opening = auth.split('if (!allowLocal) return <Opening')[1]!.split('</Opening>;')[0]!;
  for (const part of ['testID="auth-onesa"', 'testID="auth-onesa-retry"', 'testID="auth-language"', 'testID="auth-error"', 't.createOnesaAccount', '<PolicyLink'])
    assert.ok(opening.includes(part), part);
});

test('More opens with the outbox above every other tool', () => {
  const more = source('src/screens/MoreScreen.tsx');
  assert.equal(more.match(/testID="more-sync"/g)?.length, 1);
  assert.ok(more.indexOf('testID="more-sync"') < more.indexOf('testID="more-farm-tools"'));
  assert.ok(more.indexOf('testID="more-sync"') < more.indexOf('testID={`more-${value}`}'));
});

test('fixed-scale decimals are shortened and everything else is left as written', () => {
  assert.equal(decimalText('540.000000', 'en'), '540');
  assert.equal(decimalText('0.900000', 'en'), '0.9');
  assert.equal(decimalText('-17.829220', 'en'), '-17.82922');
  assert.equal(decimalText(3, 'en'), '3');
  for (const value of ['2.4', '24.50', '1.10', '2026-12-24', 'LOT 12.000000', '']) assert.equal(decimalText(value, 'en'), value);
  assert.equal(decimalText(null, 'en'), '');
});

test('the viewer overview names the project type in every language', () => {
  for (const language of ['en', 'sn', 'nd'] as const) assert.notEqual(label(language, 'enterpriseType'), textFor(language).unknown);
});
