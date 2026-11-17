import { describe, expect, it } from 'vitest';
import { createSseParser, type SseMessage } from './sse-parser.ts';

function parseAll(chunks: string[]): SseMessage[] {
  const messages: SseMessage[] = [];
  const parser = createSseParser((message) => messages.push(message));
  for (const chunk of chunks) parser.push(chunk);
  parser.end();
  return messages;
}

describe('SSE parser', () => {
  it('parses event, data, id and retry', () => {
    expect(parseAll(['event: hello\nid: 3\nretry: 1000\ndata: {"a":1}\n\n'])).toEqual([
      { event: 'hello', data: '{"a":1}', id: '3', retry: 1000 },
    ]);
  });

  it('handles CRLF, split chunks and multi-line data', () => {
    expect(parseAll(['event: prompt\r\ndata: one\r\nda', 'ta: two\r\n\r\n'])).toEqual([
      { event: 'prompt', data: 'one\ntwo' },
    ]);
  });

  it('skips comments and uses the default event name', () => {
    expect(parseAll([': ping\n\n', 'data: hi\n\n'])).toEqual([{ event: 'message', data: 'hi' }]);
  });

  it('keeps an empty data field', () => {
    expect(parseAll(['event: ping\ndata:\n\n'])).toEqual([{ event: 'ping', data: '' }]);
  });
});
