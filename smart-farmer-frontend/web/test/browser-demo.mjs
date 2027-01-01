import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {demoPagePath, demoPages} from '../src/lib/destination.ts';
import {guestTabs} from '../src/lib/preview.ts';
import {accessible, offerQuestion, offersJourney, syntheticOnesa} from './browser-preview.mjs';

// The open demo in a real browser. Nothing here needs the API: the demo must never call it, and the
// one real session uses the synthetic Onesa issuer with synthetic farm answers.
// Run alone, after `npm run build`: npm run test:demo

const sideways = page => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
/** Everything the visit left in the browser, apart from the language choice the first page shares. */
const leftBehind = async (page, context) => ({
  cookies: await context.cookies(),
  ...await page.evaluate(async () => ({
    local: Object.keys(localStorage).filter(key => key !== 'smart-farmer-language'), session: Object.keys(sessionStorage),
    databases: (await indexedDB.databases()).map(item => item.name),
  })),
});
/** Every saved record of the encrypted farm storage, byte for byte. */
const savedRecords = page => page.evaluate(() => new Promise((ok, fail) => {
  const open = indexedDB.open('smart-farmer-private-v1');
  open.onerror = () => fail(open.error);
  open.onsuccess = () => {
    const db = open.result, store = db.transaction('encrypted', 'readonly').objectStore('encrypted'), keys = store.getAllKeys(), values = store.getAll();
    values.onerror = () => fail(values.error);
    values.onsuccess = () => {db.close(); ok(keys.result.map((key, index) => [key, [...new Uint8Array(values.result[index].bytes)].join()]));};
  };
}));

/** Collects what a demo page must never do. Requests for the web app's own files are the only ones allowed. */
function watchDemo(page, ui) {
  const problems = [];
  let active = true;
  page.on('request', request => {
    const url = new URL(request.url());
    if (active && (url.origin !== ui || url.pathname.startsWith('/v1') || request.method() !== 'GET' || request.headers().authorization) && !['data:', 'blob:'].includes(url.protocol)) problems.push(`request ${request.method()} ${url.href}`);
  });
  page.on('pageerror', error => {if (active) problems.push('error: ' + error.message);});
  page.on('console', message => {if (active && message.type() === 'error') problems.push('console: ' + message.text());});
  return {problems, stop() {active = false; assert.deepEqual(problems, [], 'the demo asks no server for anything and shows no errors');}};
}

