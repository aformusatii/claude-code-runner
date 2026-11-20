import { createFileRoute, Link } from '@tanstack/react-router';
import {
  AlertCircleIcon,
  ArrowDownIcon,
  ArrowLeftIcon,
  InfoIcon,
  MoreVerticalIcon,
  SquareIcon,
  Trash2Icon,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { StatusPill } from '@/components/StatusPill.tsx';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Skeleton } from '@/components/ui/skeleton.tsx';
import { HarnessBadge } from '@/features/harnesses/components/HarnessBadge.tsx';
import { harnessLabel } from '@/features/harnesses/options.ts';
import { useDeleteSession, useStopSession } from '@/features/sessions/api/mutations.ts';
import { useEvents, useSession } from '@/features/sessions/api/queries.ts';
import { Composer } from '@/features/sessions/components/Composer.tsx';
import { DetailsDialog } from '@/features/sessions/components/DetailsDialog.tsx';
import { EventList } from '@/features/sessions/components/EventList.tsx';
import { PromptCard } from '@/features/sessions/components/PromptCard.tsx';
import { useStream } from '@/features/stream/stream.tsx';
import { errorMessage, isApiError } from '@/lib/api-client.ts';
import { markSeen } from '@/lib/unread.ts';

export const Route = createFileRoute('/s/$sessionId')({
  component: SessionPage,
});

