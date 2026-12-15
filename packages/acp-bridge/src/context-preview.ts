/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const CONTEXT_PREVIEW_SCHEMA_VERSION = 1 as const;

export const CONTEXT_PREVIEW_KINDS = [
  'skill',
  'builtin_tool',
  'mcp_tool',
  'auto_memory',
] as const;

export type ServeContextPreviewKind = (typeof CONTEXT_PREVIEW_KINDS)[number];

export const CONTEXT_PREVIEW_MEMORY_SCOPES = [
  'user',
  'project',
  'team',
] as const;

export type ServeContextPreviewMemoryScope =
  (typeof CONTEXT_PREVIEW_MEMORY_SCOPES)[number];

/**
 * Evidence provenance attached to every preview section so the UI never
 * blurs session-injected snapshots with on-disk files or unverified estimates.
 */
export type ServeContextPreviewEvidenceSource =
  | 'loaded_snapshot'
  | 'description_only'
  | 'current_source'
  | 'declared_schema'
  | 'injected_catalog'
  | 'current_memory_entry'
  | 'unavailable';

/**
 * Extensible request union for `GET /session/:id/context-preview` and
 * `qwen/status/session/context_preview`.
 *
 * P0 owns `skill`, `builtin_tool`, `mcp_tool`, and `auto_memory`.
 * Subsequent stacked PRs (P1 system segments, P2 turns/request history)
 * extend this union without changing transport routes.
 */
export type ServeSessionContextPreviewRequest =
  | { kind: 'skill'; name: string }
  | { kind: 'builtin_tool'; name: string }
  | { kind: 'mcp_tool'; name: string }
  | {
      kind: 'auto_memory';
      scope?: ServeContextPreviewMemoryScope;
      entry?: string;
    };

export type ServeContextPreviewUnavailableReason =
  | 'untrusted_workspace'
  | 'protected_instruction'
  | 'not_found'
  | 'secret_redacted'
  | 'command_source_unavailable'
  | 'outside_allowed_root'
  | 'read_error';

export interface ServeContextPreviewParameterField {
  name: string;
  type: string;
  required: boolean;
  description?: string;
  enumValues?: readonly string[];
  defaultValue?: string;
}

export interface ServeContextPreviewSkillPayload {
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
        reason: ServeContextPreviewUnavailableReason;
      };
}

export interface ServeContextPreviewToolPayload {
  kind: 'builtin_tool' | 'mcp_tool';
  name: string;
  displayName?: string;
  evidence: 'declared_schema';
  serverName?: string;
  serverToolName?: string;
  description: string;
  parameters: readonly ServeContextPreviewParameterField[];
  rawSchema: Record<string, unknown> | null;
  rawSchemaTruncated?: boolean;
  declaredToModel: boolean;
}

export interface ServeContextPreviewMemoryEntrySummary {
  scope: ServeContextPreviewMemoryScope;
  entryId: string;
  title: string;
  description?: string;
  type?: string;
  category?: string;
  inInjectedCatalog: boolean;
  previewable: boolean;
  redacted?: boolean;
}

export interface ServeContextPreviewSelectedMemoryEntry {
  scope: ServeContextPreviewMemoryScope;
  entryId: string;
  title: string;
  evidence: 'current_memory_entry' | 'unavailable';
  inInjectedCatalog: boolean;
  content?: string;
  truncated?: boolean;
  redacted?: boolean;
  unavailableReason?: ServeContextPreviewUnavailableReason;
}

export interface ServeContextPreviewAutoMemoryPayload {
  kind: 'auto_memory';
  recallMode: 'legacy' | 'structured' | 'disabled' | 'unknown';
  protectedInstructionsOmitted: true;
  catalogEvidence: 'injected_catalog' | 'current_memory_entry' | 'unavailable';
  entries: readonly ServeContextPreviewMemoryEntrySummary[];
  redactedCount: number;
  selectedEntry?: ServeContextPreviewSelectedMemoryEntry;
}

export type ServeContextPreviewPayload =
  | ServeContextPreviewSkillPayload
  | ServeContextPreviewToolPayload
  | ServeContextPreviewAutoMemoryPayload;

export interface ServeSessionContextPreviewStatus {
  v: typeof CONTEXT_PREVIEW_SCHEMA_VERSION;
  sessionId: string;
  workspaceCwd: string;
  capturedAt: string;
  preview: ServeContextPreviewPayload;
}

const MAX_IDENTIFIER_LENGTH = 256;
const KIND_SET: ReadonlySet<string> = new Set(CONTEXT_PREVIEW_KINDS);
const MEMORY_SCOPE_SET: ReadonlySet<string> = new Set(
  CONTEXT_PREVIEW_MEMORY_SCOPES,
);

function readStringParam(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  return undefined;
}

function isSafeMemoryEntryId(entry: string): boolean {
  if (entry.length === 0 || entry.length > MAX_IDENTIFIER_LENGTH) return false;
  if (entry.includes('\0') || entry.includes('\\')) return false;
  if (entry.startsWith('/') || /^[a-zA-Z]:/.test(entry)) return false;
  const segments = entry.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      return false;
    }
  }
  return true;
}

export type ParseContextPreviewRequestResult =
  | { ok: true; request: ServeSessionContextPreviewRequest }
  | { ok: false; error: string };

/**
 * Strictly validates and narrows raw HTTP query / JSON-RPC params into a
 * whitelisted `ServeSessionContextPreviewRequest`. Never accepts arbitrary
 * file paths or unknown preview kinds.
 */
export function parseContextPreviewRequestParams(
  raw: Record<string, unknown>,
): ParseContextPreviewRequestResult {
  const kind = readStringParam(raw['kind']);
  if (!kind || !KIND_SET.has(kind)) {
    return {
      ok: false,
      error: `Invalid or missing preview kind; expected one of: ${CONTEXT_PREVIEW_KINDS.join(', ')}`,
    };
  }

  if (kind === 'skill' || kind === 'builtin_tool' || kind === 'mcp_tool') {
    const name = readStringParam(raw['name']);
    if (
      !name ||
      name.trim().length === 0 ||
      name.length > MAX_IDENTIFIER_LENGTH ||
      name.includes('\0')
    ) {
      return {
        ok: false,
        error: `Invalid or missing name for preview kind "${kind}"`,
      };
    }
    return { ok: true, request: { kind, name } };
  }

  // kind === 'auto_memory'
  const rawScope = raw['scope'];
  const rawEntry = raw['entry'];
  const hasScope = rawScope !== undefined && rawScope !== '';
  const hasEntry = rawEntry !== undefined && rawEntry !== '';
  if (!hasScope && !hasEntry) {
    return { ok: true, request: { kind: 'auto_memory' } };
  }
  if (!hasScope || !hasEntry) {
    return {
      ok: false,
      error: 'auto_memory entry preview requires both scope and entry',
    };
  }
  const scope = readStringParam(rawScope);
  const entry = readStringParam(rawEntry);
  if (!scope || !MEMORY_SCOPE_SET.has(scope)) {
    return {
      ok: false,
      error: `Invalid auto_memory scope; expected one of: ${CONTEXT_PREVIEW_MEMORY_SCOPES.join(', ')}`,
    };
  }
  if (!entry || !isSafeMemoryEntryId(entry)) {
    return {
      ok: false,
      error: 'Invalid auto_memory entry identifier',
    };
  }
  return {
    ok: true,
    request: {
      kind: 'auto_memory',
      scope: scope as ServeContextPreviewMemoryScope,
      entry,
    },
  };
}