export async function demoJourney(browser, ui, api, catalog) {
  for (const [language, width] of [['en', 1360], ['sn', 390], ['nd', 320]]) {
    const t = catalog[language];
    const context = await browser.newContext({serviceWorkers: 'block', viewport: {width, height: 844}});
    await context.addInitScript(value => localStorage.setItem('smart-farmer-language', value), language);
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      await syntheticOnesa(page, ui, api, language === 'en' ? 'sn' : language);
      // The first page asks whether the public lists have something in them. Both questions are over before the demo is watched.
      for (const tab of guestTabs) await page.route(offerQuestion(api, tab), route => route.fulfill({headers: {'Access-Control-Allow-Origin': ui}, json: {items: [], nextCursor: null}}));
      const asked = Promise.all(guestTabs.map(tab => page.waitForResponse(offerQuestion(api, tab))));
      await page.goto(ui);
      await asked;
      const explore = page.getByRole('link', {name: t.exploreDemo, exact: true});
      const signIn = page.locator('.auth-top .onesa-signin');
      await signIn.waitFor();
      // The demo leads; signing in stays one click away at the top of the page.
      const [demoBox, signInBox] = await Promise.all([explore.boundingBox(), signIn.boundingBox()]);
      assert.ok(demoBox.height >= 44 && signInBox.height >= 44 && signInBox.y < demoBox.y && signInBox.x + signInBox.width <= width, `both actions fit at ${width}px`);
      assert.equal(await sideways(page), 0, `first page fits ${width}px`);
      // The first page itself looks for saved farm accounts, which creates an empty database.
      const before = await leftBehind(page, context);
      const demo = watchDemo(page, ui);
      await explore.click();
      await page.waitForURL(ui + '/demo');
      const bar = page.getByRole('region', {name: t.demoLine}), glance = page.locator('.farm-glance');
      await glance.waitFor();
      assert.equal(await glance.locator('.field-card').count(), 5);
      assert.ok(await glance.getByText(t.irrigated, {exact: false}).count() >= 2 && await glance.getByText(t.rainFed, {exact: false}).count() >= 2, 'irrigated and rain-fed fields');
      await accessible(page, 'body');
      await page.reload();
      await glance.waitFor();
      assert.equal(new URL(page.url()).pathname, '/demo');
      // Every open page renders its sample: no unanswered request, no error, nothing wider than the screen.
      for (const name of demoPages) {
        await page.goto(ui + demoPagePath(name));
        await page.getByRole('main').getByRole('heading').first().waitFor();
        await page.waitForTimeout(150);
        assert.ok(await bar.getByText(t.demoLine, {exact: true}).isVisible(), `${name} says it is a demo`);
        assert.equal(await page.locator('.demo-notice').count(), 0, `${name} opens without a message`);
        assert.equal(await page.getByText(t.error, {exact: true}).count(), 0, `${name} opens without an error`);
        assert.equal(await sideways(page), 0, `${name} fits ${width}px in ${language}`);
      }
      // Account and device pages are not part of the demo, even by address.
      await page.goto(ui + '/demo?page=people');
      await glance.waitFor();

      // A change works in this tab, and a new page load starts from the sample again.
      const first = await page.locator('.task-priority h2').innerText();
      const row = page.locator('.task-row').filter({hasText: first});
      await row.getByRole('button', {name: t.markDone}).click();
      await row.getByLabel(t.doneEvidence).fill('Done in the demo');
      await row.locator('form').getByRole('button', {name: t.markDone}).click();
      await page.locator('.demo-notice').getByText(t.demoChanged).waitFor();
      await page.waitForFunction(title => document.querySelector('.task-priority h2')?.textContent !== title, first);
      await page.reload();
      await glance.waitFor();
      assert.equal(await page.locator('.task-priority h2').innerText(), first);

      // What needs an account says so in one sentence, with the way to sign in.
      await page.goto(ui + demoPagePath('market'));
      await page.getByRole('button', {name: t.marketFollowSeller}).first().click();
      const notice = page.locator('.demo-notice');
      await notice.getByText(t.demo_account_required).waitFor();
      assert.equal(await notice.getByRole('link', {name: t.signIn}).getAttribute('href'), '/?page=market#sign-in');
      assert.equal(await sideways(page), 0);
      await accessible(page, '.demo-bar');
      // Dialogs cover the page, so they say it themselves.
      await page.goto(ui + demoPagePath('forum'));
      await page.getByRole('main').locator('.primary').first().click();
      const composer = page.getByRole('dialog');
      await composer.getByTestId('forum-compose-name').fill('Sample visitor');
      await composer.getByTestId('forum-compose-title').fill('A sample question');
      await composer.getByTestId('forum-compose-body').fill('Written in the demo');
      for (const box of await composer.getByRole('checkbox').all()) await box.check();
      await composer.getByTestId('forum-compose-submit').click();
      const refusal = composer.getByRole('alert');
      await refusal.getByText(t.demo_account_required).waitFor();
      assert.ok(await refusal.getByRole('link', {name: t.signIn}).isVisible());
      await composer.getByRole('button', {name: t.close}).click();
      assert.deepEqual(await leftBehind(page, context), before, 'the demo leaves nothing behind');
      demo.stop();

      // Back to the first page, and in again to sign in: the way out returns to the same page of the real farm.
      await bar.getByRole('link', {name: t.demoLeave}).click();
      await page.waitForURL(ui + '/');
      await explore.waitFor();
      await page.goto(ui + demoPagePath('market'));
      const exchange = page.waitForResponse(api + '/v1/onesa/sessions');
      await bar.getByRole('link', {name: t.signIn, exact: true}).click();
      assert.equal((await exchange).status(), 200);
      await page.waitForURL(ui + '/?page=market');
      assert.equal(await page.locator('.demo-bar').count(), 0);
      assert.equal(await page.evaluate(() => location.hash), '');
    } finally {
      await context.close();
    }
  }
}

/** A shared demo address, opened by somebody who has never seen the site, leaves no trace in the browser. */
export async function demoAddressJourney(browser, ui) {
  const context = await browser.newContext({viewport: {width: 390, height: 844}});
  try {
    const page = await context.newPage();
    const demo = watchDemo(page, ui);
    await page.goto(ui + '/demo?page=stock');
    await page.getByRole('main').getByRole('heading').first().waitFor();
    await page.waitForLoadState('networkidle');
    assert.deepEqual(await leftBehind(page, context), {cookies: [], local: [], session: [], databases: []});
    assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), 0);
    demo.stop();
  } finally {
    await context.close();
  }
}

/**
 * The same overview leads Today for a signed-in farmer, where the data is real and often incomplete. An old forecast
 * says how old it is, unknown rain is not 0 mm, stock without alert levels is not called fine, and open problems come first.
 */
