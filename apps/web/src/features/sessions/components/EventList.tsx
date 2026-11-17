import type { SessionEvent, TurnResult } from '@app/shared';
import {
  CheckCircle2Icon,
  ChevronRightIcon,
  CircleAlertIcon,
  FileTextIcon,
  GlobeIcon,
  MessageCircleQuestionIcon,
  PencilIcon,
  SearchIcon,
  TerminalIcon,
  WrenchIcon,
  XCircleIcon,
} from 'lucide-react';
import { memo, useState } from 'react';
import { Markdown } from '@/components/Markdown.tsx';

type Group = { kind: 'event'; event: SessionEvent } | { kind: 'tools'; events: SessionEvent[] };

function groupEvents(events: SessionEvent[]): Group[] {
  const groups: Group[] = [];
  for (const event of events) {
    const last = groups.at(-1);
    if (event.type === 'tool' && last?.kind === 'tools') last.events.push(event);
    else if (event.type === 'tool') groups.push({ kind: 'tools', events: [event] });
    else groups.push({ kind: 'event', event });
  }
  return groups;
}

function EventListInner({
  events,
  lastResult,
  working,
  lastText,
}: {
  events: SessionEvent[];
  lastResult: TurnResult | null;
  working: boolean;
  lastText: string | null;
}) {
  const groups = groupEvents(events);
  const lastAssistant = [...events].reverse().find((event) => event.type === 'assistant')?.text;

  return (
    <div className="space-y-3">
      {groups.map((group) => {
        if (group.kind === 'tools')
          return <ToolGroup key={`t-${group.events[0]!.seq}`} events={group.events} />;
        const event = group.event;
        if (event.type === 'assistant') {
          return (
            <div key={event.seq} className="group flex items-start gap-2">
              <div className="min-w-0 flex-1 rounded-2xl rounded-tl-md border bg-card px-3.5 py-2.5 shadow-sm">
                <Markdown>{event.text}</Markdown>
              </div>
              <Timestamp at={event.at} />
            </div>
          );
        }
        if (event.type === 'message') {
          return (
            <div key={event.seq} className="group flex items-end justify-end gap-2">
              <Timestamp at={event.at} />
              <div className="max-w-[85%] rounded-2xl rounded-br-md bg-primary px-3.5 py-2.5 text-sm whitespace-pre-wrap text-primary-foreground shadow-sm">
                {event.text}
              </div>
            </div>
          );
        }
        if (event.type === 'prompt') {
          return (
            <div key={event.seq} className="group flex items-center gap-2 text-xs text-muted-foreground">
              <MessageCircleQuestionIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="min-w-0 flex-1">Claude asked: {event.text}</span>
              <Timestamp at={event.at} />
            </div>
          );
        }
        if (event.type === 'answer') {
          const declined = /declin|denied|no answer|stopped|interrupted/i.test(event.text);
          return (
            <div key={event.seq} className="group flex items-center gap-2 text-xs text-muted-foreground">
              {declined ? (
                <XCircleIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive/70" />
              ) : (
                <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0 text-emerald-600" />
              )}
              <span className="min-w-0 flex-1">{event.text}</span>
              <Timestamp at={event.at} />
            </div>
          );
        }
        if (event.type === 'error') {
          return <ErrorCard key={event.seq} title="Something went wrong" text={event.text} at={event.at} />;
        }
        if (event.type === 'result') {
          if (event.ok && (event.text === lastAssistant || event.text.trim() === '')) return null;
          if (event.ok) {
            return (
              <div key={event.seq} className="group flex items-center gap-2 text-xs text-muted-foreground">
                <CheckCircle2Icon aria-hidden="true" className="size-3.5 text-emerald-600" />
                <span className="min-w-0 flex-1">Finished: {event.text}</span>
                <Timestamp at={event.at} />
              </div>
            );
          }
          return <ErrorCard key={event.seq} title="This turn failed" text={event.text} at={event.at} />;
        }
        return null;
      })}

      {working ? (
        <div className="flex items-center gap-2 rounded-2xl rounded-tl-md border bg-card/60 px-3.5 py-2.5 text-sm text-muted-foreground">
          <span className="flex gap-1" aria-hidden="true">
            <span className="size-1.5 animate-bounce rounded-full bg-muted-foreground [animation-delay:-0.2s]" />
            <span className="size-1.5 animate-bounce rounded-full bg-muted-foreground [animation-delay:-0.1s]" />
            <span className="size-1.5 animate-bounce rounded-full bg-muted-foreground" />
          </span>
          <span className="min-w-0 truncate">{lastText || 'Claude is working…'}</span>
        </div>
      ) : null}

      {!working && lastResult?.ok && events.length === 0 ? (
        <div className="rounded-2xl rounded-tl-md border bg-card px-3.5 py-2.5">
          <Markdown>{lastResult.text}</Markdown>
        </div>
      ) : null}
    </div>
  );
}

function ToolGroup({ events }: { events: SessionEvent[] }) {
  const [open, setOpen] = useState(false);
  const first = events[0]!;
  const label = events.length > 1 ? `Used ${events.length} tools` : toolLabel(first.tool);
  const Icon = toolIcon(first.tool);
  return (
    <div className="group">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex min-h-10 w-full items-center gap-2 rounded-lg border bg-card px-3 py-1.5 text-left text-xs text-muted-foreground hover:bg-muted/50"
      >
        <Icon aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground/80">{label}</span>
        <ChevronRightIcon
          aria-hidden="true"
          className={`size-3.5 shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}
        />
        <Timestamp at={first.at} />
      </button>
      {open ? (
        <div className="mt-1 space-y-1.5 rounded-lg border bg-muted/30 p-2">
          {events.map((event) => (
            <pre
              key={event.seq}
              className="overflow-x-auto rounded bg-background p-2 font-mono text-[0.7rem] leading-relaxed break-words whitespace-pre-wrap"
            >
              {event.text}
            </pre>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function ErrorCard({ title, text, at }: { title: string; text: string; at: string }) {
  return (
    <div className="group rounded-xl border border-destructive/40 bg-destructive/5 p-3">
      <p className="flex items-center gap-2 text-sm font-medium text-destructive">
        <CircleAlertIcon aria-hidden="true" className="size-4" /> {title}
      </p>
      <p className="mt-1 text-xs break-words text-muted-foreground">{text}</p>
      <Timestamp at={at} className="mt-1 block" />
    </div>
  );
}

function Timestamp({ at, className = '' }: { at: string; className?: string }) {
  return (
    <time
      dateTime={at}
      title={new Date(at).toLocaleString()}
      className={`shrink-0 text-[0.65rem] text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 ${className}`}
    >
      {new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
    </time>
  );
}

function toolLabel(tool: string | undefined): string {
  switch (tool) {
    case 'Bash':
      return 'Ran a command';
    case 'Read':
      return 'Read a file';
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return 'Edited a file';
    case 'WebFetch':
      return 'Fetched a page';
    case 'WebSearch':
      return 'Searched the web';
    case 'AskUserQuestion':
      return 'Asked a question';
    default:
      return tool ? `Used ${tool}` : 'Used a tool';
  }
}

function toolIcon(tool: string | undefined) {
  switch (tool) {
    case 'Bash':
      return TerminalIcon;
    case 'Read':
      return FileTextIcon;
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return PencilIcon;
    case 'WebFetch':
      return GlobeIcon;
    case 'WebSearch':
      return SearchIcon;
    case 'AskUserQuestion':
      return MessageCircleQuestionIcon;
    default:
      return WrenchIcon;
  }
}

export const EventList = memo(EventListInner);
