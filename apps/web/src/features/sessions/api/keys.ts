/** Query keys in one place, so a mutation can invalidate a whole namespace. */
export const queryKeys = {
  sessions: ['sessions'] as const,
  session: (id: string) => ['sessions', id] as const,
  events: (id: string) => ['sessions', id, 'events'] as const,
  prompts: ['prompts'] as const,
  health: ['health'] as const,
  projects: ['projects'] as const,
};