export async function signedInTodayJourney(browser, ui, api, catalog) {
  const headers = {'Access-Control-Allow-Origin': ui, 'Access-Control-Allow-Methods': 'GET,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization,Accept-Language,Cache-Control'};
  const farm = {id: '6c1f4f5e-8a43-4d0a-9a51-3f7f0a6e2b12', name: 'Synthetic large farm', role: 'owner', timezone: 'Africa/Harare'};
  const id = index => `0f0a3c55-1c5e-4b0e-8a55-6f1f3f3f9c${String(index).padStart(2, '0')}`;
  const field = index => ({id: id(index), name: `Block ${index}`, enterprise_type: 'crop', crop: 'Sorghum', irrigation: index % 2 === 0, area_ha: 2, stage: 'Tillering', status: 'active', version: 1});
  const forecast = (hoursOld, rain) => {
    const fetched = Date.now() - hoursOld * 3_600_000, time = Array.from({length: 72}, (_, hour) => new Date(fetched + (hour - 24) * 3_600_000).toISOString());
    return {fetchedAt: new Date(fetched).toISOString(), validFrom: time[0], validUntil: new Date(fetched + 72 * 3_600_000).toISOString(), attribution: 'Synthetic forecast', hourly: {time, temperature_2m: time.map((_, hour) => 18 + hour % 12), precipitation: time.map(() => rain), wind_speed_10m: time.map(() => 9)}};
  };
  const cases = [
    {language: 'nd', width: 320, fields: 8, weather: {forecast: forecast(30, null), stale: true, locationMatched: true}, level: null, old: true},
    {language: 'en', width: 1280, fields: 6, weather: {forecast: forecast(0, 0.1), stale: false, locationMatched: true}, level: 10, old: false},
  ];
  for (const {language, width, fields, weather, level, old} of cases) {
    const t = catalog[language];
    const context = await browser.newContext({serviceWorkers: 'block', viewport: {width, height: 844}});
    await context.addInitScript(value => localStorage.setItem('smart-farmer-language', value), language);
    try {
      const page = await context.newPage(), stock = [{id: id(90), name: 'Layer feed', unit: 'kg', quantity: level === null ? 0 : 40, reserved_quantity: 0, reorder_level: level, project_id: null, version: 1}];
      page.setDefaultTimeout(15000);
      const answers = {projects: Array.from({length: fields}, (_, index) => field(index + 1)), stock, incidents: [{id: id(91), project_id: id(1), title: 'Fence down at Block 1', description: '', severity: 'high', status: 'open', version: 1, created_at: new Date().toISOString()}]};
      await context.route(api + '/v1/**', route => {
        const path = new URL(route.request().url()).pathname;
        if (route.request().method() === 'OPTIONS') return route.fulfill({status: 204, headers});
        if (path.endsWith('/weather')) return route.fulfill({headers, json: weather});
        return route.fulfill({headers, json: {items: path === '/v1/farms' ? [farm] : answers[path.split(farm.id + '/')[1]] ?? []}});
      });
      await syntheticOnesa(page, ui, api, language === 'en' ? 'sn' : language);
      await page.goto(ui);
      await page.locator('.auth-top .onesa-signin').click();
      const glance = page.locator('.farm-glance'), tile = title => glance.locator('.glance-tile').filter({hasText: title});
      const forecastTile = tile(t.weatherToday);
      await forecastTile.waitFor();
      const [problems, overview] = await Promise.all([page.locator('.urgent-summary').boundingBox(), glance.boundingBox()]);
      assert.ok(problems.y + problems.height <= overview.y, 'open problems come before the overview');
      assert.equal(await glance.locator('.field-card').count(), 6);
      const rain = await forecastTile.getByText(t.rainExpected, {exact: false}).last().innerText();
      assert.equal(/— mm/.test(rain), old, rain);
      assert.equal(await forecastTile.getByText(t.stale, {exact: false}).count() > 0, old, 'only an old forecast says that it is old');
      if (old) assert.match(await forecastTile.locator('.stale').innerText(), /\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/);
      assert.equal(await tile(t.lowStock).count(), level === null ? 0 : 1);
      assert.equal(await glance.getByText(t.nothingLow, {exact: true}).count(), level === null ? 0 : 1, 'nobody can say that stock is fine without an alert level');
      assert.equal(await sideways(page), 0, `Today fits ${width}px in ${language}`);
      await accessible(page, '.farm-glance');
      const everyField = glance.getByRole('button', {name: `${t.allFields} (${fields})`});
      assert.equal(await everyField.count(), fields > 6 ? 1 : 0);
      if (fields > 6) {
        assert.ok((await everyField.boundingBox()).height >= 44);
        await everyField.click();
        await page.getByText(`Block ${fields}`, {exact: true}).first().waitFor();
      } else {
        // Without a connection the saved forecast stays and says how old it is.
        await context.setOffline(true);
        await forecastTile.locator('.stale').waitFor();
      }
    } finally {
      await context.close();
    }
  }
}

