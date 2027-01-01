import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import {guestPaths, guestTabs} from '../src/lib/preview.ts';

// Signed-out journeys. The Onesa issuer and code exchange are synthetic boundaries, as in the
// registration journey; the market and service offers come from the real API and database.

/** Watches a signed-out page: no credentials, no HTTP errors and no console errors until `stop()`. */
function watchSignedOut(page) {
  const state = {failures: [], tokens: [], active: true};
  page.on('request', request => {if (state.active && request.headers().authorization) state.tokens.push(request.url());});
  page.on('response', response => {if (state.active && response.status() >= 400) state.failures.push(`${response.status()} ${response.url()}`);});
  page.on('console', message => {if (state.active && message.type() === 'error') state.failures.push('console: ' + message.text());});
  return {stop() {
    state.active = false;
    assert.deepEqual(state.tokens, [], 'signed-out pages send no credentials');
    assert.deepEqual(state.failures, [], 'signed-out pages load without errors');
  }};
}

/** Routes Onesa sign-in through a synthetic issuer that returns straight to the Farmer callback. */
export async function syntheticOnesa(page, ui, api, language) {
  const issuer = 'https://farmer-provider.example.test/';
  const callback = ui + '/auth/onesa/callback';
  const headers = {'Access-Control-Allow-Origin': ui, 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type'};
  let challenge, nonce;
  await page.route(api + '/v1/onesa/config', route => route.fulfill({headers, json: {
    issuer, clientId: 'synthetic-farmer', audience: 'https://farmer-api.example.test', callback,
  }}));
  await page.route(issuer + 'authorize?**', route => {
    const params = new URL(route.request().url()).searchParams;
    assert.equal(params.get('redirect_uri'), callback);
    assert.equal(params.get('code_challenge_method'), 'S256');
    challenge = params.get('code_challenge'); nonce = params.get('nonce');
    const url = new URL(callback);
    url.search = new URLSearchParams({code: 'synthetic-preview', state: params.get('state'), iss: issuer});
    return route.fulfill({contentType: 'text/html', body: '<script>location.replace(' + JSON.stringify(url.href) + ')</script>'});
  });
  await page.route(api + '/v1/onesa/sessions', route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({status: 204, headers});
    const body = route.request().postDataJSON();
    assert.equal(body.code, 'synthetic-preview');
    assert.equal(body.language, language);
    assert.equal(body.nonce, nonce);
    assert.equal(createHash('sha256').update(body.verifier).digest('base64url'), challenge);
    return route.fulfill({headers, json: {token: 'synthetic-preview-token', userId: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', username: 'synthetic-visitor',
      language, vaultKey: 'synthetic-preview-vault-key', expiresAt: new Date(Date.now() + 300000).toISOString()}});
  });
}

export async function accessible(page, selector) {
  const result = await new AxeBuilder({page}).include(selector).analyze();
  assert.deepEqual(result.violations.filter(item => ['critical', 'serious'].includes(item.impact)).map(item => ({id: item.id, nodes: item.nodes.length})), [], selector);
}

/** What the first page asks each public list before it offers to browse it. */
export const offerQuestion = (api, tab) => `${api}${guestPaths[tab]}?limit=1`;

async function openContext(browser, language, width) {
  const context = await browser.newContext({serviceWorkers: 'block', viewport: {width, height: 900}});
  if (language) await context.addInitScript(lang => localStorage.setItem('smart-farmer-language', lang), language);
  return context;
}

