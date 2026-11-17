import { useEffect } from 'react';

/** The tab title is the cheapest notification: "Runner · 2 waiting". */
export function useWaitingTitle(count: number) {
  useEffect(() => {
    document.title = count > 0 ? `Runner · ${count} waiting` : 'Runner';
    return () => {
      document.title = 'Runner';
    };
  }, [count]);
}
