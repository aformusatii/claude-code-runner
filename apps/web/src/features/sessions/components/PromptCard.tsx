import type { Prompt, PromptAnswer } from '@app/shared';
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, Loader2Icon, ShieldQuestionIcon } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button.tsx';
import { Textarea } from '@/components/ui/textarea.tsx';
import { useAnswerPrompt } from '@/features/sessions/api/mutations.ts';
import {
  buildAnswers,
  initialQuestionState,
  type QuestionState,
  valueFor,
} from '@/features/sessions/lib/answers.ts';
import { errorMessage } from '@/lib/api-client.ts';

type AnswerFn = (promptId: string, answer: PromptAnswer) => void;

export function PromptCard({
  prompt,
  sessionId,
  onLocallyAnswered,
}: {
  prompt: Prompt;
  sessionId: string;
  onLocallyAnswered: (promptId: string) => void;
}) {
  return prompt.kind === 'permission' ? (
    <PermissionCard prompt={prompt} sessionId={sessionId} onLocallyAnswered={onLocallyAnswered} />
  ) : (
    <QuestionCard prompt={prompt} sessionId={sessionId} onLocallyAnswered={onLocallyAnswered} />
  );
}

function useAnswer(sessionId: string, onLocallyAnswered: (promptId: string) => void) {
  const mutation = useAnswerPrompt(sessionId);
  const answer: AnswerFn = (promptId, body) => {
    // Mark it before the request: prompt_closed can arrive from SSE before the
    // mutation's onSuccess, and we do not want an "answered elsewhere" note for
    // our own answer.
    onLocallyAnswered(promptId);
    mutation.mutate(
      { promptId, answer: body },
      {
        onError: (error) => toast.error(errorMessage(error)),
      },
    );
  };
  return { answer, pending: mutation.isPending, error: mutation.error ? errorMessage(mutation.error) : null };
}

function PermissionCard({
  prompt,
  sessionId,
  onLocallyAnswered,
}: {
  prompt: Prompt;
  sessionId: string;
  onLocallyAnswered: (promptId: string) => void;
}) {
  const { answer, pending, error } = useAnswer(sessionId, onLocallyAnswered);
  const [denying, setDenying] = useState(false);
  const [reason, setReason] = useState('');

  const detail = permissionDetail(prompt);

  return (
    <section
      aria-label="Permission request"
      className="rounded-xl border border-signal/70 bg-signal/15 p-4 shadow-sm"
    >
      <p className="flex items-center gap-2 text-xs font-semibold tracking-wide text-ink uppercase">
        <ShieldQuestionIcon aria-hidden="true" className="size-4" />
        Agent wants to {detail.verb}
        {prompt.tool ? <span className="font-normal normal-case opacity-70">({prompt.tool})</span> : null}
      </p>
      <pre className="mt-2 max-h-52 overflow-auto rounded-lg bg-ink p-3 font-mono text-[0.8125rem] leading-relaxed break-words whitespace-pre-wrap text-ink-foreground">
        {detail.value}
      </pre>
      {detail.note ? <p className="mt-2 text-xs text-ink/80">{detail.note}</p> : null}
      {prompt.reason ? <p className="mt-1 text-xs text-muted-foreground">{prompt.reason}</p> : null}

      {error ? (
        <p role="alert" className="mt-2 rounded bg-destructive/10 px-2 py-1.5 text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {denying ? (
        <div className="mt-3 space-y-2">
          <Textarea
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder="Tell the agent why, or what to do instead (optional)"
            className="min-h-16 bg-background text-sm"
            aria-label="Reason for declining"
          />
          <div className="flex gap-2">
            <Button
              variant="destructive"
              disabled={pending}
              onClick={() =>
                answer(prompt.id, { allow: false, ...(reason.trim() ? { message: reason.trim() } : {}) })
              }
            >
              {pending ? <Loader2Icon className="animate-spin" /> : null} Decline
            </Button>
            <Button variant="ghost" onClick={() => setDenying(false)} disabled={pending}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            className="min-w-28 flex-1 sm:flex-none"
            disabled={pending}
            onClick={() => answer(prompt.id, { allow: true })}
          >
            {pending ? <Loader2Icon className="animate-spin" /> : <CheckIcon />} Allow
          </Button>
          <Button
            variant="outline"
            className="min-w-24 flex-1 sm:flex-none"
            disabled={pending}
            onClick={() => setDenying(true)}
          >
            Deny
          </Button>
        </div>
      )}
    </section>
  );
}

