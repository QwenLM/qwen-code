/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { FunctionDeclaration } from '@google/genai';
import { isToolArtifactLike } from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  ManagedSessionStoreHttpError,
  type ManagedDeliverableRecord,
  type ManagedDeliverableRecordItem,
  type ManagedDeliverableStoreClient,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { ToolArtifact } from '@qwen-code/qwen-code-core/tools/tools.js';
import {
  ARTIFACT_TITLE_MAX_LENGTH,
  ARTIFACT_WORKSPACE_PATH_MAX_LENGTH,
  hasControlCharacter,
  hasUnsafeDisplayPayload,
} from '@qwen-code/qwen-code-core/tools/record-artifact.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  MANAGED_DELIVERABLE_MAX_CHUNK_BYTES,
  MANAGED_DELIVERABLE_MAX_TOTAL_BYTES,
  type DeliverableFileChunkOperation,
  type DeliverableFileChunkResult,
} from './managed-runtime-provider-protocol.js';
import {
  InvalidWorkspaceRelativePathError,
  normalizeWorkspaceRelativePath,
} from './managed-workspace-binding.js';

const debugLogger = createDebugLogger('HOSTED_DELIVERABLE_PUBLISHER');

const DEFAULT_HOSTED_DELIVERABLE_MAX_CONTENT_BYTES = 32 * 1024 * 1024;
const HOSTED_DELIVERABLE_CHUNK_BYTES = MANAGED_DELIVERABLE_MAX_CHUNK_BYTES;
const HOSTED_DELIVERABLE_MAX_ARTIFACTS = 20;
const MAX_CACHED_UNTRACKED_PATHS = 2048;
const MAX_METADATA_BATCH_SIZE = 100;
// Reserve 1 slot below the 64-entry Java transport/server cap for core
// RecordArtifactTool derived markers (derivedFromTitle / expandedFromDirectory).
export const HOSTED_RECORD_ARTIFACT_MAX_METADATA_KEYS = 63;

const RECORD_ARTIFACT_KINDS = new Set([
  'file',
  'link',
  'html',
  'image',
  'video',
  'audio',
  'pdf',
  'notebook',
  'document',
  'other',
]);
const RECORD_ARTIFACT_STORAGES = new Set([
  'workspace',
  'external_url',
  'managed',
]);
const RECORD_ARTIFACT_ALLOWED_KEYS = new Set([
  'title',
  'kind',
  'storage',
  'description',
  'workspacePath',
  'managedId',
  'url',
  'mimeType',
  'sizeBytes',
  'metadata',
]);

export function isHostedRecordArtifactEnabled(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  return process.env['QWEN_MANAGED_AGENT_RECORD_ARTIFACT_ENABLED'] === 'true';
}

export function hostedDeliverableMaxContentBytes(explicit?: number): number {
  if (
    typeof explicit === 'number' &&
    Number.isSafeInteger(explicit) &&
    explicit > 0
  ) {
    return Math.min(explicit, MANAGED_DELIVERABLE_MAX_TOTAL_BYTES);
  }
  const raw = process.env['QWEN_MANAGED_AGENT_DELIVERABLE_MAX_CONTENT_BYTES'];
  if (raw) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return Math.min(parsed, MANAGED_DELIVERABLE_MAX_TOTAL_BYTES);
    }
  }
  return DEFAULT_HOSTED_DELIVERABLE_MAX_CONTENT_BYTES;
}

