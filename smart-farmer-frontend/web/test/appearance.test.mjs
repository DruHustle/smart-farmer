import {test} from 'node:test';
import assert from 'node:assert/strict';
import {access, readFile} from 'node:fs/promises';

const read = path => readFile(new URL(`../src/${path}`, import.meta.url), 'utf8');

test('phones open on the realistic farm picture and larger screens keep the harvest hero', async () => {
  const theme = await read('theme.css');
  const heroes = [...theme.matchAll(/^( *)\.field-hero-photo \{([^}]*)\}/gm)].map(match => ({phone: Boolean(match[1]), rule: match[2]}));
  assert.equal(heroes.length, 2);
  const desktop = heroes.find(hero => !hero.phone).rule, phone = heroes.find(hero => hero.phone).rule;
  assert.match(desktop, /photos\/harvest-day\.webp/);
  assert.match(phone, /photos\/farm-portrait-1024\.webp/);
  assert.doesNotMatch(theme, /farmer-portrait/);
  for (const [, picture] of theme.matchAll(/url\('\.\/(assets\/[^']+)'\)/g)) await access(new URL(`../src/${picture}`, import.meta.url));
});
