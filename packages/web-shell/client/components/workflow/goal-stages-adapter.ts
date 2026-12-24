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
  return (
    stages.some((stage) => stage.status !== 'completed') &&
    !stages.some((stage) => Boolean(stage.pendingAction?.trim()))
  );
}

const normalizeRef = (value: string) => value.trim().replace(/^\.\//, '');
const basenameOf = (value: string) =>
  value.includes('/') ? value.split('/').at(-1) : undefined;
const isFilenameRef = (value: string) =>
  value.length >= 4 && value.includes('.');

function containsFilenameToken(haystack: string, filename: string): boolean {
  let start = 0;
  while (start <= haystack.length - filename.length) {
    const idx = haystack.indexOf(filename, start);
    if (idx === -1) return false;
    const before = idx === 0 ? '' : haystack[idx - 1]!;
    const after =
      idx + filename.length >= haystack.length
        ? ''
        : haystack[idx + filename.length]!;
    if (!/[A-Za-z0-9_.-]/.test(before) && !/[A-Za-z0-9_.]/.test(after)) {
      return true;
    }
    start = idx + 1;
  }
  return false;
}

type UniqueArtifactMap = Map<string, DaemonSessionArtifact | null>;

function recordUnique(
  map: UniqueArtifactMap,
  key: string | undefined,
  artifact: DaemonSessionArtifact,
): void {
  if (!key) return;
  const existing = map.get(key);
  if (existing === undefined) map.set(key, artifact);
  else if (existing !== null && existing.id !== artifact.id) map.set(key, null);
}

/**
 * Matches stage `artifactIds` entries against session artifacts with strict
 * exact-match precedence before unique case-insensitive fallbacks, rejecting
 * ambiguous collisions instead of silently opening the wrong artifact.
 */
export function matchStageArtifacts(
  artifactRefs: readonly string[],
  artifacts: readonly DaemonSessionArtifact[],
): DaemonSessionArtifact[] {
  if (artifactRefs.length === 0 || artifacts.length === 0) return [];

  // Tiers 0..2: exact id/path/label; 3..5: folded id/path/label;
  // 6..7: exact/folded workspace basename.
  const tiers: UniqueArtifactMap[] = Array.from({ length: 8 }, () => new Map());
  const indexKey = (
    exactTier: number,
    foldedTier: number,
    key: string | undefined,
    artifact: DaemonSessionArtifact,
  ) => {
    if (!key) return;
    recordUnique(tiers[exactTier]!, key, artifact);
    recordUnique(tiers[foldedTier]!, key.toLowerCase(), artifact);
  };

  const labels = artifacts.map((artifact) => {
    const display = normalizeRef(artifactDisplayName(artifact));
    const title = normalizeRef(artifact.title ?? '');
    const path = normalizeRef(artifact.workspacePath ?? '');
    indexKey(0, 3, artifact.id.trim(), artifact);
    indexKey(1, 4, path, artifact);
    indexKey(2, 5, display, artifact);
    indexKey(2, 5, title, artifact);
    indexKey(6, 7, basenameOf(path), artifact);
    return {
      artifact,
      exact: [display, title],
      folded: [display.toLowerCase(), title.toLowerCase()],
    };
  });

  const matched: DaemonSessionArtifact[] = [];
  const seenIds = new Set<string>();

  for (const ref of artifactRefs) {
    const exact = normalizeRef(ref);
    if (!exact) continue;
    const folded = exact.toLowerCase();
    const exactBase = basenameOf(exact);
    const foldedBase = exactBase?.toLowerCase();

    let artifact: DaemonSessionArtifact | undefined;
    let ambiguous = false;
    const probes: readonly [number, string | undefined][] = [
      [0, exact],
      [1, exact],
      [2, exact],
      [3, folded],
      [4, folded],
      [5, folded],
      [6, exact],
      [6, exactBase],
      [7, folded],
      [7, foldedBase],
    ];
    for (const [tier, key] of probes) {
      if (!key) continue;
      const hit = tiers[tier]!.get(key);
      if (hit === null) {
        ambiguous = true;
        break;
      }
      if (hit !== undefined) {
        artifact = hit;
        break;
      }
    }

    if (!artifact && !ambiguous) {
      const token =
        exactBase && isFilenameRef(exactBase)
          ? exactBase
          : isFilenameRef(exact)
            ? exact
            : undefined;
      if (token) {
        const findUnique = (foldedMode: boolean) => {
          const needle = foldedMode ? token.toLowerCase() : token;
          return labels.filter((entry) =>
            (foldedMode ? entry.folded : entry.exact).some((text) =>
              containsFilenameToken(text, needle),
            ),
          );
        };
        const hits = findUnique(false);
        const resolved = hits.length > 0 ? hits : findUnique(true);
        if (resolved.length === 1) artifact = resolved[0]!.artifact;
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
    const list = [
      ...new Set(
        stage.blockedBy.filter((id) => id !== stage.id && validIds.has(id)),
      ),
    ];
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
    if (needsAttention) pendingActionStageIds.add(stage.id);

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
