/** Keep only navigation in memory across a connection loss, never cached forum data. */
export function createForumNavigation() {
  let scope: string | null = null;
  let discussionId: string | null = null;
  let online = false;
  let revision = 0;
  return {
    get revision() { return revision; },
    get online() { return online; },
    transition(nextScope: string, available: boolean) {
      const scopeChanged = scope !== nextScope;
      if (scopeChanged) discussionId = null;
      scope = nextScope;
      online = available;
      revision++;
      return { scopeChanged, discussionId: available ? discussionId : null };
    },
    select(id: string | null, expectedScope: string) {
      if (scope !== expectedScope) return false;
      if (discussionId !== id) {
        discussionId = id;
        revision++;
      }
      return true;
    },
    /** Every read starts here. It replaces a read that still runs, so a late answer cannot undo a newer one. */
    begin() { return ++revision; },
    matches(expectedScope: string) { return scope === expectedScope; },
    accepts(expectedRevision: number) { return online && revision === expectedRevision; },
    dispose() {
      scope = null;
      discussionId = null;
      online = false;
      revision++;
    },
  };
}
