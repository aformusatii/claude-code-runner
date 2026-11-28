import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from 'react';
import { apiRequest, errorMessage, setApiToken, setUnauthorizedHandler } from '@/lib/api-client.ts';
import { canPersistToken, clearToken, loadToken, saveToken } from '@/lib/token-store.ts';

type ConnectionState = {
  status: 'loading' | 'disconnected' | 'connected';
  message?: string;
  persisted: boolean;
  canPersist: boolean;
};

type ConnectionValue = ConnectionState & {
  connect: (token: string) => Promise<void>;
  disconnect: () => Promise<void>;
  reject: () => void;
};

const ConnectionContext = createContext<ConnectionValue | null>(null);

export function ConnectionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<ConnectionState>({
    status: 'loading',
    persisted: false,
    canPersist: canPersistToken(),
  });

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const result = await loadToken();
      if (cancelled) return;
      if (result.token) {
        setApiToken(result.token);
        setState({
          status: 'connected',
          persisted: result.persisted,
          canPersist: canPersistToken(),
        });
        return;
      }
      setState({
        status: 'disconnected',
        message: result.reason === 'decrypt-failed' ? 'Please enter your access token again.' : undefined,
        persisted: false,
        canPersist: canPersistToken(),
      });
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const reject = useCallback(() => {
    setApiToken(null);
    setState({
      status: 'disconnected',
      message: 'Your access token was rejected. Enter it again.',
      persisted: false,
      canPersist: canPersistToken(),
    });
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(reject);
    return () => setUnauthorizedHandler(null);
  }, [reject]);

  const connect = useCallback(async (token: string) => {
    // Validate before saving: a wrong token must never replace a working one.
    setApiToken(token);
    try {
      await apiRequest('/api/projects', {}, { token });
    } catch (error) {
      setApiToken(null);
      throw error;
    }
    const saved = await saveToken(token);
    setState({
      status: 'connected',
      persisted: saved.persisted,
      canPersist: canPersistToken(),
    });
  }, []);

  const disconnect = useCallback(async () => {
    setApiToken(null);
    await clearToken();
    setState({ status: 'disconnected', persisted: false, canPersist: canPersistToken() });
  }, []);

  return (
    <ConnectionContext.Provider value={{ ...state, connect, disconnect, reject }}>
      {children}
    </ConnectionContext.Provider>
  );
}

export function useConnection(): ConnectionValue {
  const value = useContext(ConnectionContext);
  if (!value) throw new Error('useConnection must be used inside ConnectionProvider');
  return value;
}

export { errorMessage };
