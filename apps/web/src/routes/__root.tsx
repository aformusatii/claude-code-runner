import { createRootRoute, Link, Outlet } from '@tanstack/react-router';
import { AppShell } from '@/components/AppShell.tsx';
import { PwaUpdateToast } from '@/components/PwaUpdateToast.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Toaster } from '@/components/ui/sonner.tsx';
import { ConnectPage } from '@/features/connect/ConnectPage.tsx';
import { ConnectionProvider, useConnection } from '@/features/connect/connection.tsx';
import { PromptNotifier } from '@/features/stream/PromptNotifier.tsx';
import { StreamProvider } from '@/features/stream/stream.tsx';

export const Route = createRootRoute({
  component: RootLayout,
  notFoundComponent: NotFound,
});

function RootLayout() {
  return (
    <ConnectionProvider>
      <Gate />
      <Toaster position="bottom-center" richColors closeButton />
      <PwaUpdateToast />
    </ConnectionProvider>
  );
}

function Gate() {
  const { status } = useConnection();
  if (status === 'loading') {
    return (
      <div className="flex min-h-dvh items-center justify-center text-sm text-muted-foreground">Loading…</div>
    );
  }
  if (status === 'disconnected') return <ConnectPage />;
  return (
    <StreamProvider>
      <AppShell>
        <Outlet />
      </AppShell>
      <PromptNotifier />
    </StreamProvider>
  );
}

function NotFound() {
  return (
    <div className="space-y-4 py-16 text-center">
      <h1 className="text-2xl font-semibold tracking-tight">Page not found</h1>
      <p className="text-muted-foreground">The page you are looking for does not exist.</p>
      <Button asChild variant="outline">
        <Link to="/">Go to sessions</Link>
      </Button>
    </div>
  );
}
