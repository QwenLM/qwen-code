/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AutoApprovalSnapshot as CoreAutoApprovalSnapshot,
  AutoApprovalStage as CoreAutoApprovalStage,
} from '@qwen-code/qwen-code-core/permissions/auto-approval.js';
import type {
  DaemonAuthDeviceFlowSdkErrorKind,
  DaemonAuthProviderId,
  DaemonErrorKind,
  DaemonEvent,
  DaemonSessionArtifactChange,
} from '@qwen-code/sdk/daemon/types';
import { DAEMON_ERROR_KINDS, parseDaemonBackgroundTurn } from '../turns.js';
import {
  WORKSPACE_REGISTRATION_CHANGED_EVENT,
  asKnownDaemonEvent,
  isModLogData,
  isSettingsChangedData,
} from '../events.js';
import type {
  DaemonAgentIdentity,
  DaemonInputSourceAnnotation,
  DaemonLoopStop,
  DaemonUiEvent,
  DaemonUiPermissionOption,
  DaemonUiToolProvenance,
  DaemonTurnUsage,
  NormalizeDaemonEventOptions,
} from './types.js';
import { DAEMON_PLAN_TOOL_CALL_ID } from './types.js';
import { createDaemonToolResultTextPreview } from './toolPreview.js';
import {
  capDetails,
  capToolName,
  getFirstString,
  getOutputText,
  getString,
  getTextContent,
  extractContentPart,
  getFiniteNumber,
  isRecord,
  redactSensitiveFields,
  sanitizeTerminalText,
  stringifyJson,
  stringifyRedactedJson,
} from './utils.js';
import { extractToolLifecycle } from './tool-lifecycle.js';

/**
 * Common base fields stamped on every normalized UI event. Centralized as a
 * type alias so adding new envelope fields (e.g., `serverTimestamp` in PR-B,
 * `traceId` in future) doesn't require touching every normalizer helper.
 */
type NormalizedEventBase = Pick<
  DaemonUiEvent,
  | 'eventId'
  | 'serverTimestamp'
  | 'sourceRecordIds'
  | 'segmentId'
  | 'promptId'
  | 'backgroundTurn'
  | 'branchRecordId'
  | 'originatorClientId'
  | 'rawEvent'
>;

const DAEMON_ERROR_KIND_SET = new Set<string>(DAEMON_ERROR_KINDS);
const DEVICE_FLOW_PROVIDER_SET = new Set<string>(['qwen', 'qwen-oauth']);
const MCP_RESTART_REFUSED_REASONS = new Set<string>([
  'in_flight',
  'disabled',
  'budget_would_exceed',
  'authentication_required',
]);

const MALFORMED_MEMORY_CHANGED = 'malformed memory_changed payload';
const SESSION_RECORDING_DEGRADED_MESSAGE =
  'Session recording stopped after a write failure. New messages for the affected session will not be saved. Check disk space and permissions, then start a new session to resume recording.';

const ATTACHMENT_UNAVAILABLE_TEXT = '[Attachment is no longer available]';

// Wire close-reason tokens are internal identifiers; render known ones as
// copy and never echo an unknown token into the transcript.
const SESSION_CLOSED_REASON_COPY: Record<string, string> = {
  client_close: 'Session closed',
  last_client_detached: 'Session closed after the last client detached',
  idle_timeout: 'Session closed after idle timeout',
};

