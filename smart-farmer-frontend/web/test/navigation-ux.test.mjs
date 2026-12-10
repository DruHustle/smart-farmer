import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setupSteps, showSetupGuide} from '../src/lib/setup-steps.ts';
import {catalog} from '../src/locales.ts';

const empty = {projects: [], stock: [], members: [{user_id: 'owner'}], tasks: []};

test('a new farm owner sees the four setup steps in order, none done', () => {
  const steps = setupSteps(empty);
  assert.deepEqual(steps.map(step => step.page), ['farm', 'stock', 'people', 'tasks']);
  assert.ok(steps.every(step => !step.done));
  assert.equal(showSetupGuide(steps, true, 'farm-1'), true);
});

test('steps complete from real farm records; another member completes the people step', () => {
  const steps = setupSteps({projects: [{}], stock: [{}], members: [{user_id: 'owner'}, {user_id: 'worker'}], tasks: []});
  assert.deepEqual(steps.map(step => step.done), [true, true, true, false]);
  assert.equal(showSetupGuide(steps, true, 'farm-1'), true);
  assert.equal(showSetupGuide(setupSteps({projects: [{}], stock: [{}], members: [{}, {}], tasks: [{}]}), true, 'farm-1'), false, 'hidden once everything is done');
});

test('the guide is for owners and managers and stays hidden per farm', () => {
  const steps = setupSteps(empty);
  assert.equal(showSetupGuide(steps, false, 'farm-1'), false, 'workers, advisers and viewers do not set up the farm');
  assert.equal(showSetupGuide(steps, true, 'farm-1', ['farm-1']), false);
  assert.equal(showSetupGuide(steps, true, 'farm-2', ['farm-1']), true, 'hiding on one farm keeps it on another');
});

test('navigation and setup labels exist in every language and stay short on phones', () => {
  for (const key of ['navServices', 'moreDailyWork', 'moreFarmEquipment', 'moreWeatherPrices', 'moreMoneyRecords', 'moreAdvice', 'morePeopleSettings', 'setupTitle', 'setupIntro', 'setupProject', 'setupStock', 'setupPeople', 'setupTasks', 'setupProgress', 'setupHide', 'accountDangerZone', 'accountDangerHint']) {
    for (const lang of ['en', 'sn', 'nd']) assert.ok(catalog[lang][key]?.trim(), `${lang}.${key}`);
  }
  for (const lang of ['en', 'sn', 'nd']) for (const key of ['today', 'farm', 'market', 'navServices', 'forum', 'more']) {
    for (const word of catalog[lang][key].split(' ')) assert.ok(word.length <= 11, `${lang}.${key}: "${word}" fits a 57 px phone tab`);
  }
});
