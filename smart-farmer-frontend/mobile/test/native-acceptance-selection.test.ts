import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';

const workflow = readFileSync(new URL('../../../.github/workflows/native-acceptance.yml', import.meta.url), 'utf8');
const android = workflow.match(/^  android:\n[\s\S]*?^    if: (.+)$/m)?.[1];
const matrix = workflow.match(/^  ios:\n[\s\S]*?^        suite: (.+)$/m)?.[1];
const conflict = workflow.match(/- name: Reject conflicting diagnostic selections\n\s+if: (.+)\n\s+run: \|\n([\s\S]*?)(?=      - )/)?.slice(1);
assert.ok(android && matrix && conflict);

type Inputs = { ios_farm_diagnostics: boolean; ios_onesa_diagnostics: boolean; ios_invoice: boolean };
const defaults: Inputs = { ios_farm_diagnostics: false, ios_onesa_diagnostics: false, ios_invoice: false };

// Exercise the actual workflow expressions. This subset has identical boolean,
// string, contains and fromJSON semantics in Actions and JavaScript.
function evaluate(expression: string, event: string, inputs: Inputs, body = '', ref = 'refs/heads/main') {
  assert.ok(expression.startsWith('${{ ') && expression.endsWith(' }}'));
  const run = new Function('github', 'inputs', 'contains', 'fromJSON', `return (${expression.slice(4, -3)});`);
  return run({ event_name: event, ref, event: { pull_request: { body } } }, inputs,
    (value: string, part: string) => value.includes(part), JSON.parse);
}

test('farm diagnostic dispatch selects the same original farm journey and rejects every conflicting selection', () => {
  assert.match(workflow, /ios_farm_diagnostics:\n\s+description: [^\n]+\n\s+type: boolean\n\s+default: false/);
  for (const farm of [false, true]) for (const onesa of [false, true]) for (const invoice of [false, true]) {
    const inputs = { ios_farm_diagnostics: farm, ios_onesa_diagnostics: onesa, ios_invoice: invoice };
    const rejected = farm && onesa || (farm || onesa) && invoice;
    assert.equal(evaluate(conflict![0]!, 'workflow_dispatch', inputs), rejected);
    assert.equal(evaluate(android!, 'workflow_dispatch', inputs), !farm && !onesa);
    assert.deepEqual(evaluate(matrix!, 'workflow_dispatch', inputs), farm ? ['farm'] : onesa ? ['onesa'] : invoice ? ['farm', 'onesa', 'invoice', 'tablet'] : ['farm', 'onesa', 'tablet']);
  }
  assert.match(conflict![1]!, /exit 1/);
  const ios = workflow.slice(workflow.indexOf('\n  ios:\n'));
  assert.ok(ios.indexOf('Reject conflicting diagnostic selections') < ios.indexOf('uses: actions/checkout'));
  assert.match(ios, /NATIVE_SUITE: \$\{\{ matrix.suite \}\}/);
  assert.match(ios, /bash smart-farmer-frontend\/mobile\/acceptance\/ios\.sh "\$NATIVE_SUITE"/);
  assert.match(ios, /NATIVE_TABLET_SEPARATE: '1'/);
});

test('the new dispatch selector cannot reduce ordinary PR or main release matrices', () => {
  for (const flag of [false, true]) {
    const inputs = { ...defaults, ios_farm_diagnostics: flag };
    assert.equal(evaluate(android!, 'push', inputs), true);
    assert.equal(evaluate(android!, 'pull_request', inputs), true);
    assert.equal(evaluate(conflict![0]!, 'push', inputs), false);
    assert.equal(evaluate(conflict![0]!, 'pull_request', inputs), false);
    assert.deepEqual(evaluate(matrix!, 'push', inputs), ['farm', 'onesa', 'invoice', 'tablet']);
    assert.deepEqual(evaluate(matrix!, 'pull_request', inputs), ['farm', 'onesa', 'tablet']);
    assert.deepEqual(evaluate(matrix!, 'pull_request', inputs, '[ios-invoice-replay]'), ['farm', 'onesa', 'invoice', 'tablet']);
    // The pre-existing draft marker is unchanged; it is not the new dispatch flag.
    assert.deepEqual(evaluate(matrix!, 'pull_request', inputs, '[ios-onesa-only]'), ['onesa']);
    assert.equal(evaluate(android!, 'pull_request', inputs, '[ios-onesa-only]'), false);
  }
});