export function normalizeDaemonEvent(
  event: DaemonEvent,
  opts: NormalizeDaemonEventOptions = {},
): DaemonUiEvent[] {
  const base = createBase(event, opts);
  switch (event.type) {
    case 'session_update':
      return normalizeSessionUpdate(event, base, opts);
    case 'shell_output': {
      const text = getOutputText(event.data);
      const stream = getShellStream(event.data);
      const source = getSource(event.data);
      return text
        ? [
            {
              ...base,
              type:
                source === 'user-shell' ? 'user.shell.output' : 'shell.output',
              text,
              ...(stream ? { stream } : {}),
            },
          ]
        : [];
    }
    case 'permission_request':
      return normalizePermissionRequest(event, base);
    case 'permission_resolved':
    case 'permission_already_resolved':
      return normalizePermissionResolved(event, base);
    case 'model_switched':
      if (
        isRecord(event.data) &&
        (event.data['initialSelection'] === true ||
          event.data['subscriptionSignedOut'] === true ||
          event.data['reconciled'] === true)
      )
        return [];
      {
        const modelId = getString(event.data, 'modelId') ?? 'unknown';
        const previousModelId = getString(event.data, 'previousModelId');
        const modelLabel = getString(event.data, 'modelLabel');
        const previousModelLabel = getString(event.data, 'previousModelLabel');
        return [
          {
            ...base,
            type: 'model.changed',
            modelId,
            ...(previousModelId ? { previousModelId } : {}),
            ...(modelLabel ? { modelLabel } : {}),
            ...(previousModelLabel ? { previousModelLabel } : {}),
          },
        ];
      }
    case 'model_switch_failed':
      return [
        {
          ...base,
          type: 'error',
          recoverable: true,
          text:
            getString(event.data, 'error') ??
            'Model switch failed (no details available)',
        },
      ];
    case 'session_died': {
      // Hoist `asDaemonErrorKind` to a const — original
      // double-eval walked the record + Set twice per event.
      const errorKind = asDaemonErrorKind(getString(event.data, 'errorKind'));
      return [
        {
          ...base,
          type: 'error',
          recoverable: false,
          ...(errorKind ? { errorKind } : {}),
          text:
            getString(event.data, 'reason') ??
            'Session died (no details available)',
        },
      ];
    }
    case 'session_closed':
      if (
        isRecord(event.data) &&
        event.data['persistenceUnconfirmed'] === true
      ) {
        return [
          {
            ...base,
            type: 'error',
            recoverable: false,
            text: 'Workspace runtime stopped; session persistence is unconfirmed.',
          },
        ];
      }
      return [
        {
          ...base,
          type: 'status',
          text:
            getString(event.data, 'cause') === 'workspace_runtime_stop'
              ? 'Workspace runtime stopped.'
              : (SESSION_CLOSED_REASON_COPY[
                  getString(event.data, 'reason') ?? ''
                ] ?? 'Session closed'),
        },
      ];
    case 'session_recording_degraded': {
      const sessionId = getString(event.data, 'sessionId');
      if (!sessionId || getString(event.data, 'reason') !== 'write_failed') {
        return fallbackDebug(event, base, 'malformed recording state');
      }
      return [
        {
          ...base,
          type: 'error',
          recoverable: true,
          code: 'session_recording_degraded',
          text: SESSION_RECORDING_DEGRADED_MESSAGE,
        },
      ];
    }
    case 'session_snapshot': {
      if (!isRecord(event.data) || !getString(event.data, 'sessionId')) {
        return fallbackDebug(event, base, 'malformed recording snapshot');
      }
      const recordingDegraded = event.data['recordingDegraded'];
      if (
        recordingDegraded !== undefined &&
        typeof recordingDegraded !== 'boolean'
      ) {
        return fallbackDebug(event, base, 'malformed recording snapshot');
      }
      if (recordingDegraded === true) {
        return [
          {
            ...base,
            type: 'error',
            recoverable: true,
            code: 'session_recording_degraded',
            text: SESSION_RECORDING_DEGRADED_MESSAGE,
          },
        ];
      }
      return [];
    }
    case 'client_evicted':
      return [
        {
          ...base,
          type: 'error',
          recoverable: true,
          text:
            getString(event.data, 'reason') ??
            'SSE client evicted (no details available)',
        },
      ];
    case 'slow_client_warning':
      // The daemon reports this SSE subscriber's queue backing up — a
      // transport diagnostic, not a user-facing failure. Surfacing it as a
      // transcript status reads as a broken connection mid-turn, so log the
      // queue watermarks to the console instead; `client_evicted` remains the
      // real disconnect signal and flows through its own error path. Fires at
      // most once per overflow episode (daemon-side hysteresis).
      if (typeof console !== 'undefined') {
        // eslint-disable-next-line no-console -- intentional diagnostic for subscriber backpressure
        console.warn?.(
          '[daemon-ui] SSE stream is lagging',
          sanitizeTerminalText(stringifyJson(event.data)),
        );
      }
      return [];
    case 'stream_error': {
      const errorKind = asDaemonErrorKind(getString(event.data, 'errorKind'));
      return [
        {
          ...base,
          type: 'error',
          recoverable: true,
          ...(errorKind ? { errorKind } : {}),
          text:
            getString(event.data, 'error') ??
            'SSE stream error (no details available)',
        },
      ];
    }
    case 'turn_error': {
      const subscriptionQuota = isRecord(event.data)
        ? event.data['subscriptionQuota']
        : undefined;
      const code = getString(event.data, 'code');
      const errorKind = asDaemonErrorKind(getString(event.data, 'errorKind'));
      const promptId = getString(event.data, 'promptId');
      const loop =
        errorKind === 'loop_detected'
          ? parseDaemonLoopStop(event.data)
          : undefined;
      return [
        {
          ...base,
          type: 'error',
          source: 'turn_error',
          ...(subscriptionQuota !== undefined
            ? { data: { subscriptionQuota } }
            : {}),
          recoverable: true,
          ...(code ? { code } : {}),
          ...(errorKind ? { errorKind } : {}),
          ...(promptId ? { promptId } : {}),
          ...(loop ? { loop } : {}),
          text:
            getString(event.data, 'message') ??
            'Prompt failed (no details available)',
        },
      ];
    }
    case 'state_resync_required':
      return normalizeStateResyncRequired(event, base);

    case 'history_truncated':
      return normalizeHistoryTruncated(event, base);

    case 'session_messages_deleted':
      return [];

    case 'session_rewound':
      return normalizeSessionRewound(event, base, opts);

    case 'session_branched':
      return normalizeSessionBranched(event, base);

    case 'prompt_cancelled': {
      // Forward the optional cancellation reason (`reason` or `cancelReason`)
      // so consumers can distinguish user-initiated stops, interaction
      // timeouts, and forward failures.
      const reason =
        stringField(event.data, 'reason') ??
        stringField(event.data, 'cancelReason');
      return [
        { ...base, type: 'prompt.cancelled', ...(reason ? { reason } : {}) },
      ];
    }

    case 'turn_complete':
      return getString(event.data, 'stopReason') === 'cancelled'
        ? normalizePromptCancellation(
            isRecord(event.data) ? event.data['promptCancelled'] : undefined,
            base,
            stringField(event.data, 'reason') ??
              stringField(event.data, 'cancelReason'),
          )
        : [];

    case 'followup_suggestion':
      return normalizeFollowupSuggestion(event, base);

    case 'mid_turn_message_injected':
      return normalizeMidTurnMessageInjected(event, base);

    case 'mid_turn_messages_reordered':
    case 'pending_prompt_added':
    case 'pending_prompt_started':
    case 'pending_prompt_completed':
      return [];

    case 'user_shell_command': {
      const command = getString(event.data, 'command');
      const cwd = getString(event.data, 'cwd');
      return command
        ? [
            {
              ...base,
              type: 'user.shell.command',
              command,
              ...(cwd ? { cwd } : {}),
            },
          ]
        : [];
    }
    case 'user_shell_result': {
      const rawExitCode = isRecord(event.data)
        ? event.data['exitCode']
        : undefined;
      const exitCode =
        typeof rawExitCode === 'number' && Number.isFinite(rawExitCode)
          ? rawExitCode
          : rawExitCode === null
            ? null
            : undefined;
      const rawSignal = isRecord(event.data) ? event.data['signal'] : undefined;
      const signal =
        typeof rawSignal === 'number' && Number.isFinite(rawSignal)
          ? rawSignal
          : typeof rawSignal === 'string'
            ? rawSignal
            : rawSignal === null
              ? null
              : undefined;
      const rawAborted = isRecord(event.data)
        ? event.data['aborted']
        : undefined;
      const rawTimedOut = isRecord(event.data)
        ? event.data['timedOut']
        : undefined;
      const rawTruncated = isRecord(event.data)
        ? event.data['truncated']
        : undefined;
      const error = stringField(event.data, 'error');
      return [
        {
          ...base,
          type: 'user.shell.result',
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(signal !== undefined ? { signal } : {}),
          ...(typeof rawAborted === 'boolean' ? { aborted: rawAborted } : {}),
          ...(typeof rawTimedOut === 'boolean'
            ? { timedOut: rawTimedOut }
            : {}),
          ...(typeof rawTruncated === 'boolean'
            ? { truncated: rawTruncated }
            : {}),
          ...(error ? { error } : {}),
        },
      ];
    }

    case 'mod_log': {
      if (!isModLogData(event.data))
        return normalizeUnrecognizedEvent(event, base);
      const { plugin, text } = event.data;
      return [
        {
          ...base,
          type: 'status',
          source: 'mod_log',
          text: `[Mod ${plugin}] ${text}`,
          data: { plugin, text },
          // A line a Mod writes mid-reply sits below it, not inside it.
          clearActiveText: false,
        },
      ];
    }

    case 'replay_complete': {
      const replayedCount = numberField(event.data, 'replayedCount') ?? 0;
      // D4: prefer the canonical `lastReplayedEventId`; fall back to the
      // deprecated `lastEventId` alias for daemons predating the rename.
      const lastReplayedEventId =
        numberField(event.data, 'lastReplayedEventId') ??
        numberField(event.data, 'lastEventId');
      return [
        {
          ...base,
          type: 'session.replay_complete',
          replayedCount,
          ...(lastReplayedEventId !== undefined ? { lastReplayedEventId } : {}),
        },
      ];
    }

    // ── Session-meta events ──────────────────────────────────────────────
    case 'session_metadata_updated':
      return normalizeSessionMetadataUpdated(event, base);

    case 'approval_mode_changed':
      return normalizeApprovalModeChanged(event, base);

    // ── Workspace events ──────────────────────────────────────
    case WORKSPACE_REGISTRATION_CHANGED_EVENT:
    case 'git_branch_changed':
      return [];

    case 'git_status_changed':
      return [];

    case 'memory_changed':
      return normalizeMemoryChanged(event, base);

    case 'agent_changed':
      return normalizeAgentChanged(event, base);

    case 'tool_toggled':
      return normalizeToolToggled(event, base);

    case 'settings_changed':
      return normalizeSettingsChanged(event, base);

    case 'settings_reloaded':
      return normalizeSettingsReloaded(event, base);

    case 'trust_change_requested':
      return normalizeTrustChangeRequested(event, base);

    case 'workspace_initialized':
      return normalizeWorkspaceInitialized(event, base);

    case 'github_setup_completed':
      return normalizeGithubSetupCompleted(event, base);

    case 'mcp_budget_warning':
      return normalizeMcpBudgetWarning(event, base);

    case 'mcp_child_refused_batch':
      return normalizeMcpChildRefused(event, base);

    case 'mcp_server_restarted':
      return normalizeMcpServerRestarted(event, base);

    case 'mcp_server_restart_refused':
      return normalizeMcpServerRestartRefused(event, base);

    case 'mcp_server_added':
      return normalizeMcpServerChanged(event, base, 'added');

    case 'mcp_server_removed':
      return normalizeMcpServerChanged(event, base, 'removed');

    case 'mcp_server_changed':
      return normalizeMcpServerChanged(event, base);

    case 'extensions_changed':
      return normalizeExtensionsChanged(event, base);

    case 'source_changed': {
      const sessionId = getString(event.data, 'sessionId');
      const revision = isRecord(event.data)
        ? event.data['revision']
        : undefined;
      return sessionId &&
        typeof revision === 'number' &&
        Number.isInteger(revision) &&
        revision >= 0
        ? [{ ...base, type: 'session.source.changed', sessionId, revision }]
        : [];
    }

    case 'swarm_updated': {
      const sessionId = getString(event.data, 'sessionId');
      const swarmId = getString(event.data, 'swarmId');
      const head = isRecord(event.data) ? event.data['head'] : undefined;
      const revision = isRecord(event.data)
        ? event.data['revision']
        : undefined;
      return sessionId &&
        swarmId &&
        typeof head === 'number' &&
        Number.isSafeInteger(head) &&
        head >= 0 &&
        typeof revision === 'number' &&
        Number.isSafeInteger(revision) &&
        revision >= 0
        ? [
            {
              ...base,
              type: 'session.swarm.updated',
              sessionId,
              swarmId,
              head,
              revision,
            },
          ]
        : [];
    }

    case 'artifact_changed':
      return normalizeArtifactChanged(event, base);

    case 'sub_session_task_changed': {
      const sessionId = getString(event.data, 'sessionId');
      if (!sessionId) {
        return fallbackDebug(
          event,
          base,
          'malformed sub_session_task_changed payload',
        );
      }
      return [{ ...base, type: 'session.sub_session_task.changed', sessionId }];
    }

    // ── Auth device-flow events (RFC 8628) ─────────────────
    case 'auth_device_flow_started':
      return normalizeAuthDeviceFlowStarted(event, base);

    case 'auth_device_flow_throttled':
      return normalizeAuthDeviceFlowThrottled(event, base);

    case 'auth_device_flow_authorized':
      return normalizeAuthDeviceFlowAuthorized(event, base);

    case 'auth_device_flow_failed':
      return normalizeAuthDeviceFlowFailed(event, base);

    case 'auth_device_flow_cancelled':
      return normalizeAuthDeviceFlowCancelled(event, base);

    default:
      // Emit a single `debug` block instead
      // of `status + debug`. In long sessions where the daemon adds
      // unknown event types, the doubled block-consumption rate
      // accelerated `maxBlocks` trimming of real content. The `debug`
      // shape already carries the event-type as a prefix, so the
      // status block was redundant. Adapters deciding how to present a
      // debug block must branch on `debugReason` — the text prefix is
      // diagnostic wording and changes without notice.
      return normalizeUnrecognizedEvent(event, base);
  }
}

function normalizeUnrecognizedEvent(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  return [
    {
      ...base,
      type: 'debug',
      debugReason: 'unrecognized_event',
      text: debugBlockText(
        `${event.type} (unrecognized daemon event)`,
        event.data,
      ),
    },
  ];
}

function normalizeStateResyncRequired(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const reason = getString(event.data, 'reason');
  const lastDeliveredId = numberField(event.data, 'lastDeliveredId');
  const earliestAvailableId = numberField(event.data, 'earliestAvailableId');
  if (
    !reason ||
    lastDeliveredId === undefined ||
    earliestAvailableId === undefined
  ) {
    return fallbackDebug(
      event,
      base,
      'malformed state_resync_required payload',
    );
  }
  return [
    {
      ...base,
      type: 'session.state_resync_required',
      reason,
      lastDeliveredId,
      earliestAvailableId,
    },
  ];
}

function normalizeHistoryTruncated(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const reason = getString(event.data, 'reason');
  const truncatedEvents = numberField(event.data, 'truncatedEvents');
  const retainedEvents = numberField(event.data, 'retainedEvents');
  const maxBytes = numberField(event.data, 'maxBytes');
  const maxEvents = numberField(event.data, 'maxEvents');
  if (
    reason !== 'replay_window_exceeded' ||
    truncatedEvents === undefined ||
    retainedEvents === undefined ||
    maxBytes === undefined ||
    !isRecord(event.data) ||
    typeof event.data['fullTranscriptAvailable'] !== 'boolean'
  ) {
    return fallbackDebug(event, base, 'malformed history_truncated payload');
  }
  const scope = getString(event.data, 'scope');
  if (
    (event.data['scope'] !== undefined && !scope) ||
    (event.data['maxEvents'] !== undefined &&
      (maxEvents === undefined ||
        !Number.isInteger(maxEvents) ||
        maxEvents < 0))
  ) {
    return fallbackDebug(event, base, 'malformed history_truncated payload');
  }
  const fullTranscriptAvailable = event.data['fullTranscriptAvailable'];
  const limits = [
    maxEvents === undefined
      ? undefined
      : `${maxEvents} ${scope === 'live_journal' ? 'replay entries' : 'events'}`,
    `${maxBytes} bytes`,
  ]
    .filter((limit): limit is string => limit !== undefined)
    .join(' / ');
  const text =
    scope === 'live_journal'
      ? `History truncated for live turn replay: kept the latest ${retainedEvents} source events and dropped ${truncatedEvents} older source events (limits: ${limits}). ${
          fullTranscriptAvailable
            ? 'Complete content remains available after the turn finishes.'
            : 'Complete content is not available for automatic recovery.'
        }`
      : scope === undefined
        ? `History truncated in replay history: kept the latest ${retainedEvents} events and dropped ${truncatedEvents} older replay events (limits: ${limits}). ${
            fullTranscriptAvailable
              ? 'Older content remains available from the full transcript.'
              : 'Older content is not available from a full transcript.'
          }`
        : `History truncated: kept the latest ${retainedEvents} events and dropped ${truncatedEvents} older replay events (limits: ${limits}). ${
            fullTranscriptAvailable
              ? 'Full transcript content remains available.'
              : 'Full transcript content is not available.'
          }`;
  return [
    {
      ...base,
      type: 'status',
      text,
      source: 'history_truncated',
      data: event.data,
    },
  ];
}

