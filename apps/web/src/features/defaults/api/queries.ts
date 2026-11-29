import type { SessionDefaultsView } from '@app/shared';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { apiRequest } from '@/lib/api-client.ts';
import { defaultsKeys } from './keys.ts';

export function sessionDefaultsQueryOptions() {
  return queryOptions({
    queryKey: defaultsKeys.sessionDefaults,
    queryFn: ({ signal }) => apiRequest<SessionDefaultsView>('/api/session-defaults', { signal }),
  });
}

export const useSessionDefaults = () => useQuery(sessionDefaultsQueryOptions());
