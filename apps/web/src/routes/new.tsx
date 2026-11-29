import type { PermissionMode } from '@app/shared';
import { createSessionInputSchema } from '@app/shared';
import { createFileRoute, Link } from '@tanstack/react-router';
import { AlertTriangleIcon, ArrowLeftIcon, KeyRoundIcon, Loader2Icon, PlayIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Label } from '@/components/ui/label.tsx';
import { Textarea } from '@/components/ui/textarea.tsx';
import { useSessionDefaults } from '@/features/defaults/api/queries.ts';
import { useHarnesses, useHarnessModels, useHarnessProviders } from '@/features/harnesses/api/queries.ts';
import { HarnessPicker } from '@/features/harnesses/components/HarnessPicker.tsx';
import { harnessFormOptions, needsOpenCodeSetup } from '@/features/harnesses/options.ts';
import { type CreateSessionBody, useCreateSession } from '@/features/sessions/api/mutations.ts';
import { useProjects } from '@/features/sessions/api/queries.ts';
import { errorMessage, isApiError } from '@/lib/api-client.ts';
import { clearDraft, readDraft, writeDraft } from '@/lib/drafts.ts';

export const Route = createFileRoute('/new')({
  component: NewSessionPage,
});

const MODE_COPY: Record<PermissionMode, { title: string; description: string }> = {
  default: { title: 'Ask before acting', description: 'The agent asks before commands and edits.' },
  acceptEdits: {
    title: 'Auto-approve file edits',
    description: 'File edits run without a prompt; commands still ask.',
  },
  plan: {
    title: 'Read-only, plan only',
    description: 'The agent investigates and proposes; it changes nothing.',
  },
  auto: { title: 'Auto', description: 'The agent uses its judgement about when to ask.' },
  dontAsk: { title: "Don't ask", description: 'Skip anything that is not already pre-approved.' },
  bypassPermissions: {
    title: 'Bypass all permission checks',
    description: 'The agent can run anything, including Docker, without asking.',
  },
};

