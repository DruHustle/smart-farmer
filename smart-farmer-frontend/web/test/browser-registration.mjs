import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Exercise the deployed web component with two synthetic boundaries: Account and its issuer.
export async function registrationJourney(browser, ui, api, label, audience) {
  const context = await browser.newContext({serviceWorkers:'block'});
  try {
    const page = await context.newPage();
    const issuer = 'https://farmer-provider.example.test/';
    const callback = ui + '/auth/onesa/callback';
    const listing = '12a34567-89ab-4cde-8fab-0123456789ab';
    const destination = ui + '/?listing=' + listing;
    const headers = {'Access-Control-Allow-Origin':ui,'Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Headers':'Content-Type'};
    let challenge, nonce;
    await page.route(api + '/v1/onesa/config', route => route.fulfill({headers,json:{
      issuer,clientId:'synthetic-farmer',audience:'https://farmer-api.example.test',callback,
    }}));
    const registration = 'https://account.onesa.eu/register?audience='+audience+'&product=farmer&platform=web';
    await page.route(registration, route => route.fulfill({contentType:'text/html',body:
      '<a href="'+ui+'/auth/registration/complete">Return to Farmer</a>'}));
    await page.route(issuer + 'authorize?**', route => {
      const params = new URL(route.request().url()).searchParams;
      assert.equal(params.get('redirect_uri'),callback);
      assert.equal(params.get('code_challenge_method'),'S256');
      challenge=params.get('code_challenge'); nonce=params.get('nonce');
      const url = new URL(callback);
      url.search = new URLSearchParams({code:'synthetic-signup',state:params.get('state'),iss:issuer});
      return route.fulfill({contentType:'text/html',body:'<script>location.replace('+JSON.stringify(url.href)+')</script>'});
    });
    await page.route(api + '/v1/onesa/sessions', route => {
      if (route.request().method() === 'OPTIONS') return route.fulfill({status:204, headers});
      const body = route.request().postDataJSON();
      assert.equal(body.code,'synthetic-signup');
      assert.equal(body.nonce,nonce);
      assert.equal(createHash('sha256').update(body.verifier).digest('base64url'),challenge);
      return route.fulfill({headers,json:{token:'synthetic-local-token',userId:listing,username:'synthetic-farmer',
        language:'sn',vaultKey:'synthetic-vault-key',expiresAt:new Date(Date.now()+300000).toISOString()}});
    });
    await page.goto(destination);
    await page.getByRole('link',{name:label,exact:true}).click();
    assert.equal(page.url(),registration);
    const exchange = page.waitForResponse(api + '/v1/onesa/sessions');
    await page.getByRole('link',{name:'Return to Farmer'}).click();
    assert.equal((await exchange).status(),200);
    await page.waitForURL(destination);
  } finally { await context.close(); }
}

export async function deniedSignInJourney(browser, ui, api, words) {
  const context = await browser.newContext({serviceWorkers:'block'});
  try {
    const page = await context.newPage();
    const issuer = 'https://farmer-provider.example.test/';
    const callback = ui + '/auth/onesa/callback';
    const destination = ui + '/?page=reports';
    let providerError = 'access_denied';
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
      url.search = new URLSearchParams({state,iss:issuer,error:providerError,error_description:'private fixture detail'});
      return route.fulfill({status:302,headers:{Location:url.href}});
    });
    await page.goto(destination);
    for (const [error, label] of [['access_denied', words.signInAccessDenied], ['temporarily_unavailable', words.onesa_unavailable]]) {
      providerError = error;
      await page.getByRole('button',{name:words.onesaSignIn,exact:true}).click();
      const notice = page.getByRole('alert').filter({hasText:label});
      await notice.waitFor();
      assert.equal(await notice.innerText(),label);
      assert.equal(page.url(),destination);
      assert.doesNotMatch(await page.locator('body').innerText(),/private fixture detail/);
      assert.equal(exchanges,0);
    }
  } finally { await context.close(); }
}
