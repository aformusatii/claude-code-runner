export type SseMessage = {
  event: string;
  data: string;
  id?: string;
  retry?: number;
};

/**
 * A small, dependency-free SSE parser for `fetch()` response bodies.
 * Handles CRLF, multi-line `data:`, comments (`: ping`) and the default
 * event name. The browser's EventSource cannot send an Authorization header,
 * which is why this exists.
 */
export function createSseParser(onMessage: (message: SseMessage) => void) {
  let buffer = '';
  let event = '';
  let data: string[] = [];
  let id: string | undefined;
  let retry: number | undefined;

  const dispatch = () => {
    if (data.length === 0 && !event) {
      event = '';
      id = undefined;
      retry = undefined;
      return;
    }
    onMessage({
      event: event || 'message',
      data: data.join('\n'),
      ...(id ? { id } : {}),
      ...(retry ? { retry } : {}),
    });
    event = '';
    data = [];
    id = undefined;
    retry = undefined;
  };

  const line = (value: string) => {
    if (value === '') {
      dispatch();
      return;
    }
    if (value.startsWith(':')) return; // comment / heartbeat
    const colon = value.indexOf(':');
    const field = colon === -1 ? value : value.slice(0, colon);
    let content = colon === -1 ? '' : value.slice(colon + 1);
    if (content.startsWith(' ')) content = content.slice(1);
    if (field === 'event') event = content;
    else if (field === 'data') data.push(content);
    else if (field === 'id') id = content;
    else if (field === 'retry') {
      const parsed = Number(content);
      if (Number.isInteger(parsed) && parsed >= 0) retry = parsed;
    }
  };

  return {
    push(chunk: string): void {
      buffer += chunk.replaceAll('\r\n', '\n');
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline === -1) break;
        const value = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        line(value);
      }
    },
    end(): void {
      if (buffer.length > 0) {
        line(buffer);
        buffer = '';
      }
      dispatch();
    },
  };
}