function normalizeSessionRewound(
  event: DaemonEvent,
  base: NormalizedEventBase,
  opts: NormalizeDaemonEventOptions,
): DaemonUiEvent[] {
  const promptId = getString(event.data, 'promptId');
  const targetTurnIndex = numberField(event.data, 'targetTurnIndex');
  if (!promptId || targetTurnIndex === undefined) {
    return fallbackDebug(event, base, 'malformed session_rewound payload');
  }
  const sessionId = getString(event.data, 'sessionId');
  const daemonPromptId = getString(event.data, 'daemonPromptId');
  let replay: DaemonUiEvent[] | undefined;
  if (isRecord(event.data) && event.data['replay'] !== undefined) {
    const known = asKnownDaemonEvent(event);
    if (known?.type !== 'session_rewound') {
      return fallbackDebug(event, base, 'malformed session_rewound replay');
    }
    // Replacement includes our own formerly optimistic user rows too.
    replay = known.data.replay?.flatMap((frame) =>
      normalizeDaemonEvent(frame, { ...opts, suppressOwnUserEcho: false }),
    );
  }
  return [
    {
      ...base,
      type: 'session.rewound',
      ...(replay !== undefined ? { replay } : {}),
      promptId,
      ...(daemonPromptId ? { daemonPromptId } : {}),
      targetTurnIndex,
      ...(sessionId ? { sessionId } : {}),
    },
  ];
}

function normalizeSessionBranched(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const sourceSessionId = getString(event.data, 'sourceSessionId');
  const newSessionId = getString(event.data, 'newSessionId');
  const displayName = getString(event.data, 'displayName');
  if (!sourceSessionId || !newSessionId || !displayName) {
    return fallbackDebug(event, base, 'malformed session_branched payload');
  }
  return [
    {
      ...base,
      type: 'session.branched',
      sourceSessionId,
      newSessionId,
      displayName,
    },
  ];
}

function normalizeFollowupSuggestion(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const sessionId = getString(event.data, 'sessionId');
  const suggestion = getString(event.data, 'suggestion');
  const promptId = getString(event.data, 'promptId');
  if (!sessionId || !promptId || !isRecord(event.data)) {
    return fallbackDebug(event, base, 'malformed followup_suggestion payload');
  }
  const rawList = event.data['suggestions'];
  const daemonPromptId = getString(event.data, 'daemonPromptId');
  const suggestions = Array.isArray(rawList)
    ? rawList
        .filter(
          (item): item is string => typeof item === 'string' && item.length > 0,
        )
        .slice(0, 3)
    : undefined;
  if (!suggestion && !suggestions?.length) {
    return fallbackDebug(event, base, 'malformed followup_suggestion payload');
  }
  return [
    {
      ...base,
      type: 'followup.suggestion',
      sessionId,
      suggestion: suggestion ?? '',
      ...(suggestions && suggestions.length > 0 ? { suggestions } : {}),
      promptId,
      ...(daemonPromptId ? { daemonPromptId } : {}),
    },
  ];
}

function normalizeMidTurnMessageInjected(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  if (!isRecord(event.data)) {
    return fallbackDebug(event, base, 'malformed mid_turn_message_injected');
  }
  const data = event.data;
  const rawMessages = data['messages'];
  const messages =
    Array.isArray(rawMessages) &&
    rawMessages.every(
      (message): message is string => typeof message === 'string',
    )
      ? rawMessages
      : [];
  const items = data['items'];
  // An injected message is renderable when its text is non-empty OR its
  // content carries an image, resource, or non-empty text block. The drain's
  // degraded-media path publishes `messages: ['']` whose items hold only the
  // '[Attachment is no longer available]' text block — dropping that
  // frame as malformed would erase the echo of the user's message.
  const hasRenderableItemContent =
    Array.isArray(items) &&
    items.some(
      (item) =>
        isRecord(item) &&
        Array.isArray(item['content']) &&
        item['content'].some(
          (block) =>
            isRecord(block) &&
            (block['type'] === 'image' ||
              block['type'] === 'resource' ||
              (block['type'] === 'text' &&
                typeof block['text'] === 'string' &&
                (block['text'] as string).length > 0)),
        ),
    );
  if (
    messages.length === 0 ||
    (!messages.some(Boolean) && !hasRenderableItemContent)
  ) {
    return fallbackDebug(event, base, 'malformed mid_turn_message_injected');
  }
  const messageIds = Array.isArray(data['messageIds'])
    ? data['messageIds']
    : [];
  return messages.map((text, index) => {
    const item = Array.isArray(items) ? items[index] : undefined;
    const messageId = messageIds[index];
    return {
      ...base,
      type: 'status',
      text,
      source: 'mid_turn_message_injected',
      data: {
        ...data,
        messages: [text],
        ...(Array.isArray(items)
          ? { items: item !== undefined ? [item] : [] }
          : {}),
        ...(typeof messageId === 'string'
          ? { messageIds: [messageId] }
          : Array.isArray(data['messageIds'])
            ? { messageIds: [] }
            : {}),
      },
    };
  });
}

function createBase(
  event: DaemonEvent,
  opts: NormalizeDaemonEventOptions,
): NormalizedEventBase {
  const serverTimestamp = extractServerTimestamp(event);
  const sourceRecordIds = extractSourceRecordIds(event);
  const segmentId = extractTranscriptSegmentId(event);
  const branchRecordId = extractBranchRecordId(event);
  const update = getSessionUpdatePayload(event.data);
  const backgroundTurn = parseDaemonBackgroundTurn(
    (update && isRecord(update['_meta'])
      ? update['_meta']['backgroundTurn']
      : undefined) ??
      (isRecord(event.data) ? event.data['backgroundTurn'] : undefined),
  );
  const promptId =
    event.promptId ??
    getString(update?.['_meta'], 'promptId') ??
    backgroundTurn?.turnId;
  const shellExecutionId =
    (isRecord(event.data) ? getString(event.data, 'executionId') : undefined) ??
    getString(update?.['_meta'], 'executionId');
  return {
    ...(event.id !== undefined ? { eventId: event.id } : {}),
    ...(serverTimestamp !== undefined ? { serverTimestamp } : {}),
    ...(sourceRecordIds ? { sourceRecordIds } : {}),
    ...(segmentId ? { segmentId } : {}),
    ...(promptId ? { promptId } : {}),
    ...(backgroundTurn ? { backgroundTurn } : {}),
    ...(branchRecordId ? { branchRecordId } : {}),
    ...(event.originatorClientId
      ? { originatorClientId: event.originatorClientId }
      : {}),
    ...(shellExecutionId ? { shellExecutionId } : {}),
    ...(opts.includeRawEvent
      ? { rawEvent: { ...event, data: redactSensitiveFields(event.data) } }
      : {}),
  };
}

function extractTranscriptSegmentId(event: DaemonEvent): string | undefined {
  if (!isRecord(event.data)) return undefined;
  const update = getSessionUpdatePayload(event.data);
  const meta =
    update && isRecord(update['_meta']) ? update['_meta'] : undefined;
  const transcript =
    meta && isRecord(meta['qwenTranscript'])
      ? meta['qwenTranscript']
      : undefined;
  const segmentId = getString(transcript, 'segmentId');
  return segmentId && segmentId.length <= 512 ? segmentId : undefined;
}

function extractBranchRecordId(event: DaemonEvent): string | undefined {
  if (!isRecord(event.data)) return undefined;
  const update = getSessionUpdatePayload(event.data);
  const meta =
    update && isRecord(update['_meta']) ? update['_meta'] : undefined;
  const transcript =
    meta && isRecord(meta['qwenTranscript'])
      ? meta['qwenTranscript']
      : undefined;
  return transcript ? getString(transcript, 'branchRecordId') : undefined;
}

/**
 * Extract daemon-authoritative timestamp from envelope. Looks at known
 * candidate locations in order:
 *
 *   1. `event.serverTimestamp` — top-level, preferred when daemon adds it
 *   2. `event._meta.serverTimestamp` — Anthropic-style metadata convention
 *   3. nested `serverTimestamp` metadata
 *   4. `timestamp` on direct transcript-page or nested ACP updates
 *
 * Returns undefined when none of them are present or all are non-finite.
 * Forward-compat: SDK reads whichever location the daemon eventually emits
 * without requiring a coordinated SDK release.
 */
