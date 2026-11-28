import { describe, expect, it } from 'vitest';
import { base64ToBytes, bytesToBase64, canPersistToken } from './token-store.ts';

describe('token storage helpers', () => {
  it('round-trips bytes through base64', () => {
    const bytes = new Uint8Array([0, 1, 2, 127, 128, 255]);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
  });

  it('does not claim persistence without a secure browser context', () => {
    // Vitest runs in Node, where `window` is absent: the app must fall back
    // to a memory-only token instead of throwing.
    expect(canPersistToken()).toBe(false);
  });
});
