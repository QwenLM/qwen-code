/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { codeModeFields } from '../code-mode/tool-call-runtime.js';
import type { Config } from '../config/config.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
} from '../tools/tools.js';
import type { ToolInvocation, ToolResult } from '../tools/tools.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { ToolDisplayNames, ToolNames } from '../tools/tool-names.js';
import {
  MediaMemoryRecallRejection,
  OMNI_MEMORY_RECALL_KINDS,
  type OmniMemoryRecallKind,
} from '../services/media-memory/index.js';
import { resolveMediaReference } from '../services/media-memory/registry.js';
import { createMediaMemoryRecallService } from './memory-recall.js';

/**
 * Active-mode recall surface (M §9, D10): registered ONLY when
 * `omni.memory.recall.mode === 'active'` — the sideQuery selector never
 * runs in that mode, and vice versa. Read-only by constitution (D11):
 * the tool consults persistent media memory and binds session handles;
 * it never writes a record.
 */

export interface OmniRecallMediaMemoryParams {
  /** Resource references from a delivered-media annotation: the absolute
   * path from a 【媒体路径】 annotation (a model-visible local file), or the
   * opaque session handle from a 【媒体资源】 annotation (path-less media).
   * Both resolve to the same session binding. */
  resourceIds: string[];
  query: string;
  kinds?: OmniMemoryRecallKind[];
  roles?: string[];
  includeHistoricalVersions?: boolean;
  limit?: number;
}

class OmniRecallMediaMemoryInvocation extends BaseToolInvocation<
  OmniRecallMediaMemoryParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: OmniRecallMediaMemoryParams,
  ) {
    super(params);
  }

  getDescription(): string {
    const handles = this.params.resourceIds.join(', ');
    return `Recall media memory for ${handles}`;
  }

  async execute(_signal: AbortSignal): Promise<ToolResult> {
    const service = createMediaMemoryRecallService(this.config);
    if (!service) {
      // Defensive: registration is gated on the normalized memory config,
      // so a missing config here means a stub/uninitialized embedding.
      return {
        llmContent:
          'Media memory is not available in this session (omni memory is ' +
          'not configured).',
        returnDisplay: 'Media memory unavailable',
        error: {
          message: 'omni memory is not configured',
          type: ToolErrorType.EXECUTION_FAILED,
        },
      };
    }
    try {
      const result = await service.recall({
        resourceIds: this.params.resourceIds,
        query: this.params.query,
        ...(this.params.kinds !== undefined
          ? { kinds: this.params.kinds }
          : {}),
        ...(this.params.roles !== undefined
          ? { roles: this.params.roles }
          : {}),
        ...(this.params.includeHistoricalVersions !== undefined
          ? {
              includeHistoricalVersions: this.params.includeHistoricalVersions,
            }
          : {}),
        ...(this.params.limit !== undefined
          ? { limit: this.params.limit }
          : {}),
      });
      return {
        llmContent: JSON.stringify(result, null, 1),
        ...codeModeFields(() => ({ recall: result })),
        returnDisplay:
          `Recall ${result.status}: ${result.entries.length} entr${
            result.entries.length === 1 ? 'y' : 'ies'
          }, ${result.gaps.length} gap${result.gaps.length === 1 ? '' : 's'}` +
          (result.nextPolicyActions?.length
            ? `, ${result.nextPolicyActions.length} suggested action${
                result.nextPolicyActions.length === 1 ? '' : 's'
              }`
            : ''),
      };
    } catch (err) {
      if (err instanceof MediaMemoryRecallRejection) {
        // Whole-request rejection (M §9.2): the request itself is invalid
        // — a parameter-level error the model can correct and retry.
        return {
          llmContent: `Recall request rejected (${err.reason}): ${err.message}`,
          returnDisplay: `Recall rejected: ${err.reason}`,
          error: {
            message: err.message,
            type: ToolErrorType.INVALID_TOOL_PARAMS,
          },
        };
      }
      throw err;
    }
  }
}

export class OmniRecallMediaMemoryTool extends BaseDeclarativeTool<
  OmniRecallMediaMemoryParams,
  ToolResult