export function extractServerTimestamp(event: DaemonEvent): number | undefined {
  const direct = (event as { serverTimestamp?: unknown }).serverTimestamp;
  if (typeof direct === 'number' && Number.isFinite(direct)) return direct;
  const envelopeMeta = (event as { _meta?: unknown })._meta;
  if (isRecord(envelopeMeta)) {
    const ts = envelopeMeta['serverTimestamp'];
    if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  }
  if (isRecord(event.data)) {
    const dataMeta = event.data['_meta'];
    const update = event.data['update'];
    const updateMeta = isRecord(update) ? update['_meta'] : undefined;
    if (isRecord(dataMeta)) {
      const ts = dataMeta['serverTimestamp'];
      if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
    }
    if (isRecord(updateMeta)) {
      const serverTs = updateMeta['serverTimestamp'];
      if (typeof serverTs === 'number' && Number.isFinite(serverTs)) {
        return serverTs;
      }
    }
    const timestampCandidates = [
      isRecord(updateMeta) ? updateMeta['timestamp'] : undefined,
      isRecord(update) ? update['timestamp'] : undefined,
      isRecord(dataMeta) ? dataMeta['timestamp'] : undefined,
      event.data['timestamp'],
    ];
    for (const candidate of timestampCandidates) {
      const timestamp = parseTimestamp(candidate);
      if (timestamp !== undefined) return timestamp;
    }
  }
  return undefined;
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return undefined;
  // Date.parse misreads bare-integer strings ("2000" becomes year 2000 and a
  // stringified epoch becomes NaN), so treat all-digit strings as epoch ms.
  if (/^\d+$/.test(value)) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : undefined;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * True for the session-attachment reference shape (`attachmentId` instead of inline
 * data/url/source) that replay producers persist for uploaded attachments.
 * `extractContentPart` cannot render it; see the `user_message_chunk` case
 * below for how it degrades instead of vanishing.
 */
function isAttachmentReferenceContent(value: unknown): boolean {
  return (
    isRecord(value) &&
    (value['type'] === 'image' || value['type'] === 'resource') &&
    typeof value['attachmentId'] === 'string' &&
    (value['attachmentId'] as string).length > 0 &&
    value['data'] === undefined &&
    value['url'] === undefined &&
    value['source'] === undefined
  );
}

function normalizeSessionUpdate(
  event: DaemonEvent,
  base: NormalizedEventBase,
  opts: NormalizeDaemonEventOptions,
): DaemonUiEvent[] {
  const update = getSessionUpdatePayload(event.data);
  if (!update) {
    return [
      {
        ...base,
        type: 'debug',
        debugReason: 'malformed_payload',
        text: debugBlockText('session_update', event.data),
      },
    ];
  }

  const kind = getString(update, 'sessionUpdate');
  switch (kind) {
    case 'user_message_chunk': {
      if (
        opts.suppressOwnUserEcho &&
        opts.clientId &&
        event.originatorClientId === opts.clientId
      ) {
        return [];
      }
      const meta = extractUpdateMeta(update);
      const content = update['content'];
      if (
        isRecord(content) &&
        content['type'] === 'resource_link' &&
        typeof content['uri'] === 'string' &&
        content['uri'].length > 0 &&
        typeof content['name'] === 'string'
      ) {
        return [
          {
            ...base,
            type: 'user.resource_link.delta',
            resourceLink: {
              ...content,
              type: 'resource_link',
              uri: content['uri'],
              name: content['name'],
            },
            ...(meta ? { meta } : {}),
          },
        ];
      }
      const part = extractContentPart(content);
      if (part) {
        if (part.kind === 'image') {
          const data = part.source.data;
          let mimeType = part.mediaType || 'image/*';
          if (mimeType === 'image/*' && data) {
            // Strip data: URI prefix if present before magic-byte sniffing
            const rawData = data.startsWith('data:')
              ? (data.split(',')[1] ?? '')
              : data;
            const prefix = rawData.slice(0, 10);
            if (prefix.startsWith('iVBORw0KGg')) mimeType = 'image/png';
            else if (prefix.startsWith('/9j/')) mimeType = 'image/jpeg';
            else if (prefix.startsWith('R0lGOD')) mimeType = 'image/gif';
            else if (prefix.startsWith('UklGR')) mimeType = 'image/webp';
          }
          if (data) {
            const contentRecord = isRecord(content) ? content : undefined;
            const attachmentId =
              typeof contentRecord?.['attachmentId'] === 'string'
                ? (contentRecord['attachmentId'] as string)
                : undefined;
            return [
              {
                ...base,
                type: 'user.image.delta',
                data,
                mimeType,
                ...(attachmentId ? { attachmentId } : {}),
                ...(meta ? { meta } : {}),
              },
            ];
          }
          return [];
        }
        if (part.kind === 'text') {
          return part.text
            ? [
                {
                  ...base,
                  type: 'user.text.delta',
                  text: part.text,
                  ...(meta ? { meta } : {}),
                },
              ]
            : [];
        }
        return [];
      }
      // Live consumers hydrate reference blocks before normalization; a path
      // that reaches this point with one (offline record projection, failed
      // hydrate) keeps the user's message visible via the placeholder.
      if (isAttachmentReferenceContent(content)) {
        if ((content as Record<string, unknown>)['type'] === 'resource') {
          const attachmentId = (content as Record<string, unknown>)[
            'attachmentId'
          ] as string;
          const mimeType = (content as Record<string, unknown>)['mimeType'];
          return [
            {
              ...base,
              type: 'user.file.delta',
              name: attachmentId,
              attachmentId,
              mimeType: typeof mimeType === 'string' ? mimeType : '',
              ...(meta ? { meta } : {}),
            },
          ];
        }
        return [
          {
            ...base,
            type: 'user.text.delta',
            text: ATTACHMENT_UNAVAILABLE_TEXT,
            ...(meta ? { meta } : {}),
          },
        ];
      }
      const text = getTextContent(content);
      return text
        ? [
            {
              ...base,
              type: 'user.text.delta',
              text,
              ...(meta ? { meta } : {}),
            },
          ]
        : [];
    }
    case 'agent_message_chunk': {
      const text = getTextContent(update['content']);
      const parentToolCallId = extractParentToolCallId(update);
      const agent = extractAgentIdentity(update);
      const meta = extractUpdateMeta(update);
      if (
        meta?.['source'] === 'stop_hook_notice' &&
        typeof meta['stopReason'] === 'string'
      ) {
        return [
          {
            ...base,
            type: 'status',
            source: meta['source'],
            text: meta['stopReason'],
          },
        ];
      }
      if (
        meta?.['source'] === 'background_task_completed' ||
        meta?.['source'] === 'background_notification_turn_started'
      ) {
        return [
          {
            ...base,
            type: 'status',
            source: meta['source'],
            text: text ?? '',
            data:
              meta['source'] === 'background_task_completed'
                ? meta['backgroundTask']
                : meta['backgroundTurn'],
          },
        ];
      }
      const events: DaemonUiEvent[] = [];
      if (!parentToolCallId && meta?.['promptCancelled'] !== undefined) {
        return normalizePromptCancellation(meta['promptCancelled'], base);
      }
      if (text) {
        events.push({
          ...base,
          type: 'assistant.text.delta' as const,
          text,
          ...(parentToolCallId ? { parentToolCallId } : {}),
          ...(agent ? { agent } : {}),
          ...(meta ? { meta } : {}),
        });
      }
      // A turn's per-round token usage rides on an otherwise-empty
      // `agent_message_chunk` (`_meta.usage`, text blank), so this frame is the
      // only carrier — emit it even when there is no assistant text to show.
      const usage = extractAssistantUsage(update);
      if (usage) {
        events.push({
          ...base,
          type: 'assistant.usage' as const,
          usage,
          ...(parentToolCallId ? { parentToolCallId } : {}),
        });
      }
      return events;
    }
    case 'agent_thought_chunk': {
      const text = getTextContent(update['content']);
      if (!text) return [];
      const parentToolCallId = extractParentToolCallId(update);
      const agent = extractAgentIdentity(update);
      const meta = extractUpdateMeta(update);
      return [
        {
          ...base,
          type: 'thought.text.delta' as const,
          text,
          ...(parentToolCallId ? { parentToolCallId } : {}),
          ...(agent ? { agent } : {}),
          ...(meta ? { meta } : {}),
        },
      ];
    }
    case 'tool_call':
    case 'tool_call_update': {
      // A metadata-only frame (no status/kind/title/content/rawInput/rawOutput)
      // carrying only `_meta.toolLifecycle` and/or `_meta.autoApproval` is
      // self-describing: it may name or annotate an existing block by
      // `toolCallId`, and must never create one or be treated as a phase
      // change. The name is deliberately not folded into the block's
      // human-readable `title`.
      const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
      if (
        meta &&
        (Object.hasOwn(meta, 'toolLifecycle') ||
          Object.hasOwn(meta, 'autoApproval')) &&
        update['status'] === undefined &&
        update['content'] === undefined &&
        update['title'] === undefined &&
        update['kind'] === undefined &&
        update['rawInput'] === undefined &&
        update['rawOutput'] === undefined
      ) {
        const hasLifecycle = Object.hasOwn(meta, 'toolLifecycle');
        const lifecycle = hasLifecycle
          ? extractToolLifecycle(update)
          : undefined;
        const lifecycleCallId =
          getString(update, 'toolCallId') ?? lifecycle?.callId;
        const autoApproval = parseAutoApproval(meta['autoApproval']);
        const toolName =
          capToolName(lifecycle?.toolName) ??
          capToolName(getString(meta, 'toolName'));
        if (!lifecycleCallId || (!toolName && !autoApproval)) return [];
        return [
          {
            ...base,
            type: 'tool.update' as const,
            toolCallId: lifecycleCallId,
            ...(toolName ? { toolName } : {}),
            ...toolAgentFields(update, lifecycleCallId, lifecycle?.subagentId),
            ...(autoApproval ? { autoApproval } : {}),
            nameOnly: true,
          },
        ];
      }
      if (
        getString(update, 'status') === 'in_progress' &&
        getString(update, 'kind') === undefined &&
        (meta?.['shellProgress'] !== undefined ||
          meta?.subagentProgress === true)
      ) {
        return [];
      }
      return [normalizeToolUpdate(update, base)];
    }
    case 'shell_output':
    case 'tool_output': {
      const text = getOutputText(update);
      const stream = getShellStream(update) ?? getShellStream(event.data);
      const source = getSource(update) ?? getSource(event.data);
      return text
        ? [
            {
              ...base,
              type:
                source === 'user-shell' ? 'user.shell.output' : 'shell.output',
              text,
              ...(stream ? { stream } : {}),
            },
          ]
        : [];
    }
    case 'available_commands_update': {
      const rawCommands = Array.isArray(update['availableCommands'])
        ? update['availableCommands']
        : [];
      const commands = rawCommands.filter(isRecord) as ReadonlyArray<
        Record<string, unknown>
      >;
      return [
        {
          ...base,
          type: 'session.available_commands',
          count: commands.length,
          commands,
        },
      ];
    }
    case 'plan':
      return [normalizePlanUpdate(update, base)];
    case 'config_option_update': {
      const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
      if (meta?.['qwenInitialSelection'] === true) return [];
      const change = isRecord(meta?.['qwenReasoningEffortChange'])
        ? meta['qwenReasoningEffortChange']
        : undefined;
      const next = getString(change, 'next');
      const previous = getString(change, 'previous');
      if (!next || previous === next) return [];
      return [
        {
          ...base,
          type: 'status',
          source: 'reasoning_effort_change',
          data: {
            ...(previous ? { previous } : {}),
            next,
          },
          text: previous
            ? `Thinking Effort: ${previous} → ${next}`
            : `Thinking Effort: ${next}`,
        },
      ];
    }
    case 'current_mode_update':
    case 'session_info_update':
    case 'usage_update':
      return [];
    default:
      return [
        {
          ...base,
          type: 'debug',
          // `getSessionUpdatePayload` accepts any record, so `kind` is
          // `undefined` for a payload whose discriminator is missing, empty or
          // not a string. That is a broken frame, not a kind from a newer
          // daemon — classifying it as unrecognized would hide the only
          // diagnostic a malformed `session_update` produces. A whitespace-only
          // discriminator is truthy but no more usable than an empty one, so
          // apply the same `trim()` convention `getFirstString` uses.
          debugReason: kind?.trim()
            ? 'unrecognized_session_update'
            : 'malformed_payload',
          text: debugBlockText(kind ?? 'session_update', update),
        },
      ];
  }
}

function extractParentToolCallId(
  update: Record<string, unknown>,
): string | undefined {
  const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
  return meta ? getString(meta, 'parentToolCallId') : undefined;
}

/**
 * Reads the agent identity the daemon stamps as `_meta.agent`.
 *
 * Validates each field independently (`agentName` non-empty, `kind` one of
 * `'root' | 'subagent' | 'teammate'`, `depth >= 0`) and drops the whole object
 * when any field is missing or invalid; it does not cross-check `agentName`
 * against `depth` or `kind`. Ordinary root-agent frames omit `_meta.agent` and
 * stay unattributed, though explicit `kind: 'root'` stamps are accepted when
 * present.
 */
function extractAgentIdentity(
  update: Record<string, unknown>,
): DaemonAgentIdentity | undefined {
  const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
  const agent = meta && isRecord(meta['agent']) ? meta['agent'] : undefined;
  if (!agent) return undefined;
  const agentName = getString(agent, 'agentName');
  const kind = getString(agent, 'kind');
  const depth = numberField(agent, 'depth');
  if (
    !agentName ||
    (kind !== 'root' && kind !== 'subagent' && kind !== 'teammate') ||
    depth === undefined ||
    depth < 0
  ) {
    return undefined;
  }
  return { agentName, depth, kind };
}

function extractUpdateMeta(
  update: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
  if (!meta) return undefined;
  const { qwenTranscript: _qwenTranscript, ...displayMeta } = meta;
  const annotations = displayMeta['inputAnnotations'];
  if (Array.isArray(annotations)) {
    const references = annotations.filter((annotation: unknown) => {
      if (!isRecord(annotation) || annotation['type'] !== 'source') return true;
      const sessionId = getString(annotation, 'sessionId');
      const workspaceCwd = getString(annotation, 'workspaceCwd');
      const title = getString(annotation, 'title');
      const origin = getString(annotation, 'origin');
      if (sessionId && workspaceCwd && !displayMeta['sourceAnnotation']) {
        const source: DaemonInputSourceAnnotation = {
          type: 'source',
          sessionId,
          workspaceCwd,
          ...(title !== undefined ? { title } : {}),
          ...(origin === 'agent' || origin === 'user' ? { origin } : {}),
        };
        displayMeta['sourceAnnotation'] = source;
      }
      return false;
    });
    if (references.length === 0 && annotations.length > 0) {
      delete displayMeta['inputAnnotations'];
    } else if (references.length !== annotations.length) {
      displayMeta['inputAnnotations'] = references;
    }
  }
  return Object.keys(displayMeta).length > 0 ? displayMeta : undefined;
}

function extractSourceRecordIds(
  event: DaemonEvent,
): readonly string[] | undefined {
  if (!isRecord(event.data)) return undefined;
  const update = getSessionUpdatePayload(event.data);
  const meta =
    update && isRecord(update['_meta']) ? update['_meta'] : undefined;
  const transcript =
    meta && isRecord(meta['qwenTranscript'])
      ? meta['qwenTranscript']
      : undefined;
  const values = transcript?.['sourceRecordIds'];
  if (!Array.isArray(values)) return undefined;
  const ids = [
    ...new Set(
      values.filter((value): value is string => typeof value === 'string'),
    ),
  ];
  return ids.length > 0 ? ids : undefined;
}

/**
 * Read the token usage the daemon stamps on `agent_message_chunk._meta.usage`.
 * Returns undefined when no usage is present (older agents, non-usage chunks) so
 * the caller emits no `assistant.usage` event; a present-but-partial frame keeps
 * whichever side it has and zero-fills the other.
 */
function extractAssistantUsage(
  update: Record<string, unknown>,
): DaemonTurnUsage | undefined {
  const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
  const usage = meta && isRecord(meta['usage']) ? meta['usage'] : undefined;
  if (!usage) return undefined;
  const inputTokens = numberField(usage, 'inputTokens');
  const outputTokens = numberField(usage, 'outputTokens');
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  // Cached-read tokens are a subset already counted in inputTokens; carried so
  // renderers can break out the cache hit, not added to the total again.
  const cachedTokens = numberField(usage, 'cachedReadTokens');
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
  };
}

