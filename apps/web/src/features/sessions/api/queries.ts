import type { Health, Project, Prompt, SessionEvent, SessionView } from '@app/shared';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { sessionViewForRequest } from '@/features/stream/cache.ts';
import { apiRequest } from '@/lib/api-client.ts';
import { queryKeys } from './keys.ts';

export function sessionsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.sessions,
    queryFn: ({ signal }) => apiRequest<SessionView[]>('/api/sessions', { signal }),
  });
}

export function sessionQueryOptions(id: string) {
  return queryOptions({
    queryKey: queryKeys.session(id),
    queryFn: async ({ signal }) => {
      const fresh = await apiRequest<SessionView>(`/api/sessions/${id}`, { signal });
      return sessionViewForRequest(id, fresh);
    },
  });
}

export function eventsQueryOptions(id: string) {
  return queryOptions({
    queryKey: queryKeys.events(id),
    queryFn: ({ signal }) =>
      apiRequest<{ status: string; events: SessionEvent[] }>(`/api/sessions/${id}/events?after=0`, {
        signal,
      }),
  });
}

export function promptsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.prompts,
    queryFn: ({ signal }) => apiRequest<Prompt[]>('/api/prompts', { signal }),
  });
}

export function healthQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.health,
    queryFn: ({ signal }) => apiRequest<Health>('/api/health', { signal }),
  });
}

export function projectsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.projects,
    queryFn: ({ signal }) => apiRequest<Project[]>('/api/projects', { signal }),
  });
}

export const useSessions = () => useQuery(sessionsQueryOptions());
export const useSession = (id: string) => useQuery({ ...sessionQueryOptions(id), enabled: Boolean(id) });
export const useEvents = (id: string) => useQuery({ ...eventsQueryOptions(id), enabled: Boolean(id) });
export const usePrompts = () => useQuery(promptsQueryOptions());
export const useHealth = () => useQuery(healthQueryOptions());
export const useProjects = () => useQuery(projectsQueryOptions());
