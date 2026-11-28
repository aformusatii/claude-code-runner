import type { HarnessCatalog, HarnessCatalogEntry } from '../engine/service.ts';
import type { Config } from '../env.ts';

/**
 * The MCP initialize text. It is the only copy: the handler and the settings
 * preview both call this function, and its brief is to stay short enough for a
 * voice client's 500-character limit.
 */
export function instructions(config: Config, catalog: HarnessCatalog): string {
  const harnesses =
    catalog.length > 0
      ? `Harnesses (default ${config.defaultHarness}). ${catalog.map(describeHarness).join(' ')}`
      : 'No harness is configured.';
  const followUp = config.webhookUrl
    ? 'You will be told when the agent finishes or asks something.'
    : "Nobody is notified when a session ends: don't poll after starting one; use get_session when the user asks.";
  return [
    'Starts coding-agent sessions in project folders.',
    'Tools return at once with a handle (s_… sessions, p_… prompts); pass it to later tools.',
    followUp,
    harnesses,
    'Use exact model ids or omit model for the default.',
  ].join(' ');
}

function describeHarness(entry: HarnessCatalogEntry): string {
  if (!entry.available) {
    return `${entry.id}: unavailable (${entry.reason ?? 'not set up'}).`;
  }
  const models = entry.offeredModels
    .map((id) => (id === entry.defaultModel ? `${id} (default)` : id))
    .join(', ');
  return `${entry.id}: ${models || 'default only'}.`;
}
