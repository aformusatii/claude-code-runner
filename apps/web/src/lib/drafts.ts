function key(id: string): string {
  return `runner.draft.${id}`;
}

/** Unsent text survives errors and navigation; storage can be blocked. */
export function readDraft(id: string): string {
  try {
    return localStorage.getItem(key(id)) ?? '';
  } catch {
    return '';
  }
}

export function writeDraft(id: string, text: string): void {
  try {
    if (text) localStorage.setItem(key(id), text);
    else localStorage.removeItem(key(id));
  } catch {
    // Private mode or a full quota: the composer still works in memory.
  }
}

export function clearDraft(id: string): void {
  try {
    localStorage.removeItem(key(id));
  } catch {
    // Nothing to clear.
  }
}
