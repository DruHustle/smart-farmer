import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {guestPaths, guestTabs} from '../src/lib/preview.ts';
import {demoPagePath, demoPages, pagePath, pages} from '../src/lib/destination.ts';

const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
const api = 'https://farmer-api.onesa.eu';

test('the hosted site sends exactly the API-owned paths to the Farmer API origin', () => {
  const external = config.rewrites.filter(rule => /^https?:/.test(rule.destination));
  assert.deepEqual(external, [
    {source:'/v1', destination:`${api}/v1`},
    {source:'/v1/:path*', destination:`${api}/v1/:path*`},
    {source:'/health', destination:`${api}/health`},
    {source:'/ready', destination:`${api}/ready`},
    {source:'/version', destination:`${api}/version`},
  ]);
  // The site's own release marker and application routes stay on the static deployment.
  for (const path of ['/release.json', '/healthz', '/auth/onesa/callback', '/auth/registration/complete', '/account-deletion'])
    assert.ok(!external.some(rule => rule.source === path), path);
  for (const path of ['/auth/onesa/callback', '/auth/registration/complete', '/account-deletion'])
    assert.deepEqual(config.rewrites.find(rule => rule.source === path), {source:path, destination:'/index.html'});
});

test('the hosted site never caches proxied API responses', () => {
  const off = source => config.headers.find(rule => rule.source === source)?.headers
    .some(h => h.key === 'x-vercel-enable-rewrite-caching' && h.value === '0');
  assert.ok(off('/v1/:path*'));
  assert.ok(off('/(health|ready|version)'));
});

test('every hosted page refuses framing and sniffing, matching the container web server', () => {
  const all = Object.fromEntries(config.headers.find(rule => rule.source === '/(.*)').headers.map(h => [h.key, h.value]));
  assert.equal(all['X-Frame-Options'], 'DENY');
  assert.match(all['Content-Security-Policy'], /frame-ancestors 'none'/);
  assert.equal(all['X-Content-Type-Options'], 'nosniff');
  assert.equal(all['Referrer-Policy'], 'no-referrer');
  // The voice recorder needs the microphone on this origin only.
  assert.match(all['Permissions-Policy'], /microphone=\(self\)/);
});

test('only content-hashed build assets are cached long term', () => {
  const cached = config.headers.filter(rule => rule.headers.some(h => h.key === 'Cache-Control' && /immutable/.test(h.value)));
  assert.deepEqual(cached.map(rule => rule.source), ['/assets/(.*)']);
});

/** robots.txt as search engines read it (RFC 9309): the longest matching rule decides, and Allow wins a tie. */
const robots = readFileSync(new URL('../public/robots.txt', import.meta.url), 'utf8');
const rules = robots.split('\n').map(line => /^(Allow|Disallow): (\S+)$/.exec(line)).filter(Boolean).map(([, kind, path]) => ({allow: kind === 'Allow', path}));
function open(address) {
  const [best] = rules.filter(({path}) => path.endsWith('$') ? address === path.slice(0, -1) : address.startsWith(path))
    .sort((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow));
  return best?.allow ?? true;
}

test('robots.txt opens the public pages and keeps signed-in pages and the API out', () => {
  assert.deepEqual(robots.split('\n').filter(line => line && !/^(#.*|(Allow|Disallow): \/\S*|User-agent: \*|Sitemap: \S+)$/.test(line)), [], 'every line is one search engines know');
  assert.equal(robots.match(/^User-agent:/gm).length, 1);
  const listing = '11111111-1111-4111-8111-111111111111';
  for (const path of ['/', '/demo', ...demoPages.map(demoPagePath), '/privacy', '/community-guidelines', '/account-deletion', ...guestTabs.map(pagePath), `/?listing=${listing}`,
    '/sitemap.xml', '/assets/index-abc.js', '/images/smart-farmer-avatar.webp', '/icon.svg']) assert.ok(open(path), path);
  // What the public pages have to read before they can show anything.
  for (const path of [...guestTabs.map(tab => `${guestPaths[tab]}?limit=24`), `${guestPaths.market}/${listing}`, `${guestPaths.market}/${listing}/photos/${listing}`, '/v1/onesa/config']) assert.ok(open(path), path);
  for (const page of pages.filter(page => !['today', 'account-deletion', ...guestTabs].includes(page))) assert.equal(open(pagePath(page)), false, page);
  for (const path of ['/v1', '/v1/farms', `/v1/farms/${listing}/tasks`, '/v1/sessions', '/v1/onesa/sessions', '/v1/market/requests', '/auth/onesa/callback', '/auth/registration/complete', '/health', '/ready', '/version']) assert.equal(open(path), false, path);
  assert.match(robots, /^Sitemap: https:\/\/farmer\.onesa\.eu\/sitemap\.xml$/m);
});

test('the hosted site, the container and the offline worker leave robots.txt alone', () => {
  assert.ok(!config.rewrites.some(rule => rule.source === '/robots.txt' || /\(\.\*\)|:path\*/.test(rule.source) && !rule.source.startsWith('/v1/')), 'no rewrite catches it');
  const nginx = readFileSync(new URL('../nginx.conf', import.meta.url), 'utf8');
  assert.match(nginx, /location \/ \{ try_files \$uri \$uri\/ \/index\.html; \}/, 'an existing file is served before the app page');
  const worker = readFileSync(new URL('../vite.config.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(worker, /robots/, 'it is not stored on visitors\' devices');
  assert.match(worker, /if\(FILES\.includes\(url\.pathname\)\)/, 'the worker answers only for its own files');
});
