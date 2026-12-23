import type {
  DaemonSessionArtifact,
  DaemonSessionGoalStage,
  GoalSnapshotV2,
  GoalStatus,
} from '@qwen-code/sdk/daemon';
import type { TodoItem } from '../../adapters/types';
import { artifactDisplayName } from '../artifacts/artifactUtils';

export interface GoalStageDetail {
  description: string;
  summary?: string;
  artifactIds: readonly string[];
  pendingAction?: string;
  needsAttention: boolean;
}

export interface AdaptedGoalStages {
  todos: TodoItem[];
  stageDetails: ReadonlyMap<string, GoalStageDetail>;
  pendingActionStageIds: ReadonlySet<string>;
}

export interface AdaptGoalStagesOptions {
  goalStatus?: GoalStatus | null;
}

/**
 * Omits `pendingAction` on stages whose exact pending-action text has already
 * been confirmed by the user in this session so confirmation banners dismiss
 * immediately while the follow-up turn runs. A later distinct `pendingAction`
 * on the same stage is never suppressed.
 */
export function stripAcknowledgedPendingActions(
  stages: readonly DaemonSessionGoalStage[],
  acknowledgedByStageId: Readonly<Record<string, string>>,
): DaemonSessionGoalStage[] {
  if (stages.length === 0 || Object.keys(acknowledgedByStageId).length === 0) {
    return [...stages];
  }
  let changed = false;
  const next = stages.map((stage) => {
    const pending = stage.pendingAction?.trim();
    const acknowledged = acknowledgedByStageId[stage.id]?.trim();
    if (pending && acknowledged && pending === acknowledged) {
      changed = true;
      const copy = { ...stage };
      delete copy.pendingAction;
      return copy;
    }
    return stage;
  });
  return changed ? next : [...stages];
}

/**
 * Drops acknowledged entries once the daemon no longer reports that exact
 * `pendingAction` on disk, so re-asking the same confirmation in a later cycle
 * works cleanly.
 */
export function pruneAcknowledgedPendingActions(
  acknowledgedByStageId: Readonly<Record<string, string>>,
  stages: readonly DaemonSessionGoalStage[],
): Record<string, string> {
  const entries = Object.entries(acknowledgedByStageId);
  if (entries.length === 0) return {};
  const currentByStageId = new Map<string, string>();
  for (const stage of stages) {
    const pending = stage.pendingAction?.trim();
    if (pending) currentByStageId.set(stage.id, pending);
  }
  const pruned: Record<string, string> = {};
  for (const [stageId, acknowledged] of entries) {
    const trimmed = acknowledged.trim();
    if (trimmed && currentByStageId.get(stageId) === trimmed) {
      pruned[stageId] = trimmed;
    }
  }
  return pruned;
}

export type AutoResumeGoalSnapshot = Pick<
  NonNullable<GoalSnapshotV2['goal']>,
  'goalId' | 'revision' | 'status'
>;

export interface AutoResumeGoalAfterConfirmationInput {
  beforeGoal: AutoResumeGoalSnapshot | null | undefined;
  afterGoal: AutoResumeGoalSnapshot | null | undefined;
  stages: readonly Pick<DaemonSessionGoalStage, 'status' | 'pendingAction'>[];
}

/**
 * Decides whether the client should resume a `blocked`/`paused` Goal after a
 * user's confirmation prompt settles. Resumes only when the model did not
 * advance/complete/re-block the Goal itself (identical `goalId` + `revision`),
 * incomplete stages remain, and no stage carries a new `pendingAction`.
 */
export function shouldAutoResumeGoalAfterConfirmation({
  beforeGoal,
  afterGoal,
  stages,
}: AutoResumeGoalAfterConfirmationInput): boolean {
  if (!beforeGoal || !afterGoal) return false;
  if (
    beforeGoal.goalId !== afterGoal.goalId ||
    beforeGoal.revision !== afterGoal.revision
  ) {
    return false;
  }
  if (afterGoal.status !== 'blocked' && afterGoal.status !== 'paused') {
    return false;
  }
  if (!stages.some((stage) => stage.status !== 'completed')) {
    return false;
  }
  if (stages.some((stage) => Boolean(stage.pendingAction?.trim()))) {
    return false;
  }
  return true;
}

