import type { HarnessProvider } from '@app/shared';
import { EyeIcon, EyeOffIcon, KeyRoundIcon, Loader2Icon, Trash2Icon } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Label } from '@/components/ui/label.tsx';
import { errorMessage } from '@/lib/api-client.ts';
import { useRemoveProviderAuth, useSetProviderAuth } from '../api/mutations.ts';

/**
 * A write-only API-key form for one OpenCode provider. The runner never returns
 * the key, so the UI shows only "configured / not configured" and lets the user
 * set or remove it.
 */
export function ProviderAuthForm({ harnessId, provider }: { harnessId: string; provider: HarnessProvider }) {
  const [key, setKey] = useState('');
  const [visible, setVisible] = useState(false);
  const set = useSetProviderAuth(harnessId, provider.id);
  const remove = useRemoveProviderAuth(harnessId, provider.id);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!key.trim()) return;
    set.mutate(key.trim(), {
      onSuccess: () => {
        setKey('');
        toast.success(`${provider.name} key saved`);
      },
      onError: (error) => toast.error(errorMessage(error)),
    });
  };

  return (
    <div className="rounded-xl border bg-card p-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="text-sm font-medium">{provider.name}</p>
          <p className={`text-xs ${provider.configured ? 'text-muted-foreground' : 'text-destructive'}`}>
            {provider.configured ? 'Configured' : 'Not configured'}
          </p>
        </div>
        {provider.configured ? (
          <Button
            variant="ghost"
            size="sm"
            className="text-destructive hover:text-destructive"
            disabled={remove.isPending}
            onClick={() =>
              remove.mutate(undefined, {
                onSuccess: () => toast.success(`${provider.name} key removed`),
                onError: (error) => toast.error(errorMessage(error)),
              })
            }
          >
            {remove.isPending ? <Loader2Icon className="animate-spin" /> : <Trash2Icon />} Remove
          </Button>
        ) : null}
      </div>

      <form onSubmit={submit} className="mt-3 flex items-end gap-2">
        <div className="flex-1 space-y-1.5">
          <Label htmlFor={`key-${provider.id}`} className="text-xs">
            {provider.configured ? 'Replace API key' : 'API key'}
          </Label>
          <div className="relative">
            <Input
              id={`key-${provider.id}`}
              type={visible ? 'text' : 'password'}
              value={key}
              onChange={(event) => setKey(event.target.value)}
              placeholder="sk-…"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              className="pr-10 font-mono"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="absolute top-0.5 right-0.5 size-8"
              onClick={() => setVisible((value) => !value)}
              aria-label={visible ? 'Hide key' : 'Show key'}
            >
              {visible ? <EyeOffIcon /> : <EyeIcon />}
            </Button>
          </div>
        </div>
        <Button type="submit" disabled={!key.trim() || set.isPending}>
          {set.isPending ? <Loader2Icon className="animate-spin" /> : <KeyRoundIcon />} Save
        </Button>
      </form>
      <p className="mt-2 text-xs text-muted-foreground">
        The key is sent straight to OpenCode and is never stored or shown by the runner.
      </p>
    </div>
  );
}
