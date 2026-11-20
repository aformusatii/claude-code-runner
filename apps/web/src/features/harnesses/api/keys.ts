/** Query keys for the harness feature, in one place. */
export const harnessKeys = {
  harnesses: ['harnesses'] as const,
  models: (id: string) => ['harnesses', id, 'models'] as const,
  providers: (id: string) => ['harnesses', id, 'providers'] as const,
};