function normalizeArtifactRef(value: string): string {
  return value.trim().replace(/^\.\//, '').toLowerCase();
}

function isFilenameRef(value: string): boolean {
  return value.length >= 4 && value.includes('.');
}

function containsFilenameToken(haystack: string, filename: string): boolean {
  let startIndex = 0;
  while (startIndex <= haystack.length - filename.length) {
    const idx = haystack.indexOf(filename, startIndex);
    if (idx === -1) return false;
    const before = idx === 0 ? '' : haystack[idx - 1]!;
    const after =
      idx + filename.length >= haystack.length
        ? ''
        : haystack[idx + filename.length]!;
    if (!/[a-z0-9_.-]/.test(before) && !/[a-z0-9_.]/.test(after)) {
      return true;
    }
    startIndex = idx + 1;
  }
  return false;
}

/**
 * Matches stage `artifactIds` entries against session artifacts by exact ID,
 * display filename, workspace path basename, title, or delimited filename
 * token inside title/display name (case-insensitive, deduplicated by artifact
 * ID) so stage deliverables link even when the model records a filename or
 * titled label alongside or instead of the opaque artifact ID.
 */
export function matchStageArtifacts(
  artifactRefs: readonly string[],
  artifacts: readonly DaemonSessionArtifact[],
): DaemonSessionArtifact[] {
  if (artifactRefs.length === 0 || artifacts.length === 0) return [];

  const byId = new Map<string, DaemonSessionArtifact>();
  const byFallbackKey = new Map<string, DaemonSessionArtifact>();
  const searchableTexts: Array<{
    artifact: DaemonSessionArtifact;
    displayName: string;
    title: string;
  }> = [];

  for (const artifact of artifacts) {
    const idKey = artifact.id.trim().toLowerCase();
    if (idKey && !byId.has(idKey)) {
      byId.set(idKey, artifact);
    }

    const displayName = normalizeArtifactRef(artifactDisplayName(artifact));
    const title = normalizeArtifactRef(artifact.title ?? '');
    const workspacePath = normalizeArtifactRef(artifact.workspacePath ?? '');
    const workspaceBasename = workspacePath.includes('/')
      ? workspacePath.split('/').at(-1)
      : undefined;

    searchableTexts.push({ artifact, displayName, title });

    for (const key of [displayName, title, workspacePath, workspaceBasename]) {
      if (key && !byFallbackKey.has(key)) {
        byFallbackKey.set(key, artifact);
      }
    }
  }

  const matched: DaemonSessionArtifact[] = [];
  const seenIds = new Set<string>();

  for (const ref of artifactRefs) {
    const normalized = normalizeArtifactRef(ref);
    if (!normalized) continue;
    const basename = normalized.includes('/')
      ? normalized.split('/').at(-1)
      : undefined;
    let artifact =
      byId.get(normalized) ??
      byFallbackKey.get(normalized) ??
      (basename ? byFallbackKey.get(basename) : undefined);

    if (!artifact) {
      const token =
        basename && isFilenameRef(basename)
          ? basename
          : isFilenameRef(normalized)
            ? normalized
            : undefined;
      if (token) {
        artifact = searchableTexts.find(
          (entry) =>
            containsFilenameToken(entry.displayName, token) ||
            containsFilenameToken(entry.title, token),
        )?.artifact;
      }
    }

    if (artifact && !seenIds.has(artifact.id)) {
      seenIds.add(artifact.id);
      matched.push(artifact);
    }
  }

  return matched;
}

export function adaptGoalStages(
  stages: readonly DaemonSessionGoalStage[],
  options?: AdaptGoalStagesOptions,
): AdaptedGoalStages {
  const validIds = new Set(stages.map((stage) => stage.id));
  const blockedByById = new Map<string, string[]>();

  for (const stage of stages) {
    const list: string[] = [];
    const seen = new Set<string>();
    for (const depId of stage.blockedBy) {
      if (depId === stage.id || !validIds.has(depId) || seen.has(depId)) {
        continue;
      }
      seen.add(depId);
      list.push(depId);
    }
    blockedByById.set(stage.id, list);
  }

  // Synthesize missing inverse edges from `blocks` so downstream DAG arrows and
  // `Depends on` / `Unblocks` links appear even when only one side was persisted.
  for (const stage of stages) {
    for (const targetId of stage.blocks) {
      if (targetId === stage.id || !validIds.has(targetId)) continue;
      const targetBlockedBy = blockedByById.get(targetId);
      if (targetBlockedBy && !targetBlockedBy.includes(stage.id)) {
        targetBlockedBy.push(stage.id);
      }
    }
  }

  const goalComplete = options?.goalStatus === 'complete';
  const todos: TodoItem[] = [];
  const stageDetails = new Map<string, GoalStageDetail>();
  const pendingActionStageIds = new Set<string>();

  for (const stage of stages) {
    const blockedBy = blockedByById.get(stage.id) ?? [];
    todos.push({
      id: stage.id,
      content: stage.subject,
      status: stage.status,
      ...(blockedBy.length > 0 ? { blockedBy } : {}),
    });

    const summary = stage.summary?.trim() || undefined;
    const pendingAction = stage.pendingAction?.trim() || undefined;
    const artifactIds = (stage.artifactIds ?? [])
      .map((id) => id.trim())
      .filter(Boolean);
    const needsAttention = !goalComplete && pendingAction !== undefined;
    if (needsAttention) {
      pendingActionStageIds.add(stage.id);
    }

    stageDetails.set(stage.id, {
      description: stage.description,
      ...(summary ? { summary } : {}),
      artifactIds,
      ...(pendingAction ? { pendingAction } : {}),
      needsAttention,
    });
  }

  return { todos, stageDetails, pendingActionStageIds };
}
