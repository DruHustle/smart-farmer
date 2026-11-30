import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';

// Real rendered client with explicit synthetic identity/commissioning boundaries.
// Server MFA, ownership, locking and interlocks are exercised against PostgreSQL
// by the backend suite; this journey does not represent physical commissioning.
export async function commissioningJourney(browser, ui, api, words, {mismatch = false, lostResponse = false} = {}) {
  const context = await browser.newContext({viewport:{width:390,height:844}, serviceWorkers:'block'});
  try {
    await context.addInitScript(() => localStorage.setItem('smart-farmer-language', 'en'));
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    const issuer = 'https://farmer-verification.example.test/', callback = ui+'/auth/onesa/callback';
    const owner = randomUUID(), other = randomUUID(), farmId = randomUUID(), assetId = randomUUID();
    const farm = {id:farmId, name:'Commissioning fixture', timezone:'Africa/Harare', role:'owner'};
    const asset = {id:assetId, version:4, name:'Fixture pump', category:'pump', model:'Fixture model', protocol:'http',
      integration_state:'connected-awaiting-verification', capabilities:{telemetry:[],commands:[]}, last_observed_at:null, fresh:false, latest_telemetry:null};
    const headers = {'Access-Control-Allow-Origin':ui, 'Access-Control-Allow-Methods':'GET,POST,DELETE,OPTIONS', 'Access-Control-Allow-Headers':'Content-Type,Authorization'};
    const config = {issuer, clientId:'farmer-verification-fixture', audience:'https://farmer-api.example.test', callback};
    const submissions = [], revocations = [];
    let authorizations = 0, exchanges = 0, challenge, nonce, verification = false;
    await context.route(api+'/v1/**', async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (request.method() === 'OPTIONS') return route.fulfill({status:204, headers});
      if (path === '/v1/onesa/config') return route.fulfill({headers,json:config});
      if (path === '/v1/onesa/sessions') {
        const body = request.postDataJSON(); exchanges++;
        assert.equal(body.nonce, nonce);
        assert.equal(createHash('sha256').update(body.verifier).digest('base64url'), challenge);
        const wrong = verification && mismatch;
        return route.fulfill({headers,json:{token:wrong ? 'foreign-session' : 'owner-session-'+exchanges,
          userId:wrong ? other : owner, username:wrong ? 'foreign-owner' : 'managed-owner', language:'sn',
          vaultKey:'private-fixture-vault-key', expiresAt:new Date(Date.now()+300000).toISOString()}});
      }
      if (path === '/v1/sessions/current' && request.method() === 'DELETE') {
        revocations.push(request.headers().authorization);
        return route.fulfill({status:204,headers});
      }
      if (path === '/v1/me') return route.fulfill({headers,json:{id:owner,username:'managed-owner',language:'sn',commissioningReauthentication:'managed_mfa'}});
      if (path === '/v1/farms') return route.fulfill({headers,json:{items:[farm]}});
      if (path === `/v1/farms/${farmId}/assets`) return route.fulfill({headers,json:{items:[asset]}});
      if (path === `/v1/farms/${farmId}/assets/${assetId}/commissioning`) {
        const body = request.postDataJSON(); submissions.push(body);
        assert.equal('password' in body, false);
        assert.equal(body.confirmed, true);
        if (lostResponse && submissions.length === 1) return route.abort('failed');
        if (!verification) return route.fulfill({status:403,headers,json:{error:'fresh_mfa_required'}});
        return route.fulfill({headers,json:{id:body.id}});
      }
      return route.fulfill({headers,json:{items:[]}});
    });
    await context.route(issuer+'authorize?**', route => {
      const params = new URL(route.request().url()).searchParams;
      authorizations++; verification = authorizations > 1;
      assert.equal(params.get('client_id'),config.clientId);
      assert.equal(params.get('audience'),config.audience);
      assert.equal(params.get('code_challenge_method'),'S256');
      assert.equal(params.get('prompt'),verification ? 'login' : null);
      assert.equal(params.get('max_age'),verification ? '0' : null);
      assert.equal(params.get('acr_values'),verification ? 'http://schemas.openid.net/pape/policies/2007/06/multi-factor' : null);
      challenge = params.get('code_challenge'); nonce = params.get('nonce');
      for (const value of [params.get('state'),challenge,nonce]) assert.match(value,/^[A-Za-z0-9_-]{43}$/);
      const target = new URL(callback); target.search = new URLSearchParams({state:params.get('state'),code:'fixture-'+authorizations,iss:issuer});
      return route.fulfill({contentType:'text/html',body:'<script>location.replace('+JSON.stringify(target.href)+')</script>'});
    });
    await page.goto(ui+'/?page=equipment');
    await page.locator('button.onesa-signin').click();
    const card = page.locator('.asset-card').filter({has:page.getByRole('heading',{name:asset.name,exact:true})});
    await card.waitFor();
    await card.locator('summary').filter({hasText:words.details}).click();
    await card.locator('summary').filter({hasText:words.commissioning}).click();
    const section = card.locator('details').filter({has:page.locator('summary').filter({hasText:words.commissioning})}).last();
    let form = section.locator('form');
    await form.getByRole('button',{name:words.verifyWithOnesa,exact:true}).waitFor();
    assert.equal(await form.locator('input[name="password"]').count(),0);
    const evidence = 'PRIVATE-REVIEW-CANARY: inspected fixture locally';
    await form.locator('textarea[name="evidence"]').fill(evidence);
    await form.locator('input[name="identityVerified"]').check();
    await form.locator('input[name="mappingVerified"]').check();
    await form.locator('input[name="confirmed"]').check();
    await form.getByRole('button',{name:words.save,exact:true}).click();
    await form.getByRole('alert').filter({hasText:lostResponse ? words.network_error : words.fresh_mfa_required}).waitFor();
    assert.equal(await form.locator('textarea[name="evidence"]').isDisabled(),lostResponse);
    assert.equal(submissions.length,1);
    // The local return route already matches before the async encrypted save
    // starts navigation. Wait for the owned exchange, not that old URL/form.
    const verifiedExchange = context.waitForEvent('response', response =>
      response.url() === api+'/v1/onesa/sessions' && response.request().method() === 'POST');
    await form.getByRole('button',{name:words.verifyWithOnesa,exact:true}).click();
    assert.equal((await verifiedExchange).status(),200);
    if (mismatch) {
      await page.getByRole('alert').filter({hasText:words.onesa_account_mismatch}).waitFor();
      assert.deepEqual(revocations,['Bearer foreign-session']);
      assert.equal(await page.locator('.app-shell').count(),0);
      assert.equal(submissions.length,1);
    } else {
      await page.waitForURL(ui+'/?page=equipment');
      form = page.locator('.asset-card').filter({hasText:asset.name}).locator('form').filter({has:page.locator('textarea[name="evidence"]')});
      await form.getByRole('button',{name:words.verifyWithOnesa,exact:true}).waitFor();
      assert.equal(await form.locator('textarea[name="evidence"]').inputValue(),evidence);
      assert.equal(await form.locator('input[name="identityVerified"]').isChecked(),true);
      assert.equal(await form.locator('input[name="mappingVerified"]').isChecked(),true);
      assert.equal(await form.locator('textarea[name="evidence"]').isDisabled(),lostResponse);
      assert.equal(await form.locator('input[name="confirmed"]').isChecked(),false);
      assert.equal(submissions.length,1,'returning from verification must not commission equipment');
      await form.locator('input[name="confirmed"]').check();
      await form.getByRole('button',{name:words.save,exact:true}).click();
      await page.waitForFunction(() => document.querySelector('textarea[name="evidence"]')?.value === '');
      assert.equal(submissions.length,2);
      assert.deepEqual(submissions[1],submissions[0],'explicit retry preserves the full reviewed payload and request identity');
      assert.deepEqual(revocations,[]);
    }
    assert.equal(exchanges,2); assert.equal(authorizations,2);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('smart-farmer:onesa:login')),null);
  } finally {await context.close();}
}
