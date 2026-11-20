import type { HarnessModel, HarnessProvider, HarnessView } from '@app/shared';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { apiRequest } from '@/lib/api-client.ts';
import { harnessKeys } from './keys.ts';

export function harnessesQueryOptions() {
  return queryOptions({
    queryKey: harnessKeys.harnesses,
    queryFn: ({ signal }) => apiRequest<HarnessView[]>('/api/harnesses', { signal }),
  });
}

export function harnessModelsQueryOptions(id: string) {
  return queryOptions({
    queryKey: harnessKeys.models(id),
    queryFn: ({ signal }) => apiRequest<HarnessModel[]>(`/api/harnesses/${id}/models`, { signal }),
  });
}

export function harnessProvidersQueryOptions(id: string) {
  return queryOptions({
    queryKey: harnessKeys.providers(id),
    queryFn: ({ signal }) => apiRequest<HarnessProvider[]>(`/api/harnesses/${id}/providers`, { signal }),
  });
}

export const useHarnesses = () => useQuery(harnessesQueryOptions());
export const useHarnessModels = (id: string) =>
  useQuery({ ...harnessModelsQueryOptions(id), enabled: Boolean(id) });
export const useHarnessProviders = (id: string) =>
  useQuery({ ...harnessProvidersQueryOptions(id), enabled: Boolean(id) });
