import type { SessionView } from '@app/shared';
import { CornerDownLeftIcon, Loader2Icon, SendIcon, ZapIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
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
import { Textarea } from '@/components/ui/textarea.tsx';
import { useSendMessage } from '@/features/sessions/api/mutations.ts';
import { errorMessage } from '@/lib/api-client.ts';
import { clearDraft, readDraft, writeDraft } from '@/lib/drafts.ts';

export function Composer({ session }: { session: SessionView }) {
  const [text, setText] = useState(() => readDraft(session.id));
  const [confirmInterrupt, setConfirmInterrupt] = useState(false);
  const send = useSendMessage(session.id);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    writeDraft(session.id, text);
  }, [session.id, text]);

  const working = session.status === 'running';
  const waiting = session.status === 'waiting';
  const failed = session.status === 'failed';

  const submit = (interrupt = false) => {
    const value = text.trim();
    if (!value || send.isPending) return;
    send.mutate(
      { text: value, ...(interrupt ? { interrupt: true } : {}) },
      {
        onSuccess: () => {
          setText('');
          clearDraft(session.id);
          inputRef.current?.focus();
        },
        onError: (error) => toast.error(errorMessage(error)),
      },
    );
  };

  const hint = working
    ? 'The agent is working. Your message will be sent when it finishes.'
    : waiting
      ? 'Answer the question above first. You can still send a message; it will be queued.'
      : failed
        ? 'The last turn failed. Send a message to retry, or start a new session.'
        : 'Send a follow-up to continue this conversation.';

  return (
    <div
      className="sticky bottom-0 z-30 -mx-3 border-t bg-background/95 px-3 pt-2.5 backdrop-blur sm:-mx-6 sm:px-6"
      style={{ paddingBottom: 'calc(0.625rem + env(safe-area-inset-bottom))' }}
    >
      {session.queuedMessages > 0 ? (
        <p className="mb-1.5 text-xs text-muted-foreground">
          {session.queuedMessages} message{session.queuedMessages === 1 ? '' : 's'} queued
        </p>
      ) : null}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit(false);
        }}
        className="flex items-end gap-2"
      >
        <Textarea
          ref={inputRef}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault();
              submit(false);
            }
          }}
          placeholder={waiting ? 'Answer above first, or type a follow-up…' : 'Message the agent…'}
          className="max-h-40 min-h-11 resize-none py-2.5"
          rows={1}
          aria-describedby="composer-hint"
        />
        <Button type="submit" size="icon" disabled={!text.trim() || send.isPending} aria-label="Send message">
          {send.isPending ? <Loader2Icon className="animate-spin" /> : <SendIcon />}
        </Button>
      </form>
      <div className="mt-1.5 flex items-center gap-2">
        <p id="composer-hint" className="min-w-0 flex-1 text-[0.7rem] text-muted-foreground">
          {hint}
        </p>
        {working && text.trim() ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setConfirmInterrupt(true)}
            disabled={send.isPending}
          >
            <ZapIcon /> Interrupt and send
          </Button>
        ) : null}
      </div>
      <p className="mt-0.5 hidden items-center gap-1 text-[0.65rem] text-muted-foreground sm:flex">
        <CornerDownLeftIcon className="size-3" /> Ctrl/⌘ + Enter sends
      </p>

      <AlertDialog open={confirmInterrupt} onOpenChange={setConfirmInterrupt}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Interrupt the agent?</AlertDialogTitle>
            <AlertDialogDescription>
              The current turn stops and its open questions are declined. Your new message runs next.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep working</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmInterrupt(false);
                submit(true);
              }}
            >
              Interrupt and send
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
