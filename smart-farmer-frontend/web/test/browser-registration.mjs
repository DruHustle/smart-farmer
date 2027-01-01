import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Exercise the deployed web component with two synthetic boundaries: Account and its issuer.
export async function registrationJourney(browser, ui, api, catalog, {language = 'sn', newTab = false, directSignup = false} = {}) {
  const context = await browser.newContext({serviceWorkers:'block'});
  try {
    await context.addInitScript(value => localStorage.setItem('smart-farmer-language', value), language);
    const page = await context.newPage();
    const words = catalog[language];
    const issuer = 'https://farmer-provider.example.test/';
    const callback = ui + '/auth/onesa/callback';
    const listing = '12a34567-89ab-4cde-8fab-0123456789ab';
    const destination = ui + '/?listing=' + listing;
    const headers = {'Access-Control-Allow-Origin':ui,'Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Headers':'Content-Type'};
    let challenge, nonce, exchanges = 0;
    await context.route(api + '/v1/onesa/config', route => route.fulfill({headers,json:{
      issuer,clientId:'synthetic-farmer',audience:'https://farmer-api.example.test',callback,signup:directSignup,
    }}));
    const registration = 'https://account.onesa.eu/register?audience=user&product=farmer&platform=web';
    await context.route(registration, route => route.fulfill({contentType:'text/html',body:
      '<a href="'+ui+'/auth/registration/complete"'+(newTab ? ' target="_blank" rel="noopener"' : '')+'>Return to Farmer</a>'}));
    await context.route(issuer + 'authorize?**', route => {
      const params = new URL(route.request().url()).searchParams;
      assert.equal(params.get('response_type'),'code');
      assert.equal(params.get('client_id'),'synthetic-farmer');
      assert.equal(params.get('audience'),'https://farmer-api.example.test');
      assert.equal(params.get('scope'),'openid profile email');
      assert.equal(params.get('redirect_uri'),callback);
      assert.equal(params.get('code_challenge_method'),'S256');
      assert.equal(params.has('prompt'),false);
      assert.equal(params.get('screen_hint'),directSignup ? 'signup' : null);
      challenge=params.get('code_challenge'); nonce=params.get('nonce');
      for (const value of [params.get('state'), challenge, nonce]) assert.match(value,/^[A-Za-z0-9_-]{43}$/);
      const url = new URL(callback);
      url.search = new URLSearchParams({code:'synthetic-signup',state:params.get('state'),iss:issuer});
      return route.fulfill({contentType:'text/html',body:'<script>location.replace('+JSON.stringify(url.href)+')</script>'});
    });
    await context.route(api + '/v1/onesa/sessions', route => {
      if (route.request().method() === 'OPTIONS') return route.fulfill({status:204, headers});
      const body = route.request().postDataJSON();
      exchanges += 1;
      assert.equal(body.code,'synthetic-signup');
      assert.equal(body.nonce,nonce);
      assert.equal(body.language,language === 'en' ? 'sn' : language);
      assert.equal(createHash('sha256').update(body.verifier).digest('base64url'),challenge);
      return route.fulfill({headers,json:{token:'synthetic-local-token',userId:listing,username:'onesa+' + listing,
        language:body.language,vaultKey:'synthetic-vault-key',expiresAt:new Date(Date.now()+300000).toISOString()}});
    });
    await page.goto(destination);
    await page.locator('button.onesa-signin').waitFor();
    assert.equal(await page.getByRole('button',{name:words.offlineUnlock,exact:true}).count(),0);
    assert.equal(await page.locator('a[href*="audience=admin"]').count(),0);
    assert.equal(await page.getByRole('link',{name:words.requestOnesaAdmin,exact:true}).count(),0);
    assert.equal(await page.getByRole('button',{name:words.requestOnesaAdmin,exact:true}).count(),0);
    const signupLink = page.getByRole('link',{name:words.createOnesaAccount,exact:true});
    const signupButton = page.getByRole('button',{name:words.createOnesaAccount,exact:true});
    assert.equal(await signupLink.count(),directSignup ? 0 : 1);
    assert.equal(await signupButton.count(),directSignup ? 1 : 0);
    const exchange = context.waitForEvent('response', response =>
      response.url() === api + '/v1/onesa/sessions' && response.request().method() === 'POST');
    let returned = page;
    if (directSignup) {
      await signupButton.click();
    } else {
      await signupLink.click();
      assert.equal(page.url(),registration);
      [returned] = await Promise.all([
        newTab ? context.waitForEvent('page') : page,
        page.getByRole('link',{name:'Return to Farmer'}).click(),
      ]);
    }
    assert.equal((await exchange).status(),200);
    await returned.waitForURL(newTab ? ui + '/' : destination);
    assert.equal(exchanges,1);
    assert.equal(await returned.evaluate(() => sessionStorage.getItem('smart-farmer:onesa:login')),null);
    // The production account namespace is distinct from old farm-password accounts.
    await returned.waitForFunction(async key => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('smart-farmer-private-v1', 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        return await new Promise((resolve, reject) => {
          const request = db.transaction('encrypted').objectStore('encrypted').getKey(key);
          request.onsuccess = () => resolve(request.result === key);
          request.onerror = () => reject(request.error);
        });
      } finally { db.close(); }
    }, api + '|onesa+' + listing);
    await returned.reload({waitUntil:'networkidle'});
    await returned.locator('button.onesa-signin').waitFor();
    assert.equal(await returned.getByRole('button',{name:words.offlineUnlock,exact:true}).count(),0);
    assert.equal(await returned.locator('input[type=password]').count(),0);
  } finally { await context.close(); }
}

