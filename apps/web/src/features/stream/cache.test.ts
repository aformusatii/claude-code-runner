import type { Question, SessionEvent, SessionView } from '@app/shared';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { queryKeys } from '@/features/sessions/api/keys.ts';
import { buildAnswers, initialQuestionState, type QuestionState } from '@/features/sessions/lib/answers.ts';
import { applyStreamPayload } from './cache.ts';

function session(id: string, overrides: Partial<SessionView> = {}): SessionView {
  return {
    id,
    project: 'homelab',
    cwd: '/opt/workspace/homelab',
    title: `Session ${id}`,
    status: 'idle',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    options: { permissionMode: 'default' },
    source: { kind: 'web' },
    harness: 'claude',
    harnessSessionId: null,
    claudeSessionId: null,
    prompts: [],
    queuedMessages: 0,
    lastText: null,
    lastResult: null,
    costUsd: 0,
    error: null,
    ...overrides,
  };
}

describe('stream cache updates', () => {
  it('hello replaces the whole state', () => {
    const qc = new QueryClient();
    applyStreamPayload(qc, 'hello', {
      sessions: [session('s_a')],
      prompts: [],
      health: { ok: true, activeSessions: 0, maxActiveSessions: 3, permissionModes: ['default'] },
    });
    expect(qc.getQueryData<SessionView[]>(queryKeys.sessions)?.map((item) => item.id)).toEqual(['s_a']);
    expect(qc.getQueryData(queryKeys.health)).toMatchObject({ ok: true });
  });

  it('upserts a session and removes it on session_deleted', () => {
    const qc = new QueryClient();
    qc.setQueryData(queryKeys.sessions, [session('s_a')]);
    applyStreamPayload(qc, 'session', session('s_a', { status: 'waiting' }));
    applyStreamPayload(qc, 'session', session('s_b'));
    expect(qc.getQueryData<SessionView[]>(queryKeys.sessions)?.map((item) => item.status)).toEqual([
      'idle',
      'waiting',
    ]);
    applyStreamPayload(qc, 'session_deleted', { sessionId: 's_a' });
    expect(qc.getQueryData<SessionView[]>(queryKeys.sessions)?.map((item) => item.id)).toEqual(['s_b']);
  });

  it('appends events only when the history is loaded, without duplicate seq', () => {
    const qc = new QueryClient();
    const event: SessionEvent = { seq: 1, at: '2026-01-01T00:00:00.000Z', type: 'assistant', text: 'hi' };
    applyStreamPayload(qc, 'event', { sessionId: 's_a', event });
    expect(qc.getQueryData(queryKeys.events('s_a'))).toBeUndefined();

    qc.setQueryData(queryKeys.events('s_a'), { status: 'idle', events: [] });
    applyStreamPayload(qc, 'event', { sessionId: 's_a', event });
    applyStreamPayload(qc, 'event', { sessionId: 's_a', event });
    expect(qc.getQueryData<{ events: SessionEvent[] }>(queryKeys.events('s_a'))?.events).toHaveLength(1);
  });
});

describe('question answers', () => {
  const single: Question = {
    question: 'Which host?',
    header: 'Host',
    multiSelect: false,
    options: [
      { label: 'main', description: '' },
      { label: 'servarr', description: '' },
    ],
  };
  const multi: Question = { ...single, question: 'Which checks?', multiSelect: true };

  it('builds one entry per question, in order', () => {
    const states: Record<number, QuestionState> = {
      0: { ...initialQuestionState(), selected: ['servarr'] },
      1: { ...initialQuestionState(), selected: ['disk', 'docker'] },
    };
    expect(buildAnswers([single, multi], states)).toEqual(['servarr', ['disk', 'docker']]);
  });

  it('uses free text for Other and refuses an unanswered question', () => {
    expect(buildAnswers([single], { 0: { selected: [], otherOpen: true, other: 'a new host' } })).toEqual([
      'a new host',
    ]);
    expect(buildAnswers([single], { 0: initialQuestionState() })).toBeNull();
  });
});
