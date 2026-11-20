import type { PromptAnswer, SessionView } from '@app/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { mergeSessionView } from '@/features/stream/cache.ts';
import { apiRequest } from '@/lib/api-client.ts';
import { queryKeys } from './keys.ts';

export type CreateSessionBody = {
  prompt: string;
  project?: string;
  harness?: string;
  permissionMode?: string;
  model?: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  source: 'web';
};

function useSessionCache() {
  const queryClient = useQueryClient();
  return {
    queryClient,
    put(session: SessionView) {
      mergeSessionView(queryClient, session);
    },
  };
}

export function useCreateSession() {
  const cache = useSessionCache();
  return useMutation({
    mutationFn: (body: CreateSessionBody) =>
      apiRequest<SessionView>('/api/sessions', { method: 'POST', body: JSON.stringify(body) }),
    onSuccess: (session) => {
      cache.put(session);
      void cache.queryClient.invalidateQueries({ queryKey: queryKeys.sessions });
    },
  });
}

export function useSendMessage(sessionId: string) {
  const cache = useSessionCache();
  return useMutation({
    mutationFn: (body: { text: string; interrupt?: boolean }) =>
      apiRequest<{ queued: boolean; session: SessionView }>(`/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    onSuccess: (result) => {
      cache.put(result.session);
      void cache.queryClient.invalidateQueries({ queryKey: queryKeys.events(sessionId) });
    },
  });
}

export function useStopSession(sessionId: string) {
  const cache = useSessionCache();
  return useMutation({
    mutationFn: () => apiRequest<SessionView>(`/api/sessions/${sessionId}/stop`, { method: 'POST' }),
    onSuccess: (session) => cache.put(session),
  });
}

export function useDeleteSession(sessionId: string) {
  const { queryClient } = useSessionCache();
  return useMutation({
    mutationFn: () => apiRequest<void>(`/api/sessions/${sessionId}`, { method: 'DELETE' }),
    onSuccess: () => {
      queryClient.removeQueries({ queryKey: queryKeys.session(sessionId) });
      queryClient.removeQueries({ queryKey: queryKeys.events(sessionId) });
      queryClient.setQueryData<SessionView[]>(queryKeys.sessions, (previous) =>
        previous?.filter((session) => session.id !== sessionId),
      );
    },
  });
}

export function useAnswerPrompt(sessionId: string) {
  const cache = useSessionCache();
  return useMutation({
    mutationFn: ({ promptId, answer }: { promptId: string; answer: PromptAnswer }) =>
      apiRequest<SessionView>(`/api/prompts/${promptId}`, {
        method: 'POST',
        body: JSON.stringify(answer),
      }),
    onSuccess: (session) => {
      cache.put(session);
      void cache.queryClient.invalidateQueries({ queryKey: queryKeys.events(sessionId) });
    },
  });
}
