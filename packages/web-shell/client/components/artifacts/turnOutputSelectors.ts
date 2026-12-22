import type {
  WebShellLinkedSourceArtifact,
  WebShellLinkedSourceState,
  WebShellSessionArtifact,
} from './session-artifact-contract';
import type { ACPToolCall, Message } from '../../adapters/types';
import { parseUnifiedDiff } from '../../utils/unifiedDiff';
import type {
  TurnOutputFileChange,
  TurnOutputScheduledTask,
} from './TurnOutputs';
import { scheduledTaskRuntimeKey } from '../dialogs/scheduledTasksSchedule';
import {
  isSamePath,
  isWebPreviewSnapshotArtifact,
  normalizePath,
  stripWorkspacePath,
} from './artifactUtils';

const WORKSPACE_CONTENT_SHA256_METADATA_KEY = 'qwen.workspace.sha256';
const PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY =
  'qwen.published.sourceWorkspacePath';
const PUBLISHED_SOURCE_SHA256_METADATA_KEY = 'qwen.published.sourceSha256';
const PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY =
  'qwen.published.sourceArtifactId';
const PUBLISHED_SOURCE_REVISION_METADATA_KEY = 'qwen.published.sourceRevision';

interface SnapshotSourceLink {
  workspacePath?: string;
  sourceArtifactId?: string;
  sourceSha256?: string;
  sourceRevision?: number;
}

function isTrustedWebPreviewSnapshot(
  artifact: WebShellSessionArtifact,
): boolean {
  return (
    artifact.storage === 'published' &&
    (artifact.source === undefined || artifact.source === 'tool') &&
    (artifact.kind === undefined || artifact.kind === 'html') &&
    (artifact.toolName === undefined ||
      artifact.toolName.toLowerCase() === 'artifact') &&
    isWebPreviewSnapshotArtifact(artifact)
  );
}

function getSnapshotPublishedUrl(
  artifact: WebShellSessionArtifact,
): string | undefined {
  if (!isTrustedWebPreviewSnapshot(artifact)) return undefined;
  const publishedUrl = artifact.metadata?.['publishedUrl'];
  return typeof publishedUrl === 'string' && publishedUrl.trim().length > 0
    ? publishedUrl
    : undefined;
}

function isSafeRelativeWorkspacePath(value: string): boolean {
  if (
    !value ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('\\') ||
    /^[A-Za-z]:/.test(value)
  ) {
    return false;
  }
  return !value
    .split('/')
    .some((segment) => segment === '' || segment === '.' || segment === '..');
}

function getSnapshotSourceLink(
  artifact: WebShellSessionArtifact,
): SnapshotSourceLink | undefined {
  if (!isTrustedWebPreviewSnapshot(artifact)) return undefined;
  const metadata = artifact.metadata;
  if (!metadata) return undefined;
  const rawPath = metadata[PUBLISHED_SOURCE_WORKSPACE_PATH_METADATA_KEY];
  const trimmedPath = typeof rawPath === 'string' ? rawPath.trim() : '';
  const workspacePath = isSafeRelativeWorkspacePath(trimmedPath)
    ? trimmedPath
    : undefined;
  const rawSourceArtifactId =
    metadata[PUBLISHED_SOURCE_ARTIFACT_ID_METADATA_KEY];
  const sourceArtifactId =
    typeof rawSourceArtifactId === 'string' &&
    rawSourceArtifactId.trim().length > 0
      ? rawSourceArtifactId.trim()
      : undefined;
  if (!workspacePath && !sourceArtifactId) return undefined;
  const rawSha256 = metadata[PUBLISHED_SOURCE_SHA256_METADATA_KEY];
  const sourceSha256 =
    typeof rawSha256 === 'string' && /^[0-9a-f]{64}$/.test(rawSha256)
      ? rawSha256
      : undefined;
  const rawRevision = metadata[PUBLISHED_SOURCE_REVISION_METADATA_KEY];
  const sourceRevision =
    typeof rawRevision === 'number' &&
    Number.isSafeInteger(rawRevision) &&
    rawRevision >= 1
      ? rawRevision
      : undefined;
  return {
    ...(workspacePath ? { workspacePath } : {}),
    ...(sourceArtifactId ? { sourceArtifactId } : {}),
    ...(sourceSha256 ? { sourceSha256 } : {}),
    ...(sourceRevision !== undefined ? { sourceRevision } : {}),
  };
}

