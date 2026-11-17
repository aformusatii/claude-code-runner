import { z } from 'zod';

export const projectSchema = z.object({
  name: z.string(),
  path: z.string(),
  git: z.boolean(),
});
export type Project = z.infer<typeof projectSchema>;

export const projectsQuerySchema = z.object({
  query: z.string().optional(),
});

/** Input for the MCP `list_projects` tool. */
export const listProjectsInputSchema = z.object({
  query: z.string().optional(),
});
export type ListProjectsInput = z.infer<typeof listProjectsInputSchema>;
