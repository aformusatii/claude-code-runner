import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { DownloadIcon, LogOutIcon, MenuIcon, PlusIcon, SettingsIcon } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge.tsx';
import { Button } from '@/components/ui/button.tsx';
import { useConnection } from '@/features/connect/connection.tsx';
import { useSessions } from '@/features/sessions/api/queries.ts';
import { ConnectionDot } from './ConnectionDot.tsx';
import { OfflineBanner } from './OfflineBanner.tsx';

const FOCUS_ON_DARK = 'outline-none focus-visible:ring-3 focus-visible:ring-signal/70';

type InstallPromptEvent = Event & { prompt: () => Promise<void> };

export function AppShell({ children }: { children: ReactNode }) {
  const { data: sessions } = useSessions();
  const { disconnect } = useConnection();
  const queryClient = useQueryClient();
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(null);
  const waiting = sessions?.reduce((count, session) => count + session.prompts.length, 0) ?? 0;

  useEffect(() => {
    const handler = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as InstallPromptEvent);
    };
    window.addEventListener('beforeinstallprompt', handler);
    return () => window.removeEventListener('beforeinstallprompt', handler);
  }, []);

  const signOut = async () => {
    queryClient.clear();
    await disconnect();
  };

  return (
    <div className="flex min-h-dvh flex-col">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-background focus:px-3 focus:py-2 focus:shadow"
      >
        Skip to content
      </a>
      <header className="sticky top-0 z-40 bg-ink text-ink-foreground">
        <div className="mx-auto flex h-14 max-w-3xl items-center gap-3 px-3 sm:gap-5 sm:px-6">
          <Link to="/" className="flex min-h-11 items-center gap-2.5 rounded-md font-semibold tracking-tight">
            <img
              src={`${import.meta.env.BASE_URL}logo.svg`}
              alt=""
              width={28}
              height={28}
              className="size-7"
            />
            <span className="hidden min-[380px]:inline">Runner</span>
          </Link>
          <nav aria-label="Main" className="flex items-center gap-1 text-sm">
            <Link
              to="/"
              className={`relative inline-flex min-h-11 items-center gap-1.5 rounded-md px-2 text-ink-foreground/70 hover:text-ink-foreground data-[status=active]:text-ink-foreground data-[status=active]:after:absolute data-[status=active]:after:inset-x-2 data-[status=active]:after:bottom-1 data-[status=active]:after:h-0.5 data-[status=active]:after:rounded-full data-[status=active]:after:bg-signal ${FOCUS_ON_DARK}`}
            >
              Sessions
              {waiting > 0 ? (
                <Badge className="h-5 min-w-5 justify-center border-signal/40 bg-signal px-1 text-[0.65rem] text-ink">
                  {waiting}
                </Badge>
              ) : null}
            </Link>
            <Link
              to="/new"
              className={`inline-flex min-h-11 items-center gap-1 rounded-md px-2 text-ink-foreground/70 hover:text-ink-foreground data-[status=active]:text-ink-foreground ${FOCUS_ON_DARK}`}
            >
              <PlusIcon aria-hidden="true" className="size-4" />
              <span className="hidden sm:inline">New</span>
            </Link>
          </nav>
          <div className="ml-auto flex items-center gap-1">
            <ConnectionDot />
            <details className="relative">
              <summary
                className={`inline-flex size-11 cursor-pointer list-none items-center justify-center rounded-md text-ink-foreground/70 hover:text-ink-foreground [&::-webkit-details-marker]:hidden ${FOCUS_ON_DARK}`}
                aria-label="Menu"
              >
                <MenuIcon />
              </summary>
              <div className="absolute right-0 z-50 mt-1 w-48 rounded-lg bg-popover p-1 text-popover-foreground shadow-lg ring-1 ring-foreground/10">
                {installPrompt ? (
                  <Button
                    variant="ghost"
                    className="w-full justify-start"
                    onClick={(event) => {
                      event.currentTarget.closest('details')?.removeAttribute('open');
                      void installPrompt.prompt();
                      setInstallPrompt(null);
                    }}
                  >
                    <DownloadIcon /> Install app
                  </Button>
                ) : null}
                <Button asChild variant="ghost" className="w-full justify-start">
                  <Link
                    to="/settings"
                    onClick={(event) => event.currentTarget.closest('details')?.removeAttribute('open')}
                  >
                    <SettingsIcon /> Settings
                  </Link>
                </Button>
                <Button
                  variant="ghost"
                  className="w-full justify-start"
                  onClick={(event) => {
                    event.currentTarget.closest('details')?.removeAttribute('open');
                    void signOut();
                  }}
                >
                  <LogOutIcon /> Disconnect
                </Button>
              </div>
            </details>
          </div>
        </div>
      </header>
      <OfflineBanner />
      <main id="main" className="mx-auto w-full max-w-3xl flex-1 px-3 py-4 sm:px-6 sm:py-6">
        {children}
      </main>
    </div>
  );
}
