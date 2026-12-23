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

function normalizeExactArtifactRef(value: string): string {
  return value.trim().replace(/^\.\//, '');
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
    if (!/[A-Za-z0-9_.-]/.test(before) && !/[A-Za-z0-9_.]/.test(after)) {
      return true;
    }
    startIndex = idx + 1;
  }
  return false;
}

type UniqueArtifactLookup = Map<string, DaemonSessionArtifact | null>;

function addUniqueArtifactKey(
  map: UniqueArtifactLookup,
  key: string | undefined,
  artifact: DaemonSessionArtifact,
): void {
  if (!key) return;
  const existing = map.get(key);
  if (existing === undefined) {
    map.set(key, artifact);
  } else if (existing !== null && existing.id !== artifact.id) {
    map.set(key, null);
  }
}

function resolveUniqueLookup(
  lookups: readonly [UniqueArtifactLookup, string | undefined][],
): { artifact?: DaemonSessionArtifact; ambiguous: boolean } {
  for (const [map, key] of lookups) {
    if (!key) continue;
    const hit = map.get(key);
    if (hit === null) return { ambiguous: true };
    if (hit !== undefined) return { artifact: hit, ambiguous: false };
  }
  return { ambiguous: false };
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

  const byExactId: UniqueArtifactLookup = new Map();
  const byExactPath: UniqueArtifactLookup = new Map();
  const byExactLabel: UniqueArtifactLookup = new Map();
  const byExactBasename: UniqueArtifactLookup = new Map();
  const byFoldedId: UniqueArtifactLookup = new Map();
  const byFoldedPath: UniqueArtifactLookup = new Map();
  const byFoldedLabel: UniqueArtifactLookup = new Map();
  const byFoldedBasename: UniqueArtifactLookup = new Map();
  const searchableTexts: Array<{
    artifact: DaemonSessionArtifact;
    exactDisplayName: string;
    exactTitle: string;
    foldedDisplayName: string;
    foldedTitle: string;
  }> = [];

  for (const artifact of artifacts) {
    const exactId = artifact.id.trim();
    addUniqueArtifactKey(byExactId, exactId, artifact);
    addUniqueArtifactKey(byFoldedId, exactId.toLowerCase(), artifact);

    const exactDisplayName = normalizeExactArtifactRef(
      artifactDisplayName(artifact),
    );
    const exactTitle = normalizeExactArtifactRef(artifact.title ?? '');
    const exactWorkspacePath = normalizeExactArtifactRef(
      artifact.workspacePath ?? '',
    );
    const exactWorkspaceBasename = exactWorkspacePath.includes('/')
      ? exactWorkspacePath.split('/').at(-1)
      : undefined;

    addUniqueArtifactKey(byExactPath, exactWorkspacePath, artifact);
    addUniqueArtifactKey(
      byFoldedPath,
      exactWorkspacePath.toLowerCase(),
      artifact,
    );

    for (const label of [exactDisplayName, exactTitle]) {
      addUniqueArtifactKey(byExactLabel, label, artifact);
      addUniqueArtifactKey(byFoldedLabel, label.toLowerCase(), artifact);
    }

    addUniqueArtifactKey(byExactBasename, exactWorkspaceBasename, artifact);
    addUniqueArtifactKey(
      byFoldedBasename,
      exactWorkspaceBasename?.toLowerCase(),
      artifact,
    );

    searchableTexts.push({
      artifact,
      exactDisplayName,
      exactTitle,
      foldedDisplayName: exactDisplayName.toLowerCase(),
      foldedTitle: exactTitle.toLowerCase(),
    });
  }

  const matched: DaemonSessionArtifact[] = [];
  const seenIds = new Set<string>();

  for (const ref of artifactRefs) {
    const exact = normalizeExactArtifactRef(ref);
    if (!exact) continue;
    const folded = exact.toLowerCase();
    const exactBasename = exact.includes('/')
      ? exact.split('/').at(-1)
      : undefined;
    const foldedBasename = exactBasename?.toLowerCase();

    const lookup = resolveUniqueLookup([
      [byExactId, exact],
      [byExactPath, exact],
      [byExactLabel, exact],
      [byFoldedId, folded],
      [byFoldedPath, folded],
      [byFoldedLabel, folded],
      [byExactBasename, exact],
      [byExactBasename, exactBasename],
      [byFoldedBasename, folded],
      [byFoldedBasename, foldedBasename],
    ]);

    let artifact = lookup.artifact;
    if (!artifact && !lookup.ambiguous) {
      const exactToken =
        exactBasename && isFilenameRef(exactBasename)
          ? exactBasename
          : isFilenameRef(exact)
            ? exact
            : undefined;
      if (exactToken) {
        const exactMatches = searchableTexts.filter(
          (entry) =>
            containsFilenameToken(entry.exactDisplayName, exactToken) ||
            containsFilenameToken(entry.exactTitle, exactToken),
        );
        if (exactMatches.length === 1) {
          artifact = exactMatches[0]!.artifact;
        } else if (exactMatches.length === 0) {
          const foldedToken = exactToken.toLowerCase();
          const foldedMatches = searchableTexts.filter(
            (entry) =>
              containsFilenameToken(entry.foldedDisplayName, foldedToken) ||
              containsFilenameToken(entry.foldedTitle, foldedToken),
          );
          if (foldedMatches.length === 1) {
            artifact = foldedMatches[0]!.artifact;
          }
        }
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
