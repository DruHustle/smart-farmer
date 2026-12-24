import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const read = path => readFile(new URL(`../src/${path}`, import.meta.url), 'utf8');

test('phones open on the illustration and larger screens keep the harvest hero', async () => {
  const theme = await read('theme.css');
  const heroes = [...theme.matchAll(/^( *)\.field-hero-photo \{([^}]*)\}/gm)].map(match => ({phone: Boolean(match[1]), rule: match[2]}));
  assert.equal(heroes.length, 2);
  const desktop = heroes.find(hero => !hero.phone).rule, phone = heroes.find(hero => hero.phone).rule;
  assert.match(desktop, /photos\/harvest-day\.webp/);
  assert.match(phone, /farmer-portrait\.webp/);
  assert.doesNotMatch(phone, /photos\//);
});