function computeLinkedSourceState(
  source: WebShellSessionArtifact | undefined,
  link: SnapshotSourceLink,
): WebShellLinkedSourceState {
  if (
    !source ||
    source.status === 'missing' ||
    source.contentStatus === 'unavailable' ||
    source.contentStatus === 'none'
  ) {
    return 'missing';
  }
  if (source.status === 'changed') {
    return 'changed';
  }
  const currentSha256 =
    typeof source.metadata?.[WORKSPACE_CONTENT_SHA256_METADATA_KEY] === 'string'
      ? source.metadata[WORKSPACE_CONTENT_SHA256_METADATA_KEY]
      : undefined;
  if (link.sourceSha256 && currentSha256) {
    return currentSha256 === link.sourceSha256 ? 'current' : 'changed';
  }
  if (
    link.sourceRevision !== undefined &&
    source.revision !== undefined &&
    source.revision !== link.sourceRevision
  ) {
    return 'changed';
  }
  return 'current';
}

function getArtifactTimestampMs(artifact: WebShellSessionArtifact): number {
  const updated = artifact.updatedAt
    ? Date.parse(artifact.updatedAt)
    : Number.NaN;
  if (Number.isFinite(updated)) return updated;
  return artifact.createdAt ? Date.parse(artifact.createdAt) : Number.NaN;
}

function isNewerSameTurnSnapshot(
  candidate: WebShellSessionArtifact,
  current: WebShellSessionArtifact,
  toolCallOrder: ReadonlyMap<string, number>,
): boolean {
  const candidateTs = getArtifactTimestampMs(candidate);
  const currentTs = getArtifactTimestampMs(current);
  const candidateHasTs = Number.isFinite(candidateTs);
  const currentHasTs = Number.isFinite(currentTs);
  if (candidateHasTs && currentHasTs && candidateTs !== currentTs) {
    return candidateTs > currentTs;
  }
  const candidateOrder = candidate.toolCallId
    ? toolCallOrder.get(candidate.toolCallId)
    : undefined;
  const currentOrder = current.toolCallId
    ? toolCallOrder.get(current.toolCallId)
    : undefined;
  if (
    candidateOrder !== undefined &&
    currentOrder !== undefined &&
    candidateOrder !== currentOrder
  ) {
    return candidateOrder > currentOrder;
  }
  if (candidateHasTs !== currentHasTs) {
    return candidateHasTs;
  }
  return true;
}

function getToolCallIds(tool: ACPToolCall): string[] {
  const ids = new Set<string>();
  if (tool.callId) ids.add(tool.callId);
  if (tool.parentToolCallId) ids.add(tool.parentToolCallId);
  for (const subTool of tool.subTools ?? []) {
    for (const id of getToolCallIds(subTool)) ids.add(id);
  }
  return Array.from(ids);
}

interface RecordArtifactReference {
  turnId: string;
  callId?: string;
  workspacePath?: string;
  managedId?: string;
  url?: string;
}

