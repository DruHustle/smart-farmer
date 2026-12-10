import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';

/**
 * Daily work loop against the real API: overdue work leads and is labelled,
 * and the assignee or a manager completes it in one short step that syncs.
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

    await page.locator('.mobile-nav').getByRole('button', {name: t.more, exact: true}).click();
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
  } finally {
    await context.close();
  }
}
