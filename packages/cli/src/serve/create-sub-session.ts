/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon-host handler for sub-session spawn requests.
 *
 * A child sends a `create-sub-session` `extMethod` request UP to the daemon (see
 * `BridgeOptions.onCreateSubSession`) — either from the `create_sub_session` tool
 * inside an agent turn, or from the ACP session's `isolated` scheduled-task
 * dispatch. This handler spawns a FRESH top-level sub-session, runs the prompt in
 * it (`spawnOrAttach` thread scope → `sendPrompt`), and RETURNS a result.
 *
 * Completion modes:
 *  - `'sent'`      — dispatch the prompt and return `{ sessionId }` immediately;
 *                    the sub-session keeps running and is idle-reaped later.
 *                    A background event-stream subscription holds the concurrency
 *                    slot until the turn finishes (or `stop()` aborts it), so the
 *                    per-caller cap stays meaningful for fire-and-forget runs.
 *                    Live Voice launchers additionally deliver a completion
 *                    notification to the parent session, triggering an automatic
 *                    follow-up turn. Other callers retain fire-and-forget behavior.
 *  - `'first-turn'`— subscribe to the sub-session's event stream, accumulate its
 *                    `agent_message_chunk` text until `turn_complete`/`turn_error`
 *                    (correlated on `promptId`), and return it. `sendPrompt`'s
 *                    promise only carries `stopReason` (no text), so the result
 *                    must come from the stream. `stop()` aborts the subscription
 *                    via a composed `AbortSignal`; the sub-session's turn itself
 *                    is NOT cancelled (sendPrompt has no abort seam) and will
 *                    complete or be idle-reaped independently.
 *
 * The sub-session is fire-and-forget w.r.t. lifecycle: it is NOT kept resident,
 * so once idle the bridge's reaper closes it; its transcript persists.
 *
 * Roster hygiene on top of that, opt-in via
 * `serve.subSessionCompletionTtlHours` (default `0` = keep forever): once a
 * sub-session's turn ends in a clean completion (`end_turn`), the completion
 * TTL starts its clock. When it expires, the launcher closes the live entry
 * (if the reaper has not already) and removes the persisted transcript/catalog
 * row that would otherwise keep the finished thread in the session list
 * forever. Removal is an allowlist: failed and cancelled turns keep their
 * diagnostic transcripts. A revived sub-session (a new prompt after completion)
 * restarts its clock from the latest activity; running sub-sessions are never
 * removal candidates. After a daemon restart the launcher re-discovers this
 * workspace's persisted sub-session rows and starts their clocks from the
 * transcript's last write — but only for rows whose last persisted turn result
 * is a clean completion (`completed`/`end_turn`): the restart path reaps only
 * what it can prove clean, and a failed, cancelled, or unclassifiable transcript
 * stays with the user. Once removed, the session is not continuable.
 */

