import type { HarnessView } from '@app/shared';
import { createFileRoute, Link } from '@tanstack/react-router';
import { AlertTriangleIcon, ArrowLeftIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.tsx';
import { Skeleton } from '@/components/ui/skeleton.tsx';
import { SessionDefaultsSection } from '@/features/defaults/components/SessionDefaultsSection.tsx';
import { useSetDefaultModel, useSetMcpModels } from '@/features/harnesses/api/mutations.ts';
import {
  useHarnesses,
  useHarnessModels,
  useHarnessProviders,
  useMcpInstructions,
  useMcpModels,
} from '@/features/harnesses/api/queries.ts';
import { ProviderAuthForm } from '@/features/harnesses/components/ProviderAuthForm.tsx';
import { errorMessage } from '@/lib/api-client.ts';

export const Route = createFileRoute('/settings')({
  component: SettingsPage,
});

function SettingsPage() {
  const harnesses = useHarnesses();
  return (
    <div className="space-y-5">
      <div className="flex items-center gap-2">
        <Button asChild variant="ghost" size="icon" aria-label="Back to sessions">
          <Link to="/">
            <ArrowLeftIcon />
          </Link>
        </Button>
        <div>
          <h1 className="font-heading text-xl font-semibold tracking-tight">Settings</h1>
          <p className="text-xs text-muted-foreground">Session defaults, harnesses and first-time setup.</p>
        </div>
      </div>

      <SessionDefaultsSection />

      <section className="space-y-3" aria-label="Harnesses">
        <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Harnesses</h2>
        {harnesses.isPending ? (
          <div className="space-y-2">
            <Skeleton className="h-24 w-full rounded-xl" />
            <Skeleton className="h-24 w-full rounded-xl" />
          </div>
        ) : harnesses.isError ? (
          <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
            {errorMessage(harnesses.error)}
          </p>
        ) : (
          (harnesses.data ?? []).map((harness) => <HarnessSection key={harness.id} harness={harness} />)
        )}
      </section>

      <McpInstructionsPreview />
    </div>
  );
}

function HarnessSection({ harness }: { harness: HarnessView }) {
  return (
    <div className="rounded-xl border bg-card p-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="text-sm font-medium">{harness.label}</p>
          <p className="text-xs text-muted-foreground">
            {harness.available ? 'Available' : 'Unavailable'}
            {harness.defaultModel ? ` · default ${harness.defaultModel}` : ''}
          </p>
        </div>
        {!harness.available && harness.reason ? (
          <p className="flex items-center gap-1.5 text-xs text-destructive">
            <AlertTriangleIcon className="size-3.5" /> {harness.reason}
          </p>
        ) : null}
      </div>

      {harness.capabilities.modelListing ? <DefaultModelSelect harness={harness} /> : null}
      {harness.capabilities.modelListing ? <McpModelsPicker harness={harness} /> : null}
      {harness.id === 'opencode' ? <OpenCodeProviders harness={harness} /> : null}
    </div>
  );
}

function DefaultModelSelect({ harness }: { harness: HarnessView }) {
  const models = useHarnessModels(harness.id);
  const setDefault = useSetDefaultModel(harness.id);
  if (!models.data?.length) return null;
  return (
    <div className="mt-3 flex items-center gap-2">
      <span className="text-xs text-muted-foreground">Default model</span>
      <Select
        value={harness.defaultModel ?? ''}
        onValueChange={(model) =>
          setDefault.mutate(model, {
            onSuccess: () => toast.success('Default model saved'),
            onError: (error) => toast.error(errorMessage(error)),
          })
        }
      >
        <SelectTrigger size="sm" className="min-w-40">
          <SelectValue placeholder="Server default" />
        </SelectTrigger>
        <SelectContent>
          {models.data.map((model) => (
            <SelectItem key={model.id} value={model.id}>
              {model.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function McpModelsPicker({ harness }: { harness: HarnessView }) {
  const models = useHarnessModels(harness.id);
  const saved = useMcpModels(harness.id);
  const setModels = useSetMcpModels(harness.id);
  const [selected, setSelected] = useState<string[]>([]);

  useEffect(() => {
    if (saved.data) setSelected(saved.data.offered);
  }, [saved.data]);

  if (!models.data?.length || saved.isPending) return null;
  const automatic = saved.data?.models === null;

  const toggle = (id: string, checked: boolean) => {
    if (id === harness.defaultModel) return;
    setSelected((current) => (checked ? [...current, id] : current.filter((value) => value !== id)));
  };

  const save = () =>
    setModels.mutate(selected, {
      onSuccess: () => toast.success('MCP models saved'),
      onError: (error) => toast.error(errorMessage(error)),
    });

  const reset = () =>
    setModels.mutate(null, {
      onSuccess: () => toast.success('MCP models reset to automatic'),
      onError: (error) => toast.error(errorMessage(error)),
    });

  return (
    <div className="mt-4 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Offered over MCP
        </p>
        <span className="text-xs text-muted-foreground">{automatic ? 'Automatic' : 'Custom'}</span>
      </div>
      <div className="grid gap-1.5 sm:grid-cols-2">
        {models.data.map((model) => {
          const isDefault = model.id === harness.defaultModel;
          return (
            <label key={model.id} className="flex items-start gap-2 text-xs">
              <input
                type="checkbox"
                className="mt-0.5 size-3.5 accent-primary"
                checked={isDefault || selected.includes(model.id)}
                disabled={isDefault || setModels.isPending}
                onChange={(event) => toggle(model.id, event.target.checked)}
              />
              <span>
                {model.name}
                <span className="block text-muted-foreground">
                  {model.id}
                  {isDefault ? ' · default' : ''}
                </span>
              </span>
            </label>
          );
        })}
      </div>
      <div className="flex flex-wrap gap-2 pt-1">
        <Button size="sm" onClick={save} disabled={setModels.isPending}>
          Apply MCP models
        </Button>
        <Button size="sm" variant="ghost" onClick={reset} disabled={setModels.isPending || automatic}>
          Reset to automatic
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Automatic offers models from providers with a saved key plus the default. The default is always
        included.
      </p>
    </div>
  );
}

function McpInstructionsPreview() {
  const preview = useMcpInstructions();
  return (
    <section className="space-y-2" aria-label="MCP instructions">
      <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        MCP instructions
      </h2>
      {preview.isPending ? (
        <Skeleton className="h-20 w-full rounded-xl" />
      ) : preview.isError ? (
        <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          {errorMessage(preview.error)}
        </p>
      ) : (
        <>
          <pre className="overflow-x-auto rounded-xl border bg-card p-3 text-xs whitespace-pre-wrap">
            {preview.data.text}
          </pre>
          <p className="text-xs text-muted-foreground">
            {preview.data.text.length} characters · target 450 or fewer
          </p>
        </>
      )}
    </section>
  );
}

function OpenCodeProviders({ harness }: { harness: HarnessView }) {
  const providers = useHarnessProviders(harness.id);
  return (
    <div className="mt-4 space-y-2">
      <p className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Providers</p>
      {(providers.data ?? []).map((provider) => (
        <ProviderAuthForm key={provider.id} harnessId={harness.id} provider={provider} />
      ))}
      {providers.data?.length === 0 ? (
        <p className="text-xs text-muted-foreground">No configurable providers.</p>
      ) : null}
    </div>
  );
}
