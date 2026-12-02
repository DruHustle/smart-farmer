import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAdvisorRequests} from '../src/lib/advisor-request.ts';

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}

test('leaving and returning to a project during photo preparation never uploads the abandoned photo', async () => {
  const requests = createAdvisorRequests('farm:owner:project-a:en');
  const photo = deferred(), sent = [], answers = [];
  const pending = requests.run(() => photo.promise, async body => { sent.push(body); return 'Old answer'; }, answer => answers.push(answer));
  requests.updateScope('farm:owner:project-b:en');
  requests.updateScope('farm:owner:project-a:en');
  photo.resolve({image: 'private synthetic photo', question: 'Old question'});
  await pending;
  assert.deepEqual(sent, []);
  assert.deepEqual(answers, []);
});

test('a late provider response cannot replace a new answer after switching away and back', async () => {
  const requests = createAdvisorRequests('project-a'), response = deferred(), started = deferred(), answers = [];
  const pending = requests.run(async () => 'Old question', async () => { started.resolve(); return response.promise; }, answer => answers.push(answer));
  await started.promise;
  requests.updateScope('project-b');
  requests.updateScope('project-a');
  await requests.run(async () => 'New question', async question => `${question}: current answer`, answer => answers.push(answer));
  response.resolve('Old question: delayed answer');
  await pending;
  assert.deepEqual(answers, ['New question: current answer']);
});

test('ordinary renders preserve a pending question, while a newer same-project question supersedes it', async () => {
  const requests = createAdvisorRequests('project-a'), response = deferred(), started = deferred(), answers = [];
  const pending = requests.run(async () => 'Question', async () => { started.resolve(); return response.promise; }, answer => answers.push(answer));
  await started.promise;
  requests.updateScope('project-a');
  response.resolve('Current answer');
  await pending;
  assert.deepEqual(answers, ['Current answer']);

  const old = deferred(), sent = deferred();
  const superseded = requests.run(async () => 'Older question', async () => { sent.resolve(); return old.promise; }, answer => answers.push(answer));
  await sent.promise;
  await requests.run(async () => 'Newest question', async () => 'Newest answer', answer => answers.push(answer));
  old.resolve('Superseded answer');
  await superseded;
  assert.deepEqual(answers, ['Current answer', 'Newest answer']);
});

test('leaving the advisor retires pending failures without hiding errors for the current question', async () => {
  const requests = createAdvisorRequests('project-a'), response = deferred(), started = deferred();
  const pending = requests.run(async () => 'Question', async () => { started.resolve(); return response.promise; }, () => assert.fail('An abandoned answer must not render'));
  await started.promise;
  requests.invalidate();
  response.reject(new Error('Old provider failure'));
  await pending;
  await assert.rejects(requests.run(async () => 'Current question', async () => { throw new Error('Current provider failure'); }, () => assert.fail()), /Current provider failure/);
});