export function getArtifactsByTurn(
  messages: readonly Message[],
  artifacts: readonly WebShellSessionArtifact[],
  workspaceCwd?: string,
): ReadonlyMap<string, readonly WebShellSessionArtifact[]> {
  const toolCallTurn = new Map<string, string>();
  const toolCallOrder = new Map<string, number>();
  let nextToolCallOrder = 0;
  const turnKeyByPromptId = new Map<string, string>();
  const knownTurnKeys = new Set<string>();
  const recordArtifactReferences: RecordArtifactReference[] = [];
  let currentTurnId: string | null = null;
  for (const message of messages) {
    if (message.role === 'user' || message.role === 'user_shell') {
      currentTurnId = message.id;
      knownTurnKeys.add(currentTurnId);
      const promptId = message.promptId?.trim();
      if (promptId) {
        turnKeyByPromptId.set(promptId, currentTurnId);
      }
      continue;
    }
    if (!currentTurnId) {
      currentTurnId = message.id;
      knownTurnKeys.add(currentTurnId);
    }
    const promptId = message.promptId?.trim();
    if (promptId && !turnKeyByPromptId.has(promptId)) {
      turnKeyByPromptId.set(promptId, currentTurnId);
    }
    if (message.role === 'assistant') {
      for (const artifact of message.reportedArtifacts ?? []) {
        recordArtifactReferences.push({
          turnId: currentTurnId,
          workspacePath: artifact.workspacePath,
        });
      }
    }
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      for (const id of getToolCallIds(tool)) {
        toolCallTurn.set(id, currentTurnId);
        if (!toolCallOrder.has(id)) toolCallOrder.set(id, nextToolCallOrder++);
      }
      collectRecordArtifactReferences(
        tool,
        currentTurnId,
        recordArtifactReferences,
      );
    }
  }

  const resolveAuthoritativeTurnKey = (
    serverTurnId: string | undefined,
  ): string | undefined => {
    const trimmed = serverTurnId?.trim();
    if (!trimmed) return undefined;
    return (
      turnKeyByPromptId.get(trimmed) ??
      (knownTurnKeys.has(trimmed) ? trimmed : undefined)
    );
  };

  const byTurn = new Map<string, WebShellSessionArtifact[]>();
  for (const artifact of artifacts) {
    const turnIds = new Set<string>();
    const hasAuthoritativeAttributions =
      Array.isArray(artifact.turnAttributions) &&
      artifact.turnAttributions.length > 0;
    const hasAuthoritativeTurnId =
      typeof artifact.turnId === 'string' && artifact.turnId.trim().length > 0;

    if (hasAuthoritativeAttributions) {
      for (const entry of artifact.turnAttributions!) {
        if (entry.action === 'removed') continue;
        const turnKey = resolveAuthoritativeTurnKey(entry.turnId);
        if (turnKey) turnIds.add(turnKey);
      }
    } else if (hasAuthoritativeTurnId) {
      const turnKey = resolveAuthoritativeTurnKey(artifact.turnId);
      if (turnKey) turnIds.add(turnKey);
    } else {
      // Legacy fallback for daemon artifacts without server turn attribution.
      for (const id of getRecordArtifactTurnIds(
        recordArtifactReferences,
        artifact,
        workspaceCwd,
      )) {
        turnIds.add(id);
      }
      // A workspace file's toolCallId follows its latest agent write, so it
      // joins that turn as well as the turns that recorded it.
      if (
        artifact.toolCallId &&
        (turnIds.size === 0 || artifact.storage === 'workspace')
      ) {
        const turnId = toolCallTurn.get(artifact.toolCallId);
        if (turnId) turnIds.add(turnId);
      }
    }

    for (const turnId of turnIds) {
      const list = byTurn.get(turnId);
      if (list) {
        if (!list.some((item) => item.id === artifact.id)) list.push(artifact);
      } else {
        byTurn.set(turnId, [artifact]);
      }
    }
  }
  const workspaceById = new Map<string, WebShellSessionArtifact>();
  const workspaceArtifacts: WebShellSessionArtifact[] = [];
  for (const artifact of artifacts) {
    if (artifact.storage === 'workspace' && artifact.workspacePath) {
      workspaceById.set(artifact.id, artifact);
      workspaceArtifacts.push(artifact);
    }
  }

  for (const [turnId, list] of byTurn) {
    const savedUrls = new Set<string>();
    const latestSnapshotByPublishedUrl = new Map<
      string,
      WebShellSessionArtifact
    >();
    for (const artifact of list) {
      const publishedUrl = getSnapshotPublishedUrl(artifact);
      if (!publishedUrl) continue;
      savedUrls.add(publishedUrl);
      if (artifact.clientRetained) continue;
      const current = latestSnapshotByPublishedUrl.get(publishedUrl);
      if (
        !current ||
        isNewerSameTurnSnapshot(artifact, current, toolCallOrder)
      ) {
        latestSnapshotByPublishedUrl.set(publishedUrl, artifact);
      }
    }
    const filteredList = list.filter((artifact) => {
      const publishedUrl = getSnapshotPublishedUrl(artifact);
      if (publishedUrl) {
        return (
          artifact.clientRetained === true ||
          latestSnapshotByPublishedUrl.get(publishedUrl)?.id === artifact.id
        );
      }
      return (
        isTrustedWebPreviewSnapshot(artifact) ||
        artifact.storage !== 'published' ||
        !artifact.url ||
        // Only a file:// publication is indistinguishable from its saved
        // twin: the preview cannot frame it either way. A browser-openable
        // live card opens the hosted page, so it is not a duplicate.
        /^https?:/i.test(artifact.url) ||
        !savedUrls.has(artifact.url)
      );
    });

    const consumedWorkspaceIds = new Set<string>();
    const candidateLinks = new Map<string, WebShellLinkedSourceArtifact>();
    const snapshotCountBySourceId = new Map<string, number>();
    for (const artifact of filteredList) {
      const link = getSnapshotSourceLink(artifact);
      if (!link) continue;
      let source: WebShellSessionArtifact | undefined;
      if (link.sourceArtifactId) {
        const byId = workspaceById.get(link.sourceArtifactId);
        if (
          byId &&
          (!link.workspacePath ||
            isSameWorkspacePath(
              byId.workspacePath!,
              link.workspacePath,
              workspaceCwd,
            ))
        ) {
          source = byId;
        }
        const workspacePath = source?.workspacePath ?? link.workspacePath;
        if (!workspacePath) continue;
        const targetKey = source?.id ?? link.sourceArtifactId;
        snapshotCountBySourceId.set(
          targetKey,
          (snapshotCountBySourceId.get(targetKey) ?? 0) + 1,
        );
        candidateLinks.set(artifact.id, {
          ...(source ? { artifact: source } : {}),
          workspacePath,
          sourceArtifactId: link.sourceArtifactId,
          ...(link.sourceRevision !== undefined
            ? { sourceRevision: link.sourceRevision }
            : {}),
          ...(link.sourceSha256 ? { sourceSha256: link.sourceSha256 } : {}),
          state: computeLinkedSourceState(source, link),
        });
      } else if (link.workspacePath) {
        source = workspaceArtifacts.find((candidate) =>
          isSameWorkspacePath(
            candidate.workspacePath!,
            link.workspacePath!,
            workspaceCwd,
          ),
        );
        if (!source) continue;
        snapshotCountBySourceId.set(
          source.id,
          (snapshotCountBySourceId.get(source.id) ?? 0) + 1,
        );
        candidateLinks.set(artifact.id, {
          artifact: source,
          workspacePath: source.workspacePath!,
          ...(link.sourceRevision !== undefined
            ? { sourceRevision: link.sourceRevision }
            : {}),
          ...(link.sourceSha256 ? { sourceSha256: link.sourceSha256 } : {}),
          state: computeLinkedSourceState(source, link),
        });
      }
    }

    const linkedBySnapshotId = new Map<string, WebShellLinkedSourceArtifact>();
    for (const [snapshotId, linked] of candidateLinks) {
      const targetKey = linked.artifact?.id ?? linked.sourceArtifactId;
      // If pairing is ambiguous (multiple snapshots in the same turn targeting
      // the same source), show separate entries instead of guessing.
      if (targetKey && (snapshotCountBySourceId.get(targetKey) ?? 0) > 1) {
        continue;
      }
      linkedBySnapshotId.set(snapshotId, linked);
      if (linked.artifact) {
        consumedWorkspaceIds.add(linked.artifact.id);
      }
    }

    if (linkedBySnapshotId.size === 0) {
      byTurn.set(turnId, filteredList);
      continue;
    }

    const grouped: WebShellSessionArtifact[] = [];
    for (const artifact of filteredList) {
      if (
        artifact.storage === 'workspace' &&
        consumedWorkspaceIds.has(artifact.id)
      ) {
        continue;
      }
      const linkedSource = linkedBySnapshotId.get(artifact.id);
      grouped.push(linkedSource ? { ...artifact, linkedSource } : artifact);
    }
    byTurn.set(turnId, grouped);
  }
  return byTurn;
}

