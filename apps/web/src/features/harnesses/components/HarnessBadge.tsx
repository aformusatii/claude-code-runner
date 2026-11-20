import { cn } from 'cn';
import { Badge } from '@/components/ui/badge.tsx';

/** A small pill naming the harness a session runs on. */
export function HarnessBadge({ label, className }: { label: string; className?: string }) {
  return (
    <Badge
      className={cn('border-muted bg-muted text-muted-foreground', className)}
      data-testid="harness-badge"
    >
      {label}
    </Badge>
  );
}
