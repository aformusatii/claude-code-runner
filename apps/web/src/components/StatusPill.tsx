import type { SessionStatus } from '@app/shared';
import { cn } from 'cn';

const STYLES: Record<SessionStatus, { label: string; className: string; dot: string }> = {
  running: {
    label: 'Working',
    className: 'bg-primary/10 text-primary',
    dot: 'bg-primary motion-safe:animate-pulse',
  },
  waiting: {
    label: 'Waiting for you',
    className: 'border-signal/60 bg-signal/20 text-ink',
    dot: 'bg-signal',
  },
  idle: { label: 'Done', className: 'bg-muted text-muted-foreground', dot: 'bg-muted-foreground/50' },
  stopped: { label: 'Stopped', className: 'bg-muted text-muted-foreground', dot: 'bg-muted-foreground/50' },
  failed: { label: 'Failed', className: 'bg-destructive/10 text-destructive', dot: 'bg-destructive' },
};

export function statusLabel(status: SessionStatus): string {
  return STYLES[status].label;
}

export function StatusPill({ status, className }: { status: SessionStatus; className?: string }) {
  const style = STYLES[status];
  return (
    <span
      className={cn(
        'inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium whitespace-nowrap',
        style.className,
        className,
      )}
    >
      <span aria-hidden="true" className={cn('size-1.5 rounded-full', style.dot)} />
      {style.label}
    </span>
  );
}
