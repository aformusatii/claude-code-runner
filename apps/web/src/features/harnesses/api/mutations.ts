import type { HarnessProvider, HarnessView } from '@app/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiRequest } from '@/lib/api-client.ts';
import { harnessKeys } from './keys.ts';

function useHarnessCache() {
  const queryClient = useQueryClient();
  return {
    queryClient,
    invalidate: (id: string) => {
      void queryClient.invalidateQueries({ queryKey: harnessKeys.providers(id) });
      void queryClient.invalidateQueries({ queryKey: harnessKeys.mcpModels(id) });
      void queryClient.invalidateQueries({ queryKey: harnessKeys.instructions });
    },
  };
}

export function useSetProviderAuth(id: string, providerId: string) {
  const cache = useHarnessCache();
  return useMutation({
    mutationFn: (apiKey: string) =>
      apiRequest<void>(`/api/harnesses/${id}/providers/${providerId}/auth`, {
        method: 'PUT',
        body: JSON.stringify({ apiKey }),
      }),
    onSuccess: () => cache.invalidate(id),
  });
}

export function useRemoveProviderAuth(id: string, providerId: string) {
  const cache = useHarnessCache();
  return useMutation({
    mutationFn: () =>
      apiRequest<void>(`/api/harnesses/${id}/providers/${providerId}/auth`, { method: 'DELETE' }),
    onSuccess: () => cache.invalidate(id),
  });
}

export function useSetDefaultModel(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (model: string) =>
      apiRequest<void>(`/api/harnesses/${id}/default-model`, {
        method: 'PUT',
        body: JSON.stringify({ model }),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: harnessKeys.harnesses });
      void queryClient.invalidateQueries({ queryKey: harnessKeys.mcpModels(id) });
      void queryClient.invalidateQueries({ queryKey: harnessKeys.instructions });
    },
  });
}

export function useSetMcpModels(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (models: string[] | null) =>
      apiRequest<void>(`/api/harnesses/${id}/mcp-models`, {
        method: 'PUT',
        body: JSON.stringify({ models }),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: harnessKeys.mcpModels(id) });
      void queryClient.invalidateQueries({ queryKey: harnessKeys.harnesses });
      void queryClient.invalidateQueries({ queryKey: harnessKeys.instructions });
    },
  });
}

/** Mirrors the provider list so the cache helpers stay in one place. */
export type { HarnessProvider, HarnessView };
