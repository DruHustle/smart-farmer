import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apiOrigin } from '../src/api';
import { catalogues } from '../src/i18n';
import { completionMessages, completionText } from '../src/completion-i18n';
import { completionEnglish, coreEnglish, forumEnglish } from '../src/english';
import { forumPhrases, forumText } from '../src/forum';
import { accountLanguage, defaultLanguage, isAccountLanguage, storedLanguage } from '../src/language';
import { farmNow, farmTimeToIso, formatFarmTime, optionalNumber } from '../src/time';

test('farm observations remain in Harare time when the owner travels', () => {
  const previous = process.env.TZ;
  try {
    for (const zone of ['UTC', 'Europe/Berlin', 'Africa/Harare', 'America/Los_Angeles']) {
      process.env.TZ = zone;
      assert.equal(farmTimeToIso('2026-11-03T11:00', 'Africa/Harare'), '2026-11-03T09:00:00.000Z');
      assert.equal(farmNow('Africa/Harare', new Date('2026-11-03T23:30:00Z')), '2026-11-04T01:30');
    }
  } finally { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; }
});

test('invalid dates, missing hours and ambiguous DST observations are rejected', () => {
  assert.throws(() => farmTimeToIso('2026-02-30T11:00', 'Africa/Harare'), /invalid_date/);
  assert.throws(() => farmTimeToIso('2026-03-29T02:30', 'Europe/Berlin'), /invalid_date/);
  assert.throws(() => farmTimeToIso('2026-10-25T02:30', 'Europe/Berlin'), /ambiguous_date/);
  assert.equal(farmTimeToIso('2028-02-29T11:00', 'Africa/Harare'), '2028-02-29T09:00:00.000Z');
});

test('unknown numbers stay unknown and non-finite/negative values cannot become measurements', () => {
  assert.equal(optionalNumber(''), null); assert.equal(optionalNumber('1,25'), 1.25); assert.equal(optionalNumber('0'), 0);
  for (const invalid of ['NaN', 'Infinity', '-1', '1e10000', '3 kg']) assert.throws(() => optionalNumber(invalid), /invalid_number/);
});

test('all three offline catalogs cover core, extended workflows and forum without a fallback language', () => {
  assert.deepEqual(Object.keys(catalogues).sort(), ['en', 'nd', 'sn']);
  for (const catalog of Object.values(catalogues)) assert.deepEqual(Object.keys(catalog).sort(), Object.keys(catalogues.sn).sort());
  assert.deepEqual(Object.keys(coreEnglish).sort(), Object.keys(catalogues.sn).sort());
  assert.deepEqual(Object.keys(completionEnglish).sort(), Object.keys(completionMessages).sort());
  assert.deepEqual(Object.keys(forumEnglish).sort(), Object.keys(forumPhrases).sort());
  for (const language of Object.values(catalogues)) for (const [key, value] of Object.entries(language)) assert.ok(value.trim(), key);
  for (const language of ['en', 'sn', 'nd'] as const) {
    for (const key of Object.keys(completionMessages)) assert.ok(completionText(language, key)?.trim(), `${language}: ${key}`);
    for (const [key, value] of Object.entries(forumText(language))) assert.ok(value.trim(), `${language}: forum ${key}`);
  }
  assert.equal(completionText('en', 'farm_tools'), 'Farm tools');
  assert.equal(completionText('en', 'sensorDashboard'), 'Sensors and gateways');
  assert.equal(completionText('en', 'invoiceAccountType'), completionEnglish.invoice_account_type);
});

test('a new installation uses English while every explicit saved language is preserved', () => {
  assert.equal(defaultLanguage, 'en');
  for (const missing of [null, undefined, '', 'fr', 'EN', {}, 0]) assert.equal(storedLanguage(missing), 'en');
  for (const saved of ['en', 'sn', 'nd'] as const) assert.equal(storedLanguage(saved), saved);
});

test('English UI keeps an existing account content language and cannot enter the legacy language sync queue', () => {
  assert.equal(accountLanguage('en'), 'sn', 'New accounts use the existing supported server default');
  assert.equal(accountLanguage('en', 'nd'), 'nd', 'English UI does not replace a Ndebele account preference');
  assert.equal(accountLanguage('en', 'sn'), 'sn');
  assert.equal(accountLanguage('nd', 'sn'), 'nd');
  assert.equal(accountLanguage('sn', 'nd'), 'sn');
  for (const value of ['en', null, undefined, '', 'fr', {}]) assert.equal(isAccountLanguage(value), false);
  assert.equal(isAccountLanguage('sn'), true);
  assert.equal(isAccountLanguage('nd'), true);
});

test('English and the existing languages display the same farm-zone date without changing an observation', () => {
  for (const language of ['en', 'sn', 'nd'] as const) {
    assert.equal(formatFarmTime('2026-11-28T23:30:00Z', 'Africa/Harare', language), '29/11/2026 01:30');
    assert.equal(formatFarmTime('invalid', 'Africa/Harare', language), '—');
  }
});

test('production API configuration requires HTTPS and refuses embedded credentials and URL paths', () => {
  assert.equal(apiOrigin('https://example.test/', false), 'https://example.test');
  assert.equal(apiOrigin('http://10.0.2.2:3000', true), 'http://10.0.2.2:3000');
  assert.throws(() => apiOrigin('http://example.test', false), /https_required/);
  assert.throws(() => apiOrigin('http://localhost:3000', false), /https_required/);
  assert.throws(() => apiOrigin('https://user:password@example.test', false), /api_unconfigured/);
  assert.throws(() => apiOrigin('https://example.test/api', false), /api_unconfigured/);
  assert.throws(() => apiOrigin(undefined, false), /api_unconfigured/);
});
