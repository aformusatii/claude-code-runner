import type { SessionView } from '@app/shared';
import { CheckIcon, CopyIcon } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Modal } from '@/components/Modal.tsx';
import { sourceText } from '@/components/SourceMark.tsx';
import { Button } from '@/components/ui/button.tsx';

export function DetailsDialog({
  session,
  open,
  onOpenChange,
}: {
  session: SessionView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(session.id);
      setCopied(true);
      toast.success('Session id copied');
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error('The clipboard is not available');
    }
  };

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Session details">
      <dl className="space-y-3 text-sm">
        <Row label="Session id">
          <span className="flex items-center gap-2">
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{session.id}</code>
            <Button variant="ghost" size="icon-sm" onClick={() => void copy()} aria-label="Copy session id">
              {copied ? <CheckIcon /> : <CopyIcon />}
            </Button>
          </span>
        </Row>
        <Row label="Started">{sourceText(session.source)}</Row>
        <Row label="Folder">{session.project === '.' ? 'Whole workspace' : session.project}</Row>
        <Row label="Model">{session.options.model ?? 'Server default'}</Row>
        <Row label="Permission mode">{session.options.permissionMode}</Row>
        <Row label="Created">{new Date(session.createdAt).toLocaleString()}</Row>
        <Row label="Cost">{`$${session.costUsd.toFixed(4)}`}</Row>
        {session.options.maxTurns ? <Row label="Max turns">{session.options.maxTurns}</Row> : null}
        {session.options.maxBudgetUsd ? <Row label="Budget">{`$${session.options.maxBudgetUsd}`}</Row> : null}
      </dl>
    </Modal>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-border/60 pb-2 last:border-0 last:pb-0">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="text-right break-words">{children}</dd>
    </div>
  );
}
