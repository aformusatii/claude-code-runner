/**
 * The API token lives in memory only. To remember it, the browser generates a
 * non-extractable AES-GCM key, keeps the key object in IndexedDB and keeps
 * only the ciphertext and IV in localStorage. Storage files, backups and
 * extensions that read localStorage never see the token.
 *
 * This cannot protect against someone using the unlocked device, or script
 * running in the page. The CSP and the no-raw-HTML rule are the other half.
 */

const DB_NAME = 'claude-code-runner';
const DB_VERSION = 1;
const KEY_STORE = 'keys';
const KEY_ID = 'api-token';
const CIPHERTEXT_KEY = 'runner.token.ciphertext';
const IV_KEY = 'runner.token.iv';

export type LoadResult = {
  token: string | null;
  persisted: boolean;
  reason?: 'unsupported' | 'missing' | 'decrypt-failed' | 'storage-unavailable';
};

export function canPersistToken(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    typeof globalThis.crypto?.subtle !== 'undefined' &&
    'indexedDB' in window
  );
}

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(KEY_STORE)) request.result.createObjectStore(KEY_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
  });
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

async function getKey(): Promise<CryptoKey | undefined> {
  const db = await openDb();
  try {
    const tx = db.transaction(KEY_STORE, 'readonly');
    return (await idbRequest(tx.objectStore(KEY_STORE).get(KEY_ID))) as CryptoKey | undefined;
  } finally {
    db.close();
  }
}

async function putKey(key: CryptoKey): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction(KEY_STORE, 'readwrite');
    await idbRequest(tx.objectStore(KEY_STORE).put(key, KEY_ID));
  } finally {
    db.close();
  }
}

async function deleteKey(): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction(KEY_STORE, 'readwrite');
    await idbRequest(tx.objectStore(KEY_STORE).delete(KEY_ID));
  } finally {
    db.close();
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** Reads the stored token, decrypting it with the key from IndexedDB. */
export async function loadToken(): Promise<LoadResult> {
  if (!canPersistToken()) return { token: null, persisted: false, reason: 'unsupported' };
  const ls = storage();
  if (!ls) return { token: null, persisted: false, reason: 'storage-unavailable' };
  const ciphertext = ls.getItem(CIPHERTEXT_KEY);
  const iv = ls.getItem(IV_KEY);
  if (!ciphertext || !iv) return { token: null, persisted: false, reason: 'missing' };

  try {
    const key = await getKey();
    if (!key) throw new Error('key missing');
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64ToBytes(iv) },
      key,
      base64ToBytes(ciphertext),
    );
    return { token: new TextDecoder().decode(plain), persisted: true };
  } catch {
    // The key or the ciphertext is gone or corrupt, or site data was partly
    // cleared. Drop both so the user gets a clean Connect screen.
    await clearToken();
    return { token: null, persisted: false, reason: 'decrypt-failed' };
  }
}

/** Generates a fresh key and stores only ciphertext + IV. */
export async function saveToken(token: string): Promise<{ persisted: boolean }> {
  if (!canPersistToken()) return { persisted: false };
  const ls = storage();
  if (!ls) return { persisted: false };
  try {
    const key = (await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ])) as CryptoKey;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      new TextEncoder().encode(token),
    );
    await putKey(key);
    ls.setItem(CIPHERTEXT_KEY, bytesToBase64(new Uint8Array(ciphertext)));
    ls.setItem(IV_KEY, bytesToBase64(iv));
    return { persisted: true };
  } catch {
    return { persisted: false };
  }
}

export async function clearToken(): Promise<void> {
  const ls = storage();
  try {
    ls?.removeItem(CIPHERTEXT_KEY);
    ls?.removeItem(IV_KEY);
  } catch {
    // Storage can be blocked in private mode; memory is still cleared.
  }
  try {
    await deleteKey();
  } catch {
    // IndexedDB may be unavailable; there is nothing else to clear.
  }
}
