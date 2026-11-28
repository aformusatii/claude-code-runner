import type { Prompt, SessionEvent, SessionView, StreamEventName, StreamPayloads } from '@app/shared';
import type { QueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/features/sessions/api/keys.ts';

/**
 * The newest session view seen from the stream, by id. A detail request that
 * started before an SSE update can resolve afterwards with an older snapshot;
 * the query function compares timestamps so that old answer never wins.
 */
const latestSessions = new Map<string, SessionView>();

export function sessionViewForRequest(id: string, fresh: SessionView): SessionView {
  const latest = latestSessions.get(id);
  return latest && latest.updatedAt > fresh.updatedAt ? latest : fresh;
}

/**
 * Stream events write into the TanStack Query cache. There is no second store:
 * a component either reads a query or subscribes to the stream status.
 */
export function applyStreamPayload<K extends StreamEventName>(
  queryClient: QueryClient,
  name: K,
  payload: StreamPayloads[K],
): void {
  switch (name) {
    case 'hello': {
      const hello = payload as StreamPayloads['hello'];
      latestSessions.clear();
      for (const session of hello.sessions) latestSessions.set(session.id, session);
      queryClient.setQueryData(queryKeys.sessions, hello.sessions);
      queryClient.setQueryData(queryKeys.prompts, hello.prompts);
      queryClient.setQueryData(queryKeys.health, hello.health);
      return;
    }
    case 'session':
    case 'turn_done':
    case 'failed':
      upsertSession(queryClient, payload as SessionView);
      return;
    case 'session_deleted': {
      const { sessionId } = payload as StreamPayloads['session_deleted'];
      latestSessions.delete(sessionId);
      queryClient.setQueryData<SessionView[]>(queryKeys.sessions, (previous) =>
        previous?.filter((session) => session.id !== sessionId),
      );
      queryClient.removeQueries({ queryKey: queryKeys.session(sessionId) });
      queryClient.removeQueries({ queryKey: queryKeys.events(sessionId) });
      recomputePrompts(queryClient);
      return;
    }
    case 'event': {
      const { sessionId, event } = payload as StreamPayloads['event'];
      const current = queryClient.getQueryData<{ status: string; events: SessionEvent[] }>(
        queryKeys.events(sessionId),
      );
      if (!current) return; // history is not open; it will be fetched when it is
      if (current.events.some((item) => item.seq === event.seq)) return;
      const events = [...current.events, event].sort((a, b) => a.seq - b.seq);
      queryClient.setQueryData(queryKeys.events(sessionId), { ...current, events: events.slice(-2000) });
      return;
    }
    case 'prompt': {
      const { session, prompt } = payload as StreamPayloads['prompt'];
      upsertSession(queryClient, session);
      // The session payload already contains the new prompt; keep the
      // aggregate list in sync for screens that only read ['prompts'].
      queryClient.setQueryData<Prompt[]>(queryKeys.prompts, (previous) => {
        if (!previous) return previous;
        return [...previous.filter((item) => item.id !== prompt.id), prompt].sort((a, b) =>
          a.createdAt.localeCompare(b.createdAt),
        );
      });
      return;
    }
    case 'prompt_closed': {
      const { sessionId, promptId } = payload as StreamPayloads['prompt_closed'];
      queryClient.setQueryData<SessionView[]>(queryKeys.sessions, (previous) =>
        previous?.map((session) =>
          session.id === sessionId
            ? { ...session, prompts: session.prompts.filter((prompt) => prompt.id !== promptId) }
            : session,
        ),
      );
      queryClient.setQueryData<SessionView>(queryKeys.session(sessionId), (previous) =>
        previous
          ? { ...previous, prompts: previous.prompts.filter((prompt) => prompt.id !== promptId) }
          : previous,
      );
      queryClient.setQueryData<Prompt[]>(queryKeys.prompts, (previous) =>
        previous?.filter((prompt) => prompt.id !== promptId),
      );
      return;
    }
  }
}

/**
 * Mutations also write sessions. Route them through the same timestamp guard
 * as the stream, or a slow answer response can overwrite a newer SSE state.
 */
export function mergeSessionView(queryClient: QueryClient, session: SessionView): void {
  upsertSession(queryClient, session);
}

function upsertSession(queryClient: QueryClient, session: SessionView): void {
  const previousLatest = latestSessions.get(session.id);
  const next = previousLatest && previousLatest.updatedAt > session.updatedAt ? previousLatest : session;
  latestSessions.set(session.id, next);
  queryClient.setQueryData<SessionView[]>(queryKeys.sessions, (previous) => {
    if (!previous) return previous;
    const exists = previous.some((item) => item.id === next.id);
    if (!exists) return [next, ...previous];
    return previous.map((item) => (item.id === next.id ? next : item));
  });
  // Always seed the detail cache: the stream may know about a session before
  // its first GET resolves.
  queryClient.setQueryData(queryKeys.session(next.id), next);
  recomputePrompts(queryClient);
}

/** Derived aggregate, so ['prompts'] never drifts from the session payloads. */
function recomputePrompts(queryClient: QueryClient): void {
  const sessions = queryClient.getQueryData<SessionView[]>(queryKeys.sessions);
  if (!sessions) return;
  const prompts = sessions
    .flatMap((session) => session.prompts)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  queryClient.setQueryData(queryKeys.prompts, prompts);
}