/** A signed-in person with work waiting on the device opens the demo, changes things there and comes back. */
export async function demoIsolationJourney(browser, ui, api, catalog) {
  const t = catalog.en, headers = {'Access-Control-Allow-Origin': ui, 'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization,Accept-Language,Cache-Control'};
  const farm = {id: '6c1f4f5e-8a43-4d0a-9a51-3f7f0a6e2b11', name: 'Synthetic own farm', role: 'owner', timezone: 'Africa/Harare'};
  const project = {id: '0f0a3c55-1c5e-4b0e-8a55-6f1f3f3f9c01', name: 'Synthetic own field', enterprise_type: 'crop', crop: 'Sorghum', irrigation: false, area_ha: 2, stage: 'Tillering', status: 'active', version: 1};
  const context = await browser.newContext({serviceWorkers: 'block', viewport: {width: 1280, height: 900}});
  await context.addInitScript(() => localStorage.setItem('smart-farmer-language', 'en'));
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const sent = [];
    await context.route(api + '/v1/**', route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (request.method() === 'OPTIONS') return route.fulfill({status: 204, headers});
      // The farm's own record cannot be delivered, so it has to wait on this device.
      if (request.method() !== 'GET') {sent.push(path); return route.abort('failed');}
      return route.fulfill({headers, json: {items: path === '/v1/farms' ? [farm] : path.endsWith(farm.id + '/projects') ? [project] : []}});
    });
    await syntheticOnesa(page, ui, api, 'sn');
    await page.goto(ui);
    await page.locator('.auth-top .onesa-signin').click();
    await page.getByText(farm.name).first().waitFor();
    await page.locator('.record-fab').click();
    await page.getByRole('dialog').getByLabel(t.note, {exact: false}).first().fill('Own work waiting for a connection');
    await page.getByRole('dialog').getByRole('button', {name: t.save, exact: false}).last().click();
    const waiting = page.locator('.overview-strip button', {hasText: t.pending});
    await waiting.getByText('1', {exact: true}).waitFor();
    await page.waitForTimeout(500);
    const before = await savedRecords(page), sentBefore = sent.length;
    assert.ok(before.length > 0, 'the real account has encrypted records on this device');

    const demoPage = await context.newPage();
    const demo = watchDemo(demoPage, ui);
    await demoPage.goto(ui + '/demo');
    await demoPage.locator('.farm-glance').waitFor();
    assert.equal(await demoPage.getByText(farm.name).count(), 0, 'the demo shows the sample farm, not the own farm');
    await demoPage.locator('.record-fab').click();
    await demoPage.getByRole('dialog').getByLabel(t.note, {exact: false}).first().fill('Only in the demo');
    await demoPage.getByRole('dialog').getByRole('button', {name: t.save, exact: false}).last().click();
    await demoPage.locator('.demo-notice').getByText(t.demoChanged).waitFor();
    await demoPage.getByText('Only in the demo').first().waitFor();
    demo.stop();
    assert.deepEqual(await savedRecords(page), before, 'not one byte of the saved farm changed');
    assert.equal(sent.length, sentBefore, 'the demo sent nothing');
    await demoPage.close();
    await page.bringToFront();
    assert.equal(await waiting.getByText('1', {exact: true}).count(), 1, 'the own record still waits');
    assert.equal(await page.getByText('Only in the demo').count(), 0);
    assert.equal(await page.locator('.demo-bar').count(), 0);
  } finally {
    await context.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const {catalog} = await import('../src/locales.ts');
  const port = process.env.DEMO_PORT ?? '4183', ui = `http://127.0.0.1:${port}`, api = process.env.VITE_API_URL ?? 'http://localhost:3000';
  const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1', '--port', port, '--strictPort'], {cwd: resolve(dirname(fileURLToPath(import.meta.url)), '..'), stdio: 'ignore'});
  let browser;
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await fetch(ui).then(response => response.ok, () => false)) break;
      await new Promise(done => setTimeout(done, 200));
    }
    browser = await chromium.launch({headless: true, ...(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {})});
    await demoJourney(browser, ui, api, catalog);
    console.log('PASS: The demo opens from the first page and by address, reloads, shows every page, changes in memory, asks for an account and calls no API (en 1360px, sn 390px, nd 320px)');
    await offersJourney(browser, ui, api, catalog);
    console.log('PASS: The first page offers to browse only public lists that have something in them, without waiting for them (en 1280px, sn 390px, nd 320px)');
    await demoAddressJourney(browser, ui);
    console.log('PASS: A shared demo address leaves no cookie, session, storage or service worker behind');
    await signedInTodayJourney(browser, ui, api, catalog);
    console.log('PASS: Today of a signed-in farmer puts open problems first, shows at most six fields, marks an old forecast and never calls unknown rain or unwatched stock fine (nd 320px, en 1280px)');
    await demoIsolationJourney(browser, ui, api, catalog);
    console.log('PASS: Work waiting on the device of a signed-in person is byte for byte the same after using the demo');
  } finally {
    await browser?.close();
    server.kill('SIGTERM');
  }
}