export async function deniedSignInJourney(browser, ui, api, words) {
  const context = await browser.newContext({serviceWorkers:'block'});
  try {
    const page = await context.newPage();
    const issuer = 'https://farmer-provider.example.test/';
    const callback = ui + '/auth/onesa/callback';
    const destination = ui + '/?page=reports';
    let providerError = 'access_denied', description = '';
    let exchanges = 0;
    await page.addInitScript(() => localStorage.setItem('smart-farmer-language','en'));
    await page.route(api + '/v1/onesa/config', route => route.fulfill({
      headers:{'Access-Control-Allow-Origin':ui},
      json:{issuer,clientId:'synthetic-farmer',audience:'https://farmer-api.example.test',callback},
    }));
    await page.route(api + '/v1/onesa/sessions', route => {
      exchanges++;
      return route.fulfill({status:403});
    });
    await page.route(issuer + 'authorize?**', route => {
      const state = new URL(route.request().url()).searchParams.get('state');
      const url = new URL(callback);
      url.search = new URLSearchParams({state,iss:issuer,error:providerError,error_description:description});
      return route.fulfill({status:302,headers:{Location:url.href}});
    });
    await page.goto(destination);
    const hidden = 'private fixture detail', unconfirmed = 'Onesa email verification is required.';
    // Neighbouring cases show different messages, so a notice left from the last attempt never passes for the next.
    for (const [error, text, label] of [
      ['access_denied', hidden, words.signInAccessDenied],
      ['access_denied', unconfirmed, words.signInEmailUnconfirmed],
      ['access_denied', 'Onesa access is unavailable for this application.', words.signInAccessDenied],
      ['temporarily_unavailable', unconfirmed, words.onesa_unavailable],
      ['access_denied', unconfirmed + ' ' + hidden, words.signInAccessDenied],
    ]) {
      providerError = error;
      description = text;
      await page.getByRole('button',{name:words.onesaSignIn,exact:true}).click();
      const notice = page.getByRole('alert').filter({hasText:label});
      await notice.waitFor();
      assert.equal(await notice.innerText(),label);
      assert.equal(page.url(),destination);
      assert.doesNotMatch(await page.locator('body').innerText(),/private fixture detail|Onesa email verification|Onesa access is unavailable/);
      assert.equal(exchanges,0);
    }
    // A sign-in started in the phone app returns through this page: the same advice, and only fixed codes in the link.
    const state = 'native_' + 'a'.repeat(64);
    for (const [text, reason] of [[unconfirmed, 'email_unconfirmed'], [hidden, null]]) {
      await page.goto(callback + '?' + new URLSearchParams({state,iss:issuer,error:'access_denied',error_description:text}));
      const link = page.getByRole('link',{name:words.returnToApp,exact:true});
      await link.waitFor();
      assert.deepEqual(Object.fromEntries(new URL(await link.getAttribute('href')).searchParams),
        {state,iss:issuer,error:'access_denied',...(reason && {reason})});
      assert.deepEqual(await page.getByRole('alert').allInnerTexts(),reason ? [words.signInEmailUnconfirmed] : []);
      assert.doesNotMatch(await page.locator('body').innerText(),/private fixture detail|Onesa email verification/);
    }
  } finally { await context.close(); }
}
