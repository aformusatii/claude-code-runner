/**
 * The environment Claude Code gets: ours minus the runner's own secrets, so
 * the agent cannot read the API token with `env` and drive itself.
 */
export function childEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const { API_TOKEN: _apiToken, WEBHOOK_TOKEN: _webhookToken, ...rest } = env;
  return rest;
}