export const HOSTED_RECORD_ARTIFACT_TOOL: FunctionDeclaration = {
  name: 'record_artifact',
  description:
    'Registers a deliverable artifact for this Session so clients can list and download it. Provide exactly one locator: workspacePath (relative to the Session working directory), managedId, or an HTTP/HTTPS url.',
  parametersJsonSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      title: {
        type: 'string',
        description:
          'Concise display title for the deliverable artifact (up to 200 characters).',
      },
      kind: {
        type: 'string',
        enum: [
          'file',
          'link',
          'html',
          'image',
          'video',
          'audio',
          'pdf',
          'notebook',
          'document',
          'other',
        ],
        description: 'Best-effort artifact type for client rendering.',
      },
      storage: {
        type: 'string',
        enum: ['workspace', 'external_url', 'managed'],
        description:
          'Storage class. Omit it to infer from the provided locator.',
      },
      description: {
        type: 'string',
        description: 'Optional short description for the user.',
      },
      workspacePath: {
        type: 'string',
        description:
          'Path relative to the saved Session working directory in its remote Workspace.',
      },
      managedId: {
        type: 'string',
        description:
          'Opaque identifier for a resource managed by an extension or tool.',
      },
      url: {
        type: 'string',
        description: 'HTTP or HTTPS URL that the user can open for details.',
      },
      mimeType: {
        type: 'string',
        description: 'Optional MIME type.',
      },
      sizeBytes: {
        type: 'integer',
        minimum: 0,
        description: 'Optional size in bytes.',
      },
      metadata: {
        type: 'object',
        additionalProperties: {
          anyOf: [
            { type: 'string' },
            { type: 'number' },
            { type: 'boolean' },
            { type: 'null' },
          ],
        },
        description: 'Small primitive metadata bag for client display hints.',
      },
    },
    required: ['title'],
  },
};

function trimOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function checkHostedRecordArtifactInput(raw: Record<string, unknown>): {
  input: Record<string, unknown>;
  error?: string;
} {
  if ('path' in raw && raw['path'] !== undefined) {
    return {
      input: { ...raw },
      error:
        '"path" is not supported; use "workspacePath" relative to the saved Session working directory.',
    };
  }
  const unknownKey = Object.keys(raw).find(
    (key) => !RECORD_ARTIFACT_ALLOWED_KEYS.has(key),
  );
  if (unknownKey !== undefined) {
    return {
      input: { ...raw },
      error: `Hosted record_artifact received unsupported argument ${JSON.stringify(unknownKey)}.`,
    };
  }
  const title = trimOptionalString(raw['title']);
  if (
    !title ||
    title.length > ARTIFACT_TITLE_MAX_LENGTH ||
    hasControlCharacter(title) ||
    hasUnsafeDisplayPayload(title)
  ) {
    return {
      input: { ...raw },
      error: `Hosted record_artifact requires a safe nonempty title of at most ${ARTIFACT_TITLE_MAX_LENGTH} characters.`,
    };
  }
  const workspacePathRaw = raw['workspacePath'];
  const managedIdRaw = raw['managedId'];
  const urlRaw = raw['url'];
  for (const [field, value] of [
    ['workspacePath', workspacePathRaw],
    ['managedId', managedIdRaw],
    ['url', urlRaw],
    ['description', raw['description']],
    ['mimeType', raw['mimeType']],
    ['kind', raw['kind']],
    ['storage', raw['storage']],
  ] as const) {
    if (value !== undefined && typeof value !== 'string') {
      return {
        input: { ...raw },
        error: `Hosted record_artifact "${field}" must be a string.`,
      };
    }
  }

  let workspacePath: string | undefined;
  if (typeof workspacePathRaw === 'string' && workspacePathRaw.trim()) {
    try {
      workspacePath = normalizeWorkspaceRelativePath(
        workspacePathRaw.trim().replaceAll('\\', '/'),
      );
    } catch (cause) {
      if (!(cause instanceof InvalidWorkspaceRelativePathError)) throw cause;
      return {
        input: { ...raw },
        error:
          'Hosted record_artifact requires workspacePath relative to the saved Session working directory. Absolute paths and ".." traversal are not allowed.',
      };
    }
    if (workspacePath === '.') {
      return {
        input: { ...raw },
        error:
          'Hosted record_artifact workspacePath must point to a file inside the Session working directory.',
      };
    }
    if (
      workspacePath.length > ARTIFACT_WORKSPACE_PATH_MAX_LENGTH ||
      hasControlCharacter(workspacePath) ||
      hasUnsafeDisplayPayload(workspacePath)
    ) {
      return {
        input: { ...raw },
        error: `Hosted record_artifact workspacePath exceeds ${ARTIFACT_WORKSPACE_PATH_MAX_LENGTH} characters or contains unsafe characters.`,
      };
    }
  }
  const managedId = trimOptionalString(managedIdRaw);
  const url = trimOptionalString(urlRaw);
  const locators = [workspacePath, managedId, url].filter(Boolean);
  if (locators.length !== 1) {
    return {
      input: { ...raw },
      error:
        'Hosted record_artifact requires exactly one of "workspacePath", "managedId", or "url".',
    };
  }
  if (url !== undefined) {
    if (url.length > 2048 || hasControlCharacter(url)) {
      return {
        input: { ...raw },
        error: 'Hosted record_artifact "url" is invalid.',
      };
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return {
        input: { ...raw },
        error:
          'Hosted record_artifact "url" must be a valid HTTP or HTTPS URL.',
      };
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password
    ) {
      return {
        input: { ...raw },
        error:
          'Hosted record_artifact "url" must be an HTTP or HTTPS URL without credentials.',
      };
    }
  }
  const inferredStorage = workspacePath
    ? 'workspace'
    : url
      ? 'external_url'
      : 'managed';
  const storage = trimOptionalString(raw['storage']);
  if (storage !== undefined) {
    if (!RECORD_ARTIFACT_STORAGES.has(storage)) {
      return {
        input: { ...raw },
        error:
          'Hosted record_artifact "storage" must be workspace, external_url, or managed.',
      };
    }
    if (storage !== inferredStorage) {
      return {
        input: { ...raw },
        error: `Hosted record_artifact "storage" must be "${inferredStorage}" for the provided locator.`,
      };
    }
  }
  const kind = trimOptionalString(raw['kind']);
  if (kind !== undefined && !RECORD_ARTIFACT_KINDS.has(kind)) {
    return {
      input: { ...raw },
      error: 'Hosted record_artifact "kind" must be a supported artifact kind.',
    };
  }
  const description = trimOptionalString(raw['description']);
  if (description !== undefined && description.length > 1000) {
    return {
      input: { ...raw },
      error:
        'Hosted record_artifact "description" must be at most 1000 characters.',
    };
  }
  const mimeType = trimOptionalString(raw['mimeType']);
  if (mimeType !== undefined && mimeType.length > 120) {
    return {
      input: { ...raw },
      error:
        'Hosted record_artifact "mimeType" must be at most 120 characters.',
    };
  }
  const sizeBytes = raw['sizeBytes'];
  if (
    sizeBytes !== undefined &&
    (typeof sizeBytes !== 'number' ||
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes < 0)
  ) {
    return {
      input: { ...raw },
      error:
        'Hosted record_artifact "sizeBytes" must be a non-negative integer.',
    };
  }
  const metadata = raw['metadata'];
  if (metadata !== undefined) {
    if (
      !metadata ||
      typeof metadata !== 'object' ||
      Array.isArray(metadata) ||
      Object.values(metadata).some(
        (value) =>
          value !== null &&
          typeof value !== 'string' &&
          typeof value !== 'boolean' &&
          !(typeof value === 'number' && Number.isFinite(value)),
      )
    ) {
      return {
        input: { ...raw },
        error:
          'Hosted record_artifact "metadata" must be an object of primitive values.',
      };
    }
    if (
      Object.keys(metadata).length > HOSTED_RECORD_ARTIFACT_MAX_METADATA_KEYS
    ) {
      return {
        input: { ...raw },
        error: `Hosted record_artifact "metadata" must contain at most ${HOSTED_RECORD_ARTIFACT_MAX_METADATA_KEYS} entries.`,
      };
    }
  }
  const input: Record<string, unknown> = {
    title,
    ...(kind !== undefined ? { kind } : {}),
    ...(storage !== undefined ? { storage } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(workspacePath !== undefined ? { workspacePath } : {}),
    ...(managedId !== undefined ? { managedId } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(mimeType !== undefined ? { mimeType } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
  return { input };
}

export interface HostedDeliverablePublishContext {
  readonly promptId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly source: 'tool' | 'hook';
  readonly hookEventName?: string;
}

export type HostedDeliverableChunkReader = (
  input: Omit<DeliverableFileChunkOperation, 'kind'>,
  signal?: AbortSignal,
) => Promise<DeliverableFileChunkResult>;

export interface HostedDeliverableTrackingState {
  readonly trackedWorkspacePaths: Set<string>;
  readonly untrackedWorkspacePaths: Set<string>;
  readonly authoritative: boolean;
}

export function createHostedDeliverableTrackingState(
  authoritative: boolean,
): HostedDeliverableTrackingState {
  return {
    trackedWorkspacePaths: new Set(),
    untrackedWorkspacePaths: new Set(),
    authoritative,
  };
}

export function hostedDeliverableTrackingOptions(
  state: HostedDeliverableTrackingState,
): Pick<
  HostedDeliverablePublisherOptions,
  | 'skipUpdateOnlyWhenUntracked'
  | 'trackedWorkspacePaths'
  | 'untrackedWorkspacePaths'
> {
  return {
    skipUpdateOnlyWhenUntracked: state.authoritative,
    trackedWorkspacePaths: state.trackedWorkspacePaths,
    untrackedWorkspacePaths: state.untrackedWorkspacePaths,
  };
}

export interface HostedDeliverablePublisherOptions {
  /**
   * When true, `updateOnly: true` workspace probes are skipped unless the
   * session already has a tracked deliverable (or matching workspace path in
   * `trackedWorkspacePaths`).
   */
  readonly skipUpdateOnlyWhenUntracked?: boolean;
  /** Shared set of normalized workspace paths already recorded as deliverables. */
  readonly trackedWorkspacePaths?: Set<string>;
  /** Shared negative cache of workspace paths confirmed absent on the server. */
  readonly untrackedWorkspacePaths?: Set<string>;
  /** Optional dynamic predicate gating workspace chunk reads on reused instances. */
  readonly canReadWorkspace?: () => boolean;
}

function inferArtifactStorage(artifact: ToolArtifact): string | undefined {
  if (artifact.storage) return artifact.storage;
  if (trimOptionalString(artifact.workspacePath)) return 'workspace';
  if (trimOptionalString(artifact.url)) return 'external_url';
  if (trimOptionalString(artifact.managedId)) return 'managed';
  return undefined;
}

export class HostedDeliverablePublisher {
  private readonly maxContentBytes: number;

  constructor(
    private readonly store: ManagedDeliverableStoreClient,
    private readonly readChunk?: HostedDeliverableChunkReader,
    maxContentBytes?: number,
    private readonly options: HostedDeliverablePublisherOptions = {},
  ) {
    this.maxContentBytes = hostedDeliverableMaxContentBytes(maxContentBytes);
  }

  /**
   * Best-effort publication of tool or hook deliverable artifacts to the
   * Managed Session Store. Failures are logged and never interrupt tool
   * execution or turn completion.
   */
  async publish(
    context: HostedDeliverablePublishContext,
    rawArtifacts: readonly unknown[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted || rawArtifacts.length === 0) return;
    const artifacts: ToolArtifact[] = [];
    for (const candidate of rawArtifacts) {
      if (artifacts.length >= HOSTED_DELIVERABLE_MAX_ARTIFACTS) break;
      if (isToolArtifactLike(candidate) && candidate.title.trim().length > 0) {
        artifacts.push(candidate);
      }
    }
    if (artifacts.length === 0) return;

    const readChunk =
      this.readChunk && this.options.canReadWorkspace?.() !== false
        ? this.readChunk
        : undefined;

    const prepared: Array<{
      artifact: ToolArtifact;
      item: ManagedDeliverableRecordItem;
      needsWorkspaceRead: boolean;
    }> = [];
    for (const artifact of artifacts) {
      const item = this.buildBaseItem(context, artifact);
      if (!item) continue;
      const needsWorkspaceRead = Boolean(
        item.storage === 'workspace' && item.workspacePath && readChunk,
      );
      prepared.push({ artifact, item, needsWorkspaceRead });
    }
    if (prepared.length === 0) return;

    // Batch consecutive non-updateOnly metadata-only deliverables (capped to the
    // server's 100-item request limit) while preserving sequential order across
    // workspace-read and updateOnly items and falling back per item on error.
    let index = 0;
    while (index < prepared.length && !signal?.aborted) {
      const current = prepared[index]!;
      if (!current.needsWorkspaceRead && current.item.updateOnly !== true) {
        const batchStart = index;
        while (
          index < prepared.length &&
          index - batchStart < MAX_METADATA_BATCH_SIZE &&
          !prepared[index]!.needsWorkspaceRead &&
          prepared[index]!.item.updateOnly !== true
        ) {
          index++;
        }
        const batch = prepared.slice(batchStart, index);
        await this.publishMetadataBatch(context, batch, signal);
        continue;
      }
      index++;
      try {
        if (current.needsWorkspaceRead) {
          await this.publishWorkspaceOne(
            context,
            current.item,
            readChunk!,
            signal,
          );
        } else {
          await this.publishMetadataUpdateOnly(context, current.item, signal);
        }
      } catch (cause) {
        if (signal?.aborted) break;
        debugLogger.warn('Failed to publish hosted deliverable artifact', {
          toolName: context.toolName,
          toolCallId: context.toolCallId,
          source: context.source,
          title: current.artifact.title,
          error: cause instanceof Error ? cause.message : String(cause),
        });
      }
    }
  }

  private buildBaseItem(
    context: HostedDeliverablePublishContext,
    artifact: ToolArtifact,
  ): ManagedDeliverableRecordItem | undefined {
    const storage = inferArtifactStorage(artifact);
    if (!storage) return undefined;
    let normalizedWorkspacePath: string | undefined;
    if (artifact.workspacePath && artifact.workspacePath.trim()) {
      try {
        const candidate = normalizeWorkspaceRelativePath(
          artifact.workspacePath.trim().replaceAll('\\', '/'),
        );
        if (candidate === '.') return undefined;
        normalizedWorkspacePath = candidate;
      } catch (cause) {
        if (!(cause instanceof InvalidWorkspaceRelativePathError)) throw cause;
        return undefined;
      }
    }
    return {
      title: artifact.title.trim(),
      ...(artifact.kind ? { kind: artifact.kind } : {}),
      storage,
      source: context.source,
      ...(artifact.description ? { description: artifact.description } : {}),
      ...(normalizedWorkspacePath
        ? { workspacePath: normalizedWorkspacePath }
        : {}),
      ...(artifact.managedId ? { managedId: artifact.managedId.trim() } : {}),
      ...(artifact.url ? { url: artifact.url.trim() } : {}),
      ...(artifact.mimeType ? { mimeType: artifact.mimeType.trim() } : {}),
      ...(artifact.sizeBytes !== undefined
        ? { sizeBytes: artifact.sizeBytes }
        : {}),
      ...(artifact.metadata ? { metadata: artifact.metadata } : {}),
      toolName: context.toolName,
      toolCallId: context.toolCallId,
      ...(context.hookEventName
        ? { hookEventName: context.hookEventName }
        : {}),
      ...(artifact.updateOnly === true ? { updateOnly: true } : {}),
    };
  }

  private async publishMetadataUpdateOnly(
    context: HostedDeliverablePublishContext,
    baseItem: ManagedDeliverableRecordItem,
    signal?: AbortSignal,
  ): Promise<void> {
    if (
      baseItem.workspacePath &&
      this.shouldSkipUpdateOnly(baseItem.workspacePath)
    ) {
      return;
    }
    const recorded = await this.store.recordDeliverables({
      promptId: context.promptId,
      deliverables: [baseItem],
      signal,
    });
    if (recorded.deliverables.length === 0) {
      if (baseItem.workspacePath) {
        this.markUntracked(baseItem.workspacePath);
      }
      return;
    }
    this.markTracked(recorded.deliverables, baseItem.workspacePath);
  }

  private async publishMetadataBatch(
    context: HostedDeliverablePublishContext,
    batch: ReadonlyArray<{
      artifact: ToolArtifact;
      item: ManagedDeliverableRecordItem;
    }>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (batch.length === 0 || signal?.aborted) return;
    try {
      const recorded = await this.store.recordDeliverables({
        promptId: context.promptId,
        deliverables: batch.map((entry) => entry.item),
        signal,
      });
      if (recorded.deliverables.length > 0) {
        this.markTracked(
          recorded.deliverables,
          ...batch.map((entry) => entry.item.workspacePath),
        );
      }
      return;
    } catch (cause) {
      if (signal?.aborted) return;
      if (batch.length === 1) {
        debugLogger.warn('Failed to publish hosted deliverable artifact', {
          toolName: context.toolName,
          toolCallId: context.toolCallId,
          source: context.source,
          title: batch[0]!.artifact.title,
          error: cause instanceof Error ? cause.message : String(cause),
        });
        return;
      }
    }
    for (const entry of batch) {
      if (signal?.aborted) break;
      await this.publishMetadataBatch(context, [entry], signal);
    }
  }

  private async publishWorkspaceOne(
    context: HostedDeliverablePublishContext,
    baseItem: ManagedDeliverableRecordItem,
    readChunk: HostedDeliverableChunkReader,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!baseItem.workspacePath) return;

    // Probe updateOnly workspace edits with a minimal locator-only payload
    // before reading disk chunks so untracked source edits incur zero worker
    // RPC or file-I/O overhead, and tracked rows never get sizeBytes, mimeType,
    // description, metadata, or revision mutated before new bytes are uploaded.
    let probed: ManagedDeliverableRecord | undefined;
    let turnId: string | undefined;
    if (baseItem.updateOnly === true) {
      if (this.shouldSkipUpdateOnly(baseItem.workspacePath)) {
        return;
      }
      const probeItem: ManagedDeliverableRecordItem = {
        title: baseItem.title,
        storage: 'workspace',
        source: baseItem.source,
        workspacePath: baseItem.workspacePath,
        toolName: baseItem.toolName,
        toolCallId: baseItem.toolCallId,
        ...(baseItem.hookEventName
          ? { hookEventName: baseItem.hookEventName }
          : {}),
        updateOnly: true,
      };
      const recorded = await this.store.recordDeliverables({
        promptId: context.promptId,
        deliverables: [probeItem],
        signal,
      });
      probed = recorded.deliverables[0];
      turnId = recorded.turnId;
      if (!probed) {
        this.markUntracked(baseItem.workspacePath);
        return;
      }
      this.markTracked(recorded.deliverables, baseItem.workspacePath);
    }

    if (signal?.aborted) return;
    const first = await readChunk(
      {
        path: baseItem.workspacePath,
        offset: 0,
        maxBytes: Math.min(
          HOSTED_DELIVERABLE_CHUNK_BYTES,
          this.maxContentBytes,
        ),
        maxTotalBytes: this.maxContentBytes,
      },
      signal,
    );
    if (signal?.aborted) return;

    if (first.status === 'oversized') {
      const recorded = await this.store.recordDeliverables({
        promptId: context.promptId,
        deliverables: [
          {
            ...baseItem,
            workspacePath: first.workspacePath,
            sizeBytes: first.sizeBytes,
            contentStatus: 'oversized',
          },
        ],
        signal,
      });
      this.markTracked(
        recorded.deliverables,
        baseItem.workspacePath,
        first.workspacePath,
      );
      return;
    }

    if (first.status === 'outside_workspace') {
      return;
    }

    if (first.status !== 'ok') {
      const { sizeBytes: _staleSize, ...withoutSize } = baseItem;
      const recorded = await this.store.recordDeliverables({
        promptId: context.promptId,
        deliverables: [
          {
            ...withoutSize,
            contentStatus: 'unavailable',
          },
        ],
        signal,
      });
      this.markTracked(recorded.deliverables, baseItem.workspacePath);
      return;
    }

    const effectiveMimeType = baseItem.mimeType ?? first.mimeType;
    let saved = probed;
    if (!saved) {
      // Defer sizeBytes until attachContent commits the uploaded bytes so an
      // existing available row never exposes a new size with old object bytes
      // or increments revision twice for one file write.
      const { sizeBytes: _deferredSize, ...metadataOnlyItem } = baseItem;
      const recorded = await this.store.recordDeliverables({
        promptId: context.promptId,
        deliverables: [
          {
            ...metadataOnlyItem,
            workspacePath: first.workspacePath,
            ...(effectiveMimeType ? { mimeType: effectiveMimeType } : {}),
          },
        ],
        signal,
      });
      saved = recorded.deliverables[0];
      turnId = recorded.turnId;
      if (!saved) {
        return;
      }
      this.markTracked(
        recorded.deliverables,
        baseItem.workspacePath,
        first.workspacePath,
      );
    }

    // A metadata record can accept a missing tool identity, but attach
    // provenance requires both fields. Preserve uploads from such providers.
    const provenance =
      turnId && context.toolName.trim() && context.toolCallId.trim()
        ? {
            turnId,
            source: context.source,
            toolName: context.toolName,
            toolCallId: context.toolCallId,
            hookEventName: context.hookEventName,
          }
        : undefined;
    try {
      if (first.eof) {
        const bytes = Buffer.from(first.bytesBase64, 'base64');
        const digest = createHash('sha256').update(bytes).digest('hex');
        if (saved.content_status === 'available' && saved.sha256 === digest) {
          return;
        }
        await this.store.uploadDeliverableContent({
          deliverableId: saved.id,
          body: bytes,
          expectedRevision: saved.revision,
          sha256: digest,
          mimeType: effectiveMimeType,
          provenance,
          signal,
        });
        return;
      }

      const streamMaxAttempts = 5;
      for (let attempt = 1; ; attempt++) {
        const stream = this.createChunkStream(first, signal);
        try {
          await this.store.uploadDeliverableContent({
            deliverableId: saved.id,
            body: stream,
            expectedRevision: saved.revision,
            mimeType: effectiveMimeType,
            provenance,
            signal,
          });
          break;
        } catch (uploadError) {
          void stream.cancel().catch(() => undefined);
          const retryable503 =
            !signal?.aborted &&
            attempt < streamMaxAttempts &&
            uploadError instanceof ManagedSessionStoreHttpError &&
            uploadError.status === 503 &&
            (uploadError.remoteCode === 'tenant_guard_contended' ||
              uploadError.remoteCode === 'deliverable_upload_busy');
          if (!retryable503) {
            throw uploadError;
          }
          const delayMs = Math.min(250 * attempt, 1000);
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              clearTimeout(timer);
              reject(signal?.reason ?? new Error('Aborted'));
            };
            const timer = setTimeout(() => {
              signal?.removeEventListener('abort', onAbort);
              resolve();
            }, delayMs);
            signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
      }
    } catch (cause) {
      if (signal?.aborted) return;
      if (cause instanceof ManagedSessionStoreHttpError) {
        if (cause.status === 413) {
          await this.store.recordDeliverables({
            promptId: context.promptId,
            deliverables: [
              {
                ...baseItem,
                workspacePath: first.workspacePath,
                sizeBytes: first.sizeBytes,
                ...(effectiveMimeType ? { mimeType: effectiveMimeType } : {}),
                contentStatus: 'oversized',
              },
            ],
            signal,
          });
          return;
        }
        if (cause.status === 501) {
          // Deployment has no deliverable object store configured; persist
          // observed size/mime metadata without failing the tool call.
          await this.store.recordDeliverables({
            promptId: context.promptId,
            deliverables: [
              {
                ...baseItem,
                workspacePath: first.workspacePath,
                sizeBytes: first.sizeBytes,
                ...(effectiveMimeType ? { mimeType: effectiveMimeType } : {}),
              },
            ],
            signal,
          });
          return;
        }
      }
      throw cause;
    }
  }

  private createChunkStream(
    first: Extract<DeliverableFileChunkResult, { status: 'ok' }>,
    signal?: AbortSignal,
  ): ReadableStream<Uint8Array> {
    const readChunk = this.readChunk!;
    const maxContentBytes = this.maxContentBytes;
    let firstSent = false;
    let offset = 0;

    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (signal?.aborted) {
          controller.error(new Error('Deliverable upload aborted.'));
          return;
        }
        if (!firstSent) {
          firstSent = true;
          const chunk = Buffer.from(first.bytesBase64, 'base64');
          if (chunk.byteLength === 0 && !first.eof) {
            controller.error(
              new Error(
                'Workspace deliverable stream returned an empty chunk.',
              ),
            );
            return;
          }
          if (chunk.byteLength > maxContentBytes) {
            controller.error(
              new Error(
                'Workspace deliverable exceeded maximum size during upload.',
              ),
            );
            return;
          }
          offset = chunk.byteLength;
          if (chunk.byteLength > 0) {
            controller.enqueue(chunk);
          }
          if (first.eof) {
            controller.close();
          }
          return;
        }
        const next = await readChunk(
          {
            path: first.workspacePath,
            offset,
            maxBytes: HOSTED_DELIVERABLE_CHUNK_BYTES,
            maxTotalBytes: maxContentBytes,
            expectedFingerprint: first.fingerprint,
          },
          signal,
        );
        if (next.status !== 'ok') {
          controller.error(
            new Error(
              `Workspace deliverable changed during upload (${next.status}).`,
            ),
          );
          return;
        }
        if (next.offset !== offset) {
          controller.error(
            new Error('Workspace deliverable chunk offset mismatch.'),
          );
          return;
        }
        const chunk = Buffer.from(next.bytesBase64, 'base64');
        if (chunk.byteLength === 0 && !next.eof) {
          controller.error(
            new Error('Workspace deliverable stream returned an empty chunk.'),
          );
          return;
        }
        if (offset + chunk.byteLength > maxContentBytes) {
          controller.error(
            new Error(
              'Workspace deliverable exceeded maximum size during upload.',
            ),
          );
          return;
        }
        offset += chunk.byteLength;
        if (chunk.byteLength > 0) {
          controller.enqueue(chunk);
        }
        if (next.eof) {
          controller.close();
        }
      },
    });
  }

  private shouldSkipUpdateOnly(workspacePath: string): boolean {
    if (this.options.trackedWorkspacePaths?.has(workspacePath)) {
      return false;
    }
    if (this.options.untrackedWorkspacePaths?.has(workspacePath)) {
      return true;
    }
    if (!this.options.skipUpdateOnlyWhenUntracked) {
      return false;
    }
    return Boolean(this.options.trackedWorkspacePaths);
  }

  private markTracked(
    deliverables: readonly ManagedDeliverableRecord[],
    ...fallbackWorkspacePaths: Array<string | undefined>
  ): void {
    if (deliverables.length === 0) return;
    const tracked = this.options.trackedWorkspacePaths;
    const untracked = this.options.untrackedWorkspacePaths;
    for (const candidate of fallbackWorkspacePaths) {
      if (!candidate) continue;
      untracked?.delete(candidate);
      tracked?.add(candidate);
    }
    for (const item of deliverables) {
      if (!item.workspace_path) continue;
      untracked?.delete(item.workspace_path);
      tracked?.add(item.workspace_path);
    }
  }

  private markUntracked(workspacePath: string): void {
    this.options.trackedWorkspacePaths?.delete(workspacePath);
    const untracked = this.options.untrackedWorkspacePaths;
    if (!untracked || untracked.has(workspacePath)) return;
    if (untracked.size >= MAX_CACHED_UNTRACKED_PATHS) {
      const oldest = untracked.values().next().value;
      if (oldest !== undefined) untracked.delete(oldest);
    }
    untracked.add(workspacePath);
  }
}
