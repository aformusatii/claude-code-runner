import { XIcon } from 'lucide-react';
import { type ReactNode, useEffect } from 'react';
import { Button } from './ui/button.tsx';

/**
 * A small accessible dialog for details and menus. shadcn's Dialog is not in
 * this app (only AlertDialog, for confirmations); keeping one focused
 * component avoids pulling a whole primitive for two screens.
 */
export function Modal({
  open,
  onOpenChange,
  title,
  children,
  wide = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  children: ReactNode;
  wide?: boolean;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onOpenChange(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onOpenChange]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center">
      <button
        type="button"
        aria-label="Close dialog"
        className="absolute inset-0 bg-black/40 backdrop-blur-[1px]"
        onClick={() => onOpenChange(false)}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`relative max-h-[90dvh] w-full overflow-y-auto rounded-t-2xl bg-popover p-5 text-popover-foreground shadow-xl ring-1 ring-foreground/10 sm:rounded-2xl ${
          wide ? 'sm:max-w-xl' : 'sm:max-w-md'
        }`}
        style={{ paddingBottom: 'calc(1.25rem + env(safe-area-inset-bottom))' }}
      >
        <div className="mb-4 flex items-start justify-between gap-3">
          <h2 className="font-heading text-lg font-semibold">{title}</h2>
          <Button variant="ghost" size="icon" aria-label="Close" onClick={() => onOpenChange(false)}>
            <XIcon />
          </Button>
        </div>
        {children}
      </div>
    </div>
  );
}