function QuestionCard({
  prompt,
  sessionId,
  onLocallyAnswered,
}: {
  prompt: Prompt;
  sessionId: string;
  onLocallyAnswered: (promptId: string) => void;
}) {
  const questions = prompt.questions ?? [];
  const { answer, pending, error } = useAnswer(sessionId, onLocallyAnswered);
  const [step, setStep] = useState(0);
  const [states, setStates] = useState<Record<number, QuestionState>>(() =>
    Object.fromEntries(questions.map((_question, index) => [index, initialQuestionState()])),
  );

  if (questions.length === 0) {
    return (
      <section aria-label="Question" className="rounded-xl border border-signal/70 bg-signal/15 p-4">
        <p className="text-sm">{prompt.text}</p>
        <FreeReply promptId={prompt.id} answer={answer} pending={pending} />
      </section>
    );
  }

  const current = questions[step]!;
  const state = states[step]!;
  const currentValid = valueFor(current, state) !== undefined;
  const allValid = questions.every((question, index) => valueFor(question, states[index]!) !== undefined);
  const last = step === questions.length - 1;

  const update = (patch: Partial<QuestionState>) => {
    setStates((previous) => ({ ...previous, [step]: { ...previous[step]!, ...patch } }));
  };

  const toggleOption = (label: string) => {
    if (current.multiSelect) {
      update({
        selected: state.selected.includes(label)
          ? state.selected.filter((item) => item !== label)
          : [...state.selected, label],
      });
    } else {
      update({ selected: [label], otherOpen: false });
    }
  };

  const submit = () => {
    const answers = buildAnswers(questions, states);
    if (!answers) return;
    answer(prompt.id, { answers });
  };

  return (
    <section
      aria-label="Question from the agent"
      className="rounded-xl border border-signal/70 bg-signal/15 p-4 shadow-sm"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-semibold tracking-wide text-ink uppercase">
          {current.header || 'Agent asks'}
        </p>
        <span className="text-xs text-ink/70">
          {step + 1} of {questions.length}
        </span>
      </div>
      <h2 className="mt-1 text-sm font-medium text-ink">{current.question}</h2>

      <fieldset className="mt-3 space-y-2 border-0 p-0">
        <legend className="sr-only">{current.question}</legend>
        {current.options.map((option) => {
          const selected = state.selected.includes(option.label);
          return (
            <button
              key={option.label}
              type="button"
              onClick={() => toggleOption(option.label)}
              aria-pressed={selected}
              className={`flex min-h-12 w-full items-start gap-3 rounded-lg border p-3 text-left transition-colors ${
                selected ? 'border-primary bg-primary/10' : 'bg-background hover:bg-muted/60'
              }`}
            >
              <span
                aria-hidden="true"
                className={`mt-0.5 flex size-5 shrink-0 items-center justify-center border ${
                  current.multiSelect ? 'rounded' : 'rounded-full'
                } ${selected ? 'border-primary bg-primary text-primary-foreground' : 'border-input'}`}
              >
                {selected ? <CheckIcon className="size-3.5" /> : null}
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-medium">{option.label}</span>
                {option.description ? (
                  <span className="block text-xs text-muted-foreground">{option.description}</span>
                ) : null}
              </span>
            </button>
          );
        })}

        <button
          type="button"
          onClick={() =>
            update({ otherOpen: !state.otherOpen, ...(current.multiSelect ? {} : { selected: [] }) })
          }
          aria-pressed={state.otherOpen}
          className={`flex min-h-12 w-full items-start gap-3 rounded-lg border p-3 text-left transition-colors ${
            state.otherOpen ? 'border-primary bg-primary/10' : 'bg-background hover:bg-muted/60'
          }`}
        >
          <span
            aria-hidden="true"
            className={`mt-0.5 flex size-5 shrink-0 items-center justify-center border ${
              current.multiSelect ? 'rounded' : 'rounded-full'
            } ${state.otherOpen ? 'border-primary bg-primary text-primary-foreground' : 'border-input'}`}
          >
            {state.otherOpen ? <CheckIcon className="size-3.5" /> : null}
          </span>
          <span className="text-sm font-medium">Other</span>
        </button>
        {state.otherOpen ? (
          <Textarea
            value={state.other}
            onChange={(event) => update({ other: event.target.value })}
            placeholder="Type your answer…"
            className="min-h-14 bg-background text-sm"
            aria-label={`Other answer for ${current.header || 'this question'}`}
          />
        ) : null}
      </fieldset>

      {error ? (
        <p role="alert" className="mt-2 rounded bg-destructive/10 px-2 py-1.5 text-xs text-destructive">
          {error}
        </p>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {step > 0 ? (
          <Button variant="ghost" onClick={() => setStep((value) => value - 1)} disabled={pending}>
            <ChevronLeftIcon /> Back
          </Button>
        ) : null}
        {last ? (
          <Button className="min-w-28 flex-1 sm:flex-none" onClick={submit} disabled={pending || !allValid}>
            {pending ? <Loader2Icon className="animate-spin" /> : null} Submit
          </Button>
        ) : (
          <Button
            className="ml-auto min-w-24"
            onClick={() => setStep((value) => value + 1)}
            disabled={!currentValid}
          >
            Next <ChevronRightIcon />
          </Button>
        )}
        <Button
          variant="ghost"
          className="text-muted-foreground"
          disabled={pending}
          onClick={() => answer(prompt.id, { allow: false, message: 'Skipped by the user.' })}
        >
          Skip / decline
        </Button>
      </div>
    </section>
  );
}

function FreeReply({ promptId, answer, pending }: { promptId: string; answer: AnswerFn; pending: boolean }) {
  const [text, setText] = useState('');
  return (
    <div className="mt-2 space-y-2">
      <Textarea
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder="Type your reply…"
      />
      <Button disabled={pending || !text.trim()} onClick={() => answer(promptId, { text: text.trim() })}>
        Send reply
      </Button>
    </div>
  );
}

function permissionDetail(prompt: Prompt): { verb: string; value: string; note?: string } {
  const input = prompt.input ?? {};
  const text = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '');
  if (text('command')) {
    return { verb: 'run', value: text('command'), note: text('description') || undefined };
  }
  if (text('file_path') || text('notebook_path')) {
    return {
      verb: prompt.tool === 'Write' ? 'write' : 'edit',
      value: text('file_path') || text('notebook_path'),
    };
  }
  if (text('url')) return { verb: 'fetch', value: text('url') };
  if (text('query')) return { verb: 'search the web for', value: text('query') };
  return { verb: 'use', value: prompt.text };
}
