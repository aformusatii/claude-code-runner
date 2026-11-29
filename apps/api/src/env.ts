import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PERMISSION_MODES, type PermissionMode } from '@app/shared';
import { z } from 'zod';

// Absolute path of the repository root (apps/api/src -> ../../..).
// Relative env paths resolve from here, so `npm run db:migrate` and the dev
// server find the same ./data file regardless of npm's working directory.
export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

const NODE_ENVS = ['development', 'production', 'test'] as const;
type NodeEnv = (typeof NODE_ENVS)[number];

const DEFAULT_SYSTEM_PROMPT_APPEND = [
  'You run headless inside claude-code-runner. A person reaches you through another assistant,',
  'often by voice on a smart speaker, and cannot see your terminal or files.',
  'When you need a decision from the user, ask one short, clear question and wait for the answer, with 2-3 short options',
  'that are easy to say aloud. Do not ask for anything you can find out yourself.',
  'End every turn with a short plain-text summary. Its first sentence must work when read aloud:',
  'no markdown, no code, no long paths.',
].join(' ');

const optionalPositiveInt = z.preprocess(
  (value) => (value === '' || value === undefined ? undefined : value),
  z.coerce.number().int().positive().optional(),
);

const optionalPositiveNumber = z.preprocess(
  (value) => (value === '' || value === undefined ? undefined : value),
  z.coerce.number().positive().optional(),
);

const originsFromEnv = z
  .string()
  .default('')
  .transform((value, ctx) => {
    const origins = value
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean);
    for (const origin of origins) {
      if (!/^https?:\/\/[^/]+$/.test(origin)) {
        ctx.addIssue({
          code: 'custom',
          message: `MCP_ALLOWED_ORIGINS entry "${origin}" must look like https://host[:port]`,
        });
      }
    }
    return origins;
  });

const harnessesFromEnv = z
  .string()
  .default('claude,opencode')
  .transform((value) =>
    value
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  );

const envSchema = z.object({
  NODE_ENV: z.enum(NODE_ENVS).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  API_TOKEN: z.preprocess(
    (value) => value ?? '',
    z.string().min(16, 'API_TOKEN is required (at least 16 characters)'),
  ),
  WORKSPACE_ROOT: z.string().default('/opt/workspace'),
  DATA_DIR: z.string().optional(),
  DATABASE_PATH: z.string().optional(),
  MAX_ACTIVE_SESSIONS: z.coerce.number().int().min(1).default(3),
  PROMPT_TIMEOUT_MINUTES: z.coerce.number().int().min(1).default(120),
  PERMISSION_MODE: z.enum(PERMISSION_MODES).default('default'),
  DEFAULT_MODEL: z.string().optional(),
  MAX_TURNS: optionalPositiveInt,
  MAX_BUDGET_USD: optionalPositiveNumber,
  SYSTEM_PROMPT_APPEND: z.string().optional(),
  WEBHOOK_URL: z.string().optional(),
  WEBHOOK_TOKEN: z.string().optional(),
  CLAUDE_PATH: z.string().optional(),
  OPENCODE_PATH: z.string().optional(),
  DEFAULT_HARNESS: z.string().default('claude'),
  ENABLED_HARNESSES: harnessesFromEnv,
  MCP_ALLOWED_ORIGINS: originsFromEnv,
});

export type Config = {
  nodeEnv: NodeEnv;
  host: string;
  port: number;
  apiToken: string;
  workspaceRoot: string;
  dataDir: string;
  databasePath: string;
  maxActiveSessions: number;
  promptTimeoutMs: number;
  permissionMode: PermissionMode;
  model: string | undefined;
  maxTurns: number | undefined;
  maxBudgetUsd: number | undefined;
  systemPromptAppend: string;
  webhookUrl: string | undefined;
  webhookToken: string | undefined;
  claudePath: string | undefined;
  opencodePath: string | undefined;
  defaultHarness: string;
  enabledHarnesses: string[];
  mcpAllowedOrigins: string[];
};

export const isProductionFor = (nodeEnv: NodeEnv): boolean => nodeEnv === 'production';

/** Reads and validates the environment once. Throws with every problem at once. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`);
    throw new Error(`Invalid configuration:\n- ${problems.join('\n- ')}`);
  }
  const value = parsed.data;

  if (value.WEBHOOK_URL && !/^https?:\/\//.test(value.WEBHOOK_URL)) {
    throw new Error('Invalid configuration:\n- WEBHOOK_URL must be an http(s) URL');
  }
  if (value.ENABLED_HARNESSES.length === 0) {
    throw new Error('Invalid configuration:\n- ENABLED_HARNESSES must list at least one harness');
  }
  if (!value.ENABLED_HARNESSES.includes(value.DEFAULT_HARNESS)) {
    throw new Error(
      `Invalid configuration:\n- DEFAULT_HARNESS=${value.DEFAULT_HARNESS} is not in ENABLED_HARNESSES (${value.ENABLED_HARNESSES.join(', ')})`,
    );
  }

  const dataDir = path.resolve(REPO_ROOT, value.DATA_DIR ?? path.join(os.homedir(), '.claude-code-runner'));
  const databasePath = path.resolve(REPO_ROOT, value.DATABASE_PATH ?? path.join(dataDir, 'runner.db'));

  return {
    nodeEnv: value.NODE_ENV,
    host: value.HOST,
    port: value.PORT,
    apiToken: value.API_TOKEN,
    workspaceRoot: path.resolve(REPO_ROOT, value.WORKSPACE_ROOT),
    dataDir,
    databasePath,
    maxActiveSessions: value.MAX_ACTIVE_SESSIONS,
    promptTimeoutMs: value.PROMPT_TIMEOUT_MINUTES * 60_000,
    permissionMode: value.PERMISSION_MODE,
    model: value.DEFAULT_MODEL?.trim() || undefined,
    maxTurns: value.MAX_TURNS,
    maxBudgetUsd: value.MAX_BUDGET_USD,
    systemPromptAppend: value.SYSTEM_PROMPT_APPEND?.trim() || DEFAULT_SYSTEM_PROMPT_APPEND,
    webhookUrl: value.WEBHOOK_URL?.trim() || undefined,
    webhookToken: value.WEBHOOK_TOKEN?.trim() || undefined,
    claudePath: value.CLAUDE_PATH?.trim() || undefined,
    opencodePath: value.OPENCODE_PATH?.trim() || undefined,
    defaultHarness: value.DEFAULT_HARNESS,
    enabledHarnesses: value.ENABLED_HARNESSES,
    mcpAllowedOrigins: value.MCP_ALLOWED_ORIGINS,
  };
}
