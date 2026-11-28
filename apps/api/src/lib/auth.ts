import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Compares hashes so the check takes the same time whatever the token length.
 * Returns false for a missing or malformed header.
 */
export function isAuthorized(header: string | undefined, token: string): boolean {
  const given = header?.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!given) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(token).digest();
  return timingSafeEqual(a, b);
}
