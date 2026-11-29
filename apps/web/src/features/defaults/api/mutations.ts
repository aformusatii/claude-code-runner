import type { SessionDefaultsView, SetSessionDefaultsInput } from '@app/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { harnessKeys } from '@/features/harnesses/api/keys.ts';
import { apiRequest } from '@/lib/api-client.ts';
import { defaultsKeys } from './keys.ts';

export function useSetSessionDefaults() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: SetSessionDefaultsInput) =>
      apiRequest<SessionDefaultsView>('/api/session-defaults', {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    onSuccess: (defaults) => {
      queryClient.setQueryData(defaultsKeys.sessionDefaults, defaults);
      // The default model is the harness's own default, so every harness view
      // and the MCP instructions (model lists) change with it.
      void queryClient.invalidateQueries({ queryKey: harnessKeys.harnesses });
      void queryClient.invalidateQueries({ queryKey: harnessKeys.mcpModels(defaults.harness) });
      void queryClient.invalidateQueries({ queryKey: harnessKeys.instructions });
    },
  });
}