function collectRecordArtifactReferences(
  tool: ACPToolCall,
  turnId: string,
  references: RecordArtifactReference[],
) {
  if (
    tool.toolName.toLowerCase() === 'record_artifact' &&
    (!tool.status || tool.status === 'completed')
  ) {
    references.push({
      turnId,
      callId: tool.callId,
      workspacePath: getStringField(tool.args, 'workspacePath'),
      managedId: getStringField(tool.args, 'managedId'),
      url: getStringField(tool.args, 'url'),
    });
  }
  for (const subTool of tool.subTools ?? []) {
    collectRecordArtifactReferences(subTool, turnId, references);
  }
}

function getRecordArtifactTurnIds(
  references: readonly RecordArtifactReference[],
  artifact: WebShellSessionArtifact,
  workspaceCwd?: string,
) {
  const turnIds = new Set<string>();
  for (const reference of references) {
    if (reference.workspacePath && artifact.workspacePath) {
      if (
        isSameWorkspacePath(
          reference.workspacePath,
          artifact.workspacePath,
          workspaceCwd,
        )
      ) {
        turnIds.add(reference.turnId);
        continue;
      }
      if (
        isSameWorkspacePathOrChild(
          reference.workspacePath,
          artifact.workspacePath,
          workspaceCwd,
        ) &&
        (!artifact.toolCallId || artifact.toolCallId === reference.callId)
      ) {
        turnIds.add(reference.turnId);
        continue;
      }
    }
    if (reference.managedId && reference.managedId === artifact.managedId) {
      turnIds.add(reference.turnId);
      continue;
    }
    if (reference.url && reference.url === artifact.url) {
      turnIds.add(reference.turnId);
    }
  }
  return turnIds;
}

