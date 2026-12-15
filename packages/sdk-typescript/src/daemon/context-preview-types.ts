/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonContextPreviewKind =
  | 'skill'
  | 'builtin_tool'
  | 'mcp_tool'
  | 'auto_memory';

export type DaemonContextPreviewMemoryScope = 'user' | 'project' | 'team';

export type DaemonContextPreviewEvidenceSource =
  | 'loaded_snapshot'
  | 'description_only'
  | 'current_source'
  | 'declared_schema'
  | 'injected_catalog'
  | 'current_memory_entry'
  | 'unavailable';

export type DaemonContextPreviewUnavailableReason =
  | 'untrusted_workspace'
  | 'protected_instruction'
  | 'not_found'
  | 'secret_redacted'
  | 'command_source_unavailable'
  | 'outside_allowed_root'
  | 'read_error';

/**
 * Extensible request union for `GET /session/:id/context-preview`.
 * P0 owns `skill`, `builtin_tool`, `mcp_tool`, and `auto_memory`.
 */
export type DaemonSessionContextPreviewRequest =
  | { kind: 'skill'; name: string }
  | { kind: 'builtin_tool'; name: string }
  | { kind: 'mcp_tool'; name: string }
  | {
      kind: 'auto_memory';
      scope?: DaemonContextPreviewMemoryScope;
      entry?: string;
    };

export interface DaemonContextPreviewParameterField {
  name: string;
  type: string;
  required: boolean;
  description?: string;
  enumValues?: readonly string[];
  defaultValue?: string;
}

export interface DaemonContextPreviewSkillPayload {
  kind: 'skill';
  name: string;
  loaded: boolean;
  level?: 'project' | 'user' | 'extension' | 'bundled';
  extensionName?: string;
  description?: {
    text: string;
    whenToUse?: string;
    evidence: 'description_only';
  };
  loadedBody?: {
    content?: string;
    truncated: boolean;
    redacted?: boolean;
    evidence: 'loaded_snapshot' | 'unavailable';
    unavailableReason?: 'secret_redacted';
    bodyTokens?: number;
    differsFromCurrentSource?: boolean;
  };
  currentSource:
    | {
        allowed: true;
        evidence: 'current_source';
        content: string;
        truncated: boolean;
        displayPath: string;
        differsFromLoaded?: boolean;
      }
    | {
        allowed: false;
        evidence: 'unavailable';
        reason: DaemonContextPreviewUnavailableReason;
      };
}

export interface DaemonContextPreviewToolPayload {
  kind: 'builtin_tool' | 'mcp_tool';
  name: string;
  displayName?: string;
  evidence: 'declared_schema';
  serverName?: string;
  serverToolName?: string;
  description: string;
  parameters: readonly DaemonContextPreviewParameterField[];
  rawSchema: Record<string, unknown> | null;
  rawSchemaTruncated?: boolean;
  declaredToModel: boolean;
}

export interface DaemonContextPreviewMemoryEntrySummary {
  scope: DaemonContextPreviewMemoryScope;
  entryId: string;
  title: string;
  description?: string;
  type?: string;
  category?: string;
  inInjectedCatalog: boolean;
  previewable: boolean;
  redacted?: boolean;
}

export interface DaemonContextPreviewSelectedMemoryEntry {
  scope: DaemonContextPreviewMemoryScope;
  entryId: string;
  title: string;
  evidence: 'current_memory_entry' | 'unavailable';
  inInjectedCatalog: boolean;
  content?: string;
  truncated?: boolean;
  redacted?: boolean;
  unavailableReason?: DaemonContextPreviewUnavailableReason;
}

export interface DaemonContextPreviewAutoMemoryPayload {
  kind: 'auto_memory';
  recallMode: 'legacy' | 'structured' | 'disabled' | 'unknown';
  protectedInstructionsOmitted: true;
  catalogEvidence: 'injected_catalog' | 'current_memory_entry' | 'unavailable';
  entries: readonly DaemonContextPreviewMemoryEntrySummary[];
  redactedCount: number;
  selectedEntry?: DaemonContextPreviewSelectedMemoryEntry;
}

export type DaemonContextPreviewPayload =
  | DaemonContextPreviewSkillPayload
  | DaemonContextPreviewToolPayload
  | DaemonContextPreviewAutoMemoryPayload;

export interface DaemonSessionContextPreviewStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  capturedAt: string;
  preview: DaemonContextPreviewPayload;
}

export function contextPreviewQuerySuffix(
  request: DaemonSessionContextPreviewRequest,
): string {
  const params = new URLSearchParams();
  params.set('kind', request.kind);
  if (
    request.kind === 'skill' ||
    request.kind === 'builtin_tool' ||
    request.kind === 'mcp_tool'
  ) {
    params.set('name', request.name);
  } else {
    if (request.scope) params.set('scope', request.scope);
    if (request.entry) params.set('entry', request.entry);
  }
  return `?${params.toString()}`;
}