> {
  static readonly Name = ToolNames.OMNI_RECALL_MEDIA_MEMORY;
  override readonly codeModeResultSignature =
    "recall?: {status: 'hit' | 'partial' | 'miss'; files: Array<{fileId: string; fileVersionId: string; current: boolean; mediaType: string}>; entries: Array<{entryId: string; kind: string; resourceId?: string; content?: string; contentTruncated?: boolean; [key: string]: unknown}>; gaps: Array<{reason: string; channels: string[]; scope: unknown}>; nextPolicyActions?: Array<{toolName: string; resourceId: string; arguments: Record<string, unknown>; reason: string}>; matchedEntries?: number}";

  constructor(private readonly config: Config) {
    super(
      OmniRecallMediaMemoryTool.Name,
      ToolDisplayNames.OMNI_RECALL_MEDIA_MEMORY,
      'Recalls what is already known about media resources delivered in ' +
        'this session: prior transcripts, extracted keyframes, technical ' +
        'metadata, and processing history persisted by earlier sessions. ' +
        'Pass the reference announced next to delivered media — the ' +
        '【媒体路径】<absolute path> of a local file you read, or the ' +
        '【媒体资源】<resourceId> handle of path-less media (handles from ' +
        'recall results work too). Returns matching entries plus honest ' +
        'gaps — channels ' +
        'never processed or artifacts no longer available — and may ' +
        'suggest follow-up tool calls to gather missing evidence. Use ' +
        'this BEFORE reprocessing media: a transcript or keyframe set ' +
        'that already exists is returned instantly.',
      Kind.Read,
      {
        type: 'object',
        properties: {
          resourceIds: {
            type: 'array',
            // maxLength admits a full absolute path (the path form), not just
            // a ~16-char media-<n>-<hex> handle — an over-long bound would let
            // Ajv reject the very path the annotation displayed, before
            // resolution, with no shorter identifier to retry.
            items: { type: 'string', minLength: 1, maxLength: 4096 },
            minItems: 1,
            description:
              'Resource references to consult, each taken from a 【媒体路径】 ' +
              'or 【媒体资源】 annotation or a prior recall result: the ' +
              'absolute path shown for a local file you read, or an opaque ' +
              'session handle. An unresolvable reference rejects the whole ' +
              'request.',
          },
          query: {
            type: 'string',
            minLength: 1,
            maxLength: 2048,
            description:
              'Free-text information need; orders results by relevance.',
          },
          kinds: {
            type: 'array',
            items: {
              type: 'string',
              enum: [...OMNI_MEMORY_RECALL_KINDS],
            },
            // An empty list would read as "restrict to nothing" and return a
            // silent miss; omit the key instead to mean "all kinds".
            minItems: 1,
            uniqueItems: true,
            description:
              'Restrict to entry kinds (default: all configured kinds).',
          },
          roles: {
            type: 'array',
            items: { type: 'string', minLength: 1, maxLength: 128 },
            minItems: 1,
            uniqueItems: true,
            description:
              'Restrict to artifact roles (e.g. "transcript", "keyframe").',
          },
          includeHistoricalVersions: {
            type: 'boolean',
            description:
              'Also consult superseded file versions (default: only the ' +
              'current version).',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            description:
              'Maximum entries to return (capped by session config).',
          },
        },
        required: ['resourceIds', 'query'],
        additionalProperties: false,
      },
      false, // isOutputMarkdown — structured JSON payload
      false, // canUpdateOutput
      true, // shouldDefer — recall is an occasional lookup (matches web_fetch)
      false, // alwaysLoad
      'recall media memory transcript keyframe history resource',
    );
  }

  protected override validateToolParamValues(
    params: OmniRecallMediaMemoryParams,
  ): string | null {
    const maxFiles =
      this.config.getOmniMemoryConfig()?.recall.active.maxFilesPerCall;
    if (maxFiles === undefined) return null;
    // Count DISTINCT FILES, not raw references: one file is addressable by
    // two identifiers (its 【媒体路径】 path and its 【媒体资源】 handle), so a
    // compliant call naming one file both ways must not be charged twice.
    // `resolveBindings` dedups per resolved binding (recall.ts), so the tool
    // cap must count the same unit. Each unresolvable identifier still counts
    // once, so the downstream unknown-reference rejection is not pre-empted.
    const registry = this.config.getOmniMediaResourceRegistry?.();
    const resolved = new Set<string>();
    const unresolvable = new Set<string>();
    for (const reference of params.resourceIds) {
      const binding = registry
        ? resolveMediaReference(registry, reference)
        : undefined;
      if (binding) resolved.add(binding.resourceId);
      else unresolvable.add(reference);
    }
    const distinct = resolved.size + unresolvable.size;
    if (distinct > maxFiles) {
      return (
        `resourceIds resolves to ${distinct} distinct media files; at most ` +
        `${maxFiles} may be consulted per call ` +
        `(omni.memory.recall.active.maxFilesPerCall). Split the request.`
      );
    }
    return null;
  }

  protected createInvocation(
    params: OmniRecallMediaMemoryParams,
  ): ToolInvocation<OmniRecallMediaMemoryParams, ToolResult> {
    return new OmniRecallMediaMemoryInvocation(this.config, params);
  }
}