export function getFileChangesByTurn(
  messages: readonly Message[],
  artifactsByTurn: ReadonlyMap<string, readonly WebShellSessionArtifact[]>,
  workspaceCwd?: string,
): ReadonlyMap<string, readonly TurnOutputFileChange[]> {
  const byTurn = new Map<string, TurnOutputFileChange[]>();
  let currentTurnId: string | null = null;
  for (const message of messages) {
    if (message.role === 'user' || message.role === 'user_shell') {
      currentTurnId = message.id;
      continue;
    }
    if (!currentTurnId) currentTurnId = message.id;
    if (message.role !== 'tool_group') continue;
    const artifactPaths = new Set(
      (artifactsByTurn.get(currentTurnId) ?? [])
        .flatMap((artifact) => [
          normalizePath(artifact.workspacePath),
          normalizePath(artifact.linkedSource?.workspacePath),
        ])
        .filter((path): path is string => Boolean(path)),
    );
    for (const tool of message.tools) {
      collectFileChanges(
        tool,
        currentTurnId,
        artifactPaths,
        byTurn,
        workspaceCwd,
      );
    }
  }
  return byTurn;
}

export interface SessionScheduledTaskLiveSnapshots {
  taskStatusById: ReadonlyMap<string, 'active' | 'paused'>;
  hasLiveDurableSnapshot: boolean;
  hasLiveSessionSnapshot: boolean;
}

export function enrichScheduledTasksByTurn(
  byTurn: ReadonlyMap<string, readonly TurnOutputScheduledTask[]>,
  live: SessionScheduledTaskLiveSnapshots,
): ReadonlyMap<string, readonly TurnOutputScheduledTask[]> {
  if (
    byTurn.size === 0 ||
    (!live.hasLiveDurableSnapshot && !live.hasLiveSessionSnapshot)
  ) {
    return byTurn;
  }
  const next = new Map<string, readonly TurnOutputScheduledTask[]>();
  for (const [turnId, items] of byTurn) {
    next.set(
      turnId,
      items.map((item) => {
        const status = live.taskStatusById.get(
          item.durable
            ? item.id
            : scheduledTaskRuntimeKey({
                scope: 'session',
                source: 'cron',
                id: item.id,
              }),
        );
        if (status) return { ...item, liveStatus: status };
        // Absence is not a cancellation event: durable filtering, a consumed
        // one-shot, an expired recurring job and task-owner changes all look
        // identical in this list. Keep the historical creation snapshot.
        return item;
      }),
    );
  }
  return next;
}

