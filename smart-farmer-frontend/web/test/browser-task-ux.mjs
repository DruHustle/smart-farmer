import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';

/**
 * Daily work loop against the real API: overdue work leads and is labelled,
 * and the assignee or a manager completes it in one short step that syncs.
 * Navigation fits one row on a 320 px phone, a new owner sees (and can hide)
 * the setup steps, and Record work never covers the desktop page.
 */
export async function taskUxJourney({browser, ui, apiCall, catalog, unique}) {
  const t = catalog.en;
  const username = 'browser_tasks_' + unique, password = 'task-ux-fixture-password';
  await apiCall('/v1/register', {username, password, language: 'sn', farmName: 'Task review farm'});
  const {token} = await apiCall('/v1/sessions', {username, password});
  const farm = (await apiCall('/v1/farms', undefined, token)).items[0];
  const base = `/v1/farms/${farm.id}`, projectId = randomUUID(), hour = 3_600_000;
  await apiCall(`${base}/projects`, {id: projectId, name: 'Task review broilers', enterpriseType: 'broiler', onboardingMode: 'existing'}, token);
  const overdue = {id: randomUUID(), title: 'Overdue drinker cleaning', dueAt: new Date(Date.now() - 20 * hour).toISOString()};
  const later = {id: randomUUID(), title: 'Later growth sample', dueAt: new Date(Date.now() + 50 * hour).toISOString()};
  for (const task of [later, overdue]) await apiCall(`${base}/tasks`, {...task, projectId}, token);

  const context = await browser.newContext({viewport: {width: 320, height: 740}});
  await context.addInitScript(() => localStorage.setItem('smart-farmer-language', 'en'));
  try {
    const page = await context.newPage();
    await page.goto(ui);
    await page.getByLabel(t.username, {exact: true}).fill(username);
    await page.getByLabel(t.password, {exact: true}).fill(password);
    await page.getByRole('button', {name: t.continue, exact: true}).click();
    const next = page.locator('.task-priority');
    await next.getByRole('heading', {name: overdue.title, exact: true}).waitFor();
    await next.getByText(t.overdue, {exact: true}).waitFor();
    assert.match(await next.getAttribute('class'), /overdue/);

    const brand = page.locator('.app-header .brand');
    assert.equal(await brand.locator('.visually-hidden').textContent(), 'Onesa Farmer', 'the lockup reads as one name');
    assert.equal(await brand.locator(':scope > [aria-hidden="true"]').count(), 2, 'mark and words are hidden from screen readers');
    assert.equal((await brand.locator('.brand-words').innerText()).replace(/\s+/g, ' '), 'onesa farmer');
    const nav = page.locator('.mobile-nav');
    const tabTops = await nav.getByRole('button').evaluateAll(items => items.map(item => Math.round(item.getBoundingClientRect().top)));
    assert.equal(tabTops.length, 6);
    assert.equal(new Set(tabTops).size, 1, 'phone navigation is a single row');
    const navBox = await nav.boundingBox();
    assert.ok(navBox.height <= 80, `phone navigation is ${navBox.height}px tall`);
    const fab = await page.locator('.record-fab').boundingBox();
    assert.ok(fab.y + fab.height <= navBox.y, 'Record work floats above the navigation');
    const guide = page.locator('.setup-guide');
    await guide.getByRole('heading', {name: t.setupTitle, exact: true}).waitFor();
    assert.match(await guide.locator('.setup-count').textContent(), /^2\/4 /, 'project and scheduled work count; stock and people remain');
    await guide.getByRole('button', {name: t.setupHide, exact: true}).click();
    await guide.waitFor({state: 'detached'});

    await nav.getByRole('button', {name: t.more, exact: true}).click();
    assert.equal(await page.locator('.menu-group > h2').count(), 6, 'More is grouped');
    await page.locator('.danger-zone').getByRole('button', {name: t.deletionTitle, exact: true}).waitFor();
    assert.equal(await page.locator('.button-row').getByRole('button', {name: t.deletionTitle}).count(), 0, 'account deletion is apart from sign out');
    await page.locator('.menu-panel').getByRole('button', {name: t.tasks, exact: true}).click();
    const rows = page.locator('.task-row');
    await rows.first().waitFor();
    assert.deepEqual(await rows.locator('strong').first().textContent(), overdue.title, 'overdue work leads the task list');
    const overdueRow = rows.filter({hasText: overdue.title});
    await overdueRow.getByText(t.overdue, {exact: true}).waitFor();
    assert.equal(await rows.filter({hasText: later.title}).getByText(t.overdue, {exact: true}).count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'task actions fit at 320px');
    const axe = await new AxeBuilder({page}).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
    assert.deepEqual(axe.violations.map(item => item.id), []);

    await overdueRow.getByRole('button', {name: t.markDone, exact: true}).click();
    const evidence = overdueRow.getByLabel(t.doneEvidence, {exact: true});
    await overdueRow.getByRole('button', {name: t.markDone, exact: true}).last().click();
    assert.equal(await evidence.evaluate(element => element.matches(':invalid')), true, 'completion still needs a note of what was done');
    await evidence.fill('Drinkers scrubbed and refilled');
    const saved = page.waitForResponse(response => new URL(response.url()).pathname === `${base}/tasks/${overdue.id}` && response.request().method() === 'PATCH');
    await overdueRow.getByRole('button', {name: t.markDone, exact: true}).last().click();
    assert.equal((await saved).status(), 200);
    await rows.filter({hasText: overdue.title}).waitFor({state: 'detached'});
    await page.locator('.notice').getByText(t.saved, {exact: true}).waitFor();
    const stored = (await apiCall(`${base}/tasks`, undefined, token)).items.find(task => task.id === overdue.id);
    assert.equal(stored.status, 'completed');
    assert.equal(stored.evidence, 'Drinkers scrubbed and refilled');
    assert.equal(stored.version, 2);

    await nav.getByRole('button', {name: t.today, exact: true}).click();
    await page.locator('.overview-strip').waitFor();
    assert.equal(await page.locator('.setup-guide').count(), 0, 'hidden setup steps stay hidden for this farm');
    // A manager sets a low-stock level; at or below it the item is marked low for everyone.
    const feedId = randomUUID();
    await apiCall(`${base}/stock`, {id: feedId, name: 'Task review layer feed', unit: 'kg', quantity: 12}, token);
    await page.getByRole('button', {name: t.refresh, exact: true}).click();
    await nav.getByRole('button', {name: t.more, exact: true}).click();
    await page.locator('.menu-panel').getByRole('button', {name: t.stock, exact: true}).click();
    const feedRow = page.locator('.stock-row').filter({hasText: 'Task review layer feed'});
    await feedRow.waitFor();
    assert.equal(await feedRow.getByText(t.lowStock, {exact: true}).count(), 0, 'no badge before a level is set');
    const alert = feedRow.locator('details').filter({hasText: t.lowStockAlert});
    await alert.locator('summary').click();
    await alert.getByLabel(`${t.lowStockLevel} (kg)`, {exact: true}).fill('15');
    const levelSaved = page.waitForResponse(response => new URL(response.url()).pathname === `${base}/stock/${feedId}/reorder-level` && response.request().method() === 'PUT');
    await alert.getByRole('button', {name: t.save, exact: true}).click();
    assert.equal((await levelSaved).status(), 200);
    await feedRow.getByText(t.lowStock, {exact: true}).waitFor();
    assert.equal(Number((await apiCall(`${base}/stock`, undefined, token)).items.find(item => item.id === feedId).reorder_level), 15);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'stock actions fit at 320px');

    await page.setViewportSize({width: 1280, height: 800});
    const desktopRecord = page.locator('.workspace-toolbar .record-fab');
    await desktopRecord.waitFor();
    assert.equal(await desktopRecord.evaluate(element => getComputedStyle(element).position), 'static', 'Record work sits in the toolbar on desktop');

  } finally {
    await context.close();
  }
}
