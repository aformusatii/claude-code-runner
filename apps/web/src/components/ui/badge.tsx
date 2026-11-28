import { cn } from 'cn';
import * as React from 'react';

function Badge({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="badge"
      className={cn(
        'inline-flex h-6 items-center gap-1 rounded-full border border-transparent px-2.5 text-xs font-medium whitespace-nowrap',
        className,
      )}
      {...props}
    />
  );
}

export { Badge };