export function getScheduledTasksByTurn(
  messages: readonly Message[],
): ReadonlyMap<string, readonly TurnOutputScheduledTask[]> {
  const byTurn = new Map<string, TurnOutputScheduledTask[]>();
  let currentTurnId: string | null = null;
  for (const message of messages) {
    if (message.role === 'user' || message.role === 'user_shell') {
      currentTurnId = message.id;
      continue;
    }
    if (!currentTurnId) currentTurnId = message.id;
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      collectScheduledTasks(tool, currentTurnId, byTurn);
    }
  }
  return byTurn;
}

function collectScheduledTasks(
  tool: ACPToolCall,
  turnId: string,
  byTurn: Map<string, TurnOutputScheduledTask[]>,
) {
  const task = getScheduledTask(tool);
  if (task) {
    const list = byTurn.get(turnId);
    if (list) {
      list.push(task);
    } else {
      byTurn.set(turnId, [task]);
    }
  }
  for (const subTool of tool.subTools ?? []) {
    collectScheduledTasks(subTool, turnId, byTurn);
  }
}

function getScheduledTask(tool: ACPToolCall): TurnOutputScheduledTask | null {
  if (tool.status !== 'completed') return null;
  if (tool.toolName.toLowerCase() !== 'cron_create') return null;
  const raw = getRawOutputRecord(tool);
  if (raw?.error) return null;
  const cron = getStringField(tool.args, 'cron');
  const prompt = getStringField(tool.args, 'prompt');
  if (!cron || !prompt) return null;
  const outputText =
    getStringField(raw, 'returnDisplay') ??
    getStringField(raw, 'llmContent') ??
    (typeof tool.rawOutput === 'string' ? tool.rawOutput : undefined);
  const display = outputText ? getFirstLine(outputText) : undefined;
  const durable = getBooleanField(tool.args, 'durable') ?? false;
  const sessionMode = getStringField(tool.args, 'sessionMode');
  return {
    id: outputText ? (getCronTaskId(outputText) ?? tool.callId) : tool.callId,
    toolCallId: tool.callId,
    title: getScheduledTaskTitle(prompt),
    cron,
    prompt,
    recurring: getBooleanField(tool.args, 'recurring') ?? true,
    durable,
    ...(durable && sessionMode !== 'current' ? { unboundCreation: true } : {}),
    ...(display ? { display } : {}),
  };
}

function collectFileChanges(
  tool: ACPToolCall,
  turnId: string,
  artifactPaths: ReadonlySet<string>,
  byTurn: Map<string, TurnOutputFileChange[]>,
  workspaceCwd?: string,
) {
  const change = getFileChange(tool, artifactPaths, workspaceCwd);
  if (change) {
    const list = byTurn.get(turnId);
    if (list) {
      upsertFileChange(list, change);
    } else {
      byTurn.set(turnId, [change]);
    }
  }
  for (const subTool of tool.subTools ?? []) {
    collectFileChanges(subTool, turnId, artifactPaths, byTurn, workspaceCwd);
  }
}

function getFileChange(
  tool: ACPToolCall,
  artifactPaths: ReadonlySet<string>,
  workspaceCwd?: string,
): TurnOutputFileChange | null {
  if (tool.status !== 'completed') return null;
  const toolName = tool.toolName.toLowerCase();
  if (toolName !== 'write_file' && toolName !== 'edit') return null;
  const filePath = getToolFilePath(tool);
  if (!filePath) return null;
  const normalizedPath = normalizePath(filePath);
  const status = inferFileChangeStatus(tool);
  const diffs = getFileChangeDiffs(tool);
  const lineStats = getFileChangeLineStats(diffs);
  return {
    path: filePath,
    status,
    toolCallId: tool.callId,
    isArtifact: Array.from(artifactPaths).some((artifactPath) =>
      isSameWorkspacePath(normalizedPath, artifactPath, workspaceCwd),
    ),
    ...(lineStats
      ? { additions: lineStats.additions, deletions: lineStats.deletions }
      : {}),
    diffs,
  };
}

