import { cn } from 'cn';
import { type StreamStatus, useStream } from '@/features/stream/stream.tsx';

const LABELS: Record<StreamStatus, { text: string; dot: string }> = {
  connecting: { text: 'Connecting', dot: 'bg-signal motion-safe:animate-pulse' },
  live: { text: 'Live', dot: 'bg-emerald-500' },
  reconnecting: { text: 'Reconnecting', dot: 'bg-signal motion-safe:animate-pulse' },
  offline: { text: 'Offline', dot: 'bg-destructive' },
};

export function ConnectionDot({ className }: { className?: string }) {
  const { status } = useStream();
  const label = LABELS[status];
  return (
    <span
      role="status"
      className={cn('inline-flex min-h-11 items-center gap-1.5 text-xs text-ink-foreground/80', className)}
      title={label.text}
      aria-label={`Connection: ${label.text}`}
    >
      <span aria-hidden="true" className={cn('size-2 rounded-full', label.dot)} />
      <span className="hidden sm:inline">{label.text}</span>
    </span>
  );
}
