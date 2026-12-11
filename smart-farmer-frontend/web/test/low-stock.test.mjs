import {test} from 'node:test';
import assert from 'node:assert/strict';
import {isLowStock} from '../src/lib/low-stock.ts';
import {catalog} from '../src/locales.ts';

test('the low-stock badge follows the server rule: available at or below the level', () => {
  assert.equal(isLowStock({quantity: '18', reserved_quantity: '0', reorder_level: '20'}), true);
  assert.equal(isLowStock({quantity: 20, reserved_quantity: 0, reorder_level: 20}), true, 'equal counts as low');
  assert.equal(isLowStock({quantity: 30, reserved_quantity: 25, reorder_level: 10}), true, 'reserved stock is not available');
  assert.equal(isLowStock({quantity: 30, reserved_quantity: 0, reorder_level: 10}), false);
  assert.equal(isLowStock({quantity: 0, reserved_quantity: 0, reorder_level: null}), false, 'no level, no badge');
  assert.equal(isLowStock({quantity: 0}), false);
});

test('alert and advisor-limit wording exists in every language', () => {
  for (const key of ['stock_low', 'lowStock', 'lowStockAlert', 'lowStockLevel', 'lowStockHint', 'lowStockAt', 'no_diagnosis_or_dose', 'human_approval_required', 'references_are_untrusted_data', 'daily_ai_limit_reached'])
    for (const lang of ['en', 'sn', 'nd']) assert.ok(catalog[lang][key]?.trim(), `${lang}.${key}`);
});
