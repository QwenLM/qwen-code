/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Workspace-wide `/goal` listing — the daemon-side surface behind the Web Shell
 * "Goals" page.
 *
 * The canonical Goal runtime is session scoped and owned by each `qwen --acp`
 * child. The serve process holds no mutable copy, so this route fans out one
 * `sessionGoalGet` ext-method call per live session and collects the answers.
 *
 * A session whose child is wedged or dying rejects; those are dropped (and
 * logged) rather than failing the whole list, so one bad session can't hide the
 * others. The per-call timeout is the bridge's, and the calls run concurrently
 * (up to `PROBE_CONCURRENCY`), so a wedged child costs one timeout rather than
 * one per session.
 *
 * Controls use the canonical `POST /session/:id/goal` route. This listing stays
 * read-only and only projects each live runtime's current snapshot.
 *
 * Two surfaces share the listing: the primary `GET /goals` (bound to the
 * primary workspace, with its trust gate) and the workspace-qualified
 * `GET /workspaces/:workspace/goals`, which resolves any registered runtime
 * and requires trust — the same split the scheduled-tasks routes use, so a
 * multi-workspace Web Shell can aggregate every project's goals.
 */

import type { Application, Response } from 'express';
import type {
  BridgeSessionGoal,
  BridgeSessionSummary,
} from '@qwen-code/acp-bridge';
import type { GoalSnapshotV2 } from '@qwen-code/qwen-code-core';
import { AGENT_HOST_SESSION_SOURCE_TYPE } from '../support/runtime/agent-session-source.js';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import {
  errorMessage,
  isAcpMethodNotFoundError,
} from '../server/acp-method-not-found.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import type { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeWithLiveCompatibilityFromParam,
  sendConversationRuntimeUnavailable,
  sendDaemonDrainingError,
  sendGenerationClosedError,
  sendUntrustedWorkspaceResponse,
} from '../workspace-route-runtime.js';

/**
 * The slice of the session bridge this route needs. Narrowed to a structural
 * type so tests can stub it without the full bridge.
 */
export interface GoalsSessionBridge {
  listWorkspaceSessions(workspaceCwd: string): BridgeSessionSummary[];
  getSessionGoal(sessionId: string): Promise<BridgeSessionGoal>;
}

export type PersistedGoalReader = (
  sessionId: string,
) => Promise<GoalSnapshotV2 | 'conflict' | null | undefined>;

export interface RegisterGoalsRoutesDeps {
  boundWorkspace: string;
  bridge: GoalsSessionBridge;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
  readPersistedGoal?: PersistedGoalReader;
}

export interface RegisterWorkspaceQualifiedGoalsRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  /** Required to list a live-conversation runtime: the listing must run
   * inside the gate so a drain waits for it (and seals it with 503) instead
   * of shutting the bridge down under an in-flight probe fan-out. */
  conversationRuntimeActivity?: ConversationRuntimeActivityGate;
  readPersistedGoal?: (
    runtime: import('../workspace-registry.js').WorkspaceRuntime,
    sessionId: string,
  ) => Promise<GoalSnapshotV2 | 'conflict' | null | undefined>;
}

/**
 * Ceiling on in-flight `sessionGoalGet` probes. Each is an IPC round-trip to a
 * separate child process, so a workspace with dozens of live sessions would
 * otherwise open dozens at once every poll.
 */
const PROBE_CONCURRENCY = 10;

/**
 * `Promise.allSettled` over `items`, but with at most `limit` calls in flight.
 * Results stay index-aligned with `items` so the caller can still name the
 * session behind a rejection.
 */
async function allSettledWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<Array<PromiseSettledResult<R>>> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: 'fulfilled', value: await fn(items[index]) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  };
  // `Math.max(1, …)` so a zero limit can never leave the array sparse: the
  // caller reads `outcome.status` off every index.
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}