interface AutoApprovalStage {
  stage: 'fast' | 'thinking' | 'main';
  model: string;
  status: 'running' | 'completed' | 'unavailable' | 'cancelled';
  startedAt: number;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}
type AutoApprovalStageName = AutoApprovalStage['stage'];
type AutoApprovalStageStatus = AutoApprovalStage['status'];
type AutoApprovalSource =
  | 'policy'
  | 'allow-rule'
  | 'classifier'
  | 'fallback'
  | 'fast-path:non-shell'
  | 'fast-path:shell'
  | 'blocked:destructive-command';
type AutoApprovalResult =
  | 'reviewing'
  | 'approved'
  | 'blocked'
  | 'fallback'
  | 'cancelled';
type AutoApprovalReasonCode =
  | 'classifier_blocked'
  | 'destructive_command'
  | 'safety_check'
  | 'ask_rule'
  | 'plan_mode_floor'
  | 'org_ask_ceiling'
  | 'classifier_unavailable'
  | 'external_write'
  | 'external_read'
  | 'external_directory'
  | 'classifier_blocked_retry'
  | 'consecutive_block'
  | 'consecutive_unavailable'
  | 'total_denial';

const AUTO_APPROVAL_STAGES = {
  fast: true,
  thinking: true,
  main: true,
} satisfies Record<AutoApprovalStageName, true> &
  Record<CoreAutoApprovalStage['stage'], true>;
const AUTO_APPROVAL_STAGE_STATUSES = {
  running: true,
  completed: true,
  unavailable: true,
  cancelled: true,
} satisfies Record<AutoApprovalStageStatus, true> &
  Record<CoreAutoApprovalStage['status'], true>;
const AUTO_APPROVAL_SOURCES = {
  policy: true,
  'allow-rule': true,
  classifier: true,
  fallback: true,
  'fast-path:non-shell': true,
  'fast-path:shell': true,
  'blocked:destructive-command': true,
} satisfies Record<AutoApprovalSource, true> &
  Record<CoreAutoApprovalSnapshot['source'], true>;
const AUTO_APPROVAL_RESULTS = {
  reviewing: true,
  approved: true,
  blocked: true,
  fallback: true,
  cancelled: true,
} satisfies Record<AutoApprovalResult, true> &
  Record<CoreAutoApprovalSnapshot['result'], true>;
const AUTO_APPROVAL_REASON_CODES = {
  classifier_blocked: true,
  destructive_command: true,
  safety_check: true,
  ask_rule: true,
  plan_mode_floor: true,
  org_ask_ceiling: true,
  classifier_unavailable: true,
  external_write: true,
  external_read: true,
  external_directory: true,
  classifier_blocked_retry: true,
  consecutive_block: true,
  consecutive_unavailable: true,
  total_denial: true,
} satisfies Record<AutoApprovalReasonCode, true> &
  Record<NonNullable<CoreAutoApprovalSnapshot['reasonCode']>, true>;

export type AutoApprovalSnapshot = NonNullable<
  ReturnType<typeof parseAutoApproval>
>;

function parseAutoApproval(value: unknown) {
  if (!isRecord(value)) return;
  const { id, source, result, stages, reasonCode, durationMs } = value;
  if (
    typeof id !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      id,
    ) ||
    !Array.isArray(stages) ||
    stages.length > 2
  )
    return;
  const via =
    typeof source === 'string' && Object.hasOwn(AUTO_APPROVAL_SOURCES, source)
      ? (source as AutoApprovalSource)
      : undefined;
  const outcome =
    typeof result === 'string' && Object.hasOwn(AUTO_APPROVAL_RESULTS, result)
      ? (result as AutoApprovalResult)
      : undefined;
  if (!via || !outcome) return;
  const code =
    typeof reasonCode === 'string' &&
    Object.hasOwn(AUTO_APPROVAL_REASON_CODES, reasonCode)
      ? (reasonCode as AutoApprovalReasonCode)
      : undefined;
  const count = (n: unknown): n is number =>
    typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  const safe: AutoApprovalStage[] = [];
  for (const raw of stages) {
    if (!isRecord(raw)) return;
    const { stage, model, status, startedAt } = raw;
    if (
      typeof stage !== 'string' ||
      !Object.hasOwn(AUTO_APPROVAL_STAGES, stage) ||
      typeof model !== 'string' ||
      model.length > 256 ||
      !count(startedAt) ||
      typeof status !== 'string' ||
      !Object.hasOwn(AUTO_APPROVAL_STAGE_STATUSES, status)
    )
      return;
    const entry: AutoApprovalStage = {
      stage: stage as AutoApprovalStageName,
      model,
      status: status as AutoApprovalStageStatus,
      startedAt,
    };
    for (const key of [
      'durationMs',
      'inputTokens',
      'outputTokens',
      'totalTokens',
    ] as const) {
      const n = raw[key];
      if (count(n)) entry[key] = n;
    }
    safe.push(entry);
  }
  return {
    id,
    source: via,
    result: outcome,
    stages: safe,
    ...(code && { reasonCode: code }),
    ...(count(durationMs) && { durationMs }),
  };
}

function toolAgentFields(
  update: Record<string, unknown>,
  toolCallId: string,
  lifecycleSubagentId?: string,
) {
  // PR-K (post-rebase): daemon stamps `parentToolCallId` + `subagentType` in
  // `tool_call._meta` when the call was invoked inside a sub-agent
  // delegation (see core's `SubAgentTracker.getSubagentMeta()`). Forward
  // these into the typed UI event so the reducer can correlate sub-agent
  // blocks under their parent for nested rendering. Both undefined for
  // top-level (non-sub-agent) tool calls.
  //
  // Self-reference guard: defensively drop `parentToolCallId === toolCallId`.
  // The daemon should never emit this, but accepting it would make the
  // block its own parent — selectors loop, renderers cycle.
  const rawParentToolCallId =
    getString(update, 'parentToolCallId') ?? extractParentToolCallId(update);
  const parentToolCallId =
    rawParentToolCallId && rawParentToolCallId !== toolCallId
      ? rawParentToolCallId
      : undefined;
  const subagentType =
    getString(update, 'subagentType') ??
    getString(update['_meta'], 'subagentType');
  const subagentId =
    getString(update, 'subagentId') ??
    getString(update['_meta'], 'subagentId') ??
    lifecycleSubagentId;
  const agent = extractAgentIdentity(update);
  return {
    ...(parentToolCallId ? { parentToolCallId } : {}),
    ...(subagentType ? { subagentType } : {}),
    ...(subagentId ? { subagentId } : {}),
    ...(agent ? { agent } : {}),
  };
}