function SessionPage() {
  const { sessionId } = Route.useParams();
  const navigate = Route.useNavigate();
  const sessionQuery = useSession(sessionId);
  const eventsQuery = useEvents(sessionId);
  const stop = useStopSession(sessionId);
  const remove = useDeleteSession(sessionId);
  const { generation, lastPromptClosed } = useStream();

  const closeMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.currentTarget.closest('details')?.removeAttribute('open');
  };
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [promptNote, setPromptNote] = useState<string | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [newActivity, setNewActivity] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const locallyAnswered = useRef(new Set<string>());
  const previousCount = useRef(0);

  const session = sessionQuery.data;
  const events = eventsQuery.data?.events ?? [];
  const gone = sessionQuery.isError && isApiError(sessionQuery.error) && sessionQuery.error.status === 404;
  const sessionTitle = session?.title || 'Session';
  const lastText = session?.lastText ?? '';
  const refetchEvents = eventsQuery.refetch;
  const refetchSession = sessionQuery.refetch;

  useEffect(() => {
    markSeen(sessionId);
  }, [sessionId]);

  useEffect(() => {
    document.title = `${sessionTitle} · Runner`;
    return () => {
      document.title = 'Runner';
    };
  }, [sessionTitle]);

  // After a reconnect, the hello replaced the list state; reopen the history
  // with a normal fetch (the stream has no Last-Event-ID replay).
  useEffect(() => {
    if (generation === 0) return;
    void refetchSession();
    void refetchEvents();
  }, [generation, refetchEvents, refetchSession]);

  useEffect(() => {
    const onScroll = () => {
      const distance = document.documentElement.scrollHeight - window.scrollY - window.innerHeight;
      const bottom = distance < 140;
      atBottomRef.current = bottom;
      setAtBottom(bottom);
      if (bottom) setNewActivity(false);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    bottomRef.current?.scrollIntoView({ block: 'end', behavior });
    setNewActivity(false);
  }, []);

  useEffect(() => {
    // `lastText` changes while Claude types; it is not a new row, but the
    // indicator can grow. Referencing it keeps the dependency intentional.
    void lastText;
    const grew = events.length > previousCount.current;
    previousCount.current = events.length;
    if (!grew) return;
    if (atBottomRef.current) {
      requestAnimationFrame(() => scrollToBottom('auto'));
    } else {
      setNewActivity(true);
    }
  }, [events.length, lastText, scrollToBottom]);

  useEffect(() => {
    if (!lastPromptClosed || lastPromptClosed.sessionId !== sessionId) return;
    if (locallyAnswered.current.has(lastPromptClosed.promptId)) {
      locallyAnswered.current.delete(lastPromptClosed.promptId);
      return;
    }
    const note =
      lastPromptClosed.outcome === 'timeout'
        ? 'This question expired.'
        : lastPromptClosed.outcome === 'stopped' || lastPromptClosed.outcome === 'interrupted'
          ? 'This question was stopped.'
          : 'This question was answered elsewhere.';
    setPromptNote(note);
    const timer = setTimeout(() => setPromptNote(null), 5_000);
    return () => clearTimeout(timer);
  }, [lastPromptClosed, sessionId]);

  if (gone) {
    return (
      <div className="space-y-4 py-12 text-center">
        <h1 className="text-lg font-semibold">This session no longer exists</h1>
        <p className="text-sm text-muted-foreground">It was deleted, perhaps from another device.</p>
        <Button asChild variant="outline">
          <Link to="/">Back to sessions</Link>
        </Button>
      </div>
    );
  }

  if (sessionQuery.isError) {
    return (
      <div className="space-y-3 rounded-xl border border-destructive/30 bg-destructive/5 p-4">
        <p className="flex items-center gap-2 text-sm font-medium text-destructive">
          <AlertCircleIcon className="size-4" /> {errorMessage(sessionQuery.error)}
        </p>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => void sessionQuery.refetch()}>
            Try again
          </Button>
          <Button asChild variant="ghost">
            <Link to="/">Back</Link>
          </Button>
        </div>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-10 w-2/3" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }

  const working = session.status === 'running';
  const historyTrimmed = events.length > 0 && (events[0]?.seq ?? 0) > 1;
  const imported = events.length === 0 && Boolean(session.lastResult);
  const failedTurn = session.lastResult && !session.lastResult.ok;

  return (
    <div className="space-y-3">
      <div className="sticky top-14 z-30 -mx-3 border-b bg-background/95 px-3 py-2 backdrop-blur sm:-mx-6 sm:px-6">
        <div className="flex items-start gap-2">
          <Button asChild variant="ghost" size="icon" aria-label="Back to sessions">
            <Link to="/">
              <ArrowLeftIcon />
            </Link>
          </Button>
          <div className="min-w-0 flex-1">
            <h1 className="line-clamp-2 text-sm font-semibold">{session.title || 'Session'}</h1>
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className="truncate">
                {session.project === '.' ? 'Whole workspace' : session.project}
              </span>
              <HarnessBadge label={harnessLabel(session.harness)} />
            </p>
          </div>
          <StatusPill status={session.status} className="mt-1" />
          <details className="relative">
            <summary
              className="inline-flex size-11 cursor-pointer list-none items-center justify-center rounded-md hover:bg-muted [&::-webkit-details-marker]:hidden"
              aria-label="Session menu"
            >
              <MoreVerticalIcon />
            </summary>
            <div className="absolute right-0 z-50 mt-1 w-44 rounded-lg bg-popover p-1 text-popover-foreground shadow-lg ring-1 ring-foreground/10">
              <Button
                variant="ghost"
                className="w-full justify-start"
                onClick={(event) => {
                  closeMenu(event);
                  setDetailsOpen(true);
                }}
              >
                <InfoIcon /> Details
              </Button>
              <Button
                variant="ghost"
                className="w-full justify-start"
                onClick={(event) => {
                  closeMenu(event);
                  setConfirmStop(true);
                }}
                disabled={stop.isPending}
              >
                <SquareIcon /> Stop
              </Button>
              <Button
                variant="ghost"
                className="w-full justify-start text-destructive hover:text-destructive"
                onClick={(event) => {
                  closeMenu(event);
                  setConfirmDelete(true);
                }}
                disabled={remove.isPending}
              >
                <Trash2Icon /> Delete
              </Button>
            </div>
          </details>
        </div>
      </div>

      {historyTrimmed ? (
        <p className="rounded-lg bg-muted px-3 py-2 text-center text-xs text-muted-foreground">
          Older messages were trimmed.
        </p>
      ) : null}

      {imported ? (
        <p className="rounded-lg bg-muted px-3 py-2 text-center text-xs text-muted-foreground">
          Earlier messages aren't available. This is the last answer.
        </p>
      ) : null}

      {eventsQuery.isPending ? (
        <div className="space-y-2">
          <Skeleton className="h-16 w-3/4" />
          <Skeleton className="ml-auto h-12 w-2/3" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : (
        <EventList
          events={events}
          lastResult={session.lastResult}
          working={working}
          lastText={session.lastText}
        />
      )}

      <div ref={bottomRef} />

      {failedTurn ? (
        <div className="rounded-xl border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive">
          The last turn failed: {session.lastResult?.text}
        </div>
      ) : null}

      {promptNote ? (
        <p role="status" className="rounded-lg bg-muted px-3 py-2 text-center text-xs text-muted-foreground">
          {promptNote}
        </p>
      ) : null}

      {session.prompts.length > 0 ? (
        <div className="space-y-2">
          {session.prompts.map((prompt) => (
            <PromptCard
              key={prompt.id}
              prompt={prompt}
              sessionId={session.id}
              onLocallyAnswered={(promptId) => locallyAnswered.current.add(promptId)}
            />
          ))}
        </div>
      ) : null}

      {newActivity && !atBottom ? (
        <Button
          size="sm"
          variant="secondary"
          className="fixed bottom-32 left-1/2 z-40 -translate-x-1/2 rounded-full shadow-lg"
          onClick={() => scrollToBottom()}
        >
          New activity <ArrowDownIcon />
        </Button>
      ) : null}

      <Composer session={session} />

      <DetailsDialog session={session} open={detailsOpen} onOpenChange={setDetailsOpen} />

      <AlertDialog open={confirmStop} onOpenChange={setConfirmStop}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Stop this session?</AlertDialogTitle>
            <AlertDialogDescription>
              The current turn ends and any open questions are declined. You can continue it later with a
              message.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep working</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmStop(false);
                stop.mutate(undefined, {
                  onSuccess: () => toast.success('Stopped'),
                  onError: (error) => toast.error(errorMessage(error)),
                });
              }}
            >
              Stop
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this session?</AlertDialogTitle>
            <AlertDialogDescription>
              This can't be undone. The conversation will be forgotten.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setConfirmDelete(false);
                remove.mutate(undefined, {
                  onSuccess: () => {
                    toast.success('Session deleted');
                    void navigate({ to: '/', replace: true });
                  },
                  onError: (error) => toast.error(errorMessage(error)),
                });
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
