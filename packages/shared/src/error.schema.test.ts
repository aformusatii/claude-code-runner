import { describe, expect, it } from 'vitest';
import { API_ERROR_CODES, isApiErrorBody } from './error.schema.ts';

describe('API error body', () => {
  it('recognises the standard shape', () => {
    expect(isApiErrorBody({ error: { code: 'NOT_FOUND', message: 'No session' } })).toBe(true);
    expect(isApiErrorBody({ error: { code: 'NOT_FOUND' } })).toBe(false);
    expect(isApiErrorBody(null)).toBe(false);
  });

  it('contains the runner codes', () => {
    expect(API_ERROR_CODES).toContain('SESSION_NOT_FOUND');
    expect(API_ERROR_CODES).toContain('TOO_MANY_STREAMS');
  });
});
