import type { HarnessModel, HarnessProvider, HarnessView, McpModelsView } from '@app/shared';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { apiRequest } from '@/lib/api-client.ts';
import { harnessKeys } from './keys.ts';

export type McpInstructions = { text: string };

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

export function mcpModelsQueryOptions(id: string) {
  return queryOptions({
    queryKey: harnessKeys.mcpModels(id),
    queryFn: ({ signal }) => apiRequest<McpModelsView>(`/api/harnesses/${id}/mcp-models`, { signal }),
  });
}

export function harnessProvidersQueryOptions(id: string) {
  return queryOptions({
    queryKey: harnessKeys.providers(id),
    queryFn: ({ signal }) => apiRequest<HarnessProvider[]>(`/api/harnesses/${id}/providers`, { signal }),
  });
}

export function mcpInstructionsQueryOptions() {
  return queryOptions({
    queryKey: harnessKeys.instructions,
    queryFn: ({ signal }) => apiRequest<McpInstructions>('/api/mcp/instructions', { signal }),
  });
}

export const useHarnesses = () => useQuery(harnessesQueryOptions());
export const useHarnessModels = (id: string) =>
  useQuery({ ...harnessModelsQueryOptions(id), enabled: Boolean(id) });
export const useMcpModels = (id: string) => useQuery({ ...mcpModelsQueryOptions(id), enabled: Boolean(id) });
export const useHarnessProviders = (id: string) =>
  useQuery({ ...harnessProvidersQueryOptions(id), enabled: Boolean(id) });
export const useMcpInstructions = () => useQuery(mcpInstructionsQueryOptions());
