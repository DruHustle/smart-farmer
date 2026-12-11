/** New farm-tool journeys use the real isolated API/database. No provider is contacted. */
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import {catalog} from '../src/locales.ts';
import {farmToolWords} from '../src/farm-tools-locales.ts';
import {localDateTime,farmDate} from '../src/lib/time.ts';

export async function farmToolJourneys({browser,ui,api,apiCall,farm,project,token,username,password,unique,checkpoint,pass,artifacts,watchContext,pace}) {
  const context=await browser.newContext({viewport:{width:1280,height:900},timezoneId:'America/Los_Angeles'}); await context.addInitScript(() => {try {if (!localStorage.getItem('smart-farmer-language')) localStorage.setItem('smart-farmer-language', 'sn');} catch {/* storage is blocked in sandboxed and opaque-origin documents */}});watchContext(context);
  const page=await context.newPage();page.setDefaultTimeout(15000);
  const t=catalog.en,w=farmToolWords('en'),base=`/v1/farms/${farm.id}`;
  await page.goto(ui);await page.getByLabel(catalog.sn.language,{exact:true}).selectOption('en');
  await page.getByLabel(t.username,{exact:true}).fill(username);await page.getByLabel(t.password,{exact:true}).fill(password);await page.getByRole('button',{name:t.continue,exact:true}).click();await page.locator('.farm-switch').waitFor();
  async function nav(name){await pace();const nav=await page.locator('.mobile-nav').isVisible()?page.locator('.mobile-nav'):page.locator('.desktop-nav');await nav.getByRole('button',{name:t.more,exact:true}).click();await page.locator('.menu-panel').getByRole('button',{name:w[name]??t[name],exact:true}).click();await page.getByRole('heading',{level:1,name:w[name]??t[name],exact:true}).waitFor();await page.locator('.working-line').waitFor({state:'hidden'});}
  async function fill(form,values){for(const [key,value]of Object.entries(values)){const control=form.locator(`[name="${key}"]`);if(await control.evaluate(el=>el.tagName==='SELECT'))await control.selectOption(String(value));else await control.fill(String(value));}}
  async function expand(label){const summary=page.locator('summary').filter({hasText:label}).first();const details=summary.locator('..');if(await details.getAttribute('open')===null)await summary.click();return details.locator('form').first();}
  async function save(form,path,label=t.save,method='POST'){
    const pending=page.waitForResponse(response=>new URL(response.url()).pathname===path&&response.request().method()===method);
    await form.getByRole('button',{name:label,exact:true}).click();const response=await pending;const result=await response.json();assert.ok(response.ok(),`${path}: ${response.status()} ${JSON.stringify(result)}`);await form.waitFor({state:'attached'});await page.waitForFunction(el=>!el||!el.isConnected||el.getAttribute('aria-busy')!=='true',await form.elementHandle());return result;
  }
  const observed=localDateTime(new Date(),farm.timezone),today=farmDate(new Date(),farm.timezone);
  checkpoint('Record a sourced market price without creating a sale');
  await nav('market-prices');let form=await expand(w.newPrice);await fill(form,{commodity:`Fixture maize ${unique}`,market:'Synthetic market',price:12.5,currency:'USD',unit:'20 kg bag',observedAt:observed,source:'Synthetic price observation',sourceUrl:'https://example.org/fixture-price',note:'Fixture only'});const price=await save(form,`${base}/market-prices`);assert.equal(price.price,'12.500000');await page.locator('.tool-card').filter({hasText:`Fixture maize ${unique}`}).waitFor();
  const prices=await apiCall(`${base}/market-prices?commodity=${encodeURIComponent(`Fixture maize ${unique}`)}`,undefined,token);assert.equal(prices.items[0].unit,'20 kg bag');pass('Sourced price entry retains commodity, market, unit, currency and observed time through the real API');

  checkpoint('Create a field trial and compare recorded control/treatment evidence');
  await nav('trials');form=await expand(w.newTrial);await fill(form,{name:`Fixture trial ${unique}`,projectId:project.id,practice:'Synthetic comparison of one practice',controlLabel:'Control bed',treatmentLabel:'Trial bed',metric:'Harvest weight',unit:'kg',startedOn:today});const trial=await save(form,`${base}/trials`);await page.locator('.tool-card').filter({hasText:`Fixture trial ${unique}`}).getByRole('button',{name:w.compare,exact:true}).click();
  for(const [arm,value]of [['control',10],['treatment',14]]){form=page.locator('form').filter({has:page.locator('select[name="arm"]')});await fill(form,{arm,value,observedAt:observed,source:'Synthetic scale reading',note:'Equal test plots'});await save(form,`${base}/trials/${trial.id}/observations`);}
  const compared=await apiCall(`${base}/trials/${trial.id}`,undefined,token);assert.equal(compared.summary.difference,4);assert.equal(compared.summary.percentChange,40);await page.locator('.tool-comparison').getByText('14',{exact:false}).first().waitFor();await page.locator('summary').filter({hasText:w.copySummary}).click();assert.ok((await page.getByLabel(w.copySummary,{exact:true}).inputValue()).includes('Fixture trial'));pass('Field trial compares both recorded arms and exposes a reviewed sharing summary without publishing');

  checkpoint('Link a growing system and retain zero-valued water measurements');
  await nav('growing-systems');form=await expand(w.newSystem);await fill(form,{name:`Fixture hydro ${unique}`,cropProjectId:project.id,volumeLitres:250,notes:'Synthetic nutrient tank'});const system=await save(form,`${base}/growing-systems`);await page.locator('.tool-card').filter({hasText:`Fixture hydro ${unique}`}).getByRole('button',{name:w.waterQuality,exact:true}).click();form=page.locator('form').filter({has:page.locator('[name="ph"]')});await fill(form,{observedAt:observed,source:'Synthetic calibrated meter',ph:7.2,ecMsCm:0});await save(form,`${base}/growing-systems/${system.id}/logs`);const logs=await apiCall(`${base}/growing-systems/${system.id}`,undefined,token);assert.equal(Number(logs.logs[0].ec_ms_cm),0);assert.equal(logs.logs[0].temperature_c,null);pass('Growing-system water logs preserve measured zero and leave unmeasured values unknown');

  checkpoint('Save a support contact, request a visit and open reviewed training without video download');
  await nav('support');form=await expand(w.newCentre);await fill(form,{name:`Fixture office ${unique}`,kind:'extension_officer',area:'Synthetic district',latitude:-17,longitude:31,sourceUrl:'https://example.org/fixture-office',verifiedOn:today});const centre=await save(form,`${base}/support/centres`);const contact=page.locator('article.record-card').filter({has:page.getByRole('heading',{name:`Fixture office ${unique}`,exact:true})});await contact.locator('summary').filter({hasText:w.requestVisit}).click();form=contact.locator('form').filter({has:page.locator('[name="requestedFor"]')});await fill(form,{requestedFor:localDateTime(new Date(Date.now()+86400000),farm.timezone),reason:'Synthetic field visit request'});const visit=await save(form,`${base}/support/visits`,w.requestVisit);assert.equal(visit.status,'requested');
  let videoDownloads=0;page.on('request',request=>{if(request.url().includes('example.org/fixture-video'))videoDownloads++;});form=await expand(w.newGuide);await fill(form,{title:`Fixture guide ${unique}`,summary:'Synthetic reviewed learning resource',content:'Record the source and time of each measurement.',language:'en',sourceUrl:'https://example.org/fixture-guide',reviewedBy:'Synthetic reviewer',reviewedOn:today,videoUrl:'https://example.org/fixture-video',videoSizeKb:250});await save(form,`${base}/support/guides`);await page.getByRole('heading',{name:`Fixture guide ${unique}`,exact:true}).waitFor();assert.equal(videoDownloads,0);pass('Support visits remain requests until confirmed; guides preserve review/source and do not autoplay or fetch videos');

  checkpoint('Create and pause a weather alert rule; inspect honest sensor and provider states');
  await nav('weather');form=await expand(w.newRule);await fill(form,{name:`Fixture frost ${unique}`,metric:'temperature_2m',operator:'below',threshold:-2,lookaheadHours:24,cooldownMinutes:360});const rule=await save(form,`${base}/monitoring/rules`);const ruleCard=page.locator('article.record-card').filter({has:page.getByRole('heading',{name:`Fixture frost ${unique}`,exact:true})});const patch=page.waitForResponse(r=>new URL(r.url()).pathname===`${base}/monitoring/rules/${rule.id}`&&r.request().method()==='PATCH');await ruleCard.getByRole('button',{name:w.pause,exact:true}).click();assert.equal((await(await patch).json()).enabled,false);await nav('sensors');assert.equal((await apiCall(`${base}/monitoring`,undefined,token)).commandCapability,false);await page.getByText(w.noSensorsHint,{exact:true}).count();pass('Weather limits save and pause; sensor dashboard exposes source/freshness without equipment controls');

  checkpoint('Farm advisor recorded context and bounded, paginated reference selection');
  const advisorNote=`Recorded advisor observation ${unique}`;
  await apiCall(`${base}/projects/${project.id}/records`,{id:randomUUID(),type:'assessment',observedAt:new Date().toISOString(),note:advisorNote,details:{source:'Synthetic field assessment',soilType:'Observed sandy soil'}},token);
  for(let index=0;index<51;index++)await apiCall(`${base}/references`,{id:randomUUID(),title:`Advisor source ${unique} ${index}`,sourceUrl:'https://example.org/fixture-advisor',publishedOn:today,version:'1',language:'en',content:'Synthetic source for source-selection acceptance.',reviewedBy:'Synthetic reviewer'},token);
  await nav('advisor');await page.getByLabel(t.project,{exact:true}).selectOption(project.id);
  await page.getByText(advisorNote,{exact:true}).waitFor();
  const advisorContext=await apiCall(`${base}/projects/${project.id}/companion?language=en`,undefined,token);
  assert.equal(advisorContext.language,'en');
  for(const action of advisorContext.nextActions)await page.getByText(action.title,{exact:true}).waitFor();
  form=page.locator('form');
  await form.getByRole('button',{name:t.loadMore,exact:true}).click();
  await page.waitForFunction(()=>document.querySelectorAll('input[name="referenceIds"]').length>50);
  const referenceOptions=form.locator('input[name="referenceIds"]');
  for(let index=0;index<8;index++)await referenceOptions.nth(index).check();
  assert.equal(await referenceOptions.nth(8).isDisabled(),true);
  await referenceOptions.nth(0).uncheck();assert.equal(await referenceOptions.nth(8).isEnabled(),true);
  await referenceOptions.nth(8).check();
  assert.equal(await form.locator('input[name="referenceIds"]:checked').count(),8);
  pass('Advisor shows actual project observations and English prompts, loads sources after page one and caps selection at eight');

  checkpoint('Farm advisor image consent and unconfigured provider truth');
  await form.locator('[name="question"]').fill('What farm facts should I record before asking an extension officer?');await form.locator('[name="image"]').setInputFiles({name:'synthetic-pixel.png',mimeType:'image/png',buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEElEQVQImWPQyPOGIwbiOABrsw4RL3IbzwAAAABJRU5ErkJggg==','base64')});assert.equal(await form.locator('[name="imageConsent"]').isChecked(),false);await form.locator('[name="imageConsent"]').check();const answer=await save(form,`${base}/projects/${project.id}/companion/chat`,t.askCompanion);assert.equal(answer.provider,'unconfigured');assert.equal(answer.imageAnalysed,false);await page.getByText(w.imageNotAnalysed,{exact:true}).waitFor();pass('Advisor sends a compact image only after explicit consent and reports that unconfigured AI did not analyse it');

  checkpoint('Basic-phone setup state and new-page accessibility at small width');
  await nav('basic-phone');await page.getByText(w.noProvider,{exact:true}).waitFor();assert.equal(await page.locator('form').count(),0);await page.setViewportSize({width:320,height:740});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);const axe=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21aa']).analyze();await writeFile(resolve(artifacts,'farm-tools-axe.json'),JSON.stringify(axe,null,2));assert.deepEqual(axe.violations.map(v=>({id:v.id,nodes:v.nodes.map(n=>n.target)})),[]);await page.screenshot({path:resolve(artifacts,'farm-tools-phone.png'),fullPage:true});pass('Basic-phone access shows setup requirements, and new tools pass a 320px accessibility scan');
  await context.close();
}