// Signed-out visitors see Farmer's features first; each opens in the demo, and signing in returns to the chosen feature.
export async function previewJourney(browser, ui, api, catalog) {
  for (const [language, width] of [['sn', 1280], ['nd', 320], ['en', 390]]) {
    const t = catalog[language];
    const context = await openContext(browser, language === 'en' ? null : language, width);
    try {
      const page = await context.newPage();
      const signedOut = watchSignedOut(page);
      // The existing account API uses Shona or Northern Ndebele.
      await syntheticOnesa(page, ui, api, language === 'en' ? 'sn' : language);
      await page.goto(ui);
      if (language === 'en') {
        // A first visit with no saved choice opens in English, and the choice persists.
        await page.getByRole('combobox', {name: t.language, exact: true}).waitFor();
        assert.equal(await page.locator('html').getAttribute('lang'), 'en');
        await page.reload();
        await page.getByRole('combobox', {name: t.language, exact: true}).waitFor();
      }
      const preview = page.getByRole('region', {name: t.previewTitle});
      await preview.waitFor();
      assert.equal(await preview.getByRole('article').count(), 9);
      for (const title of [t.previewTodayTitle, t.previewFarmTitle, t.previewAdviceTitle, t.previewWeatherTitle, t.market, t.services, t.previewAccountingTitle, t.previewRecordsTitle, t.forum]) {
        await preview.getByRole('heading', {name: title, exact: true}).waitFor();
        const box = await preview.getByRole('link', {name: `${t.demoOpenPage}: ${title}`, exact: true}).boundingBox();
        assert.ok(box && box.height >= 44, `${title} action is a full-size tap target`);
      }
      // Only a public list that has something in it can be browsed from here.
      await page.waitForLoadState('networkidle');
      for (const tab of guestTabs) {
        const {items} = await (await fetch(offerQuestion(api, tab))).json();
        assert.equal(await preview.getByRole('button', {name: `${t.guestBrowse}: ${t[tab]}`, exact: true}).count(), items.length ? 1 : 0, tab);
      }
      const navigation = page.getByRole('navigation', {name: t.previewNavigation});
      await navigation.getByRole('link', {name: t.previewMobileApps, exact: true}).click();
      assert.equal(new URL(page.url()).hash, '#mobile-apps');
      await page.getByRole('region', {name: t.mobileTitle, exact: true}).waitFor();
      await navigation.getByRole('link', {name: t.previewFeatures, exact: true}).click();
      assert.equal(new URL(page.url()).hash, '#features');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `no sideways scroll at ${width}px`);
      await accessible(page, '.public-preview');
      await accessible(page, '.app-availability');
      // The account-deletion explanation reads title first, then text, at every width.
      await page.goto(ui + '/account-deletion');
      const deletion = page.locator('.deletion-notice');
      await deletion.getByText(t.deletionTitle, {exact: true}).waitFor();
      const [deletionTitle, deletionText] = await Promise.all([deletion.locator('strong').boundingBox(), deletion.locator('p').boundingBox()]);
      assert.ok(deletionTitle && deletionText && deletionText.y >= deletionTitle.y + deletionTitle.height - 1, `deletion title sits above its explanation at ${width}px`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `no sideways scroll on account deletion at ${width}px`);
      await page.goto(ui);
      await preview.waitFor();
      // A feature opens in the demo; its sign-in link leads to the same feature of the visitor's own farm.
      await preview.getByRole('link', {name: `${t.demoOpenPage}: ${t.market}`, exact: true}).click();
      await page.waitForURL(ui + '/demo?page=market');
      const bar = page.getByRole('region', {name: t.demoLine});
      await bar.waitFor();
      signedOut.stop();

      const exchange = page.waitForResponse(api + '/v1/onesa/sessions');
      await bar.getByRole('link', {name: t.signIn, exact: true}).click();
      assert.equal((await exchange).status(), 200);
      await page.waitForURL(ui + '/?page=market');
      const current = page.locator('nav [aria-current=page]:visible').first();
      await current.waitFor();
      assert.ok((await current.innerText()).includes(t.market), 'sign-in returns to the chosen feature');
      assert.equal(await page.locator('html').getAttribute('lang'), language);
      assert.equal(await page.evaluate(() => localStorage.getItem('smart-farmer-language')), language);
    } finally {
      await context.close();
    }
  }
}

/**
 * The first page never leads into an empty list. Browsing appears per list once there is something in it;
 * an empty, slow or failing answer changes nothing else on the page. The API's answers are synthetic.
 */
