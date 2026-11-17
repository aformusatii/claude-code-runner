import { useEffect, useState } from 'react';

const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

function relative(iso: string, now: number): string {
  const diff = new Date(iso).getTime() - now;
  const seconds = Math.round(diff / 1000);
  if (Math.abs(seconds) < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return formatter.format(minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return formatter.format(hours, 'hour');
  return formatter.format(Math.round(hours / 24), 'day');
}

/** Keeps itself current, so "5 min ago" never becomes a lie. */
export function RelativeTime({ at, className }: { at: string; className?: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <time dateTime={at} className={className} title={new Date(at).toLocaleString()}>
      {relative(at, now)}
    </time>
  );
}
