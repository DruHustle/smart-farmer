import test from 'node:test';
import assert from 'node:assert/strict';
import { assertModerationCheckpoint } from './forum-moderation-evidence.mjs';
const id='11111111-2222-4333-8444-555555555555';
const hide={id,status:'hidden',version:2,moderationReason:'Native owner review hides this synthetic fixture.',canModerate:true};
const restore={id,status:'visible',version:3,moderationReason:'Native owner reviewed and restored the synthetic fixture.',canModerate:true};
const reports={items:[]};
test('exact once hide and restore',()=>{
  assertModerationCheckpoint({discussion:hide},reports,id,'hide');
  assertModerationCheckpoint({discussion:restore},reports,id,'restore');
});
test('unknown, repeated, wrong-record or unauthorized transitions are refused',()=>{
  for (const patch of [{version:1},{version:3},{status:'visible'},{moderationReason:'different'},{canModerate:false},{id:'other'}]) {
    assert.throws(()=>assertModerationCheckpoint({discussion:{...hide,...patch}},reports,id,'hide'));
  }
  assert.throws(()=>assertModerationCheckpoint({discussion:restore},{items:[{}]},id,'restore'));
  assert.throws(()=>assertModerationCheckpoint({discussion:restore},reports,id,'invalid'));
  assert.throws(()=>assertModerationCheckpoint({discussion:hide},reports,id,'restore'));
});
