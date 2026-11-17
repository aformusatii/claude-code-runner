import type { SessionSource } from '@app/shared';
import { MicIcon } from 'lucide-react';

/** The only source worth a mark is MCP: it means someone spoke to the runner. */
export function SourceMark({ source }: { source: SessionSource }) {
  if (source.kind !== 'mcp') return null;
  const client = source.client ? ` (${source.client})` : '';
  return (
    <span
      className="inline-flex items-center gap-1 text-xs text-muted-foreground"
      title={`Started by voice assistant${client}`}
    >
      <MicIcon aria-hidden="true" className="size-3.5" />
      <span className="sr-only">Started by voice assistant{client}</span>
    </span>
  );
}

export function sourceText(source: SessionSource): string {
  if (source.kind === 'web') return 'Started here';
  if (source.kind === 'mcp') return `Started by voice assistant${source.client ? ` (${source.client})` : ''}`;
  return 'Started by API';
}