function normalizeToolUpdate(
  update: Record<string, unknown>,
  base: NormalizedEventBase,
): DaemonUiEvent {
  const metadata = isRecord(update['_meta']) ? update['_meta'] : undefined;
  const transcript =
    metadata && isRecord(metadata['qwenTranscript'])
      ? metadata['qwenTranscript']
      : undefined;
  const resultPreview = createDaemonToolResultTextPreview(
    getString(transcript, 'resultPreviewText') ?? '',
  );
  const lifecycle = extractToolLifecycle(update);
  const toolName = capToolName(
    getString(update, 'toolName') ??
      getString(update, 'name') ??
      (metadata ? getString(metadata, 'toolName') : undefined) ??
      (metadata ? getString(metadata, 'name') : undefined) ??
      // Lifecycle frames name the tool only under `_meta.toolLifecycle` (see
      // transcript-replay's `createTranscriptToolLifecycleUpdate`), so a
      // subagent tool call whose surviving frame carries no explicit title or
      // toolName would otherwise project as the generic "Tool". Explicit names
      // above still win. Read it through the same validator as the metadata-only
      // arm so one payload gets one trust decision. #16301
      lifecycle?.toolName,
  );
  const toolKind = getString(update, 'kind');
  const explicitTitle = getString(update, 'title');
  const titleIsMachine = metadata?.['titleIsMachine'];
  const title =
    explicitTitle ??
    (getString(update, 'sessionUpdate') === 'tool_call'
      ? (toolName ?? toolKind)
      : undefined);
  const rawInputSource =
    update['rawInput'] ?? update['input'] ?? update['args'];
  const rawOutputSource =
    update['rawOutput'] ?? update['output'] ?? update['result'];
  // Redact sensitive fields (apiKey / token / password / etc.) at the
  // normalizer boundary so raw values never reach transcript blocks, terminal
  // details, or downstream UI components.
  const rawInput =
    rawInputSource !== undefined
      ? redactSensitiveFields(rawInputSource)
      : undefined;
  const rawOutput =
    rawOutputSource !== undefined
      ? redactSensitiveFields(rawOutputSource)
      : undefined;
  const content =
    update['content'] !== undefined
      ? redactSensitiveFields(update['content'])
      : undefined;
  const locations =
    update['locations'] !== undefined
      ? redactSensitiveFields(update['locations'])
      : undefined;
  const toolCallId = getString(update, 'toolCallId');
  const wireStatus = getString(update, 'status');
  // ACP has no cancelled tool status. Only trust the producer's metadata.
  const status =
    wireStatus === 'failed' &&
    toolName?.startsWith('mcp__') &&
    metadata?.['wasCancelled'] === true
      ? 'cancelled'
      : wireStatus;
  if (!toolCallId) {
    return {
      ...base,
      type: 'error',
      code: 'daemon.protocol.tool_update_missing_tool_call_id',
      recoverable: true,
      text: `Tool update missing toolCallId${title ? ` (${title})` : ''}`,
    };
  }
  const subagentSessionReady =
    isRecord(rawOutput) &&
    typeof rawOutput['subagentSessionReady'] === 'boolean'
      ? rawOutput['subagentSessionReady']
      : metadata?.['subagentSessionReady'];
  const { provenance, serverId } = extractToolProvenance(update, toolName);
  const autoApproval = parseAutoApproval(metadata?.['autoApproval']);
  const startedAt = numberField(metadata, 'startedAt');
  const durationMs = numberField(metadata, 'durationMs');
  return {
    ...base,
    type: 'tool.update',
    toolCallId,
    ...(autoApproval && { autoApproval }),
    ...(startedAt !== undefined && startedAt >= 0 ? { startedAt } : {}),
    ...(durationMs !== undefined && durationMs >= 0 ? { durationMs } : {}),
    ...(status ? { status } : {}),
    ...(title ? { title } : {}),
    ...(explicitTitle && typeof titleIsMachine === 'boolean'
      ? { titleIsMachine }
      : {}),
    ...(toolName ? { toolName } : {}),
    ...(toolKind ? { toolKind } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(locations !== undefined ? { locations } : {}),
    ...(provenance ? { provenance } : {}),
    ...(serverId ? { serverId } : {}),
    ...toolAgentFields(update, toolCallId, lifecycle?.subagentId),
    ...(typeof subagentSessionReady === 'boolean'
      ? { subagentSessionReady }
      : {}),
    ...(rawInput !== undefined ? { rawInput } : {}),
    ...(rawOutput !== undefined ? { rawOutput } : {}),
    ...(resultPreview ? { resultPreview } : {}),
    ...(rawInput !== undefined
      ? { details: capDetails(stringifyRedactedJson(rawInput)) }
      : rawOutput !== undefined
        ? { details: capDetails(stringifyRedactedJson(rawOutput)) }
        : {}),
  };
}

function normalizePlanUpdate(
  update: Record<string, unknown>,
  base: NormalizedEventBase,
): DaemonUiEvent {
  const entries = Array.isArray(update['entries']) ? update['entries'] : [];
  const contentText = capDetails(formatPlanEntries(entries));
  const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
  const transcript =
    meta && isRecord(meta['qwenTranscript'])
      ? meta['qwenTranscript']
      : undefined;
  const planCallId =
    getString(transcript, 'planToolCallId') ??
    (base.eventId !== undefined
      ? `${DAEMON_PLAN_TOOL_CALL_ID}-${base.eventId}`
      : DAEMON_PLAN_TOOL_CALL_ID);
  // Carry the cumulative-usage snapshot the agent stamps on each plan update
  // (PlanEmitter) through to rawOutput, so the web-shell can diff consecutive
  // todo snapshots into per-task token/time detail.
  const stats = meta && isRecord(meta['stats']) ? meta['stats'] : undefined;
  const todoPlan =
    meta && isRecord(meta['qwenTodoPlan']) ? meta['qwenTodoPlan'] : undefined;
  const planId = getString(todoPlan, 'id');
  const sessionWorkflow = meta?.['qwenSessionWorkflow'] === true;
  return {
    ...base,
    type: 'tool.update',
    toolCallId: planCallId,
    title: 'Updated Plan',
    status: 'completed',
    toolName: 'todo_write',
    toolKind: 'updated_plan',
    content: [
      {
        type: 'content',
        content: { type: 'text', text: contentText },
      },
    ],
    rawOutput: {
      entries,
      ...(stats ? { stats } : {}),
      ...(planId ? { plan: { id: planId, sourceCallId: planCallId } } : {}),
      ...(sessionWorkflow ? { sessionWorkflow: true } : {}),
    },
  };
}

function formatPlanEntries(entries: readonly unknown[]): string {
  return entries
    .flatMap((entry): string[] => {
      if (!isRecord(entry)) return [];
      const content = getString(entry, 'content');
      if (!content) return [];
      const marker = getPlanEntryMarker(getString(entry, 'status'));
      return [`- [${marker}] ${content}`];
    })
    .join('\n');
}

function getPlanEntryMarker(status: string | undefined): string {
  switch (status) {
    case 'completed':
      return 'x';
    case 'in_progress':
      return '-';
    default:
      return ' ';
  }
}

/**
 * Pull `provenance` + `serverId` from the tool update payload, falling back
 * to the `mcp__<serverId>__<tool>` naming convention when the daemon
 * doesn't stamp the fields explicitly. Returns `undefined` for both when
 * provenance is genuinely unknown — UI defaults to `'unknown'` in that case.
 */
function extractToolProvenance(
  update: Record<string, unknown>,
  toolName: string | undefined,
): {
  provenance?: DaemonUiToolProvenance;
  serverId?: string;
} {
  const explicit = getString(update, 'provenance');
  const explicitServerId = getString(update, 'serverId');
  if (explicit === 'builtin' || explicit === 'mcp' || explicit === 'subagent') {
    return {
      provenance: explicit,
      ...(explicit === 'mcp' && explicitServerId
        ? { serverId: explicitServerId }
        : {}),
    };
  }
  // Heuristic fallback: MCP server tools follow `mcp__<serverId>__<tool>`.
  if (toolName && toolName.startsWith('mcp__')) {
    const rest = toolName.slice('mcp__'.length);
    const sep = rest.indexOf('__');
    if (sep > 0) {
      return { provenance: 'mcp', serverId: rest.slice(0, sep) };
    }
  }
  return {};
}

function parseDaemonLoopStop(data: unknown): DaemonLoopStop | undefined {
  if (!isRecord(data)) return undefined;
  const loopType = getString(data, 'loopType');
  const loopReason = getString(data, 'loopReason');
  const toolCallCount = getFiniteNumber(data, 'toolCallCount');
  const toolCallLimit = getFiniteNumber(data, 'toolCallLimit');
  if (!loopType && !loopReason) return undefined;
  return {
    ...(loopType ? { loopType } : {}),
    ...(loopReason ? { loopReason } : {}),
    ...(toolCallCount !== undefined ? { toolCallCount } : {}),
    ...(toolCallLimit !== undefined ? { toolCallLimit } : {}),
  };
}

function asDaemonErrorKind(
  value: string | undefined,
): DaemonErrorKind | undefined {
  if (!value) return undefined;
  return DAEMON_ERROR_KIND_SET.has(value)
    ? (value as DaemonErrorKind)
    : undefined;
}

/**
 * Builds the `text` of a `debug` block that embeds an unrecognized or
 * malformed payload, capped at the producer. One such block is appended per
 * frame, so a high-frequency frame could otherwise accumulate 100KB blocks up
 * to the transcript block cap; capping here means a future debug branch
 * cannot drop the cap.
 */
function debugBlockText(prefix: string, data: unknown): string {
  return capDetails(`${prefix}: ${stringifyRedactedJson(data)}`);
}

function normalizePermissionRequest(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  if (!isRecord(event.data)) {
    return [
      {
        ...base,
        type: 'debug',
        debugReason: 'malformed_payload',
        text: debugBlockText('permission_request', event.data),
      },
    ];
  }

  const requestId = getString(event.data, 'requestId');
  if (!requestId) {
    return [
      {
        ...base,
        type: 'debug',
        debugReason: 'malformed_payload',
        text: debugBlockText('permission_request', event.data),
      },
    ];
  }

  const toolCall =
    event.data['toolCall'] !== undefined
      ? redactSensitiveFields(event.data['toolCall'])
      : undefined;

  return [
    {
      ...base,
      type: 'permission.request',
      requestId,
      sessionId: getString(event.data, 'sessionId'),
      title: describeToolCall(toolCall),
      options: normalizePermissionOptions(event.data['options']),
      toolCall,
    },
  ];
}

function normalizePermissionResolved(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const requestId = getString(event.data, 'requestId');
  if (!requestId) {
    return [
      {
        ...base,
        type: 'debug',
        debugReason: 'malformed_payload',
        text: debugBlockText(event.type, event.data),
      },
    ];
  }
  // A4: the canonical voter is `data.voterClientId`; fall back to the
  // envelope `originatorClientId` (deprecated alias) for daemons predating
  // the rename. Both may be absent for no-voter resolutions (timer /
  // session-closed). `originatorClientId` stays on the base unchanged.
  const voterClientId =
    getString(event.data, 'voterClientId') ?? base.originatorClientId;
  return [
    {
      ...base,
      type: 'permission.resolved',
      requestId,
      outcome: describePermissionOutcome(event.data),
      ...(voterClientId ? { voterClientId } : {}),
    },
  ];
}

export function getSessionUpdatePayload(
  value: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const update = value['update'];
  return isRecord(update) ? update : value;
}

function normalizePermissionOptions(
  value: unknown,
): DaemonUiPermissionOption[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((option): DaemonUiPermissionOption[] => {
    if (!isRecord(option)) return [];
    const optionId = getString(option, 'optionId');
    if (!optionId) return [];
    return [
      {
        optionId,
        label:
          getString(option, 'label') ??
          getString(option, 'title') ??
          getString(option, 'name') ??
          optionId,
        ...(getString(option, 'description')
          ? { description: getString(option, 'description') }
          : {}),
        raw: option,
      },
    ];
  });
}

function describePermissionOutcome(value: unknown): string {
  if (!isRecord(value)) return stringifyJson(value);
  const outcome = value['outcome'];
  if (typeof outcome === 'string') return outcome;
  if (isRecord(outcome)) {
    const kind = getString(outcome, 'outcome') ?? 'selected';
    const optionId = getString(outcome, 'optionId');
    return optionId ? `${kind}:${optionId}` : kind;
  }
  return getFirstString(value, ['status', 'reason']) ?? stringifyJson(value);
}

function describeToolCall(value: unknown): string {
  if (!isRecord(value)) return 'Tool permission';
  return (
    getString(value, 'title') ??
    getString(value, 'name') ??
    getString(value, 'kind') ??
    getString(value, 'toolName') ??
    'Tool permission'
  );
}

function getShellStream(value: unknown): 'stdout' | 'stderr' | undefined {
  const stream = getString(value, 'stream');
  return stream === 'stdout' || stream === 'stderr' ? stream : undefined;
}

function getSource(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const direct = getString(value, 'source');
  if (direct) return direct;
  const meta = value['_meta'];
  return isRecord(meta) ? getString(meta, 'source') : undefined;
}

/* ──────────────────────────────────────────────────────────────────────────
 * Session-meta + workspace + auth normalizers
 *
 * Each daemon event with a closed-shape `data` interface in `events.ts` gets
 * its own normalizer that validates required fields and emits a typed UI
 * event. Events with invalid payloads fall through to a `debug` text — UI
 * never silently drops a known event type, but malformed data is surfaced
 * for operator triage.
 * ──────────────────────────────────────────────────────────────────────── */

function fallbackDebug(
  event: DaemonEvent,
  base: NormalizedEventBase,
  reason: string,
): DaemonUiEvent[] {
  return [
    {
      ...base,
      type: 'debug',
      debugReason: 'malformed_payload',
      text: `${event.type}: ${reason}`,
    },
  ];
}

function normalizeSessionMetadataUpdated(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const sessionId = getString(event.data, 'sessionId');
  if (!sessionId) return fallbackDebug(event, base, 'missing sessionId');
  const displayName = getString(event.data, 'displayName');
  return [
    {
      ...base,
      type: 'session.metadata.changed',
      sessionId,
      ...(displayName !== undefined ? { displayName } : {}),
    },
  ];
}

function normalizeArtifactChanged(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const sessionId = getString(event.data, 'sessionId');
  const change = isRecord(event.data) ? event.data['change'] : undefined;
  if (!sessionId || !isRecord(change)) {
    return fallbackDebug(event, base, 'malformed artifact_changed payload');
  }
  const action = getString(change, 'action');
  const artifactId = getString(change, 'artifactId');
  if (!action || !artifactId) {
    return fallbackDebug(event, base, 'missing action or artifactId');
  }
  return [
    {
      ...base,
      type: 'session.artifact.changed',
      sessionId,
      change: change as unknown as DaemonSessionArtifactChange,
    },
  ];
}

function normalizeApprovalModeChanged(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const sessionId = getString(event.data, 'sessionId');
  const previous = getString(event.data, 'previous');
  const next = getString(event.data, 'next');
  if (!sessionId || !previous || !next) {
    return fallbackDebug(event, base, 'missing sessionId / previous / next');
  }
  const persisted =
    isRecord(event.data) && typeof event.data['persisted'] === 'boolean'
      ? (event.data['persisted'] as boolean)
      : false;
  return [
    {
      ...base,
      type: 'session.approval_mode.changed',
      sessionId,
      previous,
      next,
      persisted,
    },
  ];
}

function normalizeMemoryChanged(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const scope = getString(event.data, 'scope');
  if (scope === 'managed') {
    const source = getString(event.data, 'source');
    const taskId = getString(event.data, 'taskId');
    const touchedScopes = (event.data as Record<string, unknown> | undefined)?.[
      'touchedScopes'
    ];
    if (
      !(source && taskId && Array.isArray(touchedScopes)) ||
      touchedScopes.some((s) => s !== 'user' && s !== 'project')
    ) {
      return fallbackDebug(event, base, MALFORMED_MEMORY_CHANGED);
    }
    return [
      {
        ...base,
        type: 'workspace.memory.changed',
        scope,
        source,
        taskId,
        touchedScopes: touchedScopes as Array<'user' | 'project'>,
      },
    ];
  }
  const filePath = getString(event.data, 'filePath');
  const mode = getString(event.data, 'mode');
  // Use the `numberField` helper so NaN /
  // Infinity are rejected — every other numeric field in the normalizer
  // already routes through it. A daemon emitting `bytesWritten: NaN`
  // would otherwise propagate to renderers as `+NaNb`.
  const bytesWritten = numberField(
    isRecord(event.data) ? event.data : undefined,
    'bytesWritten',
  );
  if (
    (scope !== 'workspace' && scope !== 'global') ||
    !filePath ||
    (mode !== 'append' && mode !== 'replace') ||
    bytesWritten === undefined
  ) {
    return fallbackDebug(event, base, MALFORMED_MEMORY_CHANGED);
  }
  return [
    {
      ...base,
      type: 'workspace.memory.changed',
      scope,
      filePath,
      mode,
      bytesWritten,
    },
  ];
}

function normalizeAgentChanged(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const change = getString(event.data, 'change');
  const name = getString(event.data, 'name');
  const level = getString(event.data, 'level');
  if (
    (change !== 'created' && change !== 'updated' && change !== 'deleted') ||
    !name ||
    (level !== 'project' && level !== 'user')
  ) {
    return fallbackDebug(event, base, 'malformed agent_changed payload');
  }
  return [
    {
      ...base,
      type: 'workspace.agent.changed',
      change,
      name,
      level,
    },
  ];
}

function normalizeToolToggled(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const toolName = getString(event.data, 'toolName');
  const enabled =
    isRecord(event.data) && typeof event.data['enabled'] === 'boolean'
      ? (event.data['enabled'] as boolean)
      : undefined;
  if (!toolName || enabled === undefined) {
    return fallbackDebug(event, base, 'malformed tool_toggled payload');
  }
  return [
    {
      ...base,
      type: 'workspace.tool.toggled',
      toolName,
      enabled,
    },
  ];
}

function normalizeSettingsChanged(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const key = getString(event.data, 'key');
  const scope = getString(event.data, 'scope');
  if (!key) {
    return fallbackDebug(event, base, 'malformed settings_changed payload');
  }
  const mutation = isSettingsChangedData(event.data) && event.data.mutation;
  return [
    {
      ...base,
      type: 'workspace.settings.changed',
      key,
      scope: scope ?? 'workspace',
      value: isRecord(event.data) ? event.data['value'] : undefined,
      ...(mutation ? { mutation } : {}),
    },
  ];
}

function normalizeSettingsReloaded(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  if (!isRecord(event.data)) {
    return fallbackDebug(event, base, 'malformed settings_reloaded payload');
  }
  return [
    {
      ...base,
      type: 'workspace.settings.changed',
      key: 'settings_reloaded',
      scope: 'workspace',
      value: event.data,
    },
  ];
}

function normalizeWorkspaceInitialized(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const path = getString(event.data, 'path');
  const action = getString(event.data, 'action');
  if (
    !path ||
    (action !== 'created' && action !== 'overwrote' && action !== 'noop')
  ) {
    return fallbackDebug(
      event,
      base,
      'malformed workspace_initialized payload',
    );
  }
  return [{ ...base, type: 'workspace.initialized', path, action }];
}

function normalizeTrustChangeRequested(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const workspaceCwd = getString(event.data, 'workspaceCwd');
  const desiredState = getString(event.data, 'desiredState');
  const reason = getString(event.data, 'reason');
  if (
    !workspaceCwd ||
    (desiredState !== 'trusted' && desiredState !== 'untrusted')
  ) {
    return fallbackDebug(event, base, 'bad trust_change_requested payload');
  }
  return [
    {
      ...base,
      type: 'workspace.trust.change.requested',
      workspaceCwd,
      desiredState,
      ...(reason !== undefined ? { reason } : {}),
    },
  ];
}

function normalizeGithubSetupCompleted(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const releaseTag = getString(event.data, 'releaseTag');
  const readmeUrl = getString(event.data, 'readmeUrl');
  if (!releaseTag || !readmeUrl || !isRecord(event.data)) {
    return fallbackDebug(
      event,
      base,
      'malformed github_setup_completed payload',
    );
  }
  const workflows = event.data['workflows'];
  const warnings = event.data['warnings'];
  return [
    {
      ...base,
      type: 'workspace.github.setup.completed',
      releaseTag,
      readmeUrl,
      ...(typeof event.data['secretsUrl'] === 'string'
        ? { secretsUrl: event.data['secretsUrl'] }
        : {}),
      workflows: Array.isArray(workflows) ? workflows : [],
      gitignore: event.data['gitignore'],
      warnings: Array.isArray(warnings)
        ? warnings.filter(
            (warning): warning is string => typeof warning === 'string',
          )
        : [],
    },
  ];
}

function normalizeMcpBudgetWarning(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  if (!isRecord(event.data)) {
    return fallbackDebug(event, base, 'non-object payload');
  }
  const liveCount = numberField(event.data, 'liveCount');
  const reservedCount = numberField(event.data, 'reservedCount');
  const budget = numberField(event.data, 'budget');
  const thresholdRatio = numberField(event.data, 'thresholdRatio');
  const mode = getString(event.data, 'mode');
  if (
    liveCount === undefined ||
    reservedCount === undefined ||
    budget === undefined ||
    thresholdRatio === undefined ||
    (mode !== 'warn' && mode !== 'enforce')
  ) {
    return fallbackDebug(event, base, 'malformed mcp_budget_warning payload');
  }
  return [
    {
      ...base,
      type: 'workspace.mcp.budget_warning',
      liveCount,
      reservedCount,
      budget,
      thresholdRatio,
      mode,
    },
  ];
}

function normalizeMcpChildRefused(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  if (!isRecord(event.data)) {
    return fallbackDebug(event, base, 'non-object payload');
  }
  const refusedServers = Array.isArray(event.data['refusedServers'])
    ? (event.data['refusedServers'] as unknown[])
        .filter(isRecord)
        .map((s) => {
          const name = getString(s, 'name');
          const transport = getString(s, 'transport');
          const reason = getString(s, 'reason');
          if (!name || !transport || reason !== 'budget_exhausted') return null;
          return {
            name,
            transport,
            reason: 'budget_exhausted' as const,
          };
        })
        .filter(
          (
            v,
          ): v is {
            name: string;
            transport: string;
            reason: 'budget_exhausted';
          } => v !== null,
        )
    : [];
  const budget = numberField(event.data, 'budget');
  const liveCount = numberField(event.data, 'liveCount');
  const reservedCount = numberField(event.data, 'reservedCount');
  if (
    refusedServers.length === 0 ||
    budget === undefined ||
    liveCount === undefined ||
    reservedCount === undefined
  ) {
    return fallbackDebug(
      event,
      base,
      'malformed mcp_child_refused_batch payload',
    );
  }
  return [
    {
      ...base,
      type: 'workspace.mcp.child_refused',
      refusedServers,
      budget,
      liveCount,
      reservedCount,
    },
  ];
}

function normalizeMcpServerRestarted(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const serverName = getString(event.data, 'serverName');
  const durationMs = numberField(event.data, 'durationMs');
  if (!serverName || durationMs === undefined) {
    return fallbackDebug(event, base, 'malformed mcp_server_restarted payload');
  }
  return [
    {
      ...base,
      type: 'workspace.mcp.server_restarted',
      serverName,
      durationMs,
    },
  ];
}

function normalizeMcpServerRestartRefused(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const serverName = getString(event.data, 'serverName');
  const reason = getString(event.data, 'reason');
  if (!serverName || !reason || !MCP_RESTART_REFUSED_REASONS.has(reason)) {
    return fallbackDebug(
      event,
      base,
      'malformed mcp_server_restart_refused payload',
    );
  }
  return [
    {
      ...base,
      type: 'workspace.mcp.server_restart_refused',
      serverName,
      reason: reason as
        | 'in_flight'
        | 'disabled'
        | 'budget_would_exceed'
        | 'authentication_required',
    },
  ];
}

function normalizeMcpServerChanged(
  event: DaemonEvent,
  base: NormalizedEventBase,
  fixedAction?: 'added' | 'removed',
): DaemonUiEvent[] {
  const serverName = getString(event.data, fixedAction ? 'name' : 'serverName');
  const action = fixedAction ?? getString(event.data, 'action');
  if (
    !serverName ||
    !action ||
    ![
      'added',
      'removed',
      'approve',
      'enable',
      'disable',
      'authenticate',
      'clear-auth',
    ].includes(action)
  ) {
    return fallbackDebug(event, base, `malformed ${event.type} payload`);
  }
  return [
    {
      ...base,
      type: 'workspace.mcp.server_changed',
      serverName,
      action: action as
        | 'added'
        | 'removed'
        | 'approve'
        | 'enable'
        | 'disable'
        | 'authenticate'
        | 'clear-auth',
    },
  ];
}

function normalizeExtensionsChanged(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const refreshed = numberField(event.data, 'refreshed');
  const failed = numberField(event.data, 'failed');
  const status = getString(event.data, 'status');
  const source = getString(event.data, 'source');
  const name = getString(event.data, 'name');
  const version = getString(event.data, 'version');
  const error = getString(event.data, 'error');
  if (refreshed === undefined || failed === undefined) {
    return fallbackDebug(event, base, 'malformed extensions_changed payload');
  }
  if (
    status !== undefined &&
    status !== 'installed' &&
    status !== 'enabled' &&
    status !== 'disabled' &&
    status !== 'updated' &&
    status !== 'uninstalled' &&
    status !== 'failed'
  ) {
    return fallbackDebug(event, base, 'malformed extensions_changed payload');
  }
  return [
    {
      ...base,
      type: 'workspace.extensions.changed',
      refreshed,
      failed,
      ...(status ? { status } : {}),
      ...(source ? { source } : {}),
      ...(name ? { name } : {}),
      ...(version ? { version } : {}),
      ...(error ? { error } : {}),
    },
  ];
}

function normalizeAuthDeviceFlowStarted(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const deviceFlowId = getString(event.data, 'deviceFlowId');
  const providerId = getString(event.data, 'providerId');
  const expiresAt = numberField(event.data, 'expiresAt');
  if (
    !deviceFlowId ||
    !providerId ||
    !DEVICE_FLOW_PROVIDER_SET.has(providerId) ||
    expiresAt === undefined
  ) {
    return fallbackDebug(
      event,
      base,
      'malformed auth_device_flow_started payload',
    );
  }
  return [
    {
      ...base,
      type: 'auth.device_flow.started',
      deviceFlowId,
      providerId: providerId as DaemonAuthProviderId,
      expiresAt,
    },
  ];
}

function normalizeAuthDeviceFlowThrottled(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const deviceFlowId = getString(event.data, 'deviceFlowId');
  const intervalMs = numberField(event.data, 'intervalMs');
  if (!deviceFlowId || intervalMs === undefined) {
    return fallbackDebug(
      event,
      base,
      'malformed auth_device_flow_throttled payload',
    );
  }
  return [
    {
      ...base,
      type: 'auth.device_flow.throttled',
      deviceFlowId,
      intervalMs,
    },
  ];
}

function normalizeAuthDeviceFlowAuthorized(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const deviceFlowId = getString(event.data, 'deviceFlowId');
  const providerId = getString(event.data, 'providerId');
  if (
    !deviceFlowId ||
    !providerId ||
    !DEVICE_FLOW_PROVIDER_SET.has(providerId)
  ) {
    return fallbackDebug(
      event,
      base,
      'malformed auth_device_flow_authorized payload',
    );
  }
  const expiresAt = numberField(event.data, 'expiresAt');
  const accountAlias = getString(event.data, 'accountAlias');
  return [
    {
      ...base,
      type: 'auth.device_flow.authorized',
      deviceFlowId,
      providerId: providerId as DaemonAuthProviderId,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(accountAlias ? { accountAlias } : {}),
    },
  ];
}

function normalizeAuthDeviceFlowFailed(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const deviceFlowId = getString(event.data, 'deviceFlowId');
  const errorKind = getString(event.data, 'errorKind');
  if (!deviceFlowId || !isDeviceFlowErrorKind(errorKind)) {
    return fallbackDebug(
      event,
      base,
      'malformed auth_device_flow_failed payload',
    );
  }
  const hint = getString(event.data, 'hint');
  return [
    {
      ...base,
      type: 'auth.device_flow.failed',
      deviceFlowId,
      errorKind,
      ...(hint ? { hint } : {}),
    },
  ];
}

/**
 * Known closed-set of `DaemonAuthDeviceFlowErrorKind` values, exported as
 * documentation of the canonical kinds the daemon emits today.
 *
 * Both reviewers noted that the
 * suggested strict validation against this set. We intentionally keep
 * lenient pass-through — the public type
 * `DaemonAuthDeviceFlowSdkErrorKind` explicitly includes `(string & {})`
 * as a forward-compat escape hatch so future daemon emissions of new
 * kinds remain typed-acceptable AND propagate end-to-end without an SDK
 * release. The existing test `keeps future auth_device_flow_failed
 * errorKind values observable` enforces this contract.
 *
 * Downstream consumers `switch(errorKind)` exhaustively MUST include a
 * `default:` arm for the open `(string & {})` case — the typed
 * known-set arms cover the listed kinds. The known set is referenced
 * here in code only so it surfaces in IDE hovers / type-doc tooling.
 */
export const KNOWN_DEVICE_FLOW_ERROR_KINDS = [
  'expired_token',
  'access_denied',
  'invalid_grant',
  'upstream_error',
  'persist_failed',
  'not_found_or_evicted',
] as const satisfies readonly DaemonAuthDeviceFlowSdkErrorKind[];

function isDeviceFlowErrorKind(
  value: unknown,
): value is DaemonAuthDeviceFlowSdkErrorKind {
  // Lenient pass-through. See `KNOWN_DEVICE_FLOW_ERROR_KINDS` above for
  // the canonical set; the `(string & {})` arm of the public type
  // tolerates anything else for forward-compat.
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeAuthDeviceFlowCancelled(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const deviceFlowId = getString(event.data, 'deviceFlowId');
  if (!deviceFlowId) {
    return fallbackDebug(
      event,
      base,
      'malformed auth_device_flow_cancelled payload',
    );
  }
  return [{ ...base, type: 'auth.device_flow.cancelled', deviceFlowId }];
}

function normalizePromptCancellation(
  value: unknown,
  base: NormalizedEventBase,
  fallbackReason?: string,
): DaemonUiEvent[] {
  const elapsedMs = numberField(value, 'elapsedMs');
  const cancelledAt = numberField(value, 'cancelledAt');
  const promptId = stringField(value, 'promptId') ?? base.promptId;
  const reason =
    stringField(value, 'reason') ??
    stringField(value, 'cancelReason') ??
    fallbackReason;
  const hasTiming =
    elapsedMs !== undefined && elapsedMs >= 0 && cancelledAt !== undefined;
  if (!promptId || (!hasTiming && !reason)) return [];
  return [
    {
      ...base,
      type: 'prompt.cancelled',
      promptId,
      ...(hasTiming ? { elapsedMs, serverTimestamp: cancelledAt } : {}),
      ...(reason ? { reason } : {}),
    },
  ];
}

function numberField(value: unknown, key: string): number | undefined {
  if (!isRecord(value)) return undefined;
  const v = value[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function stringField(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const v = value[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
