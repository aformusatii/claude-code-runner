import type { SessionView } from '@app/shared';

function key(id: string): string {
  return `runner.seen.${id}`;
}

/** Called when a chat is opened; the list shows a dot for newer activity. */
export function markSeen(id: string): void {
  try {
    localStorage.setItem(key(id), new Date().toISOString());
  } catch {
    // Storage is optional.
  }
}

export function isUnread(session: SessionView): boolean {
  if (session.prompts.length > 0) return false; // already loud
  try {
    const seen = localStorage.getItem(key(session.id));
    return !seen || session.updatedAt > seen;
  } catch {
    return false;
  }
}
