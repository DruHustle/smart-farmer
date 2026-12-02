/** Retire requests whenever their context is left, even if the same context returns. */
export function createAdvisorRequests(initialScope: string) {
  let scope = initialScope, generation = 0;
  return {
    updateScope(next: string) {
      if (next !== scope) { scope = next; generation++; }
    },
    invalidate() { generation++; },
    async run<Payload, Result>(
      prepare: () => Promise<Payload>,
      send: (payload: Payload) => Promise<Result>,
      accept: (result: Result) => void,
    ): Promise<void> {
      const attempt = ++generation;
      try {
        const payload = await prepare();
        // Photo compaction can outlive a project switch. Do not upload it after
        // that switch, including when the farmer has already returned.
        if (attempt !== generation) return;
        const result = await send(payload);
        if (attempt === generation) accept(result);
      } catch (error) {
        // An error from an abandoned question belongs to its old context too.
        if (attempt === generation) throw error;
      }
    },
  };
}
