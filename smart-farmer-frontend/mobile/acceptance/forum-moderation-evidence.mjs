import assert from 'node:assert/strict';

export function assertModerationCheckpoint(thread, reports, id, phase) {
  const expected = phase === 'hide'
    ? {status:'hidden', version:2, reason:'Native owner review hides this synthetic fixture.'}
    : phase === 'restore'
      ? {status:'visible', version:3, reason:'Native owner reviewed and restored the synthetic fixture.'}
      : null;
  assert.ok(expected, 'Known moderation checkpoint required');
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(thread.discussion.id, id, 'Exact fixture discussion required');
  assert.equal(thread.discussion.status, expected.status);
  assert.equal(thread.discussion.version, expected.version, 'Exactly one moderation transition');
  assert.equal(thread.discussion.moderationReason, expected.reason);
  assert.equal(thread.discussion.canModerate, true, 'Owner-scoped readback required');
  assert.equal(reports.items.length, 0, 'Seeded report must be resolved');
}
