import { createFileRoute, Link } from '@tanstack/react-router';
import { AlertCircleIcon, PlusIcon, RefreshCwIcon } from 'lucide-react';
import { z } from 'zod';
import { Button } from '@/components/ui/button.tsx';
import { Skeleton } from '@/components/ui/skeleton.tsx';
import { useHealth, useSessions } from '@/features/sessions/api/queries.ts';
import { SessionRow } from '@/features/sessions/components/SessionRow.tsx';
import { useRefresh } from '@/features/sessions/use-refresh.ts';
import { useWaitingTitle } from '@/features/sessions/use-waiting-title.ts';
import { errorMessage } from '@/lib/api-client.ts';

export const Route = createFileRoute('/')({
  validateSearch: z.object({ project: z.string().optional() }),
  component: SessionsPage,
});

function SessionsPage() {
  const { project } = Route.useSearch();
  const navigate = Route.useNavigate();
  const { data: sessions, isPending, isError, error, refetch } = useSessions();
  const health = useHealth();
  const refresh = useRefresh();

  const all = sessions ?? [];
  const waiting = all.filter((session) => session.prompts.length > 0);
  const waitingCount = waiting.reduce((count, session) => count + session.prompts.length, 0);
  useWaitingTitle(waitingCount);

  const projects = [...new Set(all.map((session) => session.project))].sort((a, b) => a.localeCompare(b));
  const filtered = project ? all.filter((session) => session.project === project) : all;
  const sorted = [...filtered].sort(
    (a, b) =>
      (a.status === 'waiting' ? 0 : 1) - (b.status === 'waiting' ? 0 : 1) ||
      b.updatedAt.localeCompare(a.updatedAt),
  );
  const waitingRows = sorted.filter((session) => session.prompts.length > 0);
  const recentRows = sorted.filter((session) => session.prompts.length === 0);
  const oldestWaiting = [...waiting].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))[0];

  const setProject = (value: string | undefined) => {
    void navigate({ search: value ? { project: value } : {} });
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="font-heading text-2xl font-semibold tracking-tight">Sessions</h1>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {health.data
              ? `${health.data.activeSessions} of ${health.data.maxActiveSessions} slots busy`
              : health.isError
                ? 'Runner status unavailable'
                : 'Checking the runner…'}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <Button variant="outline" size="icon" onClick={refresh} aria-label="Refresh">
            <RefreshCwIcon />
          </Button>
          <Button asChild>
            <Link to="/new">
              <PlusIcon /> <span className="hidden min-[380px]:inline">New session</span>
            </Link>
          </Button>
        </div>
      </div>

      {waitingCount > 0 && oldestWaiting ? (
        <button
          type="button"
          onClick={() => void navigate({ to: '/s/$sessionId', params: { sessionId: oldestWaiting.id } })}
          className="sticky top-14 z-30 flex w-full items-center gap-2 rounded-xl border border-signal/60 bg-signal/20 px-4 py-3 text-left text-sm font-medium text-ink shadow-sm"
        >
          <span className="flex size-6 items-center justify-center rounded-full bg-signal text-xs font-semibold text-ink">
            {waitingCount}
          </span>
          {waitingCount === 1 ? '1 thing waiting for you' : `${waitingCount} things waiting for you`}
          <span className="ml-auto text-xs font-normal text-ink/70">Open oldest</span>
        </button>
      ) : null}

      {projects.length > 1 || project ? (
        <div className="-mx-3 flex gap-2 overflow-x-auto px-3 pb-1 sm:mx-0 sm:px-0">
          <Chip active={!project} onClick={() => setProject(undefined)}>
            All
          </Chip>
          {projects.map((name) => (
            <Chip key={name} active={project === name} onClick={() => setProject(name)}>
              {name === '.' ? 'Whole workspace' : name}
            </Chip>
          ))}
        </div>
      ) : null}

      {isPending ? (
        <div role="status" aria-label="Loading sessions" className="space-y-2">
          {[0, 1, 2].map((item) => (
            <Skeleton key={item} className="h-24 w-full rounded-xl" />
          ))}
        </div>
      ) : isError ? (
        <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-sm">
          <p className="flex items-center gap-2 font-medium text-destructive">
            <AlertCircleIcon className="size-4" /> {errorMessage(error)}
          </p>
          <Button variant="outline" className="mt-3" onClick={() => void refetch()}>
            Try again
          </Button>
        </div>
      ) : sorted.length === 0 ? (
        <div className="rounded-xl border border-dashed p-8 text-center">
          <p className="font-medium">{project ? 'No sessions in this folder' : 'No sessions yet'}</p>
          <p className="mt-1 text-sm text-muted-foreground">
            {project
              ? 'Choose All, or start something new here.'
              : 'Start a job and follow it from this phone.'}
          </p>
          <Button asChild className="mt-4">
            <Link to="/new">
              <PlusIcon /> New session
            </Link>
          </Button>
        </div>
      ) : (
        <div className="space-y-5">
          {waitingRows.length > 0 ? (
            <section aria-label="Needs you" className="space-y-2">
              <h2 className="px-1 text-xs font-semibold tracking-wide text-ink uppercase">Needs you</h2>
              {waitingRows.map((session) => (
                <SessionRow key={session.id} session={session} />
              ))}
            </section>
          ) : null}
          {recentRows.length > 0 ? (
            <section aria-label="Recent sessions" className="space-y-2">
              <h2 className="px-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                Recent
              </h2>
              {recentRows.map((session) => (
                <SessionRow key={session.id} session={session} />
              ))}
            </section>
          ) : null}
        </div>
      )}
    </div>
  );
}

function Chip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex min-h-9 shrink-0 items-center rounded-full border px-3 text-xs font-medium transition-colors ${
        active ? 'border-ink bg-ink text-ink-foreground' : 'bg-card text-muted-foreground hover:bg-muted'
      }`}
    >
      {children}
    </button>
  );
}