export function getToolFilePath(tool: ACPToolCall): string | undefined {
  const fromArgs = getStringContentField(
    tool.args,
    'file_path',
    'filePath',
    'path',
  );
  if (fromArgs !== undefined && fromArgs.length > 0) return fromArgs;
  for (const content of tool.content ?? []) {
    if (content.path) return content.path;
  }
  return tool.locations?.[0]?.file;
}

function getStringField(
  record: Record<string, unknown> | undefined,
  ...keys: string[]
): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function getStringContentField(
  record: Record<string, unknown> | undefined,
  ...keys: string[]
): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function inferFileChangeStatus(
  tool: ACPToolCall,
): TurnOutputFileChange['status'] {
  if (tool.toolName.toLowerCase() === 'write_file') return 'created';
  const raw = getRawOutputRecord(tool);
  const output = (getStringField(raw, 'returnDisplay') ?? '').toLowerCase();
  if (
    output.includes('created new file') ||
    output.includes('successfully created') ||
    output.includes('created and wrote')
  ) {
    return 'created';
  }
  return 'modified';
}

function getFileChangeLineStats(diffs: TurnOutputFileChange['diffs']):
  | {
      additions: number;
      deletions: number;
    }
  | undefined {
  const fullDiff = getFinalFullContentDiff(diffs);
  if (fullDiff) return countChangedLines(fullDiff.oldText, fullDiff.newText);
  if (diffs.length === 0) return undefined;
  const total = { additions: 0, deletions: 0 };
  for (const diff of diffs) {
    const stats = diff.fullContent
      ? countChangedLines(diff.oldText, diff.newText)
      : diff.fileDiff
        ? parseUnifiedDiff(diff.fileDiff)
        : undefined;
    if (!stats) return undefined;
    total.additions += stats.additions;
    total.deletions += stats.deletions;
  }
  return total;
}

function getFileChangeDiffs(tool: ACPToolCall): TurnOutputFileChange['diffs'] {
  const raw = getRawOutputRecord(tool);
  const originalContent = getStringContentField(raw, 'originalContent');
  const newContent = getStringContentField(raw, 'newContent');
  if (originalContent !== undefined || newContent !== undefined) {
    return [
      {
        oldText: originalContent ?? '',
        newText: newContent ?? '',
        fileDiff: getStringField(raw, 'fileDiff'),
        fullContent: true,
      },
    ];
  }
  const fileDiff = getStringField(raw, 'fileDiff');
  if (fileDiff) return [{ oldText: '', newText: '', fileDiff }];

  const diffs = [];
  for (const content of tool.content ?? []) {
    if (content.type !== 'diff') continue;
    diffs.push({
      oldText: content.oldText ?? '',
      newText: content.newText ?? '',
    });
  }
  if (diffs.length > 0) return diffs;
  if (tool.toolName.toLowerCase() === 'write_file') {
    const newText = getStringContentField(tool.args, 'content', 'newText');
    return newText !== undefined
      ? [{ oldText: '', newText, fullContent: true }]
      : [];
  }
  return [];
}

function getRawOutputRecord(
  tool: ACPToolCall,
): Record<string, unknown> | undefined {
  return tool.rawOutput && typeof tool.rawOutput === 'object'
    ? (tool.rawOutput as Record<string, unknown>)
    : undefined;
}

function getBooleanField(
  record: Record<string, unknown> | undefined,
  key: string,
) {
  const value = record?.[key];
  return typeof value === 'boolean' ? value : undefined;
}

function getFirstLine(text: string) {
  return text
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .find(Boolean);
}

