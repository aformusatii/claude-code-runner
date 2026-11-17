import { useQueryClient } from '@tanstack/react-query';
import { useStream } from '@/features/stream/stream.tsx';

/** Manual fallback: refetch everything and restart the stream. */
export function useRefresh() {
  const queryClient = useQueryClient();
  const { restart } = useStream();
  return () => {
    void queryClient.invalidateQueries();
    restart();
  };
}