export async function offersJourney(browser, ui, api, catalog) {
  const headers = {'Access-Control-Allow-Origin': ui};
  const offer = {id: '11111111-1111-4111-8111-111111111111', title: 'Synthetic maize offer', price: 12, currency: 'USD', price_quantity: 50, unit: 'kg',
    available_quantity: 200, collection_area: 'Synthetic area', seller_name: 'Synthetic seller', photo_media_ids: [], expected_harvest: false, terms: ''};
  for (const [language, width] of [['en', 1280], ['sn', 390], ['nd', 320]]) {
    const t = catalog[language];
    const context = await openContext(browser, language, width);
    try {
      const page = await context.newPage(), lists = {};
      page.setDefaultTimeout(15000);
      await syntheticOnesa(page, ui, api, language === 'en' ? 'sn' : language);
      for (const tab of guestTabs) await page.route(url => url.href.startsWith(api + guestPaths[tab] + '?'), route => lists[tab](route));
      const answer = items => route => route.fulfill({headers, json: {items, nextCursor: null}});
      const browse = tab => page.getByRole('button', {name: `${t.guestBrowse}: ${t[tab]}`, exact: true});
      const sample = tab => page.getByRole('link', {name: `${t.demoOpenPage}: ${t[tab]}`, exact: true});
      const visit = async () => {
        await page.goto(ui);
        await page.locator('.auth-top .onesa-signin:enabled').waitFor();
      };

      Object.assign(lists, {market: answer([]), services: answer([])});
      await visit();
      await page.waitForLoadState('networkidle');
      for (const tab of guestTabs) {
        assert.equal(await browse(tab).count(), 0, `${tab} is empty, so nobody is sent there`);
        assert.ok((await sample(tab).boundingBox()).height >= 44, `${tab} keeps its sample in the demo`);
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `no sideways scroll at ${width}px`);
      await accessible(page, '.public-preview');

      // Signing in and the demo never wait for the lists, and one slow list does not hold the other up.
      let release;
      const slow = new Promise(done => {release = done;});
      Object.assign(lists, {market: answer([offer]), services: async route => {await slow; await answer([{id: offer.id, name: 'Synthetic tractor'}])(route);}});
      await visit();
      await browse('market').waitFor();
      assert.equal(await browse('services').count(), 0, 'nothing is promised before the answer');
      assert.ok((await browse('market').boundingBox()).height >= 44);
      release();
      await browse('services').waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `no sideways scroll with both lists at ${width}px`);
      await accessible(page, '.public-preview');
      await browse('market').click();
      await page.getByRole('region', {name: t.guestTitle}).getByRole('article', {name: offer.title}).waitFor();
      assert.equal(new URL(page.url()).search, '?page=market');

      Object.assign(lists, {market: route => route.fulfill({status: 503, headers, json: {error: 'internal_error'}}), services: route => route.abort('failed')});
      await visit();
      await page.waitForLoadState('networkidle');
      for (const tab of guestTabs) {
        assert.equal(await browse(tab).count(), 0, `${tab} is unavailable`);
        assert.ok(await sample(tab).isVisible());
      }
      assert.equal(await page.getByRole('alert').count(), 0, 'a list that fails is no error for the visitor');
    } finally {
      await context.close();
    }
  }
}

// Guests browse real public market and service offers without credentials; buying signs in and
// returns to the same listing. Runs after the suite has published listings and services.
export async function guestJourney(browser, ui, api, catalog) {
  const published = await (await fetch(`${api}/v1/market/listings?limit=1`)).json();
  assert.ok(published.items.length > 0, 'the suite has an active public listing to browse');
  const listing = published.items[0];
  const services = await (await fetch(`${api}/v1/services?limit=1`)).json();
  for (const [language, width] of [['nd', 1280], ['sn', 320]]) {
    const t = catalog[language];
    const context = await openContext(browser, language, width);
    try {
      const page = await context.newPage();
      const signedOut = watchSignedOut(page);
      await syntheticOnesa(page, ui, api, language);
      // A shared listing link opens straight into guest browsing, with that listing first.
      await page.goto(`${ui}/?listing=${listing.id}`);
      const guest = page.getByRole('region', {name: t.guestTitle});
      await guest.waitFor();
      const shared = guest.locator('.guest-shared').getByRole('article', {name: listing.title});
      await shared.waitFor();
      assert.ok((await shared.innerText()).includes(listing.seller_name), 'guests see who is selling');
      // Search the public market as a guest.
      await guest.getByRole('searchbox').fill(listing.title);
      await guest.getByRole('button', {name: t.search, exact: true}).click();
      await guest.getByRole('article', {name: listing.title}).first().waitFor();
      // A search without results says so, even while the shared listing stays in view.
      await guest.getByRole('searchbox').fill('no-such-synthetic-offer');
      await guest.getByRole('button', {name: t.search, exact: true}).click();
      await guest.getByText(t.guestNoMatches, {exact: true}).waitFor();
      await shared.waitFor();
      // Service offers are also open to guests.
      await guest.getByRole('button', {name: t.services, exact: true}).click();
      assert.equal(new URL(page.url()).search, '?page=services');
      if (services.items.length) await guest.getByRole('article', {name: services.items[0].name}).first().waitFor();
      else await guest.getByText(t.guestEmptyServices, {exact: true}).waitFor();
      assert.equal(await guest.getByRole('button', {name: t.guestBook}).count() > 0, services.items.length > 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `no sideways scroll at ${width}px`);
      await accessible(page, '.guest-market');
      await guest.getByRole('button', {name: t.market, exact: true}).click();
      await shared.waitFor();
      signedOut.stop();

      // Buying or asking needs an account: sign in, then land back on the same listing.
      const exchange = page.waitForResponse(api + '/v1/onesa/sessions');
      await shared.getByRole('button', {name: t.guestBuy}).click();
      assert.equal((await exchange).status(), 200);
      await page.waitForURL(`${ui}/?listing=${listing.id}`);
      const current = page.locator('nav [aria-current=page]:visible').first();
      await current.waitFor();
      assert.ok((await current.innerText()).includes(t.market), 'sign-in returns to the shared listing in the market');
    } finally {
      await context.close();
    }
  }
}
