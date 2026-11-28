import type { HarnessView } from '@app/shared';
import { Link } from '@tanstack/react-router';
import { AlertTriangleIcon, SettingsIcon } from 'lucide-react';

/**
 * The harness picker on the new-session form. Unavailable harnesses are disabled
 * and show their reason plus a link to /settings.
 */
export function HarnessPicker({
  harnesses,
  selected,
  onSelect,
}: {
  harnesses: HarnessView[];
  selected: string;
  onSelect: (id: string) => void;
}) {
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">Harness</legend>
      <div className="space-y-2">
        {harnesses.map((harness) => {
          const active = selected === harness.id;
          const disabled = !harness.available;
          return (
            <label
              key={harness.id}
              className={`flex items-start gap-3 rounded-xl border p-3 transition-colors ${
                active ? 'border-primary bg-primary/5' : 'bg-card hover:bg-muted/50'
              } ${disabled ? 'cursor-not-allowed opacity-70' : 'cursor-pointer'}`}
            >
              <input
                type="radio"
                name="harness"
                value={harness.id}
                checked={active}
                disabled={disabled}
                onChange={() => onSelect(harness.id)}
                className="mt-1 size-4 accent-[var(--primary)]"
              />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">{harness.label}</span>
                {disabled && harness.reason ? (
                  <span className="mt-0.5 flex items-start gap-1.5 text-xs text-destructive">
                    <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
                    {harness.reason}
                  </span>
                ) : (
                  <span className="block text-xs text-muted-foreground">
                    {harness.capabilities.permissionModes.join(', ')}
                  </span>
                )}
                {disabled ? (
                  <Link
                    to="/settings"
                    className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-primary underline-offset-2 hover:underline"
                  >
                    <SettingsIcon className="size-3.5" /> Set up in settings
                  </Link>
                ) : null}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
