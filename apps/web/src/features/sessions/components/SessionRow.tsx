import type { SessionView } from '@app/shared';
import { Link } from '@tanstack/react-router';
import { ArrowRightIcon, FolderIcon } from 'lucide-react';
import { RelativeTime } from '@/components/RelativeTime.tsx';
import { SourceMark } from '@/components/SourceMark.tsx';
import { StatusPill } from '@/components/StatusPill.tsx';
import { HarnessBadge } from '@/features/harnesses/components/HarnessBadge.tsx';
import { harnessLabel } from '@/features/harnesses/options.ts';
import { isUnread, markSeen } from '@/lib/unread.ts';

export function SessionRow({ session }: { session: SessionView }) {
  const unread = isUnread(session);
  const preview =
    session.status === 'running' ? session.lastText : (session.lastResult?.text ?? session.lastText ?? '');
  const waiting = session.status === 'waiting';

  return (
    <Link
      to="/s/$sessionId"
      params={{ sessionId: session.id }}
      onClick={() => markSeen(session.id)}
      className={`group relative flex min-h-20 flex-col gap-1.5 rounded-xl border p-3.5 transition-colors hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 ${
        waiting ? 'border-signal/60 bg-signal/10' : 'bg-card'
      }`}
    >
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <FolderIcon aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="truncate">{session.project === '.' ? 'Whole workspace' : session.project}</span>
        <HarnessBadge label={harnessLabel(session.harness)} />
        <SourceMark source={session.source} />
        <span className="ml-auto flex items-center gap-2">
          {unread ? (
            <>
              <span aria-hidden="true" className="size-2 rounded-full bg-primary" />
              <span className="sr-only">New activity</span>
            </>
          ) : null}
          <RelativeTime at={session.updatedAt} />
        </span>
      </div>
      <div className="flex items-start gap-3">
        <h3 className={`line-clamp-2 flex-1 text-sm font-medium ${waiting ? 'text-foreground' : ''}`}>
          {session.title || 'Untitled session'}
        </h3>
        <StatusPill status={session.status} />
      </div>
      {preview ? <p className="line-clamp-1 text-xs text-muted-foreground">{preview}</p> : null}
      <ArrowRightIcon
        aria-hidden="true"
        className="absolute right-3 bottom-3 size-4 text-muted-foreground/0 transition-colors group-hover:text-muted-foreground"
      />
    </Link>
  );
}
