import type { HarnessView } from '@app/shared';
import { createFileRoute, Link } from '@tanstack/react-router';
import { AlertTriangleIcon, ArrowLeftIcon } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.tsx';
import { Skeleton } from '@/components/ui/skeleton.tsx';
import { useSetDefaultModel } from '@/features/harnesses/api/mutations.ts';
import { useHarnesses, useHarnessModels, useHarnessProviders } from '@/features/harnesses/api/queries.ts';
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
          <p className="text-xs text-muted-foreground">Harnesses and first-time setup.</p>
        </div>
      </div>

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