import { randomUUID } from 'node:crypto';
import fs, { lstatSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import type { DaemonSubSessionSendResult } from '@qwen-code/sdk/daemon';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { stripTerminalControlSequences } from '@qwen-code/qwen-code-core/utils/terminalSafe.js';
import {
  prefetchBridgeTranscriptTailUuid,
  withPrimedTranscriptTailUuid,
} from './prompt-terminal-ledger.js';
import {
  escapeXml,
  escapeXmlWithinBudget,
} from '@qwen-code/qwen-code-core/utils/xml.js';
import {
  APPROVAL_MODES,
  ApprovalMode,
} from '@qwen-code/qwen-code-core/config/approval-mode.js';
import {
  createWorktreeSession,
  readWorktreeSessionStrict,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { InvalidWorktreeRootError } from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import { classifyRecordedSubSessionCwd } from './sub-session-worktree-cwd.js';
import {
  createWorktreeSessionMarkerExclusive,
  GitWorktreeService,
  WorktreeMarkerCommittedError,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { getHeadCommit } from './server/git-branch-ops.js';
import { hashDaemonWorkspace } from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import {
  collectTrustedDeliveryMetadata,
  isValidSubSessionResultIdentity,
  readSubSessionResult,
  writeSubSessionResult,
  type SubSessionDeliverySummary,
  type SubSessionResultIdentity,
  type SubSessionUnavailableReason,
  type TrustedDeliveryMetadata,
} from './sub-session-results.js';
import {
  isBranchWorktreeCreationSupported,
  resolveBranchWorktreeBaseCheckout,
} from './branch-worktree-preparation.js';
import {
  resolveRefWorktreeBase,
  resolveSessionWorktreeBase,
} from './sub-session-worktree-base.js';
import {
  mergeSubSessionDependencies,
  DEFAULT_SUB_SESSION_QUERY_TIMEOUT_MS,
} from '@qwen-code/qwen-code-core/subSessionConstants';
import {
  readsInheritedSubSessionPolicy,
  resolveConfirmedModelChannel,
  resolveSessionModelPolicy,
} from './session-model-policy.js';
import { remoteSessionMarkdownLink } from '@qwen-code/qwen-code-core/tools/remote-session-link.js';
import type { SubSessionQuery } from '@qwen-code/qwen-code-core/subSessionConstants';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import {
  isSessionStartupConfigError,
  parseSessionStartupConfig,
} from '@qwen-code/acp-bridge/sessionStartupConfig';
import {
  ACTIVE_WORK_CLOSE_TIMEOUT_MS,
  DAEMON_INPUT_ANNOTATIONS_META_KEY,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type {
  AcpSessionBridge,
  BridgeBackgroundNotification,
  BridgeSession,
  BridgeSessionExternalRecordRequest,
  BridgeSessionSummary,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type {
  CreateSubSessionInfo,
  CreateSubSessionResult,
  ResolveSubSessionWorkspaceHandler,
} from '@qwen-code/acp-bridge/bridgeOptions';
import {
  isReservedStandaloneSessionSourceType,
  isScheduledTaskRunSource,
  SUB_SESSION_SOURCE_TYPE,
  WORKSPACE_SEND_SOURCE_TYPE,
} from '@qwen-code/acp-bridge/sessionSource';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import {
  isValidSessionId,
  normalizeSessionIdForLookup,
} from '@qwen-code/serve/support/config/session-id.js';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import {
  resolveLinkedWorkspace,
  streamLinkedLaunch,
  type DaemonLinkError,
} from './daemon-link-client.js';
import {
  readDaemonLinks as readDaemonLinkFile,
  type DaemonLink,
} from './daemon-links.js';
import type { StandaloneSessionService } from './conversations/standalone-session-service.js';
import {
  resolveSessionIdForRestore,
  type SessionArchiveCoordinator,
} from './server/session-archive.js';
import { createSessionOrganizationService } from './session-organization-helpers.js';
import {
  restoreColdWorktreeFollowUp,
  type RestoreColdWorktreeSession,
} from './sub-session-worktree-follow-up.js';
import {
  WorkspaceGenerationClosedError,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import {
  isPortableAbsolutePath,
  resolveRegisteredWorkspaceRuntimeByPathSelector,
} from './workspace-route-runtime.js';
import * as wtInit from './routes/worktree-initial-cwd.js';
import {
  buildDiskSpaceIssue,
  type DiskSpaceSnapshot,
} from './disk-space-monitor.js';
import {
  createFileSubSessionTaskRegistry,
  type OutgoingSubSessionStatus,
  type OutgoingSubSessionTask,
  type OutgoingSubSessionTrackingStatus,
  type PersistedSubSessionNotification,
  type PersistedSubSessionTask,
  type RecoveredPendingNotification,
  type SubSessionTaskRegistry,
} from './sub-session-task-registry.js';

export type {
  OutgoingSubSessionStatus,
  OutgoingSubSessionTask,
  OutgoingSubSessionTrackingStatus,
} from './sub-session-task-registry.js';

type StandaloneSubSessionService = Pick<
  StandaloneSessionService,
  'createChildWithInitialPrompt' | 'resume' | 'continueSession'
>;

const log = createDebugLogger('SUB_SESSION');

/** Default per-caller ceiling on concurrent in-flight sub-sessions. A
 * `first-turn` request holds a slot until its turn finishes; parallel tool
 * calls from one caller must not spawn unbounded sub-sessions. Over the cap
 * the request is rejected (surfaced as the tool's error), never silently
 * dropped. Overridable via `serve.maxConcurrentSubSessionsPerCaller`. */
export const MAX_CONCURRENT_SUB_SESSIONS_PER_CALLER = 16;

/**
 * Default ceiling on concurrent in-flight sub-sessions across ALL callers of
 * this workspace's launcher.
 *
 * The per-caller cap is keyed on `callerSessionId`, and the daemon can only
 * authenticate that id as "a session on this channel" — every session of a
 * workspace shares ONE child process, so nothing at the transport can prove
 * *which* of them issued the call. A child running attacker code could rotate
 * ids to open a fresh bucket per launch, or charge them to a sibling. This
 * bound does not depend on the id being honest: it holds whichever bucket the
 * launch is charged to. Overridable via
 * `serve.maxConcurrentSubSessionsTotal`.
 *
 * The default is kept below the bridge's default `maxSessions` (128): a finished sub-session
 * stays registered (idle) for up to `sessionIdleTimeoutMs`, so a total cap at
 * the session-table limit would make the next fan-out wave fail at bridge
 * admission instead of this cap, and starve interactive sessions of slots.
 */
export const MAX_CONCURRENT_SUB_SESSIONS_TOTAL = 24;

/** Wall-clock ceiling for `first-turn`: a hung sub-session turn must not block
 * the caller forever. On timeout we return whatever text accumulated so far. */
const FIRST_TURN_TIMEOUT_MS = 5 * 60_000;

/** A linked target starts its own first-turn timer before it accepts a
 * launch; this covers only the delivery of its answer. */
const LINKED_FIRST_TURN_SLACK_MS = 5_000;

const SENT_MODE_DISPATCH_TIMEOUT_MS = 30_000;

/** No-progress budget for the sent-mode background drain. Progress events
 * reset it, and waiting for input pauses it. Expiry marks tracking degraded
 * without failing the active turn; a second silent window settles the task
 * as lost contact so a hung turn cannot hold a concurrency slot forever. */
const SENT_MODE_DRAIN_TIMEOUT_MS = 30 * 60_000;

/** Bounded re-subscription budget when a sent drain loses its event stream.
 * The bridge is in-process, so a closed bus rarely reopens; replay after a
 * transient drop is retried immediately with the stored event cursor. */
const SENT_MODE_RECONNECT_DELAYS_MS: readonly number[] = [0, 0];

/** Grace after the execution promise resolves for its terminal event to
 * arrive on the stream before settling from the promise's stopReason. */
const SENT_MODE_TURN_SETTLE_GRACE_MS = 100;

/** Recovery only applies while this daemon process still owns the sent-mode
 * drain. A daemon restart loses that in-memory drain, so there is no completion
 * to redeliver until sent workers themselves gain a durable job registry. */
const RECOVERED_PARENT_NOTIFICATION_TIMEOUT_MS = 30 * 60_000;

const SENT_COMPLETION_DELIVERY_RETRY_MS = 100;
const SENT_COMPLETION_DELIVERY_MAX_RETRY_MS = 30_000;

/** The rollback watchdog bounds a closeSession that already gives the agent
 * ACTIVE_WORK_CLOSE_TIMEOUT_MS to exit, so it must strictly outlast that inner
 * timeout — two equal timers can fire in either order, and the watchdog
 * winning would skip the transcript cleanup below entirely. */
const ROLLBACK_CLOSE_WATCHDOG_SLACK_MS = 5_000;

/** Cap on returned first-turn text so a runaway sub-session can't flood the
 * caller's context. Excess is dropped with a truncation marker. */
const MAX_RESULT_CHARS = 32_000;
const MAX_QUERY_RESULTS = 128;
const MAX_QUERY_RESULT_CHARS = 8_000;

/** Agent-side validation applies to the fully serialized model text. */
const MAX_SENT_COMPLETION_MODEL_TEXT_CHARS = 32_768;

const SENT_COMPLETION_RESULT_SUFFIX = '</result></task-notification>';
const SENT_COMPLETION_RESULT_TRUNCATION_MARKER = '\n[…result truncated]';

/** Cap on the session display name (a label, not the full prompt). */
const MAX_NAME_LENGTH = 60;

/** How many parent links the depth gate remembers. Far above any
 * plausible live sub-session count (`maxSessions` defaults to 128), so eviction
 * only ever discards long-reaped sessions. */
export const MAX_TRACKED_SPAWNED_SESSIONS = 1024;

/** Default completion TTL: `0` — completed sub-sessions are kept forever
 * (the pre-TTL behavior). Auto-removal is opt-in: set
 * `serve.subSessionCompletionTtlHours` to a non-zero number of hours to
 * enable it. */
export const DEFAULT_SUB_SESSION_COMPLETION_TTL_MS = 0;

/** How far back (bytes) discovery reads a transcript's tail to find the last
 * persisted turn result. Turn results are small and are appended at turn
 * settle, so a bounded tail reaches them for any realistic transcript; a tail
 * that cannot reach one yields "unclassifiable" and the row is kept. */
const TTL_DISCOVERY_TAIL_BYTES = 1024 * 1024;

/** How often the launcher looks for expired completed sub-sessions. TTL
 * precision is not user-visible at hour scale, so a five-minute cadence keeps
 * each sweep to a handful of map lookups and (at removal) file ops. */
const COMPLETION_TTL_SWEEP_INTERVAL_MS = 5 * 60_000;

/** Reads the state/stop-reason of the transcript's last persisted turn
 * result (`turn_result` system record, appended at turn settle). Returns
 * undefined when the transcript or a turn result cannot be read: discovery
 * must then treat the row as unclassifiable and keep it, so a bounded tail
 * that cannot reach the record fails toward retention, never toward removal.
 * Scans the tail window from the end; the window's first line may be a
 * fragment of a record the bounded tail cut mid-way, and such a fragment
 * fails to parse and is skipped. Any other unparseable line is a crash
 * mid-append inside the window — the turn being judged — so the row is
 * kept. A user-role record met before any turn result means the session's
 * last turn never settled — a revival, a delivered notification or cron
 * turn, or a future turn-start shape interrupted before settle leaves such
 * a record at the tail — so the row is unclassifiable: an older result
 * must not classify it clean, or the sweep would remove a transcript with
 * an unfinished turn. The one user-role subtype that is not a turn start is
 * `agent_message`: an agent envelope does not ask for a reply (the same
 * exclusion core's interruption detection applies), so a trailing one
 * leaves the last settled result standing. A `turn_attempt` system record
 * is a turn start on its own. */
async function lastPersistedTurnOutcome(
  service: SessionService,
  sessionId: string,
): Promise<{ state?: string; stopReason?: string } | undefined> {
  let filePath: string;
  try {
    filePath = service.getSessionTranscriptPath(sessionId);
  } catch {
    return undefined;
  }
  let size: number;
  try {
    size = fs.statSync(filePath).size;
  } catch {
    return undefined;
  }
  const start = Math.max(0, size - TTL_DISCOVERY_TAIL_BYTES);
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    // EACCES after an ownership change, or the ENOENT in the stat/open
    // race: the tail cannot be read, so the row is unclassifiable — a
    // single poison row must not abort a whole discovery scan.
    return undefined;
  }
  let buffer: Buffer;
  try {
    buffer = Buffer.alloc(size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
  const lines = buffer.toString('utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      // Only the window's first line may be a fragment of a record the
      // bounded tail cut mid-way; any other unparseable line is a crash
      // mid-append inside the window, and the row is kept.
      if (i !== 0) return undefined;
      continue;
    }
    if (typeof record !== 'object' || record === null) continue;
    const typed = record as {
      type?: unknown;
      subtype?: unknown;
      systemPayload?: unknown;
    };
    if (typed.type === 'user') {
      // A bare prompt and every subtype the sender can turn into work — a
      // delivered notification or cron turn, a goal or teammate record, and
      // any future one — can start a turn, so only the reply-free agent
      // envelope is allowed through; anything else fails toward retention.
      if (typed.subtype !== 'agent_message') return undefined;
      continue;
    }
    if (typed.subtype === 'turn_attempt') {
      return undefined;
    }
    if (typed.subtype !== 'turn_result') continue;
    const payload = typed.systemPayload;
    if (typeof payload !== 'object' || payload === null) continue;
    const outcome = payload as { state?: unknown; stopReason?: unknown };
    return {
      state: typeof outcome.state === 'string' ? outcome.state : undefined,
      stopReason:
        typeof outcome.stopReason === 'string' ? outcome.stopReason : undefined,
    };
  }
  return undefined;
}

export interface SubSessionLauncher {
  /** The `onCreateSubSession` callback wired into the bridge. Returns a Promise
   * the child's tool awaits. */
  launch(info: CreateSubSessionInfo): Promise<CreateSubSessionResult>;
  resolveDestination: ResolveSubSessionWorkspaceHandler;
  /**
   * Run a launch on behalf of a caller in another workspace. The caller's
   * launcher has already run the caller-side checks; this one spawns on its
   * own bridge, under its own caps.
   */
  launchForRemoteCaller(
    info: CreateSubSessionInfo,
    caller: RemoteSubSessionCaller,
  ): Promise<CreateSubSessionResult>;
  /**
   * A person's send from a session page (`POST /session/:id/sub-sessions`).
   * Always `sent`. A person can select a local workspace directly. Across
   * a link the target still applies the same approval rules as a tool call.
   * Reachable only from the daemon route, never from the ACP child.
   */
  launchForPerson(
    request: PersonSubSessionRequest,
  ): Promise<DaemonSubSessionSendResult>;
  /**
   * The launches this session made that its page lists, newest last: the
   * `sent` launches the daemon reports back to it, and its `first-turn`
   * launches. Kept in memory, a bounded number per caller.
   */
  listOutgoing(callerSessionId: string): OutgoingSubSessionTask[];
  queryOutgoing(
    info: { callerSessionId: string } & SubSessionQuery,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>>;
  /** Stop accepting new sub-sessions (daemon shutdown). Idempotent. Aborts
   * synchronously; the returned promise settles once in-flight drains and
   * result persistence have finished. Graceful shutdown awaits it. */
  stop(reason?: 'workspace_stopped'): void | Promise<void>;
}

/** A person's send: the open session is the caller. */
export interface PersonSubSessionRequest {
  callerSessionId: string;
  prompt: string;
  daemon?: string;
  workspace?: string;
  sessionId?: string;
}

type LaunchResult = CreateSubSessionResult & DaemonSubSessionSendResult;

/** Records a listed launch on the caller's launcher. */
interface OutgoingReport {
  readonly signal: AbortSignal;
  reserve(): () => void;
  /**
   * For a launch that reports nothing back (first-turn, or a plain sent one).
   * Counted apart from `reserve`, so it never refuses a send. Undefined past
   * its own cap: the launch then runs unlisted.
   */
  reserveFirstTurn(): (() => void) | undefined;
  started(
    task: Pick<
      OutgoingSubSessionTask,
      | 'id'
      | 'sessionId'
      | 'workspaceCwd'
      | 'label'
      | 'byPerson'
      | 'daemonLink'
      | 'workspaceId'
      | 'workspaceGeneration'
    > & { promptDerivedLabel?: boolean },
    sentRecord?: BridgeSessionExternalRecordRequest,
  ): void;
  waiting(waitingForInput: boolean): void;
  tracking?(trackingStatus: OutgoingSubSessionTrackingStatus | undefined): void;
  settled(
    status: Exclude<OutgoingSubSessionStatus, 'running'>,
    result?: string,
    lostContact?: boolean,
    captureDelivery?: () => Promise<TrustedDeliveryMetadata>,
    completionNotification?: BridgeBackgroundNotification,
  ): void;
  pendingNotification?(notification: BridgeBackgroundNotification): void;
  notificationDelivered?(notification: BridgeBackgroundNotification): void;
}

type SentMessageTarget = Pick<
  OutgoingSubSessionTask,
  'id' | 'sessionId' | 'workspaceCwd' | 'label' | 'daemonLink'
>;

/** What a person sent with `/send`, as a record in the caller's conversation. */
function sentMessageRecord(
  target: SentMessageTarget,
  message: string,
): BridgeSessionExternalRecordRequest {
  const daemon = target.daemonLink;
  const link = daemon ? ` daemon="${escapeXml(daemon)}"` : '';
  const open =
    `<sent-message session="${escapeXml(target.sessionId)}" workspace="${escapeXml(target.workspaceCwd)}" task-id="${escapeXml(target.id)}"${link}>` +
    'The user sent this message to another session with /send. It is not a request to you: that session will answer it, and its reply will come to you to pass on to the user.\n';
  const close = '</sent-message>';
  const body = escapeXmlWithinBudget(
    message,
    MAX_SENT_MESSAGE_TEXT_CHARS - open.length - close.length,
  );
  return {
    kind: 'agent_mention',
    recordKey: `send:${target.id}`,
    modelText: `${open}${body.text}${close}`,
    payload: {
      displayText: truncateUtf16(message, MAX_SENT_MESSAGE_TEXT_CHARS),
      mentionedAgentIds: [],
      sentTo: {
        sessionId: target.sessionId,
        workspaceCwd: target.workspaceCwd,
        title: daemon ? `${daemon} · ${target.label}` : target.label,
      },
    },
  };
}

/** Room for a `/send` message in a record (the child's cap is 65,536). */
const MAX_SENT_MESSAGE_TEXT_CHARS = 60_000;

/**
 * Per caller: running `sent` records, running `first-turn` records, and
 * records kept; the oldest settled ones go first.
 */
export const MAX_OUTGOING_PER_CALLER = 20;

/** A refusal another daemon's launch route answers with its own code. */
export class SubSessionLaunchRefusal extends Error {
  constructor(
    readonly code:
      | 'too_many'
      | 'session_not_found'
      | 'parent_not_persisted'
      | 'unauthorized'
      | 'approval_mode_incompatible'
      | 'model_policy_rejected'
      | 'disk_space_critical',
    message: string,
  ) {
    super(message);
  }
}

/** What a target launcher needs to know about a caller in another workspace. */
export interface RemoteSubSessionCaller {
  /** Resolve the caller's confirmed channel only when the target inherits. */
  resolveParentModelChannel?: () => Promise<string | undefined>;
  /** The caller's live approval mode at admission. */
  approvalMode: ApprovalMode;
  /** Inherited automatic-memory opt-out when the parent session opted out. */
  automaticMemory?: 'off';
  /** A person sent this from the caller's page: keep the target's own mode. */
  byPerson?: boolean;
  assertCurrent(): void;
  /** Hand a `sent` completion to the caller, on the caller's own bridge. */
  deliverCompletion(
    notification: BridgeBackgroundNotification,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  releaseCompletionSlot?: () => void;
  /** Records the launch on the caller's launcher. */
  report?: OutgoingReport;
  /** Who sent it, as the target's transcript names it. */
  source?: SubSessionPromptSource;
  /**
   * A launch from another daemon. It is counted under `capKey` instead of the
   * caller session, refused unless the child's parent marker persisted, and
   * holds its slot until the turn ends rather than until the tool's wait does.
   */
  link?: { capKey: string };
}

/** The sending session, stamped on the prompt the target receives. */
interface SubSessionPromptSource {
  type: 'source';
  sessionId: string;
  workspaceCwd: string;
  title?: string;
}

function sessionTitle(
  bridge: AcpSessionBridge,
  sessionId: string,
): string | undefined {
  try {
    return bridge.getSessionSummary(sessionId).displayName?.trim() || undefined;
  } catch {
    return undefined;
  }
}

function promptSource(
  bridge: AcpSessionBridge,
  sessionId: string,
  workspaceCwd: string,
): SubSessionPromptSource {
  const title = sessionTitle(bridge, sessionId);
  return {
    type: 'source',
    sessionId,
    workspaceCwd,
    ...(title ? { title } : {}),
  };
}

/** How a launcher finds another registered workspace's launcher. */
export type SubSessionWorkspaceResolution =
  | {
      kind: 'found';
      launcher: SubSessionLauncher;
      workspaceId: string;
      workspaceCwd: string;
      workspaceGeneration: string;
      assertCurrent(): void;
    }
  | {
      kind: 'refused';
      reason: string;
      code:
        | 'not_ready'
        | 'draining'
        | 'workspace_not_found'
        | 'workspace_untrusted';
    };

/** A workspace another session or daemon can start a sub-session in. */
export interface SubSessionTargetWorkspace {
  workspaceId: string;
  workspaceCwd: string;
  displayName?: string;
}

export interface CreateSubSessionLauncherOptions {
  modelPolicyEnv?: Readonly<NodeJS.ProcessEnv>;
  /** The serve app's per-session lifecycle guard (the one archive, delete,
   * and prompt admission take). A TTL removal decides "still terminal and
   * inactive" and mutates under its exclusive lane, so a revival cannot be
   * admitted between that decision and the close/delete. Read per removal:
   * the app is built after the launcher. */
  getArchiveCoordinator?: () => SessionArchiveCoordinator | undefined;
  getBridge: () => AcpSessionBridge | undefined;
  getStandaloneSessionService?: () => StandaloneSubSessionService | undefined;
  boundWorkspace: string;
  /** Stable daemon workspace identity; defaults to the bound workspace hash. */
  workspaceId?: string;
  runtimeBaseDir?: string;
  /** Return sent-mode completions to the parent as automatic follow-up turns.
   * Enabled only for the Live conversation runtime. */
  notifySentCompletion?: boolean;
  isolatedWorkspace?: {
    materializeDirectory(sessionId: string): Promise<string>;
    discardEmptyDirectory(sessionId: string): Promise<unknown>;
  };
  /** Per-request `first-turn` wall-clock timeout; defaults to
   * {@link FIRST_TURN_TIMEOUT_MS}. Exposed for tests. */
  firstTurnTimeoutMs?: number;
  /** Sent-mode background-drain ceiling; defaults to
   * {@link SENT_MODE_DRAIN_TIMEOUT_MS}. Exposed for tests. */
  sentModeDrainTimeoutMs?: number;
  /** Named sent-mode dispatch ceiling. Exposed for tests. */
  sentModeDispatchTimeoutMs?: number;
  /** Reconnect backoff after the sent drain's event stream drops. Exposed for
   * tests. */
  sentModeReconnectDelaysMs?: readonly number[];
  /** Grace for the terminal event after `sendPrompt` settles. Exposed for
   * tests. */
  sentModeTurnSettleGraceMs?: number;
  /** Per-caller concurrency cap; defaults to
   * {@link MAX_CONCURRENT_SUB_SESSIONS_PER_CALLER}. */
  maxConcurrentPerCaller?: number;
  maxSubSessionDepth?: number;
  /** Workspace-wide concurrency cap; defaults to
   * {@link MAX_CONCURRENT_SUB_SESSIONS_TOTAL}. */
  maxConcurrentTotal?: number;
  /**
   * Resolve a request's `workspace` to that workspace's launcher. Absent
   * means this launcher cannot run sub-sessions in another workspace.
   */
  resolveWorkspace?: (selector: string) => SubSessionWorkspaceResolution;
  /** The daemons this daemon's operator linked; defaults to the link file. */
  readDaemonLinks?: () => DaemonLink[];
  /** Whether this launcher's own workspace is trusted, read per launch. */
  isTrusted?: (bridge: AcpSessionBridge) => boolean;
  /** Optional lazy resolver for the workspace's `worktree.root` setting (or fail-closed sentinel). */
  getWorktreeRoot?: () => string | undefined | Promise<string | undefined>;
  /** Completion TTL for auto-removal of finished sub-sessions; defaults to
   * {@link DEFAULT_SUB_SESSION_COMPLETION_TTL_MS} (`0` = keep forever —
   * auto-removal is opt-in). */
  completionTtlMs?: number;
  /** Disk pressure snapshot; blocks new worktree isolation at critical level. */
  getDiskSpaceSnapshot?: () => DiskSpaceSnapshot;
  /** Durable sub-session task registry; defaults from `runtimeBaseDir`. */
  taskRegistry?: SubSessionTaskRegistry;
  /**
   * Restores a cold worktree session through the daemon's normal restore
   * pipeline (admission, archive/ownership locks, strict worktree validation
   * and relocation). Absent in harnesses that do not wire the daemon runtime;
   * cold worktree follow-ups then fail closed instead of resuming in the
   * workspace root.
   */
  restoreColdWorktreeSession?: RestoreColdWorktreeSession;
}

/**
 * The daemon's index of sub-session launchers by workspace, and the two
 * readers every launcher is given: which launcher a request's `workspace`
 * names, and whether a launcher's own workspace is trusted.
 *
 * Only the registry's public list can be named, so internal and Live
 * conversation runtimes are out of reach, and only a trusted workspace can
 * be a target. Nothing falls back to another workspace.
 */
export function createSubSessionWorkspaceIndex(
  getRegistry: () => WorkspaceRegistry | undefined,
) {
  const launchers = new WeakMap<
    WorkspaceRuntime,
    { launcher: SubSessionLauncher; workspaceGeneration: string }
  >();
  const targets = (registry: WorkspaceRegistry) =>
    registry
      .list()
      .filter((runtime) => runtime.trusted && launchers.has(runtime));
  const nameable = (registry: WorkspaceRegistry): string =>
    targets(registry)
      .map((runtime) =>
        runtime.displayName
          ? `${runtime.displayName} (${runtime.workspaceCwd})`
          : runtime.workspaceCwd,
      )
      .join(', ') || 'none';
  return {
    register(runtime: WorkspaceRuntime, launcher: SubSessionLauncher): void {
      // `GET /capabilities` lists the guard id, so a browser can match it.
      launchers.set(runtime, {
        launcher,
        workspaceGeneration: runtime.generationGuard?.id ?? randomUUID(),
      });
    },
    getLauncher: (runtime: WorkspaceRuntime) =>
      launchers.get(runtime)?.launcher,
    resolve(selector: string): SubSessionWorkspaceResolution {
      const registry = getRegistry();
      if (!registry) {
        return {
          kind: 'refused',
          code: 'not_ready',
          reason: 'Workspaces are not available yet.',
        };
      }
      const runtime =
        registry.getByWorkspaceId(selector) ??
        (isPortableAbsolutePath(selector)
          ? resolveRegisteredWorkspaceRuntimeByPathSelector(registry, selector)
          : undefined);
      const registered = runtime && launchers.get(runtime);
      if (!runtime || !registered) {
        // A workspace that is draining or being replaced has no active
        // runtime; one whose launcher is not registered is still starting.
        const entry = runtime
          ? undefined
          : (registry.getEntryByWorkspaceId(selector) ??
            registry.getEntryByWorkspaceCwd(selector));
        return {
          kind: 'refused',
          code: runtime
            ? 'not_ready'
            : entry?.state === 'draining'
              ? 'draining'
              : entry && entry.state !== 'removed'
                ? 'not_ready'
                : 'workspace_not_found',
          reason: `No registered workspace matches "${selector}". Workspaces you can use: ${nameable(registry)}.`,
        };
      }
      if (!runtime.trusted) {
        return {
          kind: 'refused',
          code: 'workspace_untrusted',
          reason: `Workspace ${runtime.workspaceCwd} is not trusted. Workspaces you can use: ${nameable(registry)}.`,
        };
      }
      return {
        kind: 'found',
        ...registered,
        workspaceId: runtime.workspaceId,
        workspaceCwd: runtime.workspaceCwd,
        assertCurrent() {
          runtime.generationGuard?.assertOpen();
          if (
            registry.getByWorkspaceCwd(runtime.workspaceCwd) !== runtime ||
            launchers.get(runtime) !== registered
          ) {
            throw new WorkspaceGenerationClosedError();
          }
        },
      };
    },
    listTargets(): SubSessionTargetWorkspace[] {
      const registry = getRegistry();
      return registry
        ? targets(registry).map((runtime) => ({
            workspaceId: runtime.workspaceId,
            workspaceCwd: runtime.workspaceCwd,
            ...(runtime.displayName
              ? { displayName: runtime.displayName }
              : {}),
          }))
        : [];
    },
    isTrusted(workspaceCwd: string, bridge: AcpSessionBridge): boolean {
      const runtime = getRegistry()?.getByWorkspaceCwd(workspaceCwd);
      return (
        runtime?.bridge === bridge &&
        runtime.trusted &&
        runtime.generationGuard?.closed !== true
      );
    },
  };
}

function delegatedApprovalMode(
  caller: ApprovalMode,
  target: ApprovalMode,
): ApprovalMode {
  if (caller === target || caller === ApprovalMode.YOLO) return target;
  if (target === ApprovalMode.YOLO) return caller;
  // AUTO can approve shell commands that AUTO_EDIT would prompt for, and
  // leaving AUTO on the target restores its broad permission rules.
  if (
    target === ApprovalMode.AUTO ||
    (caller === ApprovalMode.AUTO && target === ApprovalMode.AUTO_EDIT)
  ) {
    throw new SubSessionLaunchRefusal(
      'approval_mode_incompatible',
      `Cannot combine caller approval mode "${caller}" with target mode "${target}" for cross-workspace delegation.`,
    );
  }
  if (caller === ApprovalMode.PLAN || target === ApprovalMode.PLAN) {
    return ApprovalMode.PLAN;
  }
  return ApprovalMode.DEFAULT;
}

async function readCallerSelection(
  bridge: AcpSessionBridge,
  sessionId: string,
) {
  const { state } = await bridge.getSessionContextStatus(sessionId);
  const selected = (id: string) => {
    const option = state.configOptions?.find(
      (item) =>
        item && typeof item === 'object' && 'id' in item && item.id === id,
    );
    return option && typeof option === 'object' && 'currentValue' in option
      ? option.currentValue
      : undefined;
  };
  const modelServiceId = selected('model');
  if (
    modelServiceId === undefined ||
    modelServiceId === null ||
    (typeof modelServiceId === 'string' && !modelServiceId.trim())
  ) {
    return undefined;
  }
  return parseSessionStartupConfig({
    modelServiceId,
    reasoningEffort: selected('reasoning_effort'),
  });
}

async function readApprovalMode(bridge: AcpSessionBridge, sessionId: string) {
  const assertCurrent = bridge.captureSessionApprovalModeGuard(sessionId);
  const status = await bridge.getSessionContextStatus(sessionId);
  assertCurrent();
  const { modes } = status.state;
  const modeId =
    typeof modes === 'object' && modes && 'currentModeId' in modes
      ? modes.currentModeId
      : undefined;
  return {
    mode: APPROVAL_MODES.find((mode) => mode === modeId),
    assertCurrent,
    canAcceptBackgroundNotifications:
      status.canAcceptBackgroundNotifications === true,
  };
}

type IsolatedWorkspace = NonNullable<
  CreateSubSessionLauncherOptions['isolatedWorkspace']
>;

/** A readable, control-char-free session name (the bridge's title guard rejects
 * control chars, silently dropping an unsanitized rename). */
// Unicode Bidi_Control marks — ALM (U+061C), LRM/RLM (U+200E/200F), the
// embedding/override set (U+202A..U+202E), and the isolates (U+2066..U+2069): a
// Trojan-Source-style reordering defense for the session list, mirroring the
// scheduled-task session namer. Built from a string (not a literal regex) so no
// invisible control chars appear in the source.
const BIDI_CONTROL_MARKS = new RegExp(
  '[\\u061C\\u200E\\u200F\\u202A-\\u202E\\u2066-\\u2069]',
  'g',
);

function subSessionName(label: string): string {
  const cleaned = stripTerminalControlSequences(label)
    .replace(BIDI_CONTROL_MARKS, '')
    .trim()
    .replace(/\s+/g, ' ');
  if (cleaned.length <= MAX_NAME_LENGTH) return cleaned;
  let cut = MAX_NAME_LENGTH - 1;
  const boundary = cleaned.charCodeAt(cut - 1);
  if (boundary >= 0xd800 && boundary <= 0xdbff) cut -= 1;
  return `${cleaned.slice(0, cut)}…`;
}

function sentCompletionStatus(
  stopReason: string,
): 'completed' | 'failed' | 'cancelled' {
  if (stopReason === 'end_turn') return 'completed';
  if (stopReason === 'cancelled' || stopReason === 'shutdown') {
    return 'cancelled';
  }
  return 'failed';
}

function truncateCodePoints(value: string, max: number): string {
  const codePoints = Array.from(value);
  if (codePoints.length <= max) return value;
  return `${codePoints.slice(0, Math.max(0, max - 1)).join('')}…`;
}

function truncateUtf16(value: string, max: number): string {
  if (value.length <= max) return value;
  let cut = max - 1;
  const boundary = value.charCodeAt(cut - 1);
  if (boundary >= 0xd800 && boundary <= 0xdbff) cut -= 1;
  return `${value.slice(0, cut)}…`;
}

/** How much of a person's `/send` message the reply's notification repeats. */
const MAX_PERSON_MESSAGE_CHARS = 2_000;

function formatSentCompletionModelText(prefix: string, result: string): string {
  const resultBudget = Math.max(
    0,
    MAX_SENT_COMPLETION_MODEL_TEXT_CHARS -
      prefix.length -
      SENT_COMPLETION_RESULT_SUFFIX.length,
  );
  const preview = escapeXmlWithinBudget(result, resultBudget);
  const marker = SENT_COMPLETION_RESULT_TRUNCATION_MARKER;
  const text =
    preview.truncated && marker.length <= resultBudget
      ? escapeXmlWithinBudget(result, resultBudget - marker.length).text +
        marker
      : preview.text;
  return `${prefix}${text}${SENT_COMPLETION_RESULT_SUFFIX}`;
}

function personReplySummary(statusText: string, message: string): string {
  return (
    `<summary>The user sent the message below to another session with /send. That session's turn ${escapeXml(statusText)}, and its reply is the result. Tell the user what it replied, in your own words, and anything they need to act on.</summary>` +
    `<message>${escapeXml(truncateCodePoints(message, MAX_PERSON_MESSAGE_CHARS))}</message>`
  );
}

function buildSentCompletionNotification(
  sessionId: string,
  label: string,
  result: string,
  stopReason: string,
  workspaceCwd?: string,
  taskId = sessionId,
  /**
   * The message a person sent with `/send`. Its reply comes back as a turn
   * in which the caller's model tells the person what the target said.
   */
  personMessage?: string,
  fromSession?: BridgeBackgroundNotification['fromSession'],
  sentMessageContext?: string,
): BridgeBackgroundNotification {
  const status = sentCompletionStatus(stopReason);
  const boundedStopReason = truncateCodePoints(stopReason, 128);
  const statusText =
    status === 'completed'
      ? 'completed'
      : status === 'cancelled'
        ? 'was cancelled'
        : `failed (${boundedStopReason})`;
  const sessionUrl =
    `qwen-session://${sessionId}` +
    (workspaceCwd
      ? `?${new URLSearchParams({ workspace: workspaceCwd })}`
      : '');
  const sessionLink = `[${sessionId.slice(0, 8)}](${sessionUrl})`;
  const safeResult =
    result.trim() || `No text output (stopReason: ${stopReason}).`;
  const modelTaskId = truncateCodePoints(taskId, 256);
  const modelLabel = truncateUtf16(label, 256);
  const modelTextPrefix = [
    '<task-notification>',
    `<task-id>${escapeXml(modelTaskId)}</task-id>`,
    `<status>${status}</status>`,
    personMessage === undefined
      ? `<summary>Sub-session &quot;${escapeXml(modelLabel)}&quot; ${escapeXml(statusText)}.</summary>`
      : personReplySummary(statusText, personMessage),
    // A person's reply is for the person, who has the session in the page.
    ...(personMessage === undefined
      ? [`<session-link>${escapeXml(sessionUrl)}</session-link>`]
      : []),
    '<result>',
  ].join('');
  return {
    displayText:
      personMessage === undefined
        ? `Sub-session ${sessionLink} ${statusText}.`
        : `Session ${sessionLink} replied (${statusText}).`,
    modelText: formatSentCompletionModelText(modelTextPrefix, safeResult),
    taskId,
    status,
    kind: 'agent' as const,
    ...(fromSession !== undefined ? { fromSession } : {}),
    ...(sentMessageContext !== undefined ? { sentMessageContext } : {}),
    // `subSessionName` strips bidi and control marks and trims, so a name that
    // was only those characters leaves an empty label -- which the receiving
    // gate rejects as invalid params. The acceptance wait treats that as
    // retryable and gives up 30 minutes later, so the parent's completion turn
    // never runs. An absent label is valid; an empty one is not.
    ...(modelLabel.trim() ? { label: modelLabel } : {}),
  };
}

function readLinkedCompletionResult(modelText: unknown): string | undefined {
  if (
    typeof modelText !== 'string' ||
    modelText.length > MAX_SENT_COMPLETION_MODEL_TEXT_CHARS ||
    !modelText.startsWith('<task-notification>') ||
    !modelText.endsWith(SENT_COMPLETION_RESULT_SUFFIX)
  ) {
    return undefined;
  }
  // Protocol v1 sends a serialized notification. Read only its result text.
  const resultTag = '<result>';
  const resultStart = modelText.indexOf(resultTag);
  if (resultStart === -1) return undefined;
  const encoded = modelText.slice(
    resultStart + resultTag.length,
    -SENT_COMPLETION_RESULT_SUFFIX.length,
  );
  if (encoded.includes('<')) return undefined;
  // Decode the sender's escaping once; the caller escapes again on formatting.
  return encoded
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * A completion from a linked daemon, as the caller receives it. Its session
 * lives on that daemon: the display text links there by workspace binding,
 * and nothing in it links to a session here.
 */
function linkedCompletionNotification(
  link: string,
  binding: { workspaceId: string; workspaceGeneration?: string },
  sessionId: string,
  label: string,
  remote: Record<string, unknown> | undefined,
  result: string,
  taskId = sessionId,
  personMessage?: string,
): BridgeBackgroundNotification {
  const remoteStatus = remote?.['status'];
  const status =
    remoteStatus === 'completed' ||
    remoteStatus === 'failed' ||
    remoteStatus === 'cancelled'
      ? remoteStatus
      : 'failed';
  const statusText =
    remote === undefined
      ? 'lost contact'
      : status === 'completed'
        ? 'completed'
        : status === 'cancelled'
          ? 'was cancelled'
          : 'failed';
  const modelTextPrefix = [
    '<task-notification>',
    `<task-id>${escapeXml(taskId)}</task-id>`,
    `<status>${status}</status>`,
    personMessage === undefined
      ? `<summary>Sub-session &quot;${escapeXml(label)}&quot; ${statusText}.</summary>`
      : personReplySummary(statusText, personMessage),
    `<daemon>${escapeXml(link)}</daemon>`,
    '<result>',
  ].join('');
  return {
    displayText: `Sub-session ${
      binding.workspaceGeneration
        ? remoteSessionMarkdownLink({
            daemon: link,
            sessionId,
            workspaceId: binding.workspaceId,
            workspaceGeneration: binding.workspaceGeneration,
          })
        : sessionId
    } on daemon "${link}": ${statusText}.`,
    modelText: formatSentCompletionModelText(modelTextPrefix, result),
    taskId,
    status,
    kind: 'agent',
    ...(label.trim() ? { label } : {}),
  };
}

function isBackgroundNotificationForTask(
  event: { type: string; data: unknown },
  taskId: string,
): boolean {
  if (event.type !== 'session_update') return false;
  const update = (
    event.data as
      | {
          update?: {
            _meta?: {
              source?: unknown;
              backgroundTask?: { taskId?: unknown };
            };
          };
        }
      | null
      | undefined
  )?.update;
  return (
    update?._meta?.source === 'background_notification' &&
    update._meta.backgroundTask?.taskId === taskId
  );
}

async function awaitRecoveredParentNotification(
  bridge: AcpSessionBridge,
  sessionId: string,
  notification: BridgeBackgroundNotification,
  lastEventId: number,
  eventEpoch: string,
  stopSignal: AbortSignal,
): Promise<boolean> {
  const timeoutAc = new AbortController();
  const timer = setTimeout(
    () => timeoutAc.abort(),
    RECOVERED_PARENT_NOTIFICATION_TIMEOUT_MS,
  );
  if (typeof timer.unref === 'function') timer.unref();
  const signal = AbortSignal.any([stopSignal, timeoutAc.signal]);
  let observedOwnNotification = false;

  try {
    for await (const event of bridge.subscribeEvents(sessionId, {
      lastEventId,
      epoch: eventEpoch,
      signal,
    })) {
      if (isBackgroundNotificationForTask(event, notification.taskId)) {
        observedOwnNotification = true;
      } else if (
        observedOwnNotification &&
        event.type === 'background_notification_turn_complete'
      ) {
        return true;
      }
    }
  } finally {
    clearTimeout(timer);
    timeoutAc.abort();
  }

  return false;
}

async function waitForSentCompletionRetry(
  signal: AbortSignal,
  attempt: number,
): Promise<void> {
  if (signal.aborted) throw signal.reason;
  const delay = Math.min(
    SENT_COMPLETION_DELIVERY_RETRY_MS * 2 ** attempt,
    SENT_COMPLETION_DELIVERY_MAX_RETRY_MS,
  );
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function awaitSentCompletionAcceptance(
  bridge: AcpSessionBridge,
  parentSessionId: string,
  notification: BridgeBackgroundNotification,
  stopSignal: AbortSignal,
  deadline: number,
  assertCallerCurrent?: () => void,
): Promise<'accepted' | 'missing'> {
  let lastError: unknown;
  let attempt = 0;
  while (!stopSignal.aborted) {
    assertCallerCurrent?.();
    try {
      const acknowledgement = await bridge.enqueueBackgroundNotification(
        parentSessionId,
        notification,
      );
      if (acknowledgement.accepted) return 'accepted';
    } catch (error) {
      if (error instanceof SessionNotFoundError) return 'missing';
      lastError = error;
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `Parent ${parentSessionId} did not durably accept completion for sub-session ${notification.taskId}.`,
        lastError === undefined ? undefined : { cause: lastError },
      );
    }
    await waitForSentCompletionRetry(stopSignal, attempt);
    attempt += 1;
  }
  throw stopSignal.reason;
}

async function deliverSentCompletion(
  bridge: AcpSessionBridge,
  boundWorkspace: string,
  parentSessionId: string,
  notification: BridgeBackgroundNotification,
  stopSignal: AbortSignal,
  assertCallerCurrent?: () => void,
  isolatedWorkspace?: IsolatedWorkspace,
  standaloneService?: StandaloneSubSessionService,
): Promise<void> {
  const deadline = Date.now() + RECOVERED_PARENT_NOTIFICATION_TIMEOUT_MS;
  const initialDelivery = await awaitSentCompletionAcceptance(
    bridge,
    parentSessionId,
    notification,
    stopSignal,
    deadline,
    assertCallerCurrent,
  );
  if (initialDelivery === 'accepted') return;

  assertCallerCurrent?.();
  if (standaloneService) {
    await standaloneService.resume(parentSessionId);
    let ownerBridge: AcpSessionBridge | undefined;
    let ownerSessionId = '';
    let lastEventId = 0;
    let eventEpoch = '';
    const recoveredDelivery = await standaloneService.continueSession(
      parentSessionId,
      async (runtime, canonicalSessionId) => {
        ownerBridge = runtime.bridge;
        ownerSessionId = canonicalSessionId;
        lastEventId = runtime.bridge.getSessionLastEventId(canonicalSessionId);
        eventEpoch = runtime.bridge.getSessionEventEpoch(canonicalSessionId);
        return awaitSentCompletionAcceptance(
          runtime.bridge,
          canonicalSessionId,
          notification,
          stopSignal,
          deadline,
          assertCallerCurrent,
        );
      },
    );
    if (recoveredDelivery === 'missing' || !ownerBridge || !ownerSessionId) {
      throw new SessionNotFoundError(parentSessionId);
    }
    void awaitRecoveredParentNotification(
      ownerBridge,
      ownerSessionId,
      notification,
      lastEventId,
      eventEpoch,
      stopSignal,
    ).then(
      (continuationCompleted) => {
        if (!continuationCompleted && !stopSignal.aborted) {
          writeStderrLine(
            `qwen serve: restored parent ${parentSessionId} accepted completion ` +
              `for sub-session ${notification.taskId}, but its automatic continuation ` +
              `did not reach an end-turn boundary; leaving recovery attachment for ` +
              `the idle reaper`,
          );
        }
      },
      (error) => {
        if (!stopSignal.aborted) {
          writeStderrLine(
            `qwen serve: restored parent ${parentSessionId} accepted completion ` +
              `for sub-session ${notification.taskId}, but its automatic continuation ` +
              `could not be observed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      },
    );
    return;
  }

  let restoredParent: BridgeSession | undefined;
  // Materialize before restore so the first synchronous operation after the
  // bridge registers the parent can reserve its prompt queue for relocation.
  // That keeps a concurrently arriving prompt behind the cwd change.
  const isolatedCwd = isolatedWorkspace
    ? await isolatedWorkspace.materializeDirectory(parentSessionId)
    : undefined;
  let materializedDirectoryUnused = isolatedCwd !== undefined;
  try {
    restoredParent = await bridge.resumeSession({
      sessionId: parentSessionId,
      workspaceCwd: boundWorkspace,
    });
    if (isolatedCwd !== undefined) {
      if (
        restoredParent.hasActivePrompt === true &&
        restoredParent.currentCwd !== isolatedCwd
      ) {
        throw new Error(
          'Active restored parent is outside its isolated conversation directory.',
        );
      }
      if (restoredParent.hasActivePrompt === true) {
        materializedDirectoryUnused = false;
      }
      if (restoredParent.hasActivePrompt !== true) {
        // Once relocation begins, retain the directory if the bridge throws: a
        // caller-facing timeout does not cancel the queued cwd change.
        materializedDirectoryUnused = false;
        const changed = await bridge.changeSessionCwd(parentSessionId, {
          path: isolatedCwd,
          allowedRoots: [boundWorkspace],
          managedRelocation: 'live-conversation',
        });
        if (changed.newCwd !== isolatedCwd) {
          materializedDirectoryUnused = true;
          throw new Error(
            'Restored parent workspace directory relocation was rejected.',
          );
        }
        restoredParent.currentCwd = changed.newCwd;
      }
    }
    const lastEventId = bridge.getSessionLastEventId(parentSessionId);
    const eventEpoch = bridge.getSessionEventEpoch(parentSessionId);
    const recoveredDelivery = await awaitSentCompletionAcceptance(
      bridge,
      parentSessionId,
      notification,
      stopSignal,
      deadline,
      assertCallerCurrent,
    );
    if (recoveredDelivery === 'missing') {
      throw new SessionNotFoundError(parentSessionId);
    }

    // Keep the recovery registration until the ordinary idle reaper removes it.
    // `background_notification_turn_complete` is emitted just before the child
    // finishes its notification-drain cleanup, and another worker completion may
    // already be queued behind it. An immediate detach can therefore close the
    // only restored parent underneath either operation. The bridge reaper ignores
    // stale client registrations and provides the bounded cleanup path here.
    void awaitRecoveredParentNotification(
      bridge,
      parentSessionId,
      notification,
      lastEventId,
      eventEpoch,
      stopSignal,
    ).then(
      (continuationCompleted) => {
        if (!continuationCompleted && !stopSignal.aborted) {
          writeStderrLine(
            `qwen serve: restored parent ${parentSessionId} accepted completion ` +
              `for sub-session ${notification.taskId}, but its automatic continuation ` +
              `did not reach an end-turn boundary; leaving recovery attachment for ` +
              `the idle reaper`,
          );
        }
      },
      (error) => {
        if (!stopSignal.aborted) {
          writeStderrLine(
            `qwen serve: restored parent ${parentSessionId} accepted completion ` +
              `for sub-session ${notification.taskId}, but its automatic continuation ` +
              `could not be observed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      },
    );
  } catch (error) {
    let recoveredParentClosed = false;
    if (restoredParent !== undefined) {
      try {
        if (restoredParent.hasActivePrompt === true) {
          if (restoredParent.clientId) {
            await bridge.detachClient(
              restoredParent.sessionId,
              restoredParent.clientId,
            );
          }
        } else if (restoredParent.attached) {
          if (restoredParent.clientId) {
            await bridge.detachClient(
              restoredParent.sessionId,
              restoredParent.clientId,
            );
          }
        } else {
          recoveredParentClosed = await bridge.killSession(
            restoredParent.sessionId,
            { requireZeroAttaches: true },
          );
        }
      } catch {
        recoveredParentClosed = false;
      }
    }
    if (
      isolatedWorkspace &&
      isolatedCwd !== undefined &&
      (recoveredParentClosed || materializedDirectoryUnused)
    ) {
      await isolatedWorkspace
        .discardEmptyDirectory(parentSessionId)
        .catch(() => {});
    }
    throw error;
  }
}

/** Accumulate the sub-session's first-turn text from its event stream, stopping
 * at `turn_complete`/`turn_error` for `promptId` (or a wall-clock timeout, or
 * an external shutdown signal from `stop()`). */
async function awaitFirstTurn(
  bridge: AcpSessionBridge,
  sessionId: string,
  promptId: string,
  lastEventId: number,
  timeoutMs: number,
  stopSignal?: AbortSignal,
  options?: {
    /** Count only chunks stamped with this prompt's ID. */
    requirePromptId?: boolean;
    onTimeout?: () => void;
    /** Called when the session starts or stops waiting on a permission. */
    onWaitingChange?: (waiting: boolean) => void;
    pendingPermissionIds?: readonly string[];
  },
): Promise<{ result: string; stopReason: string }> {
  const ac = new AbortController();
  // `ac.signal.aborted` cannot report whether the deadline passed: the `finally`
  // below aborts unconditionally to tear the subscription down, so by the time
  // the stopReason is computed the signal is always aborted. Record the timer
  // firing separately, or a stream that closes early (bridge teardown, WS drop)
  // is misreported as a 5-minute wall-clock timeout.
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let remaining = timeoutMs;
  let startedAt = 0;
  const armTimeout = () => {
    startedAt = Date.now();
    timer = setTimeout(() => {
      timedOut = true;
      options?.onTimeout?.();
      ac.abort();
    }, remaining);
    timer.unref();
  };
  // Compose: the subscription ends on timeout OR daemon shutdown, whichever
  // fires first. Without this, stop() cannot interrupt a first-turn await and
  // shutdown hangs for up to timeoutMs (5 min default).
  const composed = stopSignal
    ? AbortSignal.any([ac.signal, stopSignal])
    : ac.signal;

  let acc = '';
  let truncated = false;
  let stopReason: string | undefined;

  const appendChunk = (text: string): void => {
    if (truncated) return;
    if (acc.length + text.length > MAX_RESULT_CHARS) {
      // Surrogate-pair-safe: if the cut lands on a high surrogate, back up
      // one code unit so we don't emit a lone leading surrogate.
      let cut = Math.max(0, MAX_RESULT_CHARS - acc.length);
      if (cut > 0) {
        const code = text.charCodeAt(cut - 1);
        if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
      }
      acc += text.slice(0, cut);
      truncated = true;
    } else {
      acc += text;
    }
  };

  const pendingPermissions = new Set(options?.pendingPermissionIds);
  if (pendingPermissions.size > 0) options?.onWaitingChange?.(true);
  else armTimeout();
  const trackPermission = (requestId: unknown, pending: boolean): void => {
    if (!options?.onWaitingChange || typeof requestId !== 'string') return;
    const before = pendingPermissions.size > 0;
    if (pending) pendingPermissions.add(requestId);
    else pendingPermissions.delete(requestId);
    const after = pendingPermissions.size > 0;
    if (before === after) return;
    if (after) {
      clearTimeout(timer);
      remaining = Math.max(0, remaining - (Date.now() - startedAt));
    } else {
      armTimeout();
    }
    options.onWaitingChange(after);
  };

  try {
    for await (const e of bridge.subscribeEvents(sessionId, {
      lastEventId,
      signal: composed,
    })) {
      if (e.type === 'permission_request') {
        trackPermission((e.data as { requestId?: unknown })?.requestId, true);
      } else if (
        e.type === 'permission_resolved' ||
        e.type === 'permission_already_resolved'
      ) {
        trackPermission((e.data as { requestId?: unknown })?.requestId, false);
      } else if (e.type === 'session_update') {
        const d = e.data as {
          update?: {
            sessionUpdate?: string;
            content?: { text?: string };
            _meta?: { source?: string };
          };
        };
        if (
          d?.update?.sessionUpdate === 'agent_message_chunk' &&
          typeof d.update.content?.text === 'string' &&
          (e.promptId === promptId ||
            (!options?.requirePromptId && e.promptId === undefined)) &&
          d.update._meta?.source !== 'background_task_completed' &&
          d.update._meta?.source !== 'background_notification' &&
          d.update._meta?.source !== 'background_notification_turn_started'
        ) {
          appendChunk(d.update.content.text);
        }
      } else if (e.type === 'turn_complete') {
        const d = e.data as {
          promptId?: string;
          stopReason?: string;
          promptBlocked?: boolean;
        };
        if (d?.promptId === promptId) {
          stopReason =
            d.promptBlocked === true ? 'blocked' : (d.stopReason ?? 'end_turn');
          break;
        }
      } else if (e.type === 'turn_error') {
        const d = e.data as { promptId?: string; message?: string };
        if (d?.promptId === promptId) {
          stopReason = 'error';
          if (d.message && !truncated) {
            const suffix = `${acc ? '\n' : ''}[turn error] ${d.message}`;
            if (acc.length + suffix.length <= MAX_RESULT_CHARS) {
              acc += suffix;
            } else {
              truncated = true;
            }
          }
          break;
        }
      }
    }
  } finally {
    clearTimeout(timer);
    ac.abort(); // tear down the subscription on any exit
  }

  if (stopReason === undefined) {
    // Distinguish shutdown (stop() called) from timeout from bus-closure so the
    // caller can tell the difference between "daemon is going away", "the
    // sub-session turn didn't finish in time", and "the event stream ended
    // before the turn did".
    stopReason = stopSignal?.aborted
      ? 'shutdown'
      : timedOut
        ? 'timeout'
        : 'incomplete';
  }
  if (truncated) acc += '\n[…output truncated]';
  return { result: acc, stopReason };
}

interface SentDrainOutcome {
  result: string;
  stopReason: string;
  lostContact?: boolean;
}

/**
 * Follow a `sent` sub-session's turn until it settles. Unlike the first-turn
 * wait, the drain timeout is a no-progress budget rather than an execution
 * failure: expiry marks tracking degraded and keeps the stream open while the
 * turn is active, a second silent window settles lost contact, stream drops
 * reconnect a bounded number of times, and the `sendPrompt` promise is the
 * execution-completion fallback. Waiting for input pauses the budget.
 */
async function followSentTurn(
  bridge: AcpSessionBridge,
  sessionId: string,
  promptId: string,
  initialLastEventId: number,
  idleTimeoutMs: number,
  stopSignal: AbortSignal | undefined,
  turn: ReturnType<AcpSessionBridge['sendPrompt']>,
  options?: {
    requirePromptId?: boolean;
    onWaitingChange?: (waiting: boolean) => void;
    onTrackingChange?: (
      status: OutgoingSubSessionTrackingStatus | undefined,
    ) => void;
    onNoProgress?: () => void;
    pendingPermissionIds?: readonly string[];
    reconnectDelaysMs?: readonly number[];
    turnSettleGraceMs?: number;
  },
): Promise<SentDrainOutcome> {
  let acc = '';
  let truncated = false;
  const appendChunk = (text: string): void => {
    if (truncated) return;
    if (acc.length + text.length > MAX_RESULT_CHARS) {
      let cut = Math.max(0, MAX_RESULT_CHARS - acc.length);
      if (cut > 0) {
        const code = text.charCodeAt(cut - 1);
        if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
      }
      acc += text.slice(0, cut);
      truncated = true;
    } else {
      acc += text;
    }
  };
  const resultText = (): string =>
    truncated ? `${acc}\n[…output truncated]` : acc;

  const pendingPermissions = new Set(options?.pendingPermissionIds);
  let waiting = pendingPermissions.size > 0;
  if (waiting) options?.onWaitingChange?.(true);

  let cursor = initialLastEventId;
  let tracking: OutgoingSubSessionTrackingStatus | undefined;
  const setTracking = (
    next: OutgoingSubSessionTrackingStatus | undefined,
  ): void => {
    if (tracking === next) return;
    tracking = next;
    options?.onTrackingChange?.(next);
  };

  const ac = new AbortController();
  const composed = stopSignal
    ? AbortSignal.any([ac.signal, stopSignal])
    : ac.signal;

  let finished = false;
  let terminal: SentDrainOutcome | undefined;
  let phase: 'idle' | 'stalled' = 'idle';
  let budgetRemainingMs = idleTimeoutMs;
  let budgetStartedAt = 0;
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  let turnGraceTimer: ReturnType<typeof setTimeout> | undefined;
  let turnSettled = false;
  let turnOutcome:
    | { ok: true; stopReason: string }
    | { ok: false; message: string }
    | undefined;

  const clearBudgetTimer = (): void => {
    if (budgetTimer === undefined) return;
    clearTimeout(budgetTimer);
    budgetTimer = undefined;
  };
  const pauseBudgetTimer = (): void => {
    if (budgetTimer === undefined) return;
    clearTimeout(budgetTimer);
    budgetTimer = undefined;
    budgetRemainingMs = Math.max(
      0,
      budgetRemainingMs - (Date.now() - budgetStartedAt),
    );
  };
  const clearTimers = (): void => {
    clearBudgetTimer();
    if (turnGraceTimer !== undefined) {
      clearTimeout(turnGraceTimer);
      turnGraceTimer = undefined;
    }
  };
  const finishWith = (outcome: SentDrainOutcome): void => {
    if (finished) return;
    finished = true;
    terminal = outcome;
    clearTimers();
    ac.abort();
  };
  const armBudgetTimer = (): void => {
    if (finished || waiting || turnSettled || idleTimeoutMs <= 0) return;
    budgetStartedAt = Date.now();
    budgetTimer = setTimeout(onBudgetElapsed, Math.max(1, budgetRemainingMs));
    budgetTimer.unref?.();
  };
  const onBudgetElapsed = (): void => {
    budgetTimer = undefined;
    if (finished || waiting || turnSettled) return;
    if (phase === 'idle') {
      phase = 'stalled';
      setTracking('no-progress');
      options?.onNoProgress?.();
      const described =
        idleTimeoutMs >= 60_000
          ? `${Math.round(idleTimeoutMs / 60_000)}min`
          : `${idleTimeoutMs}ms`;
      writeStderrLine(
        `qwen serve: sub-session ${sessionId} made no progress for ${described}; ` +
          `still tracking its active turn (the sub-session may still be running)`,
      );
      budgetRemainingMs = idleTimeoutMs;
      armBudgetTimer();
      return;
    }
    finishWith({
      result: resultText(),
      stopReason: 'lost-contact',
      lostContact: true,
    });
  };
  const noteProgress = (): void => {
    if (finished) return;
    if (tracking !== undefined) setTracking(undefined);
    phase = 'idle';
    budgetRemainingMs = idleTimeoutMs;
    clearBudgetTimer();
    if (!waiting && !turnSettled) armBudgetTimer();
  };
  const trackPermission = (requestId: unknown, pending: boolean): void => {
    if (typeof requestId !== 'string') return;
    const before = pendingPermissions.size > 0;
    if (pending) pendingPermissions.add(requestId);
    else pendingPermissions.delete(requestId);
    const after = pendingPermissions.size > 0;
    if (before === after) return;
    waiting = after;
    if (after) {
      phase = 'idle';
      pauseBudgetTimer();
      if (tracking !== undefined) setTracking(undefined);
      options?.onWaitingChange?.(true);
    } else {
      options?.onWaitingChange?.(false);
      armBudgetTimer();
    }
  };

  const turnOutcomeNow = (): SentDrainOutcome | undefined => {
    if (turnOutcome === undefined) return undefined;
    if (!turnOutcome.ok) {
      return {
        result: `sub-session dispatch failed: ${turnOutcome.message}`,
        stopReason: 'error',
      };
    }
    return { result: resultText(), stopReason: turnOutcome.stopReason };
  };
  const onTurnSettled = (): void => {
    if (finished) return;
    turnSettled = true;
    clearBudgetTimer();
    const outcome = turnOutcomeNow()!;
    if (!turnOutcome!.ok) {
      finishWith(outcome);
      return;
    }
    const graceMs =
      options?.turnSettleGraceMs ?? SENT_MODE_TURN_SETTLE_GRACE_MS;
    if (graceMs <= 0) {
      finishWith(outcome);
      return;
    }
    if (turnGraceTimer !== undefined) return;
    turnGraceTimer = setTimeout(() => {
      turnGraceTimer = undefined;
      if (finished) return;
      finishWith(turnOutcomeNow()!);
    }, graceMs);
    turnGraceTimer.unref?.();
  };
  void turn.then(
    (response) => {
      if (finished || turnSettled) return;
      turnOutcome = {
        ok: true,
        stopReason:
          (response as { stopReason?: string } | undefined)?.stopReason ??
          'end_turn',
      };
      onTurnSettled();
    },
    (error: unknown) => {
      if (finished || turnSettled) return;
      turnOutcome = {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      };
      onTurnSettled();
    },
  );

  const onStop = (): void => {
    finishWith({ result: resultText(), stopReason: 'shutdown' });
  };
  if (stopSignal) {
    if (stopSignal.aborted) onStop();
    else stopSignal.addEventListener('abort', onStop, { once: true });
  }

  const isBackgroundSource = (source: unknown): boolean =>
    source === 'background_task_completed' ||
    source === 'background_notification' ||
    source === 'background_notification_turn_started';

  const handleEvent = (e: {
    type: string;
    data?: unknown;
    promptId?: string;
    id?: number;
  }): void => {
    if (typeof e.id === 'number' && e.id > cursor) cursor = e.id;
    if (e.type === 'permission_request') {
      trackPermission(
        (e.data as { requestId?: unknown } | undefined)?.requestId,
        true,
      );
      return;
    }
    if (
      e.type === 'permission_resolved' ||
      e.type === 'permission_already_resolved'
    ) {
      trackPermission(
        (e.data as { requestId?: unknown } | undefined)?.requestId,
        false,
      );
      return;
    }
    if (e.type === 'session_update') {
      const d = e.data as
        | {
            update?: {
              sessionUpdate?: string;
              content?: { text?: string };
              _meta?: { source?: string };
            };
          }
        | undefined;
      if (isBackgroundSource(d?.update?._meta?.source)) return;
      const promptMatches =
        e.promptId === promptId ||
        (!options?.requirePromptId && e.promptId === undefined);
      if (
        d?.update?.sessionUpdate === 'agent_message_chunk' &&
        typeof d.update.content?.text === 'string' &&
        promptMatches
      ) {
        appendChunk(d.update.content.text);
      }
      if (e.promptId === undefined || e.promptId === promptId) noteProgress();
      return;
    }
    if (e.type === 'turn_complete') {
      const d = e.data as
        | { promptId?: string; stopReason?: string; promptBlocked?: boolean }
        | undefined;
      if (d?.promptId !== promptId) return;
      finishWith({
        result: resultText(),
        stopReason:
          d.promptBlocked === true ? 'blocked' : (d.stopReason ?? 'end_turn'),
      });
      return;
    }
    if (e.type === 'turn_error') {
      const d = e.data as { promptId?: string; message?: string } | undefined;
      if (d?.promptId !== promptId) return;
      if (d.message && !truncated) {
        const suffix = `${acc ? '\n' : ''}[turn error] ${d.message}`;
        if (acc.length + suffix.length <= MAX_RESULT_CHARS) {
          acc += suffix;
        } else {
          truncated = true;
        }
      }
      finishWith({ result: resultText(), stopReason: 'error' });
    }
  };

  const sleepUntil = (ms: number, signal: AbortSignal): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if (signal.aborted) {
        resolve(false);
        return;
      }
      let settled = false;
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const timer = setTimeout(() => finish(true), Math.max(0, ms));
      timer.unref?.();
      const onAbort = (): void => {
        clearTimeout(timer);
        finish(false);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });

  const reconnectDelays =
    options?.reconnectDelaysMs ?? SENT_MODE_RECONNECT_DELAYS_MS;
  let reconnectIndex = 0;

  try {
    for (;;) {
      if (finished) return terminal!;
      if (stopSignal?.aborted) {
        finishWith({ result: resultText(), stopReason: 'shutdown' });
        return terminal!;
      }
      if (!waiting && !turnSettled && budgetTimer === undefined) {
        armBudgetTimer();
      }
      try {
        for await (const e of bridge.subscribeEvents(sessionId, {
          lastEventId: cursor,
          signal: composed,
        })) {
          if (finished) break;
          const advancedCursor = typeof e.id === 'number' && e.id > cursor;
          if (tracking === 'lost-contact') {
            noteProgress();
          } else if (!waiting && !turnSettled && budgetTimer === undefined) {
            armBudgetTimer();
          }
          handleEvent(
            e as {
              type: string;
              data?: unknown;
              promptId?: string;
              id?: number;
            },
          );
          if (advancedCursor) reconnectIndex = 0;
          if (finished) break;
        }
      } catch {
        if (finished) return terminal!;
        if (stopSignal?.aborted) {
          finishWith({ result: resultText(), stopReason: 'shutdown' });
          return terminal!;
        }
      }
      if (finished) return terminal!;
      if (stopSignal?.aborted) {
        finishWith({ result: resultText(), stopReason: 'shutdown' });
        return terminal!;
      }

      pauseBudgetTimer();
      setTracking('lost-contact');
      if (reconnectIndex >= reconnectDelays.length) {
        const outcome = turnOutcomeNow();
        finishWith(
          outcome ?? {
            result: resultText(),
            stopReason: 'lost-contact',
            lostContact: true,
          },
        );
        return terminal!;
      }
      const delay = reconnectDelays[reconnectIndex] ?? 0;
      reconnectIndex += 1;
      const waited = await sleepUntil(delay, composed);
      if (!waited || finished) return terminal!;
    }
  } finally {
    clearTimers();
    if (stopSignal) stopSignal.removeEventListener('abort', onStop);
    ac.abort();
  }
}

export function createSubSessionLauncher(
  opts: CreateSubSessionLauncherOptions,
): SubSessionLauncher {
  const {
    getBridge,
    getArchiveCoordinator,
    getStandaloneSessionService,
    boundWorkspace,
    workspaceId = hashDaemonWorkspace(boundWorkspace),
    runtimeBaseDir,
    notifySentCompletion = false,
    isolatedWorkspace,
    resolveWorkspace,
    readDaemonLinks = readDaemonLinkFile,
    isTrusted,
    getWorktreeRoot,
    getDiskSpaceSnapshot,
    restoreColdWorktreeSession,
  } = opts;
  const firstTurnTimeoutMs = opts.firstTurnTimeoutMs ?? FIRST_TURN_TIMEOUT_MS;
  const sentModeDispatchTimeoutMs =
    opts.sentModeDispatchTimeoutMs ?? SENT_MODE_DISPATCH_TIMEOUT_MS;
  const sentModeDrainTimeoutMs =
    opts.sentModeDrainTimeoutMs ?? SENT_MODE_DRAIN_TIMEOUT_MS;
  const sentModeReconnectDelaysMs = opts.sentModeReconnectDelaysMs;
  const sentModeTurnSettleGraceMs = opts.sentModeTurnSettleGraceMs;
  const maxConcurrentPerCaller =
    opts.maxConcurrentPerCaller ?? MAX_CONCURRENT_SUB_SESSIONS_PER_CALLER;
  // Live and standalone transcript readers require a top-level parent.
  const maxDepth =
    isolatedWorkspace || getStandaloneSessionService
      ? 1
      : (opts.maxSubSessionDepth ?? 1);
  const maxConcurrentTotal = Math.min(
    opts.maxConcurrentTotal ?? MAX_CONCURRENT_SUB_SESSIONS_TOTAL,
    MAX_TRACKED_SPAWNED_SESSIONS,
  );
  const completionTtlMs =
    opts.completionTtlMs ?? DEFAULT_SUB_SESSION_COMPLETION_TTL_MS;
  const inflight = new Map<string, number>();
  // Ids of the sub-sessions this launcher spawned — the depth-1 gate reads it.
  // Insertion-ordered and evicted FIFO past the cap so a long-lived daemon
  // can't accumulate ids forever; an evicted id belongs to a sub-session old
  // enough to have been idle-reaped long ago. Ids also leave when a TTL
  // removal confirms the session fully gone (live entry closed, transcript
  // gone); the gate's durable fallback (the caller's persisted parent
  // lineage) covers restored children either way.
  const spawnedSessionIds = new Set<string>();
  // Completion clocks — the completion TTL candidate source. A clean
  // completion (`end_turn`) stamps it in-process; a persisted row discovered
  // on disk (previous daemon lifetime) is seeded from its transcript's last
  // write. The sweep iterates THIS map, so FIFO eviction of the gate set
  // above never loses a clock; entries leave only when a removal confirms the
  // session gone or the user archived it.
  const completedAt = new Map<string, number>();
  // Observed terminal outcomes that are not clean completions (`error`,
  // `cancelled`, ...): the turn is over, but its diagnostic transcript is
  // kept — these ids never become removal candidates, even once their live
  // entry is idle-reaped.
  const nonCleanTerminal = new Set<string>();
  // The sessions this launcher spawned in its lifetime — the only ids whose
  // live summary includes the launcher's own client registration. A
  // transcript discovered from a previous daemon lifetime, or a target the
  // launcher only resumed, has no such registration, so a single attached
  // reader already keeps it live (the sweep's client-count baseline is 0,
  // not 1). Kept separately from the capped `spawnedSessionIds` gate set:
  // a FIFO-evicted id must still close under its own registration, and an
  // id leaves only with a confirmed removal or an archive.
  const launchedByThisProcess = new Set<string>();
  // A remote parent (null) cannot be resolved in this workspace.
  const spawnedParents = new Map<string, string | null>();
  // Shared AbortController — stop() aborts it, tearing down every active
  // subscription (first-turn awaits AND sent-mode background drains). This
  // prevents shutdown from waiting up to 5 min per in-flight session.
  const stopAc = new AbortController();
  const taskRegistry =
    opts.taskRegistry ??
    (runtimeBaseDir
      ? createFileSubSessionTaskRegistry({
          runtimeBaseDir,
          workspaceCwd: boundWorkspace,
          workspaceId,
          onWarning: (message) => writeStderrLine(message),
        })
      : undefined);

  // Sum of `inflight`, tracked separately so the workspace-wide cap holds even
  // when a caller opens a fresh bucket per launch.
  let inflightTotal = 0;
  let outstandingRemoteCompletions = 0;

  const release = (key: string): void => {
    const n = (inflight.get(key) ?? 1) - 1;
    if (n <= 0) inflight.delete(key);
    else inflight.set(key, n);
    inflightTotal = Math.max(0, inflightTotal - 1);
  };

  const rememberSpawned = (sessionId: string, parent: string | null): void => {
    spawnedSessionIds.add(sessionId);
    launchedByThisProcess.add(sessionId);
    spawnedParents.set(sessionId, parent);
    while (spawnedSessionIds.size > MAX_TRACKED_SPAWNED_SESSIONS) {
      const oldest = spawnedSessionIds.values().next().value;
      if (oldest === undefined) break;
      spawnedSessionIds.delete(oldest);
      // The completion clock is NOT evicted here: the sweep iterates
      // `completedAt`, so an evicted-but-completed id still gets removed
      // when its TTL fires (eviction bounds the depth-1 gate set only).
    }
    while (spawnedParents.size > MAX_TRACKED_SPAWNED_SESSIONS) {
      const oldest = spawnedParents.keys().next().value;
      if (oldest === undefined) break;
      spawnedParents.delete(oldest);
    }
  };

  /** Record a turn outcome for the completion TTL. Only a genuine
   * `create_sub_session` child may be clocked: a follow-up may name any
   * session in the workspace, and a reused top-level session — or a
   * scheduled-task run — is not this launcher's to remove, whatever it
   * settles to. A clean completion (`end_turn`) starts the clock. An
   * observed terminal failure (`error`, `cancelled`, and any future
   * non-success reason) keeps the diagnostic transcript: removal is an
   * allowlist, so those transcripts are never candidates. The first-turn
   * observer's undecided reportings — 'timeout' (wall-clock ceiling: the
   * turn may still be running), 'incomplete' (stream closed before the
   * turn ended), 'shutdown' (daemon going away) — start nothing here; if
   * the reaper later closes the session work-free, the sweep's
   * unobserved-completion fallback starts the clock. */
  const recordTurnOutcome = (
    sessionId: string,
    stopReason: string,
    isSubSession: boolean,
  ): void => {
    if (completionTtlMs <= 0 || !isSubSession) return;
    if (
      stopReason === 'timeout' ||
      stopReason === 'incomplete' ||
      stopReason === 'shutdown'
    ) {
      return;
    }
    if (stopReason === 'end_turn') {
      completedAt.set(sessionId, Date.now());
      return;
    }
    nonCleanTerminal.add(sessionId);
  };

  /** Remove the persisted transcript/catalog row of a sub-session, resolved
   * under the launcher's runtime base dir when it has one, so the removed row
   * is the one the disk-scan session listing reads. Returns whether the
   * transcript was removed. Used by the TTL sweep; the launch rollbacks keep
   * their own teardown, because they remove-with-guard rather than remove. */
  const removeSubSessionTranscript = async (
    sessionId: string,
  ): Promise<boolean> => {
    const removeTranscript = () =>
      new SessionService(boundWorkspace).removeSession(sessionId);
    return runtimeBaseDir
      ? await Storage.runWithResolvedRuntimeBaseDir(
          runtimeBaseDir,
          removeTranscript,
        )
      : await removeTranscript();
  };

  /** The persisted state a removal must confirm against: the transcript's
   * last write (ms) and the row's archive state. Read only on the removal
   * path, not per session per tick. `archived` is tri-state: a row whose
   * location cannot be read (`undefined`) fails toward retention — the
   * caller keeps it and its clock armed for the next sweep. */
  const persistedRemovalState = async (
    sessionId: string,
  ): Promise<{
    lastActivity?: number;
    /** `true`: the row is archived, or present in both the active and the
     * archive directories — keep it forever. `false`: the row is active or
     * absent. `undefined`: the location read failed — neither; keep and
     * retry. */
    archived: boolean | undefined;
  }> => {
    const read = async (): Promise<{
      lastActivity?: number;
      archived: boolean | undefined;
    }> => {
      const service = new SessionService(boundWorkspace);
      let archived: boolean | undefined;
      try {
        // The keep-forever guard must classify with the lifecycle
        // classifier: `getSessionLocation` cannot see an archived copy
        // whose head is empty or damaged (it returns undefined) and
        // reports a both-dirs row as a conflict the removal would then
        // destroy, archived copy included.
        const location =
          await service.getMaintainableSessionLocation(sessionId);
        archived = location !== undefined && location !== 'active';
      } catch {
        archived = undefined;
      }
      let lastActivity: number | undefined;
      try {
        lastActivity = fs.statSync(
          service.getSessionTranscriptPath(sessionId),
        ).mtimeMs;
      } catch {
        lastActivity = undefined;
      }
      return { lastActivity, archived };
    };
    try {
      return runtimeBaseDir
        ? await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, read)
        : await read();
    } catch {
      return { archived: undefined };
    }
  };

  /** The removal allowlist, judged on disk: the transcript's last persisted
   * turn result must be a proven clean completion, with discovery's
   * predicate. `missing` (no transcript) keeps today's path — the removal
   * is a no-op that prints nothing; `keep` (a non-clean or unclassifiable
   * tail) fails toward retention and leaves the clock armed. */
  const persistedRemovalOutcome = async (
    sessionId: string,
  ): Promise<'clean' | 'keep' | 'missing'> => {
    const check = async (): Promise<'clean' | 'keep' | 'missing'> => {
      const service = new SessionService(boundWorkspace);
      let exists = false;
      try {
        fs.statSync(service.getSessionTranscriptPath(sessionId));
        exists = true;
      } catch {
        return 'missing';
      }
      const outcome = await lastPersistedTurnOutcome(service, sessionId);
      return exists &&
        outcome?.state === 'completed' &&
        outcome?.stopReason === 'end_turn'
        ? 'clean'
        : 'keep';
    };
    return runtimeBaseDir
      ? await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, check)
      : await check();
  };

  /** A live entry is a removal candidate only when it is free of work: an
   * admitted prompt, running background tasks, or an active work state each
   * keep the transcript. */
  const isWorkFree = (summary: BridgeSessionSummary): boolean =>
    !summary.hasActivePrompt &&
    summary.hasRunningBackgroundTasks !== true &&
    summary.activeWorkState !== 'active';

  /** Remove a TTL-expired completed sub-session whose clock fell due at
   * `due`. The eligibility decision and the mutation are one step under the
   * session's exclusive lifecycle lane (the guard archive/delete take and
   * prompt admission shares): while it is held no prompt can be admitted, and
   * a lane already held — an in-flight admission, an archive or delete —
   * refuses the removal, which keeps the clock armed for the next sweep.
   * Under the lane the removal re-checks the persisted row first (an
   * archived row is kept forever — the single archive authority, since the
   * live summary never carries its own archived state; a location that
   * cannot be read keeps the clock armed), then "still terminal and
   * inactive" (a second attached client keeps the session live; activity
   * newer than `due` restarts the clock), conditionally closes the live
   * entry (it may already be gone — the idle reaper wins that race all the
   * time; a client attached in the gap leaves it live), re-validates that
   * no revival re-created it, and re-judges the removal allowlist on disk
   * — the transcript's last persisted turn result must still be a proven
   * clean completion, so a revival whose turn failed or never settled keeps
   * its diagnostic transcript. Only then it removes the persisted
   * transcript/catalog row, drops the session's attachment store
   * best-effort, and advances the catalog clock. Mirrors the rollback
   * cleanup of a failed launch. Any failure keeps the entry in
   * `completedAt` so the next sweep retries.
   * Terminal state: once the live entry is confirmed gone and the transcript
   * is gone (removed here or already absent), the id leaves both clocks, so a
   * later sweep cannot re-process it; the operator line prints only when this
   * call actually removed the transcript. */
  const removeExpiredSubSession = async (
    sessionId: string,
    due: number,
  ): Promise<void> => {
    const bridge = getBridge();
    if (!bridge) return;
    /** The live summary; `undefined` when the entry is gone, `null` when the
     * read failed (skip — the next sweep retries). */
    const readSummary = (): BridgeSessionSummary | undefined | null => {
      try {
        return bridge.getSessionSummary(sessionId);
      } catch (error) {
        if (error instanceof SessionNotFoundError) return undefined;
        log.debug('sub-session: TTL summary failed', sessionId, error);
        return null;
      }
    };
    const removeUnderLane = async (): Promise<void> => {
      // The single archive authority is the persisted row's location: the
      // live summary never carries its own archived state (the bridge
      // builder does not set it), so both the live and the reaped branch
      // must consult the row. A row the user archived is kept forever.
      const persisted = await persistedRemovalState(sessionId);
      if (persisted.archived === true) {
        completedAt.delete(sessionId);
        nonCleanTerminal.delete(sessionId);
        launchedByThisProcess.delete(sessionId);
        return;
      }
      if (persisted.archived === undefined) {
        return; // the location read failed: keep, clock stays armed
      }
      let summary = readSummary();
      if (summary === null) return;
      if (summary === undefined) {
        // A reaped (or discovered) transcript: activity newer than the
        // armed clock restarts it (a revived turn re-created the
        // transcript). Whether the revived turn settled clean is judged
        // again below, on disk, before any mutation.
        if (
          persisted.lastActivity !== undefined &&
          persisted.lastActivity > due
        ) {
          completedAt.set(sessionId, persisted.lastActivity);
          return;
        }
        // The read above awaited: decide on the live entry as it is now.
        summary = readSummary();
        if (summary === null) return;
      }
      if (summary !== undefined) {
        if (!isWorkFree(summary)) return;
        // The launcher's own registration counts in the summary only for a
        // session it spawned this lifetime; a discovered or resumed target
        // has baseline 0, so any attached reader keeps the session live.
        if (
          (summary.clientCount ?? 0) >
          (launchedByThisProcess.has(sessionId) ? 1 : 0)
        ) {
          return;
        }
        const lastActivity = Date.parse(summary.updatedAt ?? summary.createdAt);
        if (Number.isFinite(lastActivity) && lastActivity > due) {
          completedAt.set(sessionId, lastActivity);
          return;
        }
      }
      // No await between the decision above and the close. Conditional:
      // a client that attached in the gap leaves the session live and the
      // re-validation below keeps its transcript with the clock armed.
      try {
        await bridge.closeSession(sessionId, undefined, {
          reason: 'sub_session_completion_ttl',
          closeIfUnheld: true,
        });
      } catch (error) {
        if (error instanceof SessionNotFoundError) {
          // Already gone (idle-reaped) — proceed to the persisted row.
        } else {
          log.debug('sub-session: TTL close failed', sessionId, error);
          return; // keep the entry armed for the next sweep
        }
      }
      // Re-validate immediately before the persisted mutation: a revival
      // that bypasses the lifecycle lane can still re-create a live entry
      // after the close, and that session must keep its transcript (the next
      // sweep restarts its clock from the fresh activity).
      if (readSummary() !== undefined) return;
      // The removal allowlist, judged on disk at removal time: a revival's
      // failed or never-settled turn is only visible there (the in-process
      // observation missed it), and its transcript is kept.
      if ((await persistedRemovalOutcome(sessionId)) === 'keep') return;
      let transcriptRemoved: boolean;
      try {
        transcriptRemoved = await removeSubSessionTranscript(sessionId);
      } catch (error) {
        log.debug(
          'sub-session: TTL transcript removal failed',
          sessionId,
          error,
        );
        return; // keep the entry armed for the next sweep
      }
      // Terminal state: the live entry is confirmed gone and the transcript
      // is gone. Leave no clock behind for the id.
      completedAt.delete(sessionId);
      spawnedSessionIds.delete(sessionId);
      nonCleanTerminal.delete(sessionId);
      launchedByThisProcess.delete(sessionId);
      if (transcriptRemoved) {
        bridge.markSessionCatalogChanged();
        writeStderrLine(
          `qwen serve: removed completed sub-session ${sessionId} from the roster ` +
            `(completion TTL ${Math.round(completionTtlMs / 60_000)}min expired)`,
        );
      }
      // A reaped orphan is never looked up again; without this the
      // attachment bytes leak from both storage roots (mirror the
      // daemon's own delete path).
      try {
        await bridge.deleteSessionAttachments(sessionId);
      } catch (error) {
        log.debug(
          'sub-session: TTL attachment removal failed',
          sessionId,
          error,
        );
      }
    };
    const coordinator = getArchiveCoordinator?.();
    try {
      await (coordinator
        ? coordinator.runExclusiveMany([sessionId], removeUnderLane)
        : removeUnderLane());
    } catch (error) {
      // The lane is held (SessionArchivingError: a prompt being admitted, an
      // archive, delete, or restore) or the daemon is draining: keep the
      // entry armed for the next sweep.
      log.debug('sub-session: TTL removal deferred', sessionId, error);
    }
  };

  /** Discover persisted sub-session transcripts once per launcher lifetime.
   * The in-memory clocks are process-local, so after a daemon restart every
   * previously completed sub-session would be orphaned — its transcript would
   * outlive the configured retention indefinitely. A one-time disk scan
   * re-arms the transcripts it can prove finished: an active catalog row whose
   * persisted creation metadata names a parent session is a sub-session (it
   * cannot be the daemon's primary session), except a scheduled-task run,
   * which carries the same parent linkage with the run source mark and is
   * the task's to keep. A sub-session's last persisted turn
   * result must be a clean completion (`completed`/`end_turn`) — a failed or
   * cancelled turn keeps its diagnostic transcript, and a transcript without
   * a readable turn result, or whose last turn started but never settled, is
   * unclassifiable, so it stays with the user. An
   * armed row's TTL clock starts at the transcript's last write. Discovered
   * rows are seeded into `completedAt` only — never into `spawnedSessionIds`,
   * whose depth-1 gate must count only the live roster. A scan failure
   * re-arms the discovery for the next sweep. */
  let persistedSubSessionsDiscovered = false;
  const discoverPersistedSubSessions = async (): Promise<void> => {
    if (persistedSubSessionsDiscovered) return;
    persistedSubSessionsDiscovered = true;
    const listAll = async (): Promise<void> => {
      const service = new SessionService(boundWorkspace);
      // Tie-safe exhaustive enumeration (see listAllProjectSessionIds): the
      // paged listSessions mtime cursor silently skips sessions whose mtime
      // ties with a page's last entry, which an all-sessions sweep must
      // never do.
      const sessionIds = await service.listAllProjectSessionIds('active');
      for (const sessionId of sessionIds) {
        if (completedAt.has(sessionId)) continue;
        // Only sub-sessions are TTL candidates: the persisted creation
        // metadata names a parent session. A scheduled-task run carries
        // the same parent linkage (its bound task session) plus the run
        // source mark — it is the task's transcript, not a sub-session's.
        const creation = await service.readCreationMetadata(sessionId);
        if (
          creation.parentSessionId === undefined ||
          isScheduledTaskRunSource(creation)
        ) {
          continue;
        }
        // The restart path reaps only what it can prove clean.
        const outcome = await lastPersistedTurnOutcome(service, sessionId);
        if (
          outcome?.state !== 'completed' ||
          outcome?.stopReason !== 'end_turn'
        ) {
          continue;
        }
        const lastActivity = (await persistedRemovalState(sessionId))
          .lastActivity;
        if (lastActivity !== undefined) {
          completedAt.set(sessionId, lastActivity);
        }
      }
    };
    try {
      await (runtimeBaseDir
        ? Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, listAll)
        : listAll());
    } catch (error) {
      log.debug('sub-session: TTL discovery failed', error);
      persistedSubSessionsDiscovered = false;
    }
  };

  /** One sweep over the removal candidates. The candidate set is the
   * completion clocks (`completedAt`) plus any tracked roster id that never
   * got a clock — iterating the clocks means a FIFO-evicted completedAt entry
   * is never lost, while the gate set itself keeps its cap. A live entry is
   * removable only when it is free of work: an admitted prompt, running
   * background tasks, or an active work state all keep the transcript, and a
   * post-completion send_message revival restarts the clock from the fresh
   * activity. An entry with no live summary is a reaped (or discovered)
   * transcript; its clock starts at the persisted last write, and sessions
   * whose turn ended non-clean (error, cancel, …) are kept — their diagnostic
   * transcripts are retained until the user archives or deletes them. */
  const sweepCompletedSubSessions = async (): Promise<void> => {
    if (stopAc.signal.aborted || completionTtlMs <= 0) return;
    await discoverPersistedSubSessions();
    if (stopAc.signal.aborted) return;
    const now = Date.now();
    const candidates = [
      ...completedAt.keys(),
      ...[...spawnedSessionIds].filter((id) => !completedAt.has(id)),
    ];
    for (const sessionId of candidates) {
      if (stopAc.signal.aborted) return;
      const bridge = getBridge();
      if (!bridge) return;
      let due = completedAt.get(sessionId);
      let summary: BridgeSessionSummary | undefined;
      try {
        summary = bridge.getSessionSummary(sessionId);
      } catch (error) {
        if (!(error instanceof SessionNotFoundError)) {
          log.debug('sub-session: TTL summary failed', sessionId, error);
          continue;
        }
      }
      if (summary !== undefined) {
        if (!isWorkFree(summary)) continue; // running — never remove
        // The launcher's own registration counts in the summary only for a
        // session it spawned this lifetime; a discovered or resumed target
        // has baseline 0, so any attached reader keeps it live until it
        // detaches — the removal path checks the same baseline.
        if (
          (summary.clientCount ?? 0) >
          (launchedByThisProcess.has(sessionId) ? 1 : 0)
        ) {
          continue;
        }
        const lastActivity = Date.parse(summary.updatedAt ?? summary.createdAt);
        if (due !== undefined && Number.isFinite(lastActivity)) {
          if (lastActivity > due) {
            due = lastActivity;
            completedAt.set(sessionId, due);
          }
        }
        if (due === undefined) continue;
      } else {
        if (due === undefined) {
          if (nonCleanTerminal.has(sessionId)) continue;
          // No live entry and no recorded completion: either the idle
          // reaper closed a work-free session or discovery re-armed a
          // persisted transcript. The blind arm starts a clock its own
          // observer never saw, so it arms only what the disk proves
          // clean — an error, cancelled, or never-settled tail stays
          // with the user, and the removal-time check re-judges the same
          // predicate before any mutation.
          if ((await persistedRemovalOutcome(sessionId)) === 'keep') {
            nonCleanTerminal.add(sessionId);
            continue;
          }
          // Start the clock at the persisted last write (falling back to
          // now for a missing transcript) — the TTL bounds the extra
          // lifetime of turns whose completion the observer missed.
          due = (await persistedRemovalState(sessionId)).lastActivity ?? now;
          completedAt.set(sessionId, due);
        }
      }
      if (now - due < completionTtlMs) continue;
      await removeExpiredSubSession(sessionId, due);
    }
  };

  const rollbackChildSession = async (
    bridge: AcpSessionBridge,
    sessionId: string,
    opts: { removeUnusedTranscript: boolean; named: boolean },
  ): Promise<void> => {
    const isMissing = (error: unknown) =>
      error instanceof SessionNotFoundError &&
      error.code === 'session_not_found';
    const childIsClosed = () => {
      try {
        bridge.getSessionSummary(sessionId);
        return false;
      } catch (error) {
        return isMissing(error);
      }
    };
    let sessionClosed = false;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      // The launcher itself has one registration. Keep an attached child's
      // session open for any other client that joined through the catalog.
      if (opts.named && bridge.getSessionSummary(sessionId).clientCount > 1)
        return;
      await Promise.race([
        bridge.closeSession(sessionId, undefined, {
          reason: 'sub_session_rollback',
          ...(opts.named
            ? { closeIfUnheld: true }
            : { agentCloseTimeoutMs: ACTIVE_WORK_CLOSE_TIMEOUT_MS }),
        }),
        new Promise<never>((_, reject) => {
          closeTimer = setTimeout(
            () =>
              reject(
                new Error(
                  `Timed out closing rolled-back sub-session ${sessionId}`,
                ),
              ),
            ACTIVE_WORK_CLOSE_TIMEOUT_MS + ROLLBACK_CLOSE_WATCHDOG_SLACK_MS,
          );
          closeTimer.unref();
        }),
      ]);
      sessionClosed = !opts.named;
    } catch (error) {
      sessionClosed = isMissing(error);
      log.debug('sub-session: closeSession threw', sessionId, error);
    } finally {
      clearTimeout(closeTimer);
    }
    if (!sessionClosed && !opts.named) {
      try {
        await bridge.killSession(sessionId, {
          requireZeroAttaches: true,
        });
      } catch (error) {
        log.debug('sub-session: killSession threw', sessionId, error);
      }
    }
    if (!sessionClosed && opts.removeUnusedTranscript) {
      sessionClosed = childIsClosed();
    }
    if (sessionClosed && opts.removeUnusedTranscript) {
      try {
        const removeTranscript = async () => {
          const worktreeRoot = await getWorktreeRoot?.();
          const service = new SessionService(boundWorkspace, {
            ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
          });
          if (!opts.named) return service.removeSession(sessionId);
          const coordinator = getArchiveCoordinator?.();
          if (!coordinator) return false;
          const canRemove = () =>
            isTrusted?.(bridge) === true &&
            !bridge.hasSessionOrPendingRegistration(sessionId);
          return coordinator.runExclusiveMany([sessionId], async () => {
            if (!canRemove()) return false;
            return service.removeUnusedSubSession(sessionId, () => {
              if (!canRemove()) {
                throw new Error(
                  'The sub-session or its runtime changed during rollback.',
                );
              }
            });
          });
        };
        const transcriptRemoved = runtimeBaseDir
          ? await Storage.runWithResolvedRuntimeBaseDir(
              runtimeBaseDir,
              removeTranscript,
            )
          : await removeTranscript();
        if (transcriptRemoved) bridge.markSessionCatalogChanged();
      } catch (error) {
        log.debug('sub-session: transcript cleanup failed', sessionId, error);
      }
    }
  };

  /**
   * Restore an existing session in this workspace, so a follow-up prompt can
   * be queued on it. A linked caller can only continue its own child.
   * Local follow-ups may name any other session and keep its lineage.
   */
  const resumeExistingSession = async (
    bridge: AcpSessionBridge,
    sessionId: string,
    callerSessionId: string,
    byPerson: boolean,
    linked: boolean,
  ): Promise<{
    session: BridgeSession;
    assertTargetReady(sessionId: string): void;
    /** Whether the target is a genuine `create_sub_session` child and may
     * therefore start the completion TTL clock. A top-level session keeps
     * no parent link; a scheduled-task run keeps its task's parent link
     * plus the run source mark, and its transcript is the task's to keep. */
    isSubSession: boolean;
  }> => {
    if (sessionId === normalizeSessionIdForLookup(callerSessionId)) {
      throw new Error('A session cannot send a message to itself.');
    }
    const worktreeRoot = await getWorktreeRoot?.();
    const service = new SessionService(boundWorkspace, {
      runtimeBaseDir,
      ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
    });
    const unavailable = () =>
      new SubSessionLaunchRefusal(
        'session_not_found',
        'No active sub-session for this caller in the target workspace.',
      );
    const storedId = linked
      ? sessionId
      : await resolveSessionIdForRestore(service, sessionId);
    let metadata:
      | { parentSessionId?: string; sourceType?: string; sourceId?: string }
      | undefined;
    let isLive = false;
    try {
      const live = bridge.getSessionSummary(sessionId);
      isLive = true;
      metadata = {
        ...(live.parentSessionId !== undefined
          ? { parentSessionId: live.parentSessionId }
          : {}),
        ...(live.sourceType !== undefined
          ? { sourceType: live.sourceType }
          : {}),
        ...(live.sourceId !== undefined ? { sourceId: live.sourceId } : {}),
      };
    } catch (error) {
      if (!(error instanceof SessionNotFoundError)) throw error;
    }
    // The grant-scoped parent written by B is the authority, even on a warm
    // attach. A caller-supplied id alone cannot claim a local session.
    if (linked) {
      const stored =
        (await service.getSessionLocation(sessionId)) === 'active'
          ? await service.readCreationMetadataIfReadable(sessionId, 'active')
          : undefined;
      if (
        stored?.parentSessionId !== callerSessionId ||
        stored.sourceType !== SUB_SESSION_SOURCE_TYPE
      ) {
        throw unavailable();
      }
      metadata = stored;
    } else if (!isLive && storedId !== undefined) {
      const location = await service.getSessionLocation(storedId);
      if (location === 'archived') {
        throw new Error(
          `Session ${sessionId} is archived. Unarchive it before sending a follow-up.`,
        );
      }
      if (location === 'conflict') {
        throw new Error(
          `Session ${sessionId} exists in both active and archived storage. Resolve the conflict before sending a follow-up.`,
        );
      }
      metadata = await service.readCreationMetadataIfReadable(
        storedId,
        'active',
      );
    }
    if (!metadata) {
      // No live entry and no persisted row to resolve: with the TTL enabled
      // the session may have been a sub-session removed after a clean
      // completion. The generic refusal below is false for the creator (it IS
      // the parent) and sends the caller hunting for "another workspace", so
      // name the setting that removes completed sub-sessions instead.
      if (completionTtlMs > 0) {
        throw new Error(
          `Session ${sessionId} is no longer available in ${boundWorkspace}. ` +
            `If it was a sub-session you created, it was removed after a clean ` +
            `completion — see \`serve.subSessionCompletionTtlHours\`: a ` +
            `completed sub-session is removed once it stays clean-completed ` +
            `for that long.`,
        );
      }
      throw new Error(
        `No active session ${sessionId} in ${boundWorkspace}.` +
          (byPerson
            ? ''
            : ' If it lives in another workspace, also pass that `workspace`.'),
      );
    }
    // A preceding turn can create or replace the sidecar without updating
    // the bridge. Recheck its identity at the guarded write.
    const sidecarVersion = (sidecarPath: string) => {
      const stat = lstatSync(sidecarPath, {
        bigint: true,
        throwIfNoEntry: false,
      });
      return stat && `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
    };
    const sidecars = [...new Set([sessionId, storedId ?? sessionId])].map(
      (id) => {
        const path = service.getWorktreeSessionPath(id);
        return { path, version: sidecarVersion(path) };
      },
    );
    const worktrees = await Promise.all(
      sidecars.map(({ path }) => readWorktreeSessionStrict(path)),
    );
    const sidecarsUnchanged = () =>
      sidecars.every(({ path, version }) => sidecarVersion(path) === version);
    if (!sidecarsUnchanged()) {
      throw new Error(
        'The destination worktree state changed while preparing the follow-up. Retry the follow-up.',
      );
    }
    if (worktrees.some(({ state }) => state === 'invalid')) {
      throw new Error(
        'The destination worktree state is invalid. Open the destination session or repair its worktree sidecar, then retry; the follow-up was not sent.',
      );
    }
    const validWorktrees = worktrees.flatMap((result) =>
      result.state === 'valid' ? [result.session] : [],
    );
    if (!isLive && validWorktrees.length === 0 && storedId !== undefined) {
      const recordedCwd = await service.readSessionRecordedCwdIfReadable(
        storedId,
        'active',
      );
      if (recordedCwd !== undefined) {
        const { recordedInWorktree, invalidWorktreeRoot } =
          classifyRecordedSubSessionCwd(
            recordedCwd,
            boundWorkspace,
            worktreeRoot,
          );
        if (recordedInWorktree) {
          if (invalidWorktreeRoot) {
            throw new InvalidWorktreeRootError(
              'The workspace worktree.root setting is invalid or unreadable. Fix it before sending a follow-up. The follow-up was not sent to the main workspace.',
            );
          }
          throw new Error(
            'The destination worktree state is missing or invalid. Open the destination session or inspect its worktree sidecar, then retry. The follow-up was not sent to the main workspace.',
          );
        }
      }
    }
    const persistedPaths = validWorktrees.map(
      (sidecar) => sidecar.worktreePath,
    );
    let restoredSession: BridgeSession | undefined;
    if (!isLive && validWorktrees.length > 0) {
      restoredSession = await restoreColdWorktreeFollowUp({
        sessionId,
        boundWorkspace,
        sidecars: validWorktrees,
        isTrusted: isTrusted?.(bridge) === true,
        restore: restoreColdWorktreeSession,
      });
    }
    let checkedRoot: string | undefined;
    const assertTargetReady = (targetId: string) => {
      if (linked) {
        const live = bridge.getSessionSummary(targetId);
        if (
          targetId !== sessionId ||
          live.workspaceCwd !== boundWorkspace ||
          live.parentSessionId !== callerSessionId ||
          live.sourceType !== SUB_SESSION_SOURCE_TYPE
        ) {
          throw unavailable();
        }
      }
      if (!sidecarsUnchanged()) {
        throw new Error(
          'The destination worktree changed. Retry the follow-up.',
        );
      }
      const { effectiveCwd, worktree } =
        bridge.getSessionExecutionSnapshot(targetId);
      const worktreePath = worktree?.path ?? persistedPaths[0] ?? checkedRoot;
      if (!worktreePath) return;
      let ready = false;
      try {
        const root = realpathSync.native(worktreePath);
        ready =
          (checkedRoot === undefined || checkedRoot === root) &&
          persistedPaths.every((path) => root === realpathSync.native(path)) &&
          isWithinRoot(realpathSync.native(effectiveCwd), root);
        if (ready) checkedRoot = root;
      } catch {
        // A path that cannot be resolved is not ready.
      }
      if (!ready) {
        throw new Error(
          'The destination session has not restored its worktree directory. Open the destination session and retry the follow-up.',
        );
      }
    };
    // Recheck live targets after reading storage. If one closed in the
    // meantime, do not let the bridge fall back to restoring it cold.
    if (isLive) assertTargetReady(sessionId);
    if (restoredSession !== undefined) {
      if (
        normalizeSessionIdForLookup(restoredSession.sessionId) !== sessionId
      ) {
        if (restoredSession.clientId !== undefined) {
          await bridge
            .detachClient(restoredSession.sessionId, restoredSession.clientId)
            .catch(() => {});
        }
        throw new Error(
          'The destination worktree session was restored under an unexpected identity. Open the destination session and retry the follow-up.',
        );
      }
      return { session: restoredSession, assertTargetReady };
    }
    const session = await bridge.resumeSession({
      sessionId,
      workspaceCwd: boundWorkspace,
      ...metadata,
    });
    return {
      session,
      assertTargetReady,
      isSubSession:
        metadata.parentSessionId !== undefined &&
        !isScheduledTaskRunSource(metadata),
    };
  };

  const run = async (
    info: CreateSubSessionInfo,
    remote?: RemoteSubSessionCaller,
    assertLocalCurrent?: () => void,
    /** A person sent this from the caller's page (local launches). */
    byPersonLocal = false,
    localReport?: OutgoingReport,
  ): Promise<CreateSubSessionResult> => {
    // The caller's tool never saw a person's launch, so the daemon reports
    // its completion even for a new session in this workspace.
    const byPerson = byPersonLocal || remote?.byPerson === true;
    if (stopAc.signal.aborted) {
      throw new Error(
        'The daemon is shutting down; cannot create a sub-session.',
      );
    }
    const bridge = getBridge();
    if (!bridge) {
      throw new Error('Session bridge is not available.');
    }

    // `callerSessionId` is required and authenticated at the bridge
    // (`ownsSession`), so it can neither be forged nor omitted to sidestep the
    // depth gate (`assertMayDelegate`) or the per-caller cap below.
    let standalone = false;
    let standaloneService: StandaloneSubSessionService | undefined;
    let inheritedAutomaticMemory: 'off' | undefined;
    if (remote) {
      // The caller lives in another workspace, and its launcher ran the
      // caller-side checks. Daemon-owned directories mean nothing there.
      if (isolatedWorkspace || getStandaloneSessionService) {
        throw new Error(
          'This workspace cannot run sub-sessions for another workspace.',
        );
      }
      remote.assertCurrent();
      inheritedAutomaticMemory = remote.automaticMemory;
    } else {
      const caller = bridge.getSessionSummary(info.callerSessionId);
      const callerSnapshot = bridge.getSessionExecutionSnapshot?.(
        info.callerSessionId,
      );
      inheritedAutomaticMemory =
        callerSnapshot?.automaticMemoryOptOut === true ? 'off' : undefined;
      standalone = isReservedStandaloneSessionSourceType(caller.sourceType);
      standaloneService = standalone
        ? getStandaloneSessionService?.()
        : undefined;
      if (standalone && !standaloneService) {
        throw new Error('Standalone session service is unavailable.');
      }
      // The depth gate stops a model delegating without end; a person's send
      // does not recurse.
      if (!byPerson) {
        await assertMayDelegate(
          bridge,
          caller,
          info.sessionId === undefined && !isScheduledTaskRunSource(info)
            ? maxDepth
            : 1,
        );
      }
      if (info.sessionId !== undefined && (standalone || isolatedWorkspace)) {
        throw new Error('This session cannot follow up a sub-session.');
      }
    }
    const followUpSessionId =
      info.sessionId === undefined
        ? undefined
        : normalizeSessionIdForLookup(info.sessionId);
    const reusing = followUpSessionId !== undefined;
    if (
      info.isolation &&
      (remote ||
        assertLocalCurrent ||
        standalone ||
        isolatedWorkspace ||
        reusing ||
        isScheduledTaskRunSource(info))
    ) {
      throw new Error('Worktree isolation requires a new local Git session.');
    }
    if (info.isolation === 'worktree') {
      const disk = getDiskSpaceSnapshot?.();
      if (disk?.enabled && disk.level === 'critical') {
        const detail =
          buildDiskSpaceIssue(disk)?.message ?? 'Disk space is critically low.';
        throw new SubSessionLaunchRefusal(
          'disk_space_critical',
          `Cannot create a worktree sub-session: ${detail} Free disk space or omit worktree isolation.`,
        );
      }
    }
    // A fresh spawn is always a genuine sub-session (its creation metadata
    // names the caller); a reused target is judged from its own lineage.
    let targetIsSubSession = true;
    if ((byPerson || reusing) && bridge.permissionPolicy === 'consensus') {
      // The target starts before the side panel is attached, too late to
      // join the approval's fixed voter set. A follow-up also registers a
      // daemon-only client that can raise the quorum without casting a vote.
      throw new Error(
        byPerson
          ? 'This workspace uses consensus approvals and does not support /send. Open or start the destination session and send the message there.'
          : 'This workspace uses consensus approvals and does not support tool follow-ups. Open the destination session and send the message there.',
      );
    }
    const reportsBack = notifySentCompletion || remote || reusing || byPerson;
    const report =
      info.completion === 'sent' && reportsBack
        ? (remote?.report ?? localReport)
        : undefined;
    // A first-turn launch returns its result through the tool and a plain
    // sent one returns nothing, but a target waiting on a person would show
    // nowhere on the caller's page. A scheduled run has its own place.
    const listedReport =
      info.completion === 'first-turn' ||
      (info.completion === 'sent' &&
        !reportsBack &&
        !isScheduledTaskRunSource(info))
        ? (remote?.report ?? localReport)
        : undefined;
    const localToolFollowUp = reusing && !byPerson && !remote;
    const reportsLocalCompletion =
      (reusing || byPerson) && !remote && info.completion === 'sent';
    const localCallerApproval =
      localToolFollowUp || reportsLocalCompletion
        ? await readApprovalMode(bridge, info.callerSessionId)
        : undefined;
    if (
      reportsLocalCompletion &&
      !localCallerApproval?.canAcceptBackgroundNotifications
    ) {
      // The completion comes back as a background turn, which the caller
      // can only take while it records its chat.
      throw new Error(
        'A sub-session that reports back needs chat recording in the ' +
          'caller. Use first-turn to wait for the result.',
      );
    }

    // Per-caller concurrency key. Always a real, bridge-authenticated session
    // id: an anonymous fallback (a per-launch UUID) would give every call its
    // own bucket, which is the same as having no cap at all. A launch from
    // another daemon is counted by its grant.
    const key = remote?.link?.capKey ?? info.callerSessionId;
    const current = inflight.get(key) ?? 0;
    if (current >= maxConcurrentPerCaller) {
      throw new SubSessionLaunchRefusal(
        'too_many',
        `Too many concurrent sub-sessions for this session ` +
          `(cap ${maxConcurrentPerCaller}); wait for one to finish.`,
      );
    }
    // Forge-proof backstop: the per-caller cap above trusts `callerSessionId`,
    // this one does not. See MAX_CONCURRENT_SUB_SESSIONS_TOTAL.
    if (inflightTotal >= maxConcurrentTotal) {
      throw new SubSessionLaunchRefusal(
        'too_many',
        `Too many concurrent sub-sessions in this workspace ` +
          `(cap ${maxConcurrentTotal}); wait for one to finish.`,
      );
    }
    const releaseOutgoing = report?.reserve();
    inflight.set(key, current + 1);
    inflightTotal += 1;
    // Per-acquire idempotent release: prevents double-free when an error
    // propagates through both the inner finally (first-turn path) and the
    // outer catch. Without this, each failure loosens the cap by one slot;
    // repeated failures drive the counter below the real in-flight count
    // and over-admit concurrent sub-sessions past the documented cap.
    let released = false;
    const releaseOnce = (): void => {
      if (released) return;
      released = true;
      release(key);
      releaseOutgoing?.();
    };
    // Set after a successful spawnOrAttach; if a later step fails the launch
    // we roll this session back so it isn't orphaned (the slot was consumed and
    // the prompt may have been dispatched, but launch() reports failure).
    let spawnedSession: BridgeSession | undefined;
    // A follow-up attaches a client to the session it resumes; it is released
    // once this launch is done with the session, so follow-ups do not pile up
    // attachments. Releasing the last one closes the session only once it has
    // nothing left to run, as any client's goodbye would.
    let reusedClient: { sessionId: string; clientId: string } | undefined;
    const releaseReusedClient = (): void => {
      const client = reusedClient;
      reusedClient = undefined;
      if (client === undefined) return;
      void bridge
        .detachClient(client.sessionId, client.clientId)
        .catch((error: unknown) => {
          log.debug(
            'sub-session: follow-up detach failed',
            client.sessionId,
            error,
          );
        });
    };
    let promptAdmitted = false;
    let promptDispatched = false;
    let promptWriteStarted = false;
    let queuedTurn: ReturnType<AcpSessionBridge['sendPrompt']> | undefined;
    let onPromptDispatched: (() => void) | undefined;
    const named = remote !== undefined || assertLocalCurrent !== undefined;
    const guardedSent =
      info.completion === 'sent' && (named || info.isolation === 'worktree');
    let worktree: BridgeSession['worktree'];
    let worktreeAllowedRoots: string[] | undefined;
    const failedSpawnTeardowns: Array<Promise<boolean>> = [];
    let startupConfigRejectedSessionId: string | undefined;
    let rollbackWorktree: (() => Promise<void>) | undefined;
    const followUpDispatchAbort =
      reusing && info.completion === 'sent' ? new AbortController() : undefined;
    // A new session dispatches at once, so a guarded `sent` launch waits for
    // that. A follow-up may sit behind a running turn for as long as that
    // turn takes; it returns once queued, and a prompt the guards refuse when
    // its turn comes is reported as a failed completion.
    const dispatch =
      guardedSent && !reusing
        ? new Promise<void>((resolve) => {
            onPromptDispatched = () => {
              promptDispatched = true;
              resolve();
            };
          })
        : undefined;
    const dispatchAbort = dispatch ? new AbortController() : undefined;
    const dispatchSignal = dispatchAbort
      ? AbortSignal.any([stopAc.signal, dispatchAbort.signal])
      : undefined;

    const promptId = randomUUID();
    let lastEventId!: number;
    let pendingPermissionIds: readonly string[] | undefined;
    let turn!: ReturnType<AcpSessionBridge['sendPrompt']>;
    let promptAdmission: Promise<void> | undefined;
    const prepareAndQueue = async (): Promise<BridgeSession> => {
      const readLocalCallerSelection = () =>
        !remote &&
        !byPerson &&
        !reusing &&
        !info.model &&
        !isScheduledTaskRunSource(info)
          ? readCallerSelection(bridge, info.callerSessionId)
          : Promise.resolve(undefined);
      let sub: BridgeSession;
      let assertTargetReady: (() => void) | undefined;
      if (followUpSessionId !== undefined) {
        const resumed = await resumeExistingSession(
          bridge,
          followUpSessionId,
          info.callerSessionId,
          byPerson,
          remote?.link !== undefined,
        );
        sub = resumed.session;
        targetIsSubSession = resumed.isSubSession;
        assertTargetReady = () => resumed.assertTargetReady(sub.sessionId);
        // The bridge keys the session by the id it resumed, which can differ
        // in spelling from the one the caller passed.
        if (sub.clientId !== undefined) {
          reusedClient = { sessionId: sub.sessionId, clientId: sub.clientId };
        }
      } else if (standalone) {
        const callerStartupConfig = await readLocalCallerSelection();
        const selection = info.model
          ? { modelServiceId: info.model }
          : callerStartupConfig
            ? { startupConfig: callerStartupConfig }
            : {};
        const created = await standaloneService!.createChildWithInitialPrompt(
          {
            sessionId: randomUUID(),
            parentSessionId: info.callerSessionId,
            promptId,
            ...(info.sourceType ? { sourceType: info.sourceType } : {}),
            ...(info.sourceId ? { sourceId: info.sourceId } : {}),
            ...selection,
            ...(inheritedAutomaticMemory
              ? { automaticMemory: inheritedAutomaticMemory }
              : {}),
          },
          info.prompt,
        );
        sub = created.session;
        lastEventId = created.initialPrompt.lastEventId;
        turn = created.initialPrompt.turn;
      } else {
        let attachWorktree:
          | ((session: BridgeSession) => Promise<() => void>)
          | undefined;
        if (info.isolation === 'worktree') {
          const assertCurrent = () => {
            if (stopAc.signal.aborted || isTrusted?.(bridge) !== true) {
              throw new Error(
                'Worktree isolation requires an active trusted workspace.',
              );
            }
          };
          assertCurrent();
          const worktreeRoot = await getWorktreeRoot?.();
          const service = new SessionService(boundWorkspace, {
            runtimeBaseDir,
            worktreeRoot,
          });
          const base = info.baseSessionId
            ? await resolveSessionWorktreeBase({
                bridge,
                workspaceCwd: boundWorkspace,
                baseSessionId: info.baseSessionId,
                service,
                worktreeRoot,
              })
            : info.baseRef
              ? await resolveRefWorktreeBase({
                  workspaceCwd: boundWorkspace,
                  baseRef: info.baseRef,
                  worktreeRoot,
                })
              : await resolveBranchWorktreeBaseCheckout({
                  workspaceCwd: boundWorkspace,
                  sessionId: info.callerSessionId,
                  worktreeRoot,
                  snapshot: bridge.getSessionExecutionSnapshot(
                    info.callerSessionId,
                  ),
                  sidecarPath: service.getWorktreeSessionPath(
                    info.callerSessionId,
                  ),
                });
          if (
            !base ||
            !(await isBranchWorktreeCreationSupported(base, worktreeRoot))
          ) {
            throw new Error(
              info.baseSessionId
                ? `Cannot create a worktree from base session ${info.baseSessionId}.`
                : info.baseRef
                  ? `Cannot create a worktree from baseRef ${JSON.stringify(info.baseRef)}.`
                  : 'Cannot create a worktree from the parent checkout.',
            );
          }
          const originalHeadCommit = await getHeadCommit(base.repoTop);
          if (!originalHeadCommit)
            throw new Error('Cannot resolve workspace HEAD.');
          const git = new GitWorktreeService(base.repoTop, { worktreeRoot });
          const slug = GitWorktreeService.generateAutoSlug();
          assertCurrent();
          const created = await git.createUserWorktree(slug, base.headCommit, {
            detached: true,
            carryDirtyState: false,
          });
          if (!created.success || !created.worktree) {
            throw new Error(
              created.error ?? 'Failed to create sub-session worktree.',
            );
          }
          let owner: string | null = null;
          rollbackWorktree = async () => {
            const removed = await git.removePreparedUserWorktree(
              slug,
              owner,
              base.headCommit,
              undefined,
              false,
            );
            if (!removed.success)
              log.debug('Sub-session worktree preserved', slug, removed.error);
          };
          // Mirror the session route: keep the service's raw join for storage
          // and relocation, and compare against the canonical (realpath'd) cwd
          // the bridge reports, so the two forms are never conflated.
          const worktreePath = created.worktree.path;
          const canonicalPath = realpathSync.native(worktreePath);
          const rawWorktreesDir = git.getUserWorktreesDir();
          let canonicalWorktreesDir: string;
          try {
            canonicalWorktreesDir = realpathSync.native(rawWorktreesDir);
          } catch {
            canonicalWorktreesDir = rawWorktreesDir;
          }
          worktreeAllowedRoots = [canonicalWorktreesDir];
          const meta = {
            slug,
            path: worktreePath,
            branch: created.worktree.branch,
            baseCommit: base.headCommit,
            baseBranch: base.branch,
          };
          worktree = meta;
          attachWorktree = async (session) => {
            const sessionId = session.sessionId;
            // Resolved here, not at meta construction: the new session's own
            // id is only known after spawn, and a stack must not record a
            // self-edge. Ids are stored in lookup form because the base was
            // resolved that way and both stack derivations compare ids
            // exactly — a raw upper-case UUID would persist an id no session
            // matches.
            const dependsOnSessionIds = mergeSubSessionDependencies(
              info.dependsOnSessionIds?.map(normalizeSessionIdForLookup),
              info.baseSessionId === undefined
                ? undefined
                : normalizeSessionIdForLookup(info.baseSessionId),
              sessionId,
            );
            const owned = dependsOnSessionIds
              ? { ...meta, dependsOnSessionIds }
              : meta;
            const landedCwd = await wtInit.ensureSessionInWorktree({
              bridge,
              session,
              workspaceCwd: boundWorkspace,
              targetPath: worktreePath,
              expectedCanonicalPath: canonicalPath,
              allowedRoots: worktreeAllowedRoots,
              mismatchMessage: 'Sub-session worktree relocation failed.',
            });
            session.currentCwd = landedCwd;
            bridge.setSessionWorktree(sessionId, owned);
            try {
              await createWorktreeSessionMarkerExclusive(
                worktreePath,
                sessionId,
              );
              owner = sessionId;
            } catch (error) {
              if (error instanceof WorktreeMarkerCommittedError) {
                owner = error.committedOwner;
              }
              throw error;
            }
            await createWorktreeSession(
              service.getWorktreeSessionPath(sessionId),
              {
                slug,
                worktreePath,
                worktreeBranch: meta.branch,
                originalCwd: base.repoTop,
                workspaceCwd: boundWorkspace,
                originalBranch: base.branch,
                originalHeadCommit,
                worktreeBase: base.headCommit,
                ...(dependsOnSessionIds ? { dependsOnSessionIds } : {}),
              },
            );
            return () => {
              assertCurrent();
              const current = bridge.getSessionExecutionSnapshot(sessionId);
              if (
                current.effectiveCwd !== canonicalPath ||
                current.worktree?.path !== worktreePath
              )
                throw new Error(
                  'Sub-session worktree changed before dispatch.',
                );
            };
          };
          assertCurrent();
        }
        if (
          remote &&
          !remote.resolveParentModelChannel &&
          !isScheduledTaskRunSource(info) &&
          !info.model?.trim() &&
          !opts.modelPolicyEnv &&
          readsInheritedSubSessionPolicy(boundWorkspace)
        ) {
          throw new SubSessionLaunchRefusal(
            'model_policy_rejected',
            'Cannot confirm the parent model. Specify a model explicitly.',
          );
        }
        let policyStartupConfig:
          | Awaited<ReturnType<typeof resolveSessionModelPolicy>>
          | undefined;
        if (
          !isScheduledTaskRunSource(info) &&
          !info.model?.trim() &&
          opts.modelPolicyEnv &&
          isTrusted?.(bridge)
        ) {
          try {
            policyStartupConfig = await resolveSessionModelPolicy(
              boundWorkspace,
              opts.modelPolicyEnv,
              async () => {
                if (remote) {
                  return remote.resolveParentModelChannel?.();
                }
                if (!opts.modelPolicyEnv) return undefined;
                const status = bridge.getConfirmedSessionContextStatus
                  ? await bridge.getConfirmedSessionContextStatus(
                      info.callerSessionId,
                    )
                  : await bridge.getSessionContextStatus(info.callerSessionId);
                return resolveConfirmedModelChannel(status.state.models);
              },
            );
          } catch (error) {
            throw error instanceof SubSessionLaunchRefusal
              ? error
              : new SubSessionLaunchRefusal(
                  'model_policy_rejected',
                  error instanceof Error ? error.message : String(error),
                );
          }
          remote?.assertCurrent();
          assertLocalCurrent?.();
          if (stopAc.signal.aborted || !isTrusted?.(bridge))
            throw new Error('Target workspace is no longer available.');
        }
        const callerStartupConfig = await readLocalCallerSelection();
        const startupConfig =
          policyStartupConfig &&
          callerStartupConfig?.reasoningEffort !== undefined
            ? {
                ...policyStartupConfig,
                reasoningEffort: callerStartupConfig.reasoningEffort,
              }
            : (policyStartupConfig ?? callerStartupConfig);
        const spawning = bridge.spawnOrAttach({
          workspaceCwd: boundWorkspace,
          ...(startupConfig ? { startupConfig } : {}),
          ...wtInit.buildWorktreeSpawnFields(
            worktree,
            worktreeAllowedRoots,
            failedSpawnTeardowns,
          ),
          sessionScope: 'thread', // force a fresh top-level session, never attach
          // Record the caller as the sub-session's parent so the UI can link it
          // back. Persisted into the sub-session's transcript at spawn time.
          parentSessionId: info.callerSessionId,
          sourceType:
            info.sourceType ||
            (byPerson ? WORKSPACE_SEND_SOURCE_TYPE : SUB_SESSION_SOURCE_TYPE),
          ...(info.sourceId ? { sourceId: info.sourceId } : {}),
          ...(info.model && !startupConfig
            ? { modelServiceId: info.model }
            : {}),
          ...(inheritedAutomaticMemory
            ? { automaticMemory: inheritedAutomaticMemory }
            : {}),
        });
        sub = await spawning.catch(async (error: unknown) => {
          if (isSessionStartupConfigError(error) && error.sessionId) {
            startupConfigRejectedSessionId = error.sessionId;
            if (
              startupConfig &&
              !bridge.hasSessionOrPendingRegistration(error.sessionId)
            ) {
              await rollbackChildSession(bridge, error.sessionId, {
                removeUnusedTranscript: true,
                named,
              });
            }
          }
          throw error;
        });
        spawnedSession = sub;
        if (
          startupConfig &&
          sub.startupConfigApplied?.modelServiceId !==
            startupConfig.modelServiceId
        ) {
          throw new Error(
            'The sub-session did not confirm the inherited model.',
          );
        }
        if (attachWorktree) {
          assertTargetReady = await attachWorktree(sub);
        }
      }
      // A reused session is never rolled back: it is not this launch's to close.
      if (standalone) spawnedSession = sub;
      const sessionId = sub.sessionId;
      // Without the marker on disk, a restart would let the child delegate
      // again and lose where it came from.
      if (
        (remote?.link ||
          (maxDepth > 1 && !byPerson && !isScheduledTaskRunSource(info))) &&
        !reusing &&
        sub.parentSessionPersisted !== true
      ) {
        throw new SubSessionLaunchRefusal(
          'parent_not_persisted',
          'The sub-session could not record where it came from; it was not used.',
        );
      }
      // Fail closed only for scheduled-task runs; every other caller keeps
      // the bridge's best-effort contract (warn and stay on the agent's
      // default model rather than tearing down the spawned session).
      if (
        !standalone &&
        isScheduledTaskRunSource(info) &&
        info.model &&
        sub.modelApplied === false
      ) {
        throw new Error(`sub-session model selection failed: ${info.model}`);
      }
      if (isolatedWorkspace && !standalone) {
        const isolatedCwd =
          await isolatedWorkspace.materializeDirectory(sessionId);
        const changed = await bridge.changeSessionCwd(sessionId, {
          path: isolatedCwd,
          allowedRoots: [boundWorkspace],
          managedRelocation: 'live-conversation',
        });
        if (changed.newCwd !== isolatedCwd) {
          throw new Error(
            'Sub-session workspace directory relocation was rejected.',
          );
        }
      }
      if (!reusing)
        rememberSpawned(sessionId, remote ? null : info.callerSessionId);
      let dispatchApproval:
        | {
            assertCanDispatch(): void;
            expectedApprovalMode: ApprovalMode;
            approvalModeBeforeStart?: ApprovalMode;
          }
        | undefined;
      if (remote || localToolFollowUp) {
        let childApproval = await readApprovalMode(bridge, sessionId);
        const originalMode = childApproval.mode;
        if (originalMode === undefined) {
          throw new Error(
            'The sub-session did not report its approval mode; it was not used.',
          );
        }
        const callerMode = remote?.approvalMode ?? localCallerApproval?.mode;
        if (callerMode === undefined) {
          throw new Error(
            'The calling session did not report its approval mode.',
          );
        }
        remote?.assertCurrent();
        const mode = byPerson
          ? originalMode
          : delegatedApprovalMode(callerMode, originalMode);
        if (localToolFollowUp && mode !== originalMode) {
          throw new Error(
            `Follow-up requires a compatible approval mode. The target is in "${originalMode}", but the delegated mode is "${mode}".`,
          );
        }
        if (!reusing && mode !== originalMode) {
          const change = await bridge.setSessionApprovalMode(sessionId, mode, {
            persist: false,
          });
          if (change.mode !== mode) {
            throw new Error('The sub-session did not apply its approval mode.');
          }
          childApproval = await readApprovalMode(bridge, sessionId);
          if (childApproval.mode !== mode) {
            throw new Error(
              'The sub-session approval mode changed before dispatch.',
            );
          }
        }
        dispatchApproval = {
          assertCanDispatch() {
            assertLocalCurrent?.();
            remote?.assertCurrent();
            localCallerApproval?.assertCurrent();
            childApproval.assertCurrent();
          },
          expectedApprovalMode: mode,
          ...(reusing && mode !== originalMode
            ? { approvalModeBeforeStart: originalMode }
            : {}),
        };
        dispatchApproval.assertCanDispatch();
      }

      if (!reusing) {
        try {
          bridge.updateSessionMetadata(sessionId, {
            displayName: subSessionName(info.name ?? info.prompt),
            titleSource: 'auto',
          });
        } catch (err) {
          log.debug(
            'sub-session: updateSessionMetadata failed',
            sessionId,
            err,
          );
        }
      }

      if (!standalone) {
        const primedTailUuid = await prefetchBridgeTranscriptTailUuid(
          bridge,
          sessionId,
        );
        assertLocalCurrent?.();
        assertTargetReady?.();
        if (stopAc.signal.aborted) {
          throw new Error(
            remote
              ? 'The target workspace stopped before dispatch.'
              : 'The daemon is shutting down; cannot create a sub-session.',
          );
        }
        lastEventId = bridge.getSessionLastEventId(sessionId);
        pendingPermissionIds = bridge.getSessionPendingPermissionIds(sessionId);
        let markPromptAdmitted!: () => void;
        promptAdmission = new Promise<void>((resolve) => {
          markPromptAdmitted = resolve;
        });
        const onPromptAdmitted = () => {
          promptAdmitted = true;
          markPromptAdmitted();
        };
        // A scheduled run's caller is not who sent it.
        const scheduled = isScheduledTaskRunSource(info);
        const source = scheduled
          ? undefined
          : remote
            ? remote.source
            : promptSource(bridge, info.callerSessionId, boundWorkspace);
        const assertApprovalCurrent =
          dispatchApproval?.assertCanDispatch ?? assertLocalCurrent;
        turn = withPrimedTranscriptTailUuid(
          bridge,
          sessionId,
          primedTailUuid,
          () =>
            bridge.sendPrompt(
              sessionId,
              {
                sessionId,
                prompt: [{ type: 'text', text: info.prompt }],
                // Names the sending session above the message in the target's
                // transcript.
                ...(source
                  ? {
                      _meta: {
                        [DAEMON_INPUT_ANNOTATIONS_META_KEY]: [source],
                      },
                    }
                  : scheduled
                    ? { _meta: { 'qwen.daemon.followupSuggestionCount': 0 } }
                    : {}),
              } as Parameters<AcpSessionBridge['sendPrompt']>[1],
              dispatchSignal ??
                (remote || guardedSent ? stopAc.signal : undefined),
              {
                promptId,
                // A prompt from another session is input to this one: the
                // target's UserPromptSubmit hooks see it and its sender.
                ...(source
                  ? {
                      userPrompt: true as const,
                      promptSource: {
                        sessionId: source.sessionId,
                        workspaceCwd: source.workspaceCwd,
                      },
                    }
                  : {}),
                onPromptAdmitted,
                onPromptDispatched,
                dispatchSignal: followUpDispatchAbort?.signal ?? dispatchSignal,
                ...(named || guardedSent || followUpDispatchAbort
                  ? {
                      onPromptWriteStarted: () => {
                        promptWriteStarted = true;
                      },
                    }
                  : {}),
                ...dispatchApproval,
                assertCanDispatch: assertTargetReady
                  ? () => {
                      assertApprovalCurrent?.();
                      assertTargetReady();
                    }
                  : assertApprovalCurrent,
              },
            ),
        );
        queuedTurn = turn;
      }
      return sub;
    };

    try {
      let sub: BridgeSession;
      if (followUpSessionId === undefined) {
        sub = await prepareAndQueue();
      } else {
        const coordinator = getArchiveCoordinator?.();
        if (!coordinator) {
          throw new Error('Session archive coordinator is unavailable.');
        }
        sub = await coordinator.runSharedMany(
          [followUpSessionId],
          prepareAndQueue,
        );
      }
      const sessionId = sub.sessionId;
      const captureDeliveryMetadata = () =>
        collectTrustedDeliveryMetadata({
          bridge,
          sessionId,
          parentSessionId: info.callerSessionId,
          workspaceCwd: boundWorkspace,
          runtimeBaseDir,
        });

      // The result comes from the event stream (turn_error surfaces failures);
      // swallow the promise so it can't raise an unhandled rejection, but log
      // the error so dispatch failures are not invisible.
      void turn.catch((err) => {
        log.debug('sub-session: sendPrompt rejected', sessionId, String(err));
      });

      if (dispatch && dispatchAbort) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error(
              promptWriteStarted
                ? `Sub-session prompt dispatch timed out. Session ${sessionId} may have received the prompt.`
                : 'Sub-session prompt dispatch timed out.',
            );
            reject(error);
            dispatchAbort.abort(error);
          }, sentModeDispatchTimeoutMs);
          timer.unref();
        });
        try {
          await Promise.race([dispatch, turn, deadline]);
          if (!promptDispatched) {
            throw new Error('The sub-session prompt was not dispatched.');
          }
        } finally {
          clearTimeout(timer);
        }
      }

      if (isScheduledTaskRunSource(info) && promptAdmission) {
        await Promise.race([
          promptAdmission,
          turn.then(
            () => undefined,
            (err) =>
              Promise.reject(
                new Error(
                  `sub-session dispatch failed: ${err instanceof Error ? err.message : String(err)}`,
                ),
              ),
          ),
        ]);
      }

      if (info.groupId) {
        try {
          const assign = () =>
            createSessionOrganizationService(
              boundWorkspace,
            ).updateSessionOrganization(sessionId, {
              groupId: info.groupId,
              color: null,
            });
          if (runtimeBaseDir) {
            await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, assign);
          } else {
            await assign();
          }
          bridge.markSessionCatalogChanged();
        } catch (error) {
          writeStderrLine(
            `qwen serve: scheduled-task session ${sessionId} could not be assigned to group ${info.groupId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      // One session can report several completions to the same caller, and
      // the caller treats a repeated task id as one it already has.
      const completionTaskId = reusing ? `${sessionId}:${promptId}` : sessionId;

      if (info.completion === 'sent') {
        let settledStatus: Exclude<OutgoingSubSessionStatus, 'running'> =
          'cancelled';
        // A person sending to an existing session knows it by its title.
        const existingTitle =
          byPerson && reusing ? sessionTitle(bridge, sessionId) : undefined;
        const label = existingTitle ?? subSessionName(info.name ?? info.prompt);
        const promptDerivedLabel =
          existingTitle === undefined && info.name === undefined;
        // A person's message goes into the caller's conversation as a record;
        // the reply comes back as a turn in which the caller's model tells the
        // person what the target said, named by where it came from.
        const notify = reportsBack;
        const notificationLabel = byPerson
          ? `${basename(boundWorkspace)} · ${label}`
          : label;
        const linkWorkspace = remote || byPerson ? boundWorkspace : undefined;
        const personMessage = byPerson ? info.prompt : undefined;
        const fromSession = { sessionId, workspaceCwd: boundWorkspace };
        const task = {
          id: completionTaskId,
          ...fromSession,
          label,
          byPerson,
          ...(promptDerivedLabel ? { promptDerivedLabel: true } : {}),
        };
        const sentRecord = byPerson
          ? sentMessageRecord(task, info.prompt)
          : undefined;
        const releaseListed = listedReport?.reserveFirstTurn();
        const listed = report ?? (releaseListed ? listedReport : undefined);
        listed?.started(task, sentRecord);
        // Hold the concurrency slot until the sub-session's turn finishes
        // (or the daemon shuts down via stop(), or a wall-clock ceiling is
        // reached). Without this the cap is a no-op for sent mode — the
        // fire-and-forget path returns immediately and the slot releases
        // before the sub-session has done any work, letting a looping
        // isolated task exhaust the daemon's session pool.
        const drainAc = new AbortController();
        const drainSignal = AbortSignal.any([
          stopAc.signal,
          drainAc.signal,
          ...(remote && report ? [report.signal] : []),
        ]);
        const targetStopped = () =>
          remote !== undefined && stopAc.signal.reason === 'workspace_stopped';
        let settled = false;
        trackBackgroundWork(
          (async () => {
            let result: string | undefined;
            let lostContact = false;
            let notification:
              | ReturnType<typeof buildSentCompletionNotification>
              | undefined;
            try {
              try {
                const completion = await followSentTurn(
                  bridge,
                  sessionId,
                  promptId,
                  lastEventId,
                  sentModeDrainTimeoutMs,
                  drainSignal,
                  turn,
                  {
                    requirePromptId: reusing,
                    onWaitingChange: (waiting) => listed?.waiting(waiting),
                    onTrackingChange: (trackingStatus) =>
                      listed?.tracking?.(trackingStatus),
                    onNoProgress() {
                      // Once the ACP write starts, the prompt may reach the
                      // child. Keep FIFO ownership until its RPC settles.
                      if (!promptWriteStarted) {
                        followUpDispatchAbort?.abort(
                          new DOMException(
                            'Sub-session follow-up dispatch timed out.',
                            'TimeoutError',
                          ),
                        );
                      }
                    },
                    pendingPermissionIds,
                    ...(sentModeReconnectDelaysMs !== undefined
                      ? { reconnectDelaysMs: sentModeReconnectDelaysMs }
                      : {}),
                    ...(sentModeTurnSettleGraceMs !== undefined
                      ? { turnSettleGraceMs: sentModeTurnSettleGraceMs }
                      : {}),
                  },
                );
                if (
                  (stopAc.signal.aborted && !targetStopped()) ||
                  (remote && report?.signal.aborted)
                )
                  return;
                settledStatus = sentCompletionStatus(completion.stopReason);
                recordTurnOutcome(
                  sessionId,
                  completion.stopReason,
                  targetIsSubSession,
                );
                result = completion.result;
                lostContact = completion.lostContact === true;
                if (notify) {
                  notification = buildSentCompletionNotification(
                    sessionId,
                    notificationLabel,
                    completion.result,
                    completion.stopReason,
                    linkWorkspace,
                    completionTaskId,
                    personMessage,
                    fromSession,
                    sentRecord?.modelText,
                  );
                }
              } catch (err) {
                // The turn's promise rejected (dispatch failure) or the event
                // stream threw — the turn is over and failed; its diagnostic
                // transcript is kept (never a removal candidate). The record
                // happens before the early returns: the daemon and its sweep
                // can outlive a disconnected report signal, and an unrecorded
                // failure would fall into the sweep's unobserved-completion
                // fallback and become a removal candidate. With the feature
                // off no sweeper exists, so nothing may be recorded.
                if (completionTtlMs > 0) nonCleanTerminal.add(sessionId);
                settledStatus = targetStopped() ? 'cancelled' : 'failed';
                if (
                  (stopAc.signal.aborted && !targetStopped()) ||
                  (remote && report?.signal.aborted)
                )
                  return;
                settledStatus = targetStopped() ? 'cancelled' : 'failed';
                if (!notify) return;
                const message =
                  err instanceof Error ? err.message : String(err);
                notification = buildSentCompletionNotification(
                  sessionId,
                  notificationLabel,
                  message,
                  targetStopped() ? 'shutdown' : 'error',
                  linkWorkspace,
                  completionTaskId,
                  personMessage,
                  fromSession,
                  sentRecord?.modelText,
                );
              } finally {
                if (!settled) {
                  settled = true;
                  listed?.settled(
                    settledStatus,
                    result,
                    lostContact,
                    captureDeliveryMetadata,
                    notification,
                  );
                  releaseListed?.();
                  if (remote) {
                    drainAc.abort();
                    releaseOnce();
                  }
                  releaseReusedClient();
                }
              }
              if (!notification) return;
              try {
                if (remote) {
                  await remote.deliverCompletion(notification, {
                    signal: stopAc.signal,
                  });
                } else {
                  await deliverSentCompletion(
                    bridge,
                    boundWorkspace,
                    info.callerSessionId,
                    notification,
                    stopAc.signal,
                    undefined,
                    isolatedWorkspace,
                    standaloneService,
                  );
                }
                listed?.notificationDelivered?.(notification);
              } catch (notificationError) {
                if (!stopAc.signal.aborted) {
                  writeStderrLine(
                    `qwen serve: sub-session ${sessionId} completion could not be returned to parent ${info.callerSessionId}: ${notificationError instanceof Error ? notificationError.message : String(notificationError)}`,
                  );
                }
              }
            } finally {
              if (!settled) {
                settled = true;
                listed?.settled(
                  settledStatus,
                  result,
                  lostContact,
                  captureDeliveryMetadata,
                  notification,
                );
                releaseListed?.();
                releaseReusedClient();
              }
              drainAc.abort();
              // Use releaseOnce (not raw release) — if spawn succeeded but the
              // outer catch also fires release, using raw release would double-
              // free the slot.
              releaseOnce();
              remote?.releaseCompletionSlot?.();
            }
          })(),
        );
        return {
          sessionId,
          ...(remote || worktree ? { workspaceCwd: boundWorkspace } : {}),
          ...(worktree ? { worktreePath: worktree.path } : {}),
          ...(reusing ? { taskId: completionTaskId } : {}),
          ...(sub.parentSessionPersisted !== undefined
            ? { parentSessionPersisted: sub.parentSessionPersisted }
            : {}),
        };
      }

      let slotFollowsTurn = false;
      // first-turn: hold the slot synchronously until the turn completes.
      // stopAc.signal is composed inside awaitFirstTurn so stop() aborts
      // the subscription (stopReason: 'shutdown'). Also race against the
      // sendPrompt promise — if it rejects (API 429, network timeout, auth
      // failure), turn_complete/turn_error never fire and the caller would
      // otherwise wait the full timeout.
      try {
        const turnError: Promise<never> = turn.then(
          () => new Promise<never>(() => {}), // never resolves on success
          (err: unknown) =>
            Promise.reject(
              err instanceof SubSessionLaunchRefusal
                ? err
                : new Error(
                    `sub-session dispatch failed: ${err instanceof Error ? err.message : String(err)}`,
                  ),
            ),
        );
        const firstTurn = awaitFirstTurn(
          bridge,
          sessionId,
          promptId,
          lastEventId,
          firstTurnTimeoutMs,
          stopAc.signal,
          { requirePromptId: reusing },
        );
        // The record follows the turn on the observation budget, which pauses
        // while the target waits on a person; the wait above must not pause,
        // or an unanswered approval would hold the caller's turn. Subscribing
        // second leaves a full event bus to refuse the record, not the launch.
        const releaseListed = listedReport?.reserveFirstTurn();
        if (listedReport && releaseListed) {
          slotFollowsTurn = remote?.link !== undefined;
          const listed = listedReport;
          listed.started({
            id: completionTaskId,
            sessionId,
            workspaceCwd: boundWorkspace,
            label: subSessionName(info.name ?? info.prompt),
            byPerson: false,
            promptDerivedLabel: info.name === undefined,
          });
          const followAc = new AbortController();
          const followSignal = AbortSignal.any([
            stopAc.signal,
            listed.signal,
            followAc.signal,
          ]);
          trackBackgroundWork(
            (async () => {
              let status: Exclude<OutgoingSubSessionStatus, 'running'> =
                'failed';
              let result: string | undefined;
              try {
                const completion = await Promise.race([
                  awaitFirstTurn(
                    bridge,
                    sessionId,
                    promptId,
                    lastEventId,
                    sentModeDrainTimeoutMs,
                    followSignal,
                    {
                      requirePromptId: reusing,
                      onWaitingChange: (waiting) => listed.waiting(waiting),
                      pendingPermissionIds,
                    },
                  ),
                  turnError,
                ]);
                status = sentCompletionStatus(completion.stopReason);
                result = completion.result;
              } catch {
                if (followSignal.aborted) status = 'cancelled';
              } finally {
                // A failed dispatch settles the record while its stream is open.
                followAc.abort();
                listed.settled(
                  status,
                  result,
                  undefined,
                  captureDeliveryMetadata,
                );
                releaseListed();
                if (slotFollowsTurn) releaseOnce();
              }
            })(),
          );
        }
        const { result, stopReason } = await Promise.race([
          firstTurn,
          turnError,
        ]);
        recordTurnOutcome(sessionId, stopReason, targetIsSubSession);
        return {
          sessionId,
          ...(remote || worktree ? { workspaceCwd: boundWorkspace } : {}),
          ...(worktree ? { worktreePath: worktree.path } : {}),
          ...(reusing ? { taskId: completionTaskId } : {}),
          result,
          stopReason,
          ...(sub.parentSessionPersisted !== undefined
            ? { parentSessionPersisted: sub.parentSessionPersisted }
            : {}),
        };
      } finally {
        if (!slotFollowsTurn) releaseOnce();
        releaseReusedClient();
      }
    } catch (err) {
      // Spawn/admission/dispatch failure — surface it as the tool's error.
      releaseOnce();
      remote?.releaseCompletionSlot?.();
      releaseReusedClient();
      const removeWorktreeNow = async () => {
        const remove = rollbackWorktree;
        if (!remove) return;
        rollbackWorktree = undefined;
        await remove().catch((error) =>
          log.debug('Worktree rollback failed', error),
        );
      };
      // Remove the prepared worktree only once the child is gone, so a deferred
      // (timed-out) rollback below or an abandoned failed-spawn teardown cannot
      // delete a checkout under a still-running child: the gate is re-evaluated
      // after the session/channel settles, not while it is still live.
      const removeWorktreeIfOrphaned = async () => {
        if (!rollbackWorktree || promptAdmitted) return;
        if (spawnedSession) {
          if (
            !bridge.hasSessionOrPendingRegistration(spawnedSession.sessionId)
          ) {
            await removeWorktreeNow();
          }
          return;
        }
        // Agent rejected `initialCwd` before creating or entering any session.
        if (wtInit.getWorktreeInitialCwdRejectionKind(err)) {
          await removeWorktreeNow();
          return;
        }
        if (
          startupConfigRejectedSessionId !== undefined &&
          bridge.hasSessionOrPendingRegistration(startupConfigRejectedSessionId)
        ) {
          log.debug(
            'Sub-session worktree preserved after startupConfig rejection because session is still registered',
            startupConfigRejectedSessionId,
            worktree,
          );
          return;
        }
        if (failedSpawnTeardowns.length > 0) {
          const teardownWait = Promise.all(
            failedSpawnTeardowns.map((settlement) =>
              settlement.catch(() => false),
            ),
          ).then(async (results) => {
            if (
              results.every(Boolean) &&
              (!startupConfigRejectedSessionId ||
                !bridge.hasSessionOrPendingRegistration(
                  startupConfigRejectedSessionId,
                ))
            ) {
              await removeWorktreeNow();
            } else {
              log.debug(
                'Sub-session worktree preserved after failed spawn because abandoned teardown was inconclusive',
                worktree,
              );
            }
          });
          trackBackgroundWork(teardownWait);
          return;
        }
        await removeWorktreeNow();
      };
      // If the spawn succeeded but a later step failed (e.g. sendPrompt threw
      // synchronously), roll back the orphaned session so it doesn't leak a slot
      // in the bridge's session pool while this launch reports failure.
      if (spawnedSession !== undefined && isolatedWorkspace && !standalone) {
        const sessionId = spawnedSession.sessionId;
        let sessionClosed = false;
        try {
          if (spawnedSession.attached) {
            if (spawnedSession.clientId) {
              await bridge.detachClient(sessionId, spawnedSession.clientId);
            }
          } else {
            sessionClosed = await bridge.killSession(sessionId, {
              requireZeroAttaches: true,
            });
          }
        } catch (cleanupError) {
          log.debug(
            'sub-session: isolated session rollback failed',
            sessionId,
            cleanupError,
          );
        }
        if (sessionClosed) {
          if (!promptAdmitted) {
            try {
              const worktreeRoot = await getWorktreeRoot?.();
              const removeTranscript = () =>
                new SessionService(boundWorkspace, {
                  ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
                }).removeSession(sessionId);
              const transcriptRemoved = runtimeBaseDir
                ? await Storage.runWithResolvedRuntimeBaseDir(
                    runtimeBaseDir,
                    removeTranscript,
                  )
                : await removeTranscript();
              if (transcriptRemoved) bridge.markSessionCatalogChanged();
            } catch (cleanupError) {
              log.debug(
                'sub-session: isolated transcript cleanup failed',
                sessionId,
                cleanupError,
              );
            }
          }
          try {
            await isolatedWorkspace.discardEmptyDirectory(sessionId);
          } catch (cleanupError) {
            log.debug(
              'sub-session: isolated workspace cleanup failed',
              sessionId,
              cleanupError,
            );
          }
        }
      } else if (spawnedSession !== undefined && !standalone) {
        const sessionId = spawnedSession.sessionId;
        const timedOut = dispatchAbort?.signal.aborted === true;
        const removeUnusedTranscript = named
          ? !promptWriteStarted && !promptDispatched
          : !promptAdmitted;
        const rollback = () =>
          rollbackChildSession(bridge, sessionId, {
            removeUnusedTranscript,
            named,
          });
        if (!timedOut && (!named || removeUnusedTranscript)) {
          await rollback();
        } else if (timedOut && removeUnusedTranscript && queuedTurn) {
          // Let the cancelled turn drop its queue slot before the idle close,
          // then remove the worktree once the session is actually gone.
          void queuedTurn
            .then(rollback, rollback)
            .then(removeWorktreeIfOrphaned, removeWorktreeIfOrphaned);
        }
      }
      await removeWorktreeIfOrphaned();
      writeStderrLine(
        `qwen serve: create_sub_session failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err instanceof Error ? err : new Error(String(err));
    }
  };

  const assertMayDelegate = async (
    bridge: AcpSessionBridge,
    caller: {
      sessionId: string;
      parentSessionId?: string;
      sourceType?: string;
    },
    limit: number,
  ): Promise<void> => {
    const unavailable = () =>
      new Error(
        'Cannot verify the sub-session nesting depth in this workspace.',
      );
    let current = caller;
    for (let depth = 0; ; depth++) {
      const parent = spawnedParents.has(current.sessionId)
        ? spawnedParents.get(current.sessionId)
        : current.parentSessionId;
      if (parent === undefined) {
        if (current.sourceType === SUB_SESSION_SOURCE_TYPE) throw unavailable();
        return;
      }
      if (depth + 1 >= limit) {
        throw new Error(
          limit === 1
            ? 'A sub-session cannot create further sub-sessions (nesting is capped at one level).'
            : `Sub-session nesting is capped at ${limit} levels (serve.maxSubSessionDepth).`,
        );
      }
      if (!parent || parent.startsWith('daemon-link:')) throw unavailable();
      try {
        current = bridge.getSessionSummary(parent);
      } catch (error) {
        if (!(error instanceof SessionNotFoundError)) throw error;
        if (!isValidSessionId(parent)) throw unavailable();
        const service = new SessionService(boundWorkspace, { runtimeBaseDir });
        const stored = await service.readCreationMetadataIfReadable(
          parent,
          'active',
        );
        if (!stored || stopAc.signal.aborted) throw unavailable();
        current = { sessionId: parent, ...stored };
      }
    }
  };

  /** The checks on the caller before it may launch somewhere else. */
  const checkCaller = (callerSessionId: string) => {
    if (stopAc.signal.aborted) {
      throw new Error(
        'The daemon is shutting down; cannot create a sub-session.',
      );
    }
    const bridge = getBridge();
    if (!bridge) {
      throw new Error('Session bridge is not available.');
    }
    const caller = bridge.getSessionSummary(callerSessionId);
    if (
      isolatedWorkspace ||
      isReservedStandaloneSessionSourceType(caller.sourceType)
    ) {
      throw new Error(
        'This session cannot create sub-sessions in another workspace.',
      );
    }
    const assertCallerCurrent = () => {
      if (stopAc.signal.aborted || isTrusted?.(bridge) !== true) {
        throw new Error(
          'This workspace is not trusted or is no longer active, so its sessions ' +
            'cannot run sub-sessions in another workspace.',
        );
      }
    };
    assertCallerCurrent();
    return { bridge, caller, assertCallerCurrent };
  };

  const getNamedTarget = async (
    callerSessionId: string,
    workspace: string,
    byPerson = false,
  ) => {
    const { bridge, caller, assertCallerCurrent } =
      checkCaller(callerSessionId);
    if (!resolveWorkspace) {
      throw new Error(
        'Sub-sessions in another workspace are not available here.',
      );
    }
    const target = resolveWorkspace(workspace);
    if (!byPerson) {
      await assertMayDelegate(
        bridge,
        caller,
        target.kind !== 'refused' && target.launcher === launcher
          ? maxDepth
          : 1,
      );
      assertCallerCurrent();
    }
    if (target.kind === 'refused') throw new Error(target.reason);
    target.assertCurrent();
    return { bridge, target, assertCallerCurrent };
  };

  /** The link the model named, refused with the names it could use. */
  const findLink = (name: string): DaemonLink => {
    let links: DaemonLink[];
    try {
      links = readDaemonLinks();
    } catch {
      throw new Error(
        'The daemon link file is unreadable. Ask the operator to check it with `qwen daemon link list`.',
      );
    }
    const link = links.find((entry) => entry.name === name);
    if (link) return link;
    throw new Error(
      links.length === 0
        ? `No daemon is linked, so "${name}" is unknown. The operator links one with \`qwen daemon link add\`.`
        : `No daemon is linked as "${name}". Linked daemons: ${links.map((entry) => entry.name).join(', ')}.`,
    );
  };

  const resolveDestination: ResolveSubSessionWorkspaceHandler = async (
    callerSessionId,
    workspace,
    daemon,
  ) => {
    if (daemon !== undefined) {
      const { bridge, caller } = checkCaller(callerSessionId);
      await assertMayDelegate(bridge, caller, 1);
      const binding = await resolveLinkedWorkspace(
        findLink(daemon),
        workspace,
        stopAc.signal,
      );
      return { ...binding, sameWorkspace: false };
    }
    const { target } = await getNamedTarget(callerSessionId, workspace);
    return {
      workspaceId: target.workspaceId,
      workspaceCwd: target.workspaceCwd,
      workspaceGeneration: target.workspaceGeneration,
      sameWorkspace: target.launcher === launcher,
    };
  };

  // Listed launches per caller, for the caller's task list.
  const outgoing = new Map<string, OutgoingSubSessionTask[]>();
  // Key by record, not task id: different targets can issue the same id.
  // Keep text out of Web Shell snapshots and bound it across all callers.
  const promptDerivedLabels = new WeakSet<OutgoingSubSessionTask>();
  const results = new Map<OutgoingSubSessionTask, string>();
  const hadResult = new WeakSet<OutgoingSubSessionTask>();
  const persistFailed = new WeakSet<OutgoingSubSessionTask>();
  const finalizations = new WeakMap<
    OutgoingSubSessionTask,
    Promise<SubSessionDeliverySummary>
  >();
  const backgroundWork = new Set<Promise<void>>();
  const pendingFinalizations = new Set<Promise<SubSessionDeliverySummary>>();
  const trackBackgroundWork = (work: Promise<void>): void => {
    backgroundWork.add(work);
    void work.then(
      () => backgroundWork.delete(work),
      () => backgroundWork.delete(work),
    );
  };
  const trackLaunch = <T>(work: Promise<T>): Promise<T> => {
    const tracked = work.then(
      () => undefined,
      () => undefined,
    );
    backgroundWork.add(tracked);
    void tracked.finally(() => backgroundWork.delete(tracked));
    return work;
  };
  const deliverySummaries = new WeakMap<
    OutgoingSubSessionTask,
    SubSessionDeliverySummary
  >();
  const resultStoreRoot = runtimeBaseDir;
  const resultIdentityFor = (
    record: OutgoingSubSessionTask,
    parentSessionId: string,
  ): SubSessionResultIdentity | undefined => {
    const identity: SubSessionResultIdentity = {
      workspaceId,
      parentSessionId: normalizeSessionIdForLookup(parentSessionId),
      targetSessionId: record.sessionId,
      targetWorkspaceCwd: record.workspaceCwd,
      taskId: record.id,
      ...(record.daemonLink ? { daemonLink: record.daemonLink } : {}),
      ...(record.workspaceId ? { targetWorkspaceId: record.workspaceId } : {}),
    };
    return isValidSubSessionResultIdentity(identity) ? identity : undefined;
  };
  const waiters = new Map<string, Set<() => void>>();
  const activeOutgoing = new Map<string, number>();
  const activeFirstTurn = new Map<string, number>();
  const recordMeta = new WeakMap<
    OutgoingSubSessionTask,
    { recordId: string; ownerInstanceId: string }
  >();
  const loadedParents = new Set<string>();
  // Records a parked wait still has to read, refcounted across concurrent
  // waits. Evicting one would report a task that completed during the wait as
  // unavailable, so trimming skips them until that wait settles.
  const pinned = new Map<OutgoingSubSessionTask, number>();
  // One rule for both the snapshot and the rows a parked wait pins, so an
  // untrusted bridge cannot pin rows its wait can never read.
  const isVisibleOutgoing = (
    task: OutgoingSubSessionTask,
    trusted: boolean | undefined,
  ): boolean =>
    !task.byPerson &&
    (trusted || (!task.daemonLink && task.workspaceCwd === boundWorkspace));
  const trimOutgoing = (
    list: OutgoingSubSessionTask[],
    keep?: OutgoingSubSessionTask,
  ) => {
    while (list.length > MAX_OUTGOING_PER_CALLER) {
      // `keep` is the record whose own settlement is trimming: running sent
      // and first-turn launches are capped separately, so a caller can hold
      // more than MAX_OUTGOING_PER_CALLER running rows and this row can be the
      // only trimmable one. Evicting it here would drop the result before any
      // waiter re-snapshots, reporting a completed task as unavailable.
      const settled = list.findIndex(
        (entry) =>
          entry.status !== 'running' && entry !== keep && !pinned.has(entry),
      );
      if (settled === -1) break;
      results.delete(list[settled]!);
      list.splice(settled, 1);
    }
  };
  const metaFor = (
    task: OutgoingSubSessionTask,
  ): { recordId: string; ownerInstanceId: string } => {
    let meta = recordMeta.get(task);
    if (!meta) {
      meta = {
        recordId: randomUUID(),
        ownerInstanceId: taskRegistry?.instanceId ?? '',
      };
      recordMeta.set(task, meta);
    }
    return meta;
  };
  const serializeTasks = (
    list: readonly OutgoingSubSessionTask[],
  ): PersistedSubSessionTask[] =>
    list.map((task) => ({
      ...task,
      ...(promptDerivedLabels.has(task)
        ? { label: task.sessionId.slice(0, 8) }
        : {}),
      ...metaFor(task),
    }));
  const pendingFor = (
    record: OutgoingSubSessionTask,
    notification: BridgeBackgroundNotification,
  ): PersistedSubSessionNotification => ({
    recordId: metaFor(record).recordId,
    taskId: notification.taskId,
    target: {
      sessionId: record.sessionId,
      workspaceCwd: record.workspaceCwd,
      ...(record.daemonLink !== undefined
        ? { daemonLink: record.daemonLink }
        : {}),
      ...(record.workspaceId !== undefined
        ? { workspaceId: record.workspaceId }
        : {}),
      ...(record.workspaceGeneration !== undefined
        ? { workspaceGeneration: record.workspaceGeneration }
        : {}),
    },
    notification,
    createdAt: Date.now(),
  });
  const persistTasks = (callerSessionId: string, key: string): void => {
    if (!taskRegistry) return;
    taskRegistry.saveTasks(
      callerSessionId,
      serializeTasks(outgoing.get(key) ?? []),
    );
  };
  const ensureParentLoaded = (callerSessionId: string): void => {
    const key = normalizeSessionIdForLookup(callerSessionId);
    if (!taskRegistry || loadedParents.has(key)) return;
    loadedParents.add(key);
    const snapshot = taskRegistry.loadParent(callerSessionId);
    if (snapshot.tasks.length === 0) return;
    const loaded = snapshot.tasks.map((persisted) => {
      const { recordId, ownerInstanceId, ...task } = persisted;
      recordMeta.set(task, { recordId, ownerInstanceId });
      return task;
    });
    const existing = outgoing.get(key) ?? [];
    const merged = [...loaded, ...existing];
    const before = merged.length;
    trimOutgoing(merged);
    outgoing.set(key, merged);
    if (merged.length !== before || existing.length > 0) {
      taskRegistry.saveTasks(callerSessionId, serializeTasks(merged));
    }
  };
  const take = (counts: Map<string, number>, key: string) => {
    const count = counts.get(key) ?? 0;
    if (count >= MAX_OUTGOING_PER_CALLER) return undefined;
    counts.set(key, count + 1);
    return () => {
      const active = counts.get(key)!;
      if (active === 1) counts.delete(key);
      else counts.set(key, active - 1);
    };
  };
  const resolveSettledTask = async (
    task: OutgoingSubSessionTask,
    parentSessionId: string,
    memoryResult: string | undefined,
  ): Promise<Record<string, unknown>> => {
    const pendingFinalization = finalizations.get(task);
    let delivery = deliverySummaries.get(task);
    if (pendingFinalization) {
      try {
        delivery = await pendingFinalization;
      } catch {
        delivery = deliverySummaries.get(task) ?? delivery;
      }
    }
    if (memoryResult !== undefined) {
      return {
        result: memoryResult,
        delivery: delivery ?? { resultAvailable: true },
      };
    }
    let reason: SubSessionUnavailableReason | undefined;
    if (task.status !== 'completed') {
      reason = task.lostContact
        ? 'lost_contact'
        : task.status === 'failed'
          ? 'failed'
          : task.status === 'interrupted'
            ? 'interrupted'
            : 'cancelled';
    } else if (!hadResult.has(task)) {
      reason = task.lostContact ? 'lost_contact' : 'not_recorded';
    } else {
      const identity = resultIdentityFor(task, parentSessionId);
      if (identity && resultStoreRoot) {
        const read = await readSubSessionResult(resultStoreRoot, identity);
        if (read.status === 'ok') {
          const restored = read.record.result;
          results.set(task, restored);
          hadResult.add(task);
          if (results.size > MAX_QUERY_RESULTS) {
            results.delete(results.keys().next().value!);
          }
          return {
            result: restored,
            delivery: { ...read.record.delivery, resultAvailable: true },
          };
        }
        reason =
          read.status === 'missing'
            ? persistFailed.has(task)
              ? 'store_unreadable'
              : 'evicted'
            : read.status === 'invalid'
              ? 'store_corrupt'
              : 'store_unreadable';
      } else {
        reason = persistFailed.has(task) ? 'store_unreadable' : 'evicted';
      }
    }
    return {
      resultUnavailable: true,
      unavailableReason: reason ?? 'not_recorded',
      delivery: { ...(delivery ?? {}), resultAvailable: false },
    };
  };
  const queryOutgoing: SubSessionLauncher['queryOutgoing'] = async (
    {
      callerSessionId,
      taskIds,
      mode,
      timeoutMs = DEFAULT_SUB_SESSION_QUERY_TIMEOUT_MS,
    },
    signal,
  ) => {
    const key = normalizeSessionIdForLookup(callerSessionId);
    const cancellation = AbortSignal.any([stopAc.signal, signal]);
    cancellation.throwIfAborted();
    ensureParentLoaded(callerSessionId);
    const snapshotBase = () => {
      const bridge = getBridge();
      const trusted = bridge && isTrusted?.(bridge);
      const visible = (outgoing.get(key) ?? []).filter((task) =>
        isVisibleOutgoing(task, trusted),
      );
      const ids = taskIds ?? [...new Set(visible.map((task) => task.id))];
      const tasks: Array<Record<string, unknown>> = [];
      const pending = new Map<
        number,
        { task: OutgoingSubSessionTask; memoryResult: string | undefined }
      >();
      let running = 0;
      let settleable = 0;
      ids.forEach((taskId, index) => {
        const matches = visible.filter((task) => task.id === taskId);
        const task = matches[0];
        if (!task || matches.length !== 1) {
          tasks.push({
            taskId,
            status: 'unavailable',
            unavailableReason: matches.length > 1 ? 'ambiguous' : 'unknown',
          });
          return;
        }
        const { id, byPerson: _byPerson, ...metadata } = task;
        settleable += 1;
        if (task.status === 'running') running += 1;
        tasks.push({ taskId: id, ...metadata });
        if (taskIds && task.status !== 'running') {
          pending.set(index, { task, memoryResult: results.get(task) });
        }
      });
      // An unavailable id is terminal but never settles, so `any` counts only
      // the tasks that can still report a result.
      const timedOut =
        !!taskIds &&
        (mode === 'any' ? running > 0 && running === settleable : running > 0);
      return { tasks, timedOut, pending };
    };
    const resolveSnapshot = async (
      base: ReturnType<typeof snapshotBase>,
    ): Promise<{
      tasks: Array<Record<string, unknown>>;
      timedOut: boolean;
    }> => {
      const { tasks, timedOut, pending } = base;
      if (pending.size === 0) return { tasks, timedOut };
      const resolved = [...tasks];
      await Promise.all(
        [...pending.entries()].map(async ([index, entry]) => {
          const fields = await resolveSettledTask(
            entry.task,
            key,
            entry.memoryResult,
          );
          resolved[index] = { ...tasks[index], ...fields };
        }),
      );
      return { tasks: resolved, timedOut };
    };
    const initialBase = snapshotBase();
    if (!initialBase.timedOut || timeoutMs === 0) {
      return resolveSnapshot(initialBase);
    }

    const heldBridge = getBridge();
    const heldTrusted = heldBridge && isTrusted?.(heldBridge);
    const heldVisible = (outgoing.get(key) ?? []).filter((task) =>
      isVisibleOutgoing(task, heldTrusted),
    );
    // A duplicated id reads as `unavailable`, so pinning both records would
    // hold rows no wait can read for the whole park.
    const held = heldVisible.filter(
      (task) =>
        taskIds?.includes(task.id) &&
        heldVisible.filter((other) => other.id === task.id).length === 1,
    );
    for (const task of held) pinned.set(task, (pinned.get(task) ?? 0) + 1);
    return new Promise<{
      tasks: Array<Record<string, unknown>>;
      timedOut: boolean;
    }>((resolve, reject) => {
      const listeners = waiters.get(key) ?? new Set<() => void>();
      const cleanup = () => {
        clearTimeout(timer);
        cancellation.removeEventListener('abort', abort);
        listeners.delete(changed);
        if (!listeners.size) waiters.delete(key);
        for (const task of held) {
          const left = (pinned.get(task) ?? 1) - 1;
          if (left > 0) pinned.set(task, left);
          else pinned.delete(task);
        }
        // Run the trim the pins deferred, so the list does not stay over its
        // cap until an unrelated launch or settlement. trimOutgoing skips
        // pinned rows itself, so a sibling wait — here or in another caller —
        // must not suppress the rows this one just released. Every caller
        // snapshots before cleaning up, so no waiter loses a row it still has
        // to read.
        trimOutgoing(outgoing.get(key) ?? []);
      };
      const abort = () => {
        cleanup();
        reject(cancellation.reason);
      };
      const finish = (base: ReturnType<typeof snapshotBase>) => {
        cleanup();
        void resolveSnapshot(base).then(resolve, reject);
      };
      const changed = () => {
        const base = snapshotBase();
        if (!base.timedOut) finish(base);
      };
      const timer = setTimeout(() => {
        finish(snapshotBase());
      }, timeoutMs);
      timer.unref();
      listeners.add(changed);
      waiters.set(key, listeners);
      cancellation.addEventListener('abort', abort, { once: true });
    });
  };
  const outgoingChanged = (callerSessionId: string) => {
    waiters
      .get(normalizeSessionIdForLookup(callerSessionId))
      ?.forEach((notify) => notify());
    getBridge()?.publishWorkspaceEvent({
      type: 'sub_session_task_changed',
      data: { sessionId: callerSessionId },
    });
  };
  const outgoingReport = (callerSessionId: string): OutgoingReport => {
    const key = normalizeSessionIdForLookup(callerSessionId);
    let record: OutgoingSubSessionTask | undefined;
    return {
      signal: stopAc.signal,
      reserve() {
        const release = take(activeOutgoing, key);
        if (!release) {
          throw new Error(
            `Too many outgoing sub-sessions for this session (cap ${MAX_OUTGOING_PER_CALLER}); wait for one to finish.`,
          );
        }
        return release;
      },
      reserveFirstTurn: () => take(activeFirstTurn, key),
      started(task, sentRecord) {
        const { promptDerivedLabel, ...taskFields } = task;
        ensureParentLoaded(callerSessionId);
        if (sentRecord !== undefined) {
          getBridge()
            ?.appendExternalRecord(callerSessionId, sentRecord)
            .catch((error: unknown) => {
              writeStderrLine(
                `qwen serve: could not record a /send message in session ${callerSessionId}: ${error instanceof Error ? error.message : String(error)}`,
              );
            });
        }
        record = {
          ...taskFields,
          status: 'running',
          startTime: Date.now(),
          waitingForInput: false,
        };
        if (promptDerivedLabel) promptDerivedLabels.add(record);
        metaFor(record);
        const list = [...(outgoing.get(key) ?? []), record];
        trimOutgoing(list);
        outgoing.set(key, list);
        persistTasks(callerSessionId, key);
        outgoingChanged(callerSessionId);
      },
      waiting(waitingForInput) {
        if (!record || record.status !== 'running') return;
        if (record.waitingForInput === waitingForInput) return;
        record.waitingForInput = waitingForInput;
        persistTasks(callerSessionId, key);
        outgoingChanged(callerSessionId);
      },
      tracking(trackingStatus) {
        if (!record || record.status !== 'running') return;
        if (record.trackingStatus === trackingStatus) return;
        if (trackingStatus === undefined) delete record.trackingStatus;
        else record.trackingStatus = trackingStatus;
        persistTasks(callerSessionId, key);
        outgoingChanged(callerSessionId);
      },
      settled(
        status,
        result,
        lostContact,
        captureDelivery,
        completionNotification,
      ) {
        if (!record || record.status !== 'running') return;
        record.status = status;
        delete record.trackingStatus;
        record.endTime = Date.now();
        record.waitingForInput = false;
        if (lostContact) record.lostContact = true;
        const settledRecord = record;
        const hasResult =
          !settledRecord.byPerson &&
          status === 'completed' &&
          result !== undefined;
        let cachedResult: string | undefined;
        if (hasResult && result !== undefined) {
          cachedResult = truncateUtf16(result, MAX_QUERY_RESULT_CHARS);
          results.set(settledRecord, cachedResult);
          hadResult.add(settledRecord);
        }
        const finalization = (async (): Promise<SubSessionDeliverySummary> => {
          const fallback: SubSessionDeliverySummary = {
            resultAvailable: hasResult,
          };
          try {
            let metadata: TrustedDeliveryMetadata = {};
            if (
              !settledRecord.byPerson &&
              !settledRecord.daemonLink &&
              captureDelivery
            ) {
              try {
                metadata = await captureDelivery();
              } catch (error) {
                log.debug(
                  'sub-session: delivery metadata capture failed',
                  settledRecord.id,
                  error,
                );
              }
            }
            const delivery: SubSessionDeliverySummary = {
              resultAvailable: hasResult,
              ...(metadata.pr ? { pr: metadata.pr } : {}),
              ...(metadata.branch ? { branch: metadata.branch } : {}),
              ...(metadata.head ? { head: metadata.head } : {}),
            };
            deliverySummaries.set(settledRecord, delivery);
            if (hasResult && cachedResult !== undefined && resultStoreRoot) {
              const identity = resultIdentityFor(settledRecord, key);
              if (identity) {
                try {
                  await writeSubSessionResult(resultStoreRoot, identity, {
                    status,
                    endTime: settledRecord.endTime ?? Date.now(),
                    result: cachedResult,
                    delivery,
                  });
                } catch (error) {
                  persistFailed.add(settledRecord);
                  log.debug(
                    'sub-session: result persistence failed',
                    settledRecord.id,
                    error,
                  );
                }
              } else {
                persistFailed.add(settledRecord);
              }
            }
            return delivery;
          } catch (error) {
            log.debug(
              'sub-session: result finalization failed',
              settledRecord.id,
              error,
            );
            deliverySummaries.set(settledRecord, fallback);
            return fallback;
          }
        })();
        finalizations.set(settledRecord, finalization);
        pendingFinalizations.add(finalization);
        void finalization.then(
          () => pendingFinalizations.delete(finalization),
          () => pendingFinalizations.delete(finalization),
        );
        const list = outgoing.get(key);
        if (list) trimOutgoing(list, settledRecord);
        if (results.size > MAX_QUERY_RESULTS) {
          results.delete(results.keys().next().value!);
        }
        if (taskRegistry) {
          const pending =
            completionNotification !== undefined
              ? pendingFor(record, completionNotification)
              : undefined;
          taskRegistry.recordSettled(
            callerSessionId,
            serializeTasks(outgoing.get(key) ?? []),
            pending,
          );
        }
        outgoingChanged(callerSessionId);
      },
      pendingNotification(notification) {
        if (!record || !taskRegistry) return;
        taskRegistry.recordPendingNotification(
          callerSessionId,
          pendingFor(record, notification),
        );
      },
      notificationDelivered(notification) {
        if (!record || !taskRegistry) return;
        const meta = recordMeta.get(record);
        if (!meta) return;
        taskRegistry.acknowledgePendingNotification(
          callerSessionId,
          meta.recordId,
          notification.taskId,
        );
      },
    };
  };
  const listOutgoing = (callerSessionId: string) => {
    ensureParentLoaded(callerSessionId);
    return (
      outgoing.get(normalizeSessionIdForLookup(callerSessionId)) ?? []
    ).map((task) => ({ ...task }));
  };

  const launchAs = async (
    info: CreateSubSessionInfo,
    byPerson: boolean,
  ): Promise<LaunchResult> => {
    const {
      workspace,
      workspaceGeneration,
      daemon,
      requiresYolo,
      requiresAutoMode,
      ...local
    } = info;
    const report = outgoingReport(info.callerSessionId);
    if (daemon !== undefined) {
      if (workspace === undefined) {
        throw new Error(
          'A sub-session on another daemon requires a workspace there.',
        );
      }
      return trackLaunch(
        runOnLinkedDaemon(
          local,
          { daemon, workspace, workspaceGeneration },
          { requiresYolo, requiresAutoMode },
          report,
          byPerson,
        ),
      );
    }
    if (workspace === undefined)
      return trackLaunch(run(local, undefined, undefined, byPerson, report));
    const { bridge, target, assertCallerCurrent } = await getNamedTarget(
      info.callerSessionId,
      workspace,
      byPerson,
    );
    if (
      !workspaceGeneration ||
      target.workspaceGeneration !== workspaceGeneration
    ) {
      throw new Error('The workspace target changed. Request approval again.');
    }
    const isLocal = target.launcher === launcher;
    const callerApproval =
      !isLocal || requiresYolo || requiresAutoMode
        ? await readApprovalMode(bridge, info.callerSessionId)
        : undefined;
    if (requiresYolo && callerApproval?.mode !== ApprovalMode.YOLO) {
      throw new Error('A named workspace requires one-time approval.');
    }
    if (requiresAutoMode && callerApproval?.mode !== ApprovalMode.AUTO) {
      throw new Error('A named workspace requires one-time approval.');
    }
    const assertTargetCurrent = () => {
      assertCallerCurrent();
      target.assertCurrent();
      if (!byPerson) callerApproval?.assertCurrent();
    };
    if (isLocal) {
      return trackLaunch(
        run(local, undefined, assertTargetCurrent, byPerson, report),
      );
    }
    if (callerApproval?.mode === undefined) {
      throw new Error(
        'This session did not report its approval mode, so it cannot run ' +
          'sub-sessions in another workspace.',
      );
    }
    let releaseCompletionSlot: (() => void) | undefined;
    if (local.completion === 'sent') {
      if (!callerApproval.canAcceptBackgroundNotifications) {
        throw new Error(
          'Cross-workspace sent completion requires chat recording in the caller. Use first-turn to wait for the result.',
        );
      }
      if (outstandingRemoteCompletions >= maxConcurrentTotal) {
        throw new Error(
          `Too many pending cross-workspace completions in this workspace (cap ${maxConcurrentTotal}); wait for one to finish.`,
        );
      }
      outstandingRemoteCompletions += 1;
      releaseCompletionSlot = () => {
        if (!releaseCompletionSlot) return;
        releaseCompletionSlot = undefined;
        outstandingRemoteCompletions -= 1;
      };
    }
    const callerSnapshot = bridge.getSessionExecutionSnapshot?.(
      info.callerSessionId,
    );
    const callerAutomaticMemory =
      callerSnapshot?.automaticMemoryOptOut === true ? 'off' : undefined;
    try {
      return await trackLaunch(
        target.launcher.launchForRemoteCaller(local, {
          approvalMode: callerApproval.mode,
          ...(!local.model?.trim() && !local.sessionId
            ? {
                resolveParentModelChannel: async () => {
                  if (!opts.modelPolicyEnv) return undefined;
                  const status = bridge.getConfirmedSessionContextStatus
                    ? await bridge.getConfirmedSessionContextStatus(
                        info.callerSessionId,
                      )
                    : await bridge.getSessionContextStatus(
                        info.callerSessionId,
                      );
                  return resolveConfirmedModelChannel(status.state.models);
                },
              }
            : {}),
          ...(callerAutomaticMemory
            ? { automaticMemory: callerAutomaticMemory }
            : {}),
          ...(byPerson ? { byPerson: true } : {}),
          assertCurrent: assertTargetCurrent,
          deliverCompletion: async (notification, options) => {
            assertCallerCurrent();
            if (options?.signal?.aborted) {
              if (stopAc.signal.aborted) throw stopAc.signal.reason;
              const acknowledgement =
                await bridge.enqueueBackgroundNotification(
                  info.callerSessionId,
                  notification,
                );
              if (!acknowledgement.accepted) {
                throw new Error(
                  `Parent ${info.callerSessionId} did not accept completion for sub-session ${notification.taskId}.`,
                );
              }
              return;
            }
            const signal = options?.signal
              ? AbortSignal.any([stopAc.signal, options.signal])
              : stopAc.signal;
            await deliverSentCompletion(
              bridge,
              boundWorkspace,
              info.callerSessionId,
              notification,
              signal,
            );
          },
          ...(releaseCompletionSlot ? { releaseCompletionSlot } : {}),
          report,
          source: promptSource(bridge, info.callerSessionId, boundWorkspace),
        }),
      );
    } catch (error) {
      releaseCompletionSlot?.();
      throw error;
    }
  };

  /**
   * Send a launch to a linked daemon and follow its stream. This launcher
   * holds the stream, not the tool call, so the record keeps following the
   * turn after the tool stops waiting. A launch is never resent.
   */
  const runOnLinkedDaemon = async (
    local: CreateSubSessionInfo,
    target: { daemon: string; workspace: string; workspaceGeneration?: string },
    approval: { requiresYolo?: true; requiresAutoMode?: true },
    report: OutgoingReport,
    byPerson: boolean,
  ): Promise<LaunchResult> => {
    const callerSessionId = local.callerSessionId;
    const { bridge, caller, assertCallerCurrent } =
      checkCaller(callerSessionId);
    if (!byPerson) await assertMayDelegate(bridge, caller, 1);
    const link = findLink(target.daemon);
    const callerApproval = await readApprovalMode(bridge, callerSessionId);
    if (
      (approval.requiresYolo && callerApproval.mode !== ApprovalMode.YOLO) ||
      (approval.requiresAutoMode && callerApproval.mode !== ApprovalMode.AUTO)
    ) {
      throw new Error('A named workspace requires one-time approval.');
    }
    if (callerApproval.mode === undefined) {
      throw new Error(
        'This session did not report its approval mode, so it cannot run ' +
          'sub-sessions on another daemon.',
      );
    }
    const sent = local.completion === 'sent';
    if (sent && !callerApproval.canAcceptBackgroundNotifications) {
      throw new Error(
        'A sub-session on another daemon reports back only to a session that records its chat. Use first-turn to wait for the result.',
      );
    }
    const binding = await resolveLinkedWorkspace(
      link,
      target.workspace,
      stopAc.signal,
      local.sessionId !== undefined,
    );
    // A person selects the remote workspace in this request. Only the tool
    // has a prior approval whose generation must still match.
    if (
      !byPerson &&
      binding.workspaceGeneration !== target.workspaceGeneration
    ) {
      throw new Error('The workspace target changed. Request approval again.');
    }
    // Counted as if they ran here, so a link adds no launch capacity.
    const key = callerSessionId;
    if ((inflight.get(key) ?? 0) >= maxConcurrentPerCaller) {
      throw new Error(
        `Too many concurrent sub-sessions for this session (cap ${maxConcurrentPerCaller}); wait for one to finish.`,
      );
    }
    if (inflightTotal >= maxConcurrentTotal) {
      throw new Error(
        `Too many concurrent sub-sessions in this workspace (cap ${maxConcurrentTotal}); wait for one to finish.`,
      );
    }
    const releaseListed = sent ? report.reserve() : report.reserveFirstTurn();
    // Past its own cap a first-turn launch runs unlisted, as it does here.
    const record = releaseListed ? report : undefined;
    inflight.set(key, (inflight.get(key) ?? 0) + 1);
    inflightTotal += 1;
    let launchReleased = false;
    const releaseLaunch = () => {
      if (launchReleased) return;
      launchReleased = true;
      release(key);
    };
    let released = false;
    const releaseSlot = () => {
      if (released) return;
      released = true;
      releaseLaunch();
      releaseListed?.();
    };
    try {
      assertCallerCurrent();
      callerApproval.assertCurrent();
    } catch (error) {
      releaseSlot();
      throw error;
    }

    // The target refuses empty or control-character text in these fields.
    const title = subSessionName(sessionTitle(bridge, callerSessionId) ?? '');
    const name = local.name ? subSessionName(local.name) : '';
    const label = name || subSessionName(local.prompt);
    // A person on this daemon has no extra privileges on the linked daemon.
    const request = {
      ...binding,
      prompt: local.prompt,
      completion: local.completion,
      approvalMode: callerApproval.mode,
      callerSessionId,
      callerWorkspaceCwd: boundWorkspace,
      ...(local.sessionId !== undefined ? { sessionId: local.sessionId } : {}),
      ...(title ? { callerTitle: title } : {}),
      ...(name ? { name } : {}),
      ...(local.model ? { model: local.model } : {}),
    };

    return new Promise<LaunchResult>((resolve, reject) => {
      let sessionId: string | undefined;
      let taskId: string | undefined;
      let workspaceCwd = binding.workspaceCwd;
      let answered = false;
      let firstTurnSeen = false;
      type FinalStatus = BridgeBackgroundNotification['status'];
      let linkedResult: string | undefined;
      let deliveredStatus: FinalStatus | undefined;
      let settledStatus: FinalStatus | undefined;
      let firstTurnTimer: ReturnType<typeof setTimeout> | undefined;
      const unlistedRead = !sent && !record ? new AbortController() : undefined;
      const answer = (result: LaunchResult | Error) => {
        if (answered) return;
        answered = true;
        clearTimeout(firstTurnTimer);
        // As for a local launch, an answered first turn stops counting
        // against the caps; its row keeps following the target.
        if (!sent) releaseLaunch();
        unlistedRead?.abort();
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      // One result per launch, even when the stream drops just before
      // `settled`.
      const deliver = (
        remote: Record<string, unknown> | undefined,
        lostContactNote = '',
      ) => {
        if (sessionId === undefined || deliveredStatus !== undefined) return;
        linkedResult = readLinkedCompletionResult(remote?.['modelText']);
        const notification = linkedCompletionNotification(
          link.name,
          binding,
          sessionId,
          label,
          remote,
          remote === undefined
            ? lostContactNote
            : (linkedResult ??
                'The linked daemon did not provide a readable result.'),
          taskId,
          byPerson ? local.prompt : undefined,
        );
        deliveredStatus = notification.status;
        record?.pendingNotification?.(notification);
        void deliverSentCompletion(
          bridge,
          boundWorkspace,
          callerSessionId,
          notification,
          stopAc.signal,
          assertCallerCurrent,
        )
          .then(() => {
            record?.notificationDelivered?.(notification);
          })
          .catch((error: unknown) => {
            writeStderrLine(
              `qwen serve: could not deliver a completion from daemon "${link.name}" to session ${callerSessionId}: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
      };
      const stream = streamLinkedLaunch(
        link,
        request,
        (event) => {
          switch (event.type) {
            case 'accepted': {
              if (sessionId !== undefined) return;
              sessionId = event.sessionId;
              taskId = local.sessionId !== undefined ? event.taskId : sessionId;
              workspaceCwd = event.workspaceCwd;
              const task = {
                id: taskId ?? sessionId,
                sessionId,
                workspaceCwd,
                label,
                byPerson,
                promptDerivedLabel: !name,
                daemonLink: link.name,
                workspaceId: event.workspaceId,
                workspaceGeneration: event.workspaceGeneration,
              };
              record?.started(
                task,
                byPerson ? sentMessageRecord(task, local.prompt) : undefined,
              );
              if (sent) {
                answer(
                  byPerson
                    ? { sessionId, taskId, daemonLink: link.name, ...binding }
                    : { sessionId, workspaceCwd, taskId },
                );
                return;
              }
              // Bounded here too, whatever the target does.
              const timedOut: CreateSubSessionResult = {
                sessionId,
                workspaceCwd,
                // A fresh launch's task id is its session id; only a
                // follow-up has a distinct per-prompt id to hand back.
                ...(taskId !== undefined && taskId !== sessionId
                  ? { taskId }
                  : {}),
                result: '',
                stopReason: 'timeout',
              };
              const timer = setTimeout(
                () => answer(timedOut),
                firstTurnTimeoutMs + LINKED_FIRST_TURN_SLACK_MS,
              );
              timer.unref();
              firstTurnTimer = timer;
              return;
            }
            case 'waiting':
              record?.waiting(event.waitingForInput);
              return;
            case 'first_turn':
              if (sessionId === undefined || sent || firstTurnSeen) return;
              firstTurnSeen = true;
              // Protocol v1 sends only the status after a first-turn timeout.
              if (event.stopReason !== 'timeout') {
                linkedResult = truncateUtf16(event.result, MAX_RESULT_CHARS);
              }
              answer({
                sessionId,
                workspaceCwd,
                ...(taskId !== undefined && taskId !== sessionId
                  ? { taskId }
                  : {}),
                result: truncateUtf16(event.result, MAX_RESULT_CHARS),
                stopReason: event.stopReason,
              });
              return;
            case 'completion':
              if (sent) deliver(event.notification);
              return;
            case 'settled':
              settledStatus = event.status;
              return;
            default:
              return;
          }
        },
        unlistedRead
          ? AbortSignal.any([stopAc.signal, unlistedRead.signal])
          : stopAc.signal,
      )
        .then(
          () => {
            const ended = `Daemon "${link.name}" ended the launch without a result.`;
            answer(new Error(ended));
            if (sent) deliver(undefined, ended);
            record?.settled(settledStatus ?? 'failed', linkedResult);
          },
          (error: unknown) => {
            const message =
              error instanceof Error ? error.message : String(error);
            const note =
              sessionId !== undefined
                ? ` Sub-session ${sessionId} may still be running on daemon "${link.name}".`
                : (error as Partial<DaemonLinkError>).mayHaveStarted
                  ? ` A sub-session may have started on daemon "${link.name}".`
                  : '';
            answer(new Error(`${message}${note}`));
            if (sessionId === undefined) return;
            if (deliveredStatus !== undefined) {
              record?.settled(deliveredStatus, linkedResult);
              return;
            }
            if (sent) deliver(undefined, `${message}${note}`);
            record?.settled('failed', undefined, true);
          },
        )
        .finally(releaseSlot);
      trackBackgroundWork(stream);
    });
  };

  const launch = (info: CreateSubSessionInfo) => launchAs(info, false);

  const launchForPerson = async (
    request: PersonSubSessionRequest,
  ): Promise<DaemonSubSessionSendResult> => {
    const { callerSessionId, prompt, workspace, sessionId, daemon } = request;
    const workspaceGeneration =
      workspace === undefined || daemon !== undefined
        ? undefined
        : (await getNamedTarget(callerSessionId, workspace, true)).target
            .workspaceGeneration;
    return launchAs(
      {
        prompt,
        completion: 'sent',
        callerSessionId,
        ...(daemon !== undefined ? { daemon } : {}),
        ...(workspace !== undefined ? { workspace, workspaceGeneration } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
      },
      true,
    );
  };

  // `unref` so the sweeper alone never keeps the daemon process alive;
  // stop() clears it. Overlapping sweeps are serialized: a removal can wait
  // out `agentCloseTimeoutMs`, and a second sweep on the same id would
  // double-close/double-remove.
  let completionTtlSweeper: ReturnType<typeof setInterval> | undefined;
  let completionTtlSweepInFlight = false;
  if (completionTtlMs > 0) {
    completionTtlSweeper = setInterval(() => {
      if (completionTtlSweepInFlight) return;
      completionTtlSweepInFlight = true;
      void sweepCompletedSubSessions().finally(() => {
        completionTtlSweepInFlight = false;
      });
    }, COMPLETION_TTL_SWEEP_INTERVAL_MS);
    if (typeof completionTtlSweeper.unref === 'function') {
      completionTtlSweeper.unref();
    }
  }

  const pendingDeliveryChains = new Map<string, Promise<void>>();
  const inFlightPending = new Set<string>();
  const deliverRecoveredPending = (
    parentSessionId: string,
    entries: RecoveredPendingNotification[],
  ): void => {
    let chain = pendingDeliveryChains.get(parentSessionId) ?? Promise.resolve();
    for (const entry of entries) {
      chain = chain
        .then(async () => {
          if (stopAc.signal.aborted || !taskRegistry) return;
          const { pending } = entry;
          if (
            !taskRegistry.hasPendingNotification(
              parentSessionId,
              pending.recordId,
              pending.taskId,
            )
          ) {
            return;
          }
          const key = `${parentSessionId}\0${pending.recordId}`;
          if (inFlightPending.has(key)) return;
          inFlightPending.add(key);
          try {
            const bridge = getBridge();
            if (!bridge) return;
            if (isTrusted && !isTrusted(bridge)) {
              writeStderrLine(
                `qwen serve: skipped redelivery of sub-session ${pending.taskId} completion to untrusted workspace ${boundWorkspace}`,
              );
              return;
            }
            await deliverSentCompletion(
              bridge,
              boundWorkspace,
              parentSessionId,
              pending.notification,
              stopAc.signal,
              undefined,
              isolatedWorkspace,
              getStandaloneSessionService?.(),
            );
            taskRegistry.acknowledgePendingNotification(
              parentSessionId,
              pending.recordId,
              pending.taskId,
            );
            outgoingChanged(parentSessionId);
          } catch (error) {
            if (!stopAc.signal.aborted) {
              writeStderrLine(
                `qwen serve: could not redeliver a completed sub-session notification to parent ${parentSessionId}: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          } finally {
            inFlightPending.delete(key);
          }
        })
        .catch(() => undefined);
    }
    pendingDeliveryChains.set(parentSessionId, chain);
  };
  if (taskRegistry) {
    let scanDone = false;
    let recoveredPending: RecoveredPendingNotification[] = [];
    let deliveryStarted = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelayMs = 250;
    const scheduleRecoveredDelivery = (): void => {
      if (deliveryStarted || stopAc.signal.aborted) return;
      const bridge = getBridge();
      if (!bridge || (isTrusted && !isTrusted(bridge))) {
        retryTimer = setTimeout(scheduleRecoveredDelivery, retryDelayMs);
        retryTimer.unref();
        retryDelayMs = Math.min(retryDelayMs * 2, 30_000);
        return;
      }
      deliveryStarted = true;
      const byParent = new Map<string, RecoveredPendingNotification[]>();
      for (const entry of recoveredPending) {
        const list = byParent.get(entry.parentSessionId) ?? [];
        list.push(entry);
        byParent.set(entry.parentSessionId, list);
      }
      for (const [parentSessionId, entries] of byParent) {
        deliverRecoveredPending(parentSessionId, entries);
      }
    };
    const scanTimer = setTimeout(() => {
      if (scanDone || stopAc.signal.aborted || !taskRegistry) return;
      scanDone = true;
      recoveredPending = taskRegistry.recoverWorkspace();
      if (recoveredPending.length === 0) return;
      scheduleRecoveredDelivery();
    }, 0);
    scanTimer.unref();
    stopAc.signal.addEventListener(
      'abort',
      () => {
        if (retryTimer !== undefined) clearTimeout(retryTimer);
      },
      { once: true },
    );
  }

  const launcher: SubSessionLauncher = {
    launch,
    launchForPerson,
    listOutgoing,
    queryOutgoing,
    resolveDestination,
    launchForRemoteCaller: (info, caller) => trackLaunch(run(info, caller)),
    stop: (reason) => {
      stopAc.abort(reason); // tears down every active subscription → releases slots
      if (completionTtlSweeper !== undefined) {
        clearInterval(completionTtlSweeper);
        completionTtlSweeper = undefined;
      }
      return (async () => {
        while (backgroundWork.size > 0 || pendingFinalizations.size > 0) {
          await Promise.allSettled([
            ...backgroundWork,
            ...pendingFinalizations,
          ]);
        }
      })();
    },
  };
  return launcher;
}