function NewSessionPage() {
  const navigate = Route.useNavigate();
  const projects = useProjects();
  const harnesses = useHarnesses();
  const create = useCreateSession();

  const [prompt, setPrompt] = useState(() => readDraft('new'));
  const [project, setProject] = useState('');
  const [harnessId, setHarnessId] = useState('');
  const [mode, setMode] = useState<PermissionMode>('default');
  const [model, setModel] = useState('');
  const [maxTurns, setMaxTurns] = useState('');
  const [budget, setBudget] = useState('');
  const [showMore, setShowMore] = useState(false);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  const defaults = useSessionDefaults();
  // Preselect the runner defaults once, but never overwrite a choice the person
  // already made while the defaults request was in flight.
  const touched = useRef({ harness: false, mode: false, model: false, project: false });
  useEffect(() => {
    const data = defaults.data;
    if (!data) return;
    if (!touched.current.harness) setHarnessId(data.harness);
    if (!touched.current.mode) setMode(data.permissionMode);
    if (!touched.current.harness && !touched.current.model) setModel(data.model ?? '');
    if (!touched.current.project) setProject(data.project ?? '');
  }, [defaults.data]);

  const harnessList = harnesses.data ?? [];
  const selected = harnessList.find((harness) => harness.id === harnessId);
  const available = harnessList.find((harness) => harness.available);
  // Fall back to the first available harness until the list loads or the pick changes.
  const effectiveId = selected?.id ?? available?.id ?? 'claude';
  const form = harnessFormOptions(selected ?? available);
  const models = useHarnessModels(effectiveId);
  const providers = useHarnessProviders('opencode');
  const setupCta = needsOpenCodeSetup(harnessList, providers.data ?? []);

  const modes = form.permissionModes;
  const selectedMode = modes.includes(mode) ? mode : (modes[0] ?? 'default');
  const suggestions = useMemo(() => {
    const needle = project.trim().toLowerCase();
    const names = (projects.data ?? []).map((item) => item.name);
    return needle ? names.filter((name) => name.toLowerCase().includes(needle)) : names;
  }, [project, projects.data]);

  useEffect(() => {
    if (modes.length > 0 && !modes.includes(mode)) {
      const fallback = modes[0];
      if (fallback) setMode(fallback);
    }
  }, [modes, mode]);

  const updatePrompt = (value: string) => {
    setPrompt(value);
    writeDraft('new', value);
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setFields({});
    const parsed = createSessionInputSchema.safeParse({
      prompt,
      project: project.trim() || undefined,
      harness: effectiveId,
      permissionMode: selectedMode,
      model: model.trim() || undefined,
      maxTurns: maxTurns.trim() ? Number(maxTurns) : undefined,
      maxBudgetUsd: budget.trim() ? Number(budget) : undefined,
      source: 'web' as const,
    });
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) next[issue.path.join('.') || '_root'] ??= issue.message;
      setFields(next);
      return;
    }
    create.mutate(parsed.data as CreateSessionBody, {
      onSuccess: (session) => {
        clearDraft('new');
        void navigate({ to: '/s/$sessionId', params: { sessionId: session.id } });
      },
      onError: (caught) => {
        setError(errorMessage(caught));
        if (isApiError(caught)) setFields(caught.fields);
      },
    });
  };

  return (
    <form onSubmit={submit} className="space-y-5">
      <div className="flex items-center gap-2">
        <Button asChild variant="ghost" size="icon" aria-label="Back to sessions">
          <Link to="/">
            <ArrowLeftIcon />
          </Link>
        </Button>
        <div>
          <h1 className="font-heading text-xl font-semibold tracking-tight">New session</h1>
          <p className="text-xs text-muted-foreground">
            Tell the agent what to do. One job at a time is easiest to follow.
          </p>
        </div>
      </div>

      {setupCta ? (
        <div className="flex items-start gap-2 rounded-xl border border-signal/60 bg-signal/15 p-3 text-sm">
          <KeyRoundIcon className="mt-0.5 size-4 shrink-0" />
          <span>
            OpenCode isn't set up yet — add a provider key first.
            <Link to="/settings" className="ml-1 font-medium underline underline-offset-2">
              Open settings
            </Link>
            .
          </span>
        </div>
      ) : null}

      <div className="space-y-2">
        <Label htmlFor="prompt">What should the agent do?</Label>
        <Textarea
          id="prompt"
          value={prompt}
          onChange={(event) => updatePrompt(event.target.value)}
          placeholder="Check why Grafana is down in homelab and fix it."
          className="min-h-32 text-base"
          aria-invalid={Boolean(fields.prompt)}
          aria-describedby={fields.prompt ? 'prompt-error' : undefined}
        />
        {fields.prompt ? (
          <p id="prompt-error" className="text-xs text-destructive">
            {fields.prompt}
          </p>
        ) : null}
        {fields._root ? <p className="text-xs text-destructive">{fields._root}</p> : null}
      </div>

      <div className="space-y-2">
        <Label htmlFor="project">Folder</Label>
        <Input
          id="project"
          value={project}
          onChange={(event) => {
            touched.current.project = true;
            setProject(event.target.value);
          }}
          placeholder="Whole workspace, or a folder such as homelab/docs"
          list="project-options"
          autoCapitalize="none"
          spellCheck={false}
          className="h-11"
          aria-invalid={Boolean(fields.project)}
        />
        <datalist id="project-options">
          {suggestions.map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
        <p className="text-xs text-muted-foreground">
          Leave empty to work in the whole workspace. Type a nested path if you need one.
        </p>
        {fields.project ? <p className="text-xs text-destructive">{fields.project}</p> : null}
      </div>

      <HarnessPicker
        harnesses={harnessList}
        selected={effectiveId}
        onSelect={(id) => {
          touched.current.harness = true;
          // A model belongs to one harness; clear it rather than send an id
          // the newly selected harness may not accept.
          touched.current.model = true;
          setHarnessId(id);
          setModel('');
        }}
      />

      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Permissions</legend>
        <div className="space-y-2">
          {modes.map((item) => {
            const copy = MODE_COPY[item];
            const dangerous = item === 'bypassPermissions';
            return (
              <label
                key={item}
                className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors ${
                  selectedMode === item ? 'border-primary bg-primary/5' : 'bg-card hover:bg-muted/50'
                }`}
              >
                <input
                  type="radio"
                  name="permissionMode"
                  value={item}
                  checked={selectedMode === item}
                  onChange={() => {
                    touched.current.mode = true;
                    setMode(item);
                  }}
                  className="mt-1 size-4 accent-[var(--primary)]"
                />
                <span>
                  <span className="block text-sm font-medium">{copy.title}</span>
                  <span
                    className={`block text-xs ${dangerous ? 'text-destructive' : 'text-muted-foreground'}`}
                  >
                    {copy.description}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
        {selectedMode === 'bypassPermissions' ? (
          <p className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
            <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
            The agent can run anything, including Docker, without asking. Only use this when you trust the
            task.
          </p>
        ) : null}
        {fields.permissionMode ? <p className="text-xs text-destructive">{fields.permissionMode}</p> : null}
      </fieldset>

      <details
        open={showMore}
        onToggle={(event) => setShowMore(event.currentTarget.open)}
        className="rounded-xl border bg-card"
      >
        <summary className="flex min-h-11 cursor-pointer items-center px-4 text-sm font-medium">
          More options
        </summary>
        <div className="grid gap-4 border-t p-4 sm:grid-cols-3">
          <div className="space-y-1.5">
            <Label htmlFor="model">Model</Label>
            <Input
              id="model"
              value={model}
              onChange={(event) => {
                touched.current.model = true;
                setModel(event.target.value);
              }}
              placeholder={form.modelListing ? 'Harness default' : 'Server default'}
              list="model-options"
              autoCapitalize="none"
              spellCheck={false}
            />
            <datalist id="model-options">
              {(models.data ?? []).map((item) => (
                <option key={item.id} value={item.id} label={item.name} />
              ))}
            </datalist>
            {fields.model ? <p className="text-xs text-destructive">{fields.model}</p> : null}
          </div>
          {form.showMaxTurns ? (
            <div className="space-y-1.5">
              <Label htmlFor="maxTurns">Max turns</Label>
              <Input
                id="maxTurns"
                inputMode="numeric"
                value={maxTurns}
                onChange={(event) => setMaxTurns(event.target.value)}
                placeholder="Server default"
              />
              {fields.maxTurns ? <p className="text-xs text-destructive">{fields.maxTurns}</p> : null}
            </div>
          ) : null}
          {form.showMaxBudgetUsd ? (
            <div className="space-y-1.5">
              <Label htmlFor="budget">Budget (USD)</Label>
              <Input
                id="budget"
                inputMode="decimal"
                value={budget}
                onChange={(event) => setBudget(event.target.value)}
                placeholder="Server default"
              />
              {fields.maxBudgetUsd ? <p className="text-xs text-destructive">{fields.maxBudgetUsd}</p> : null}
            </div>
          ) : null}
        </div>
      </details>

      {error ? (
        <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      ) : null}

      <Button type="submit" size="lg" className="w-full" disabled={!prompt.trim() || create.isPending}>
        {create.isPending ? <Loader2Icon className="animate-spin" /> : <PlayIcon />}
        {create.isPending ? 'Starting…' : 'Start'}
      </Button>
    </form>
  );
}
