import type { PermissionMode } from '@app/shared';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.tsx';
import { Skeleton } from '@/components/ui/skeleton.tsx';
import { useSetSessionDefaults } from '@/features/defaults/api/mutations.ts';
import { useSessionDefaults } from '@/features/defaults/api/queries.ts';
import { useHarnesses, useHarnessModels } from '@/features/harnesses/api/queries.ts';
import { harnessLabel } from '@/features/harnesses/options.ts';
import { useProjects } from '@/features/sessions/api/queries.ts';
import { errorMessage } from '@/lib/api-client.ts';

const HARNESS_DEFAULT_MODEL = '__harness_default__';
const NO_DEFAULT_PROJECT = '__no_default_project__';

const MODE_LABELS: Record<PermissionMode, string> = {
  default: 'Ask before acting',
  acceptEdits: 'Auto-approve edits',
  plan: 'Read-only plan',
  auto: 'Auto',
  dontAsk: "Don't ask (denies unapproved tools)",
  bypassPermissions: 'Bypass all checks',
};

/**
 * Runner-wide defaults for new sessions: harness, its model and the permission
 * mode. The model is the selected harness's own default model, so the per-harness
 * Settings selector and this one always agree.
 */
export function SessionDefaultsSection() {
  const defaults = useSessionDefaults();
  const harnesses = useHarnesses();
  const projects = useProjects();
  const setDefaults = useSetSessionDefaults();

  const [harnessId, setHarnessId] = useState('');
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('default');
  const [model, setModel] = useState('');
  const [project, setProject] = useState('');

  useEffect(() => {
    if (!defaults.data) return;
    setHarnessId(defaults.data.harness);
    setPermissionMode(defaults.data.permissionMode);
    setModel(defaults.data.model ?? '');
    setProject(defaults.data.project ?? '');
  }, [defaults.data]);

  const models = useHarnessModels(harnessId);
  const selected = (harnesses.data ?? []).find((harness) => harness.id === harnessId);
  const modes = selected?.capabilities.permissionModes ?? [];
  const modelOptions = models.data ?? [];
  // A stored full Claude id need not be in the aliases list; still show it.
  const extraModel = model && !modelOptions.some((item) => item.id === model) ? model : null;
  const projectNames = (projects.data ?? []).map((item) => item.name);
  // A nested default path is valid but not in the top-level list; show it too.
  const extraProject = project && !projectNames.includes(project) ? project : null;

  const pickHarness = (id: string) => {
    setHarnessId(id);
    // A model belongs to one harness; keep the new harness's default instead of
    // sending a model id it may not accept.
    setModel('');
    const nextModes = harnesses.data?.find((harness) => harness.id === id)?.capabilities.permissionModes;
    if (nextModes && nextModes.length > 0 && !nextModes.includes(permissionMode)) {
      setPermissionMode(nextModes[0]!);
    }
  };

  const save = () =>
    setDefaults.mutate(
      { harness: harnessId, permissionMode, model: model.trim() ? model : null, project: project || null },
      {
        onSuccess: () => toast.success('Default session settings saved'),
        onError: (error) => toast.error(errorMessage(error)),
      },
    );

  return (
    <section className="space-y-3" aria-label="Default session settings">
      <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        Default session settings
      </h2>
      {defaults.isPending ? (
        <Skeleton className="h-24 w-full rounded-xl" />
      ) : defaults.isError ? (
        <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          {errorMessage(defaults.error)}
        </p>
      ) : (
        <div className="space-y-3 rounded-xl border bg-card p-4">
          <p className="text-xs text-muted-foreground">
            Used by new sessions and by MCP <code>start_session</code> when no settings are given.
          </p>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1.5">
              <span className="text-xs text-muted-foreground">Harness</span>
              <Select value={harnessId} onValueChange={pickHarness}>
                <SelectTrigger size="sm" className="w-full" aria-label="Default harness">
                  <SelectValue placeholder="Choose a harness" />
                </SelectTrigger>
                <SelectContent>
                  {(harnesses.data ?? []).map((harness) => (
                    <SelectItem key={harness.id} value={harness.id} disabled={!harness.available}>
                      {harnessLabel(harness.id)}
                      {harness.available ? '' : ' (unavailable)'}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <span className="text-xs text-muted-foreground">Project folder</span>
              <Select
                value={project || NO_DEFAULT_PROJECT}
                onValueChange={(value) => setProject(value === NO_DEFAULT_PROJECT ? '' : value)}
              >
                <SelectTrigger size="sm" className="w-full" aria-label="Default project folder">
                  <SelectValue placeholder="Workspace root" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_DEFAULT_PROJECT}>Workspace root (not set)</SelectItem>
                  {projectNames.map((name) => (
                    <SelectItem key={name} value={name}>
                      {name}
                    </SelectItem>
                  ))}
                  {extraProject ? <SelectItem value={extraProject}>{extraProject}</SelectItem> : null}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <span className="text-xs text-muted-foreground">Model</span>
              <Select
                value={model || HARNESS_DEFAULT_MODEL}
                onValueChange={(value) => setModel(value === HARNESS_DEFAULT_MODEL ? '' : value)}
              >
                <SelectTrigger size="sm" className="w-full" aria-label="Default model">
                  <SelectValue placeholder="Harness default" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={HARNESS_DEFAULT_MODEL}>Harness default</SelectItem>
                  {modelOptions.map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                      {item.name}
                    </SelectItem>
                  ))}
                  {extraModel ? <SelectItem value={extraModel}>{extraModel}</SelectItem> : null}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <span className="text-xs text-muted-foreground">Permission mode</span>
              <Select
                value={permissionMode}
                onValueChange={(value) => setPermissionMode(value as PermissionMode)}
              >
                <SelectTrigger size="sm" className="w-full" aria-label="Default permission mode">
                  <SelectValue placeholder="Choose a mode" />
                </SelectTrigger>
                <SelectContent>
                  {modes.map((mode) => (
                    <SelectItem key={mode} value={mode}>
                      {MODE_LABELS[mode]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" onClick={save} disabled={!harnessId || setDefaults.isPending}>
              Save defaults
            </Button>
            <p className="text-xs text-muted-foreground">
              Applies to every session, including MCP; MCP_PERMISSION_MODES only limits an explicit request.
            </p>
          </div>
        </div>
      )}
    </section>
  );
}
