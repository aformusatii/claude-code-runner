import { PERMISSION_MODES, type PermissionMode } from '@app/shared';

/**
 * The runner's own OpenCode agents, injected via OPENCODE_CONFIG_CONTENT so the
 * runner owns the permission semantics and never edits the user's opencode.json.
 *
 * OpenCode permission rules match LAST-wins: the catch-all goes FIRST, specific
 * rules after, so the most specific (last matching) rule wins.
 */

type Rule = { action: string; resource: string; effect: 'allow' | 'ask' | 'deny' };

const ALLOW_ALL: Rule = { action: '*', resource: '*', effect: 'allow' };
const DENY_ALL: Rule = { action: '*', resource: '*', effect: 'deny' };
const EDIT_ASK: Rule = { action: 'edit', resource: '*', effect: 'ask' };
const SHELL_ASK: Rule = { action: 'shell', resource: '*', effect: 'ask' };
const READ_ALLOW: Rule = { action: 'read', resource: '*', effect: 'allow' };
const QUESTION_ALLOW: Rule = { action: 'question', resource: '*', effect: 'allow' };
const ENV_ASK: Rule[] = [
  { action: 'read', resource: '*.env', effect: 'ask' },
  { action: 'read', resource: '*.env.*', effect: 'ask' },
];

/** One runner agent per permission mode. */
const AGENTS: Record<PermissionMode, { id: string; description: string; rules: Rule[] }> = {
  default: {
    id: 'runner-default',
    description: 'Runner Default',
    rules: [ALLOW_ALL, EDIT_ASK, SHELL_ASK],
  },
  acceptEdits: {
    id: 'runner-acceptEdits',
    description: 'Runner Accept Edits',
    rules: [ALLOW_ALL, SHELL_ASK],
  },
  plan: {
    id: 'runner-plan',
    description: 'Runner Plan',
    rules: [DENY_ALL, READ_ALLOW, QUESTION_ALLOW],
  },
  // "auto" delegates to OpenCode's own judgement: the stock build agent's shape
  // (everything allowed, env files ask).
  auto: { id: 'runner-auto', description: 'Runner Auto', rules: [ALLOW_ALL, ...ENV_ASK] },
  dontAsk: {
    id: 'runner-dontAsk',
    description: 'Runner Don’t Ask',
    rules: [DENY_ALL, READ_ALLOW],
  },
  bypassPermissions: {
    id: 'runner-bypass',
    description: 'Runner Bypass',
    rules: [ALLOW_ALL],
  },
};

export function agentIdFor(mode: PermissionMode): string {
  return AGENTS[mode].id;
}

/** The JSON config document injected as OPENCODE_CONFIG_CONTENT. */
export function runnerAgentsConfig(): string {
  const agents = Object.fromEntries(
    PERMISSION_MODES.map((mode) => {
      const agent = AGENTS[mode];
      return [agent.id, { description: agent.description, mode: 'primary', permissions: agent.rules }];
    }),
  );
  return JSON.stringify({ agents });
}
