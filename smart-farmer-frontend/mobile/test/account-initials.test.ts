import test from 'node:test';
import assert from 'node:assert/strict';
import { accountInitials } from '../src/account-initials';

test('account initials are local, bounded and stable with blank or Unicode names', () => {
  for (const [name, initials] of [["Ada Lovelace","AL"],["  Chipo   Moyo ","CM"],["chipo@example.invalid","C"],["","?"],["Élodie 王","É王"],["ßeta","S"]] as const) assert.equal(accountInitials(name), initials);
});