function getCronTaskId(text: string) {
  const match = text.match(
    /\bScheduled\s+(?:(?:recurring job|one-shot task)\s+([a-z0-9_-]+)\b|([a-z0-9_-]+)\s*\()/i,
  );
  return match?.[1] ?? match?.[2];
}

function getScheduledTaskTitle(prompt: string) {
  const firstLine = getFirstLine(prompt) ?? prompt.trim();
  return firstLine.length > 36 ? `${firstLine.slice(0, 36)}...` : firstLine;
}

function upsertFileChange(
  list: TurnOutputFileChange[],
  change: TurnOutputFileChange,
) {
  const normalizedChangePath = normalizePath(change.path);
  const index = list.findIndex(
    (existing) => normalizePath(existing.path) === normalizedChangePath,
  );
  if (index < 0) {
    list.push(change);
    return;
  }
  const existing = list[index]!;
  const {
    additions: _existingAdditions,
    deletions: _existingDeletions,
    ...existingWithoutLineStats
  } = existing;
  const diffs = mergeFileDiffs(existing.diffs, change.diffs);
  const lineStats = getFileChangeLineStats(diffs);
  list[index] = {
    ...existingWithoutLineStats,
    status:
      existing.status === 'created' || change.status === 'created'
        ? 'created'
        : 'modified',
    isArtifact: existing.isArtifact || change.isArtifact,
    ...(lineStats
      ? { additions: lineStats.additions, deletions: lineStats.deletions }
      : {}),
    diffs,
  };
}

function mergeFileDiffs(
  existingDiffs: TurnOutputFileChange['diffs'],
  nextDiffs: TurnOutputFileChange['diffs'],
): TurnOutputFileChange['diffs'] {
  const diffs = [...existingDiffs, ...nextDiffs];
  if (!diffs.every((diff) => diff.fullContent)) return diffs;
  const firstFullDiff = diffs[0];
  const lastFullDiff = diffs.at(-1);
  if (!firstFullDiff || !lastFullDiff) return diffs;
  return [
    {
      oldText: firstFullDiff.oldText,
      newText: lastFullDiff.newText,
      fullContent: true,
    },
  ];
}

function getFinalFullContentDiff(diffs: TurnOutputFileChange['diffs']) {
  const finalDiff = diffs.at(-1);
  return finalDiff?.fullContent ? finalDiff : undefined;
}

// Counts changed lines as a multiset difference rather than an exact LCS
// alignment: O(n+m) is fast enough for any file size (a 1000-line LCS is
// already ~1M comparisons), and for display stats it only miscounts when
// identical lines move to a different position.
function countChangedLines(oldText: string, newText: string) {
  const oldLines = splitDiffLines(oldText);
  const newLines = splitDiffLines(newText);
  const oldLineCounts = new Map<string, number>();
  for (const line of oldLines) {
    oldLineCounts.set(line, (oldLineCounts.get(line) ?? 0) + 1);
  }
  let commonLines = 0;
  for (const line of newLines) {
    const count = oldLineCounts.get(line) ?? 0;
    if (count > 0) {
      commonLines++;
      oldLineCounts.set(line, count - 1);
    }
  }
  return {
    additions: newLines.length - commonLines,
    deletions: oldLines.length - commonLines,
  };
}

function splitDiffLines(text: string) {
  if (!text) return [];
  return text.replace(/\r?\n$/, '').split(/\r\n|\r|\n/);
}

function isSameWorkspacePath(
  left: string,
  right: string,
  workspaceCwd?: string,
) {
  return isSamePath(left, right, workspaceCwd);
}

function isSameWorkspacePathOrChild(
  parent: string,
  child: string,
  workspaceCwd?: string,
) {
  if (isSamePath(parent, child, workspaceCwd)) {
    return true;
  }
  const normalizedParent = stripWorkspacePath(parent, workspaceCwd);
  const normalizedChild = stripWorkspacePath(child, workspaceCwd);
  return (
    Boolean(normalizedParent) &&
    normalizedChild.startsWith(`${normalizedParent}/`)
  );
}
