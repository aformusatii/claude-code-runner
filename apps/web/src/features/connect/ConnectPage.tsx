import { EyeIcon, EyeOffIcon, Loader2Icon, LockKeyholeIcon } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Label } from '@/components/ui/label.tsx';
import { errorMessage } from '@/lib/api-client.ts';
import { useConnection } from './connection.tsx';

export function ConnectPage() {
  const { connect, message, canPersist } = useConnection();
  const [token, setToken] = useState('');
  const [visible, setVisible] = useState(false);
  const [error, setError] = useState<string | null>(message ?? null);
  const [pending, setPending] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!token.trim() || pending) return;
    setPending(true);
    setError(null);
    try {
      await connect(token.trim());
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="flex min-h-dvh flex-col bg-background">
      <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-5 py-10">
        <div className="mb-8 flex items-center gap-3">
          <img
            src={`${import.meta.env.BASE_URL}logo.svg`}
            alt=""
            width={40}
            height={40}
            className="size-10"
          />
          <div>
            <h1 className="font-heading text-xl font-semibold tracking-tight">Claude Code Runner</h1>
            <p className="text-sm text-muted-foreground">Connect to your runner</p>
          </div>
        </div>

        <form onSubmit={submit} className="space-y-5 rounded-xl border bg-card p-5 shadow-sm">
          <div className="space-y-2">
            <Label htmlFor="token">Access token</Label>
            <div className="relative">
              <Input
                id="token"
                name="token"
                type={visible ? 'text' : 'password'}
                value={token}
                onChange={(event) => setToken(event.target.value)}
                placeholder="Paste the runner's API_TOKEN"
                autoComplete="current-password"
                autoCapitalize="none"
                spellCheck={false}
                className="h-12 pr-12 font-mono text-base"
                aria-describedby="token-hint"
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="absolute top-0.5 right-0.5"
                onClick={() => setVisible((value) => !value)}
                aria-label={visible ? 'Hide token' : 'Show token'}
              >
                {visible ? <EyeOffIcon /> : <EyeIcon />}
              </Button>
            </div>
            <p id="token-hint" className="text-xs text-muted-foreground">
              The token is checked before it is saved. It never leaves this device in plain text.
            </p>
          </div>

          {error ? (
            <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {error}
            </p>
          ) : null}

          <Button type="submit" size="lg" className="w-full" disabled={!token.trim() || pending}>
            {pending ? <Loader2Icon className="animate-spin" /> : <LockKeyholeIcon />}
            {pending ? 'Checking…' : 'Connect'}
          </Button>
        </form>

        {!canPersist ? (
          <p className="mt-5 rounded-lg border border-signal/40 bg-signal/10 px-3 py-2 text-xs text-ink">
            This address can't remember the token or install the app. Use HTTPS (or localhost) to keep it
            across visits; for now the token works for this tab.
          </p>
        ) : null}
      </main>
    </div>
  );
}
