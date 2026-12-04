/**
 * What runs before signing out: the main hook (ending a live call), then any later ones. Every
 * hook runs even when an earlier one throws; the first error is rethrown afterwards.
 */
export function createSignOutHooks() {
  let main: (() => Promise<void>) | undefined;
  const more: (() => Promise<void>)[] = [];
  return {
    setMain(hook: () => Promise<void>): void {
      main = hook;
    },
    add(hook: () => Promise<void>): void {
      more.push(hook);
    },
    async run(): Promise<void> {
      const errors: unknown[] = [];
      for (const hook of [main, ...more]) {
        try {
          await hook?.();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) throw errors[0];
    },
  };
}