/** One non-terminal Goal shown on the Goals page. */
interface GoalView {
  sessionId: string;
  /** The session's label, when it has one — otherwise the client shows the id. */
  displayName: string | null;
  condition: string;
  iterations: number;
  setAt: number;
  lastReason?: string;
  /**
   * The owning session is mid-turn. For a goal session that is almost always
   * the loop working, but a manual prompt in the same session sets it too — so
   * this reports what the daemon actually knows rather than claiming to know
   * that the goal specifically is running.
   */
  hasActivePrompt: boolean;
  snapshot: BridgeSessionGoal['snapshot'];
  /**
   * True when the goal came from persisted disk state because the live engine
   * does not implement goal extension methods (`-32601`). Control mutations
   * (`POST /session/:id/goal`, `/goal/clear`) are unavailable for such rows.
   */
  readOnly?: true;
}

/** One resolved listing target: a workspace's live sessions and its bridge. */
interface GoalsListingTarget {
  workspaceCwd: string;
  bridge: GoalsSessionBridge;
  /** Re-checked before the response so a mid-list generation close 503s. */
  assertGenerationOpen?: () => void;
  /** Route name used in diagnostics, so drops are attributed to a surface. */
  routeLabel: string;
  readPersistedGoal?: PersistedGoalReader;
}

