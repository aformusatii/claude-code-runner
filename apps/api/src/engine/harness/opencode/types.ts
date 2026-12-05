/**
 * The subset of the OpenCode v2.3.0 HTTP surface the runner uses. Shapes are
 * transcribed from the server's `/openapi.json` (verified against the installed
 * binary). Kept as plain types — no runtime validation needed because the
 * harness only reads the fields it maps.
 */

export interface OpenCodeEvent {
  name: string;
  data: Record<string, unknown>;
}

export interface ModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

export interface SessionInfo {
  id: string;
  model?: ModelRef | null;
  title?: string | null;
  cost?: number;
}

export interface ModelInfo {
  id: string;
  name: string;
  providerID: string;
}

export interface ProviderInfo {
  id: string;
  name: string;
  integrationID?: string;
}

export interface CredentialEntry {
  id: string;
  integrationID: string;
  label?: string;
  active?: boolean;
}

export interface PermissionRequest {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  message?: string;
}

export interface FormOption {
  value: string;
  label: string;
  description?: string;
}

export interface FormFieldBase {
  key: string;
  title?: string;
  description?: string;
  required?: boolean;
  options?: FormOption[];
}

export interface FormInfo {
  id: string;
  sessionID: string;
  title: string;
  fields: Array<
    FormFieldBase & { type?: 'string' | 'multiselect' | 'boolean' | 'number' | 'integer' | 'external' }
  >;
}

/** The `data` payload of each SSE event the harness cares about. */
export type EventData = Record<string, unknown>;