async function respondWithGoals(
  res: Response,
  target: GoalsListingTarget,
): Promise<void> {
  const {
    workspaceCwd,
    bridge,
    assertGenerationOpen,
    routeLabel,
    readPersistedGoal,
  } = target;
  try {
    assertGenerationOpen?.();
    const sessions = bridge
      .listWorkspaceSessions(workspaceCwd)
      .filter(
        (session) => session.sourceType !== AGENT_HOST_SESSION_SOURCE_TYPE,
      );
    const settled = await allSettledWithLimit(
      sessions,
      PROBE_CONCURRENCY,
      async (
        session,
      ): Promise<{
        session: (typeof sessions)[number];
        snapshot: BridgeSessionGoal['snapshot'] | null;
        readOnly?: true;
        conflict?: true;
      }> => {
        try {
          const goal = await bridge.getSessionGoal(session.sessionId);
          return { session, snapshot: goal.snapshot };
        } catch (err) {
          // Exception to the brownout rule below: when the child rejects with
          // JSON-RPC -32601 (goal ext method not implemented), fall back to
          // any persisted goal on disk under the same concurrency limit
          // instead of counting a permanent capability gap as unreachable.
          if (!isAcpMethodNotFoundError(err)) throw err;
          if (!readPersistedGoal) return { session, snapshot: null };
          let persisted: Awaited<ReturnType<PersistedGoalReader>>;
          try {
            persisted = await readPersistedGoal(session.sessionId);
          } catch (readErr) {
            if (
              readErr instanceof Error &&
              readErr.name === 'SessionTranscriptSnapshotUnavailableError'
            ) {
              persisted = await readPersistedGoal(session.sessionId);
            } else {
              throw readErr;
            }
          }
          if (persisted === 'conflict') {
            return { session, snapshot: null, conflict: true };
          }
          return { session, snapshot: persisted ?? null, readOnly: true };
        }
      },
    );

    const goals: GoalView[] = [];
    const dropped: string[] = [];
    for (const [index, outcome] of settled.entries()) {
      // A session that died between the list and the probe simply has no
      // goal to report. Dropping it keeps one bad session from hiding the
      // others, but do not drop it silently: an empty page and a page whose
      // probes all failed look identical from the client.
      if (outcome.status !== 'fulfilled') {
        const sessionId = sessions[index]?.sessionId ?? '(unknown)';
        dropped.push(`${sessionId}: ${errorMessage(outcome.reason)}`);
        continue;
      }
      const { session, snapshot, readOnly, conflict } = outcome.value;
      if (conflict) {
        dropped.push(`${session.sessionId}: session storage conflict`);
        continue;
      }
      const record = snapshot?.goal;
      if (!record || record.status === 'complete') continue;
      goals.push({
        sessionId: session.sessionId,
        displayName: session.displayName ?? null,
        condition: record.objective,
        iterations: record.turnCount,
        setAt: record.createdAt,
        ...(record.lastReason !== undefined
          ? { lastReason: record.lastReason }
          : {}),
        hasActivePrompt: session.hasActivePrompt,
        snapshot,
        ...(readOnly ? { readOnly } : {}),
      });
    }
    if (dropped.length > 0) {
      writeStderrLine(
        `qwen serve: ${routeLabel} could not probe ${dropped.length} of ${sessions.length} session(s): ${dropped.join('; ')}`,
      );
    }

    // Newest first, matching the scheduled-tasks page.
    goals.sort((a, b) => b.setAt - a.setAt);

    // `droppedCount` lets the client tell "no goals" apart from "we could not
    // ask". Without it a brownout looks like an empty workspace, and the user
    // re-creates goals that are already running.
    assertGenerationOpen?.();
    res.status(200).json({ v: 1, goals, droppedCount: dropped.length });
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    writeStderrLine(
      `qwen serve: ${routeLabel} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    res.status(500).json({
      error: 'Failed to list active goals',
      code: 'goals_read_failed',
    });
  }
}

export function registerGoalsRoutes(
  app: Application,
  deps: RegisterGoalsRoutesDeps,
): void {
  const { boundWorkspace, bridge } = deps;

  app.get('/goals', async (_req, res) => {
    if (deps.isWorkspaceTrusted?.() === false) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    const assertGenerationOpen = deps.captureGenerationAssertion?.();
    await respondWithGoals(res, {
      workspaceCwd: boundWorkspace,
      bridge,
      ...(assertGenerationOpen ? { assertGenerationOpen } : {}),
      routeLabel: 'GET /goals',
      ...(deps.readPersistedGoal
        ? { readPersistedGoal: deps.readPersistedGoal }
        : {}),
    });
  });
}

/**
 * The workspace-qualified `GET /workspaces/:workspace/goals` surface. Each
 * request resolves `:workspace` (a workspace id or absolute path) to a
 * registered runtime and requires trust before listing — the same gate the
 * other qualified routes use. Read-only, like the primary surface; the Web
 * Shell Goals page fans out over these to aggregate every project's goals.
 */
export function registerWorkspaceQualifiedGoalsRoutes(
  app: Application,
  deps: RegisterWorkspaceQualifiedGoalsRoutesDeps,
): void {
  const { workspaceRegistry } = deps;

  app.get('/workspaces/:workspace/goals', async (req, res) => {
    const runtime = resolveWorkspaceRuntimeWithLiveCompatibilityFromParam(
      workspaceRegistry,
      req,
      res,
    );
    if (!runtime) return;
    if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
    const listing = () =>
      respondWithGoals(res, {
        workspaceCwd: runtime.workspaceCwd,
        bridge: runtime.bridge,
        ...(runtime.generationGuard
          ? {
              assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
            }
          : {}),
        routeLabel: `GET /workspaces/${runtime.workspaceId}/goals`,
        ...(deps.readPersistedGoal
          ? {
              readPersistedGoal: (sessionId) =>
                deps.readPersistedGoal!(runtime, sessionId),
            }
          : {}),
      });
    if (runtime.provenance !== 'live-conversation') {
      await listing();
      return;
    }
    // Mirror the qualified scheduled-tasks surface: a Conversations listing
    // runs inside the activity gate so sealAndWait() counts it, and a sealed
    // gate answers the declared 503 instead of a partial probe page.
    const gate = deps.conversationRuntimeActivity;
    if (!gate) {
      sendConversationRuntimeUnavailable(res);
      return;
    }
    try {
      await gate.run(listing);
    } catch (err) {
      if (sendDaemonDrainingError(res, err)) return;
      throw err;
    }
  });
}
