/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  BridgeBackgroundNotification,
  BridgeSessionExternalRecordRequest,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { stripTerminalControlSequences } from '@qwen-code/qwen-code-core/utils/terminalSafe.js';
import { remoteSessionMarkdownLink } from '@qwen-code/qwen-code-core/tools/remote-session-link.js';
import {
  escapeXml,
  escapeXmlWithinBudget,
} from '@qwen-code/qwen-code-core/utils/xml.js';

/** Cap on returned first-turn text, shared by local and Managed sessions. */
export const MAX_RESULT_CHARS = 32_000;

/** Agent-side validation applies to the fully serialized model text. */
const MAX_SENT_COMPLETION_MODEL_TEXT_CHARS = 32_768;
const SENT_COMPLETION_RESULT_SUFFIX = '</result></task-notification>';
const SENT_COMPLETION_RESULT_TRUNCATION_MARKER = '\n[…result truncated]';
/** Cap on the session display name (a label, not the full prompt). */
const MAX_NAME_LENGTH = 60;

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

export function subSessionName(label: string): string {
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

export function sentCompletionStatus(
  stopReason: string,
): 'completed' | 'failed' | 'cancelled' {
  if (stopReason === 'end_turn') return 'completed';
  if (stopReason === 'cancelled' || stopReason === 'shutdown') {
    return 'cancelled';
  }
  return 'failed';
}

export function confirmedFirstTurnStatus(
  stopReason: string,
): 'completed' | 'failed' | 'cancelled' | undefined {
  if (stopReason === 'timeout' || stopReason === 'incomplete') {
    return undefined;
  }
  return sentCompletionStatus(stopReason);
}

function truncateCodePoints(value: string, max: number): string {
  const codePoints = Array.from(value);
  if (codePoints.length <= max) return value;
  return `${codePoints.slice(0, Math.max(0, max - 1)).join('')}…`;
}

export function truncateUtf16(value: string, max: number): string {
  if (value.length <= max) return value;
  let cut = max - 1;
  const boundary = value.charCodeAt(cut - 1);
  if (boundary >= 0xd800 && boundary <= 0xdbff) cut -= 1;
  return `${value.slice(0, cut)}…`;
}

/** How much of a person's `/send` message the reply's notification repeats. */
const MAX_PERSON_MESSAGE_CHARS = 2_000;

function summaryTitleXml(label: string, compact: boolean): string {
  // Literal double quotes around a short id save 10 chars vs `&quot;` so a
  // masked short title's summary never exceeds live's summary length.
  return compact && escapeXml(label) === label
    ? `"${label}"`
    : `&quot;${escapeXml(label)}&quot;`;
}

function formatSentCompletionModelText(
  prefix: string,
  result: string,
  resultBudget?: number,
): string {
  const budget = Math.max(
    0,
    resultBudget ??
      MAX_SENT_COMPLETION_MODEL_TEXT_CHARS -
        prefix.length -
        SENT_COMPLETION_RESULT_SUFFIX.length,
  );
  const preview = escapeXmlWithinBudget(result, budget);
  const marker = SENT_COMPLETION_RESULT_TRUNCATION_MARKER;
  const text =
    preview.truncated && marker.length <= budget
      ? escapeXmlWithinBudget(result, budget - marker.length).text + marker
      : preview.text;
  return `${prefix}${text}${SENT_COMPLETION_RESULT_SUFFIX}`;
}

export function sentCompletionResultBudget(modelText: string): number {
  return Math.max(
    0,
    MAX_SENT_COMPLETION_MODEL_TEXT_CHARS -
      (modelText.lastIndexOf('<result>') + '<result>'.length) -
      SENT_COMPLETION_RESULT_SUFFIX.length,
  );
}

function personReplySummary(statusText: string, message: string): string {
  return (
    `<summary>The user sent the message below to another session with /send. That session's turn ${escapeXml(statusText)}, and its reply is the result. Tell the user what it replied, in your own words, and anything they need to act on.</summary>` +
    `<message>${escapeXml(truncateCodePoints(message, MAX_PERSON_MESSAGE_CHARS))}</message>`
  );
}

function escapeMarkdownLinkText(text: string): string {
  return text.replace(/[\\[\]`<>$*~_&]/g, '\\$&');
}

function formatSubSessionTitleWithId(
  sessionId: string,
  idDisplay: string,
  title?: string,
): string {
  const shortId = sessionId.slice(0, 8);
  const cleanTitle = title ? subSessionName(title) : '';
  if (!cleanTitle || cleanTitle === shortId || cleanTitle === sessionId) {
    return idDisplay;
  }
  return `${escapeMarkdownLinkText(cleanTitle)} (${idDisplay})`;
}

export type ManagedCompletionMeta = {
  managedWorkspaceId: string;
  managedWorkspaceDisplayName: string;
  managedTurnId: string;
};

export function buildSentCompletionNotification(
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
  displayTitle?: string,
  options?: {
    resultBudget?: number;
    compactSummary?: boolean;
    managed?: ManagedCompletionMeta;
  },
): BridgeBackgroundNotification {
  const status = sentCompletionStatus(stopReason);
  const boundedStopReason = truncateCodePoints(stopReason, 128);
  const statusText =
    status === 'completed'
      ? 'completed'
      : status === 'cancelled'
        ? 'was cancelled'
        : `failed (${boundedStopReason})`;
  const cleanStopReason =
    boundedStopReason
      .replace(/[^\w.-]+/g, ' ')
      .replace(/_+/g, ' ')
      .replace(/\b(www)\./gi, '$1 ')
      .replace(/\s+/g, ' ')
      .trim() || 'error';
  const displayStatusText =
    status === 'completed'
      ? 'completed'
      : status === 'cancelled'
        ? 'was cancelled'
        : `failed (${cleanStopReason})`;
  const sessionUrl =
    `qwen-session://${sessionId}` +
    (workspaceCwd
      ? `?${new URLSearchParams({ workspace: workspaceCwd })}`
      : '');
  const sessionLink = `[${formatSubSessionTitleWithId(sessionId, sessionId.slice(0, 8), personMessage === undefined ? (displayTitle ?? label) : displayTitle)}](${sessionUrl})`;
  const safeResult =
    result.trim() || `No text output (stopReason: ${stopReason}).`;
  const modelTaskId = truncateCodePoints(taskId, 256);
  const modelLabel = truncateUtf16(label, 256);
  const m = options?.managed;
  const mWs = m
    ? subSessionName(m.managedWorkspaceDisplayName) || m.managedWorkspaceId
    : '';
  const modelTextPrefix = [
    '<task-notification>',
    `<task-id>${escapeXml(modelTaskId)}</task-id>`,
    `<status>${status}</status>`,
    personMessage === undefined
      ? `<summary>${m ? 'Managed sub-session' : 'Sub-session'} ${summaryTitleXml(modelLabel, options?.compactSummary === true)}${m ? ` in workspace &quot;${escapeXml(mWs)}&quot; (${escapeXml(m.managedWorkspaceId)})` : ''} ${escapeXml(statusText)}.</summary>`
      : personReplySummary(statusText, personMessage),
    // A person's reply is for the person, who has the session in the page.
    ...(m
      ? [
          `<managed-workspace-id>${escapeXml(m.managedWorkspaceId)}</managed-workspace-id>`,
          `<managed-session-id>${escapeXml(sessionId)}</managed-session-id>`,
          `<managed-turn-id>${escapeXml(m.managedTurnId)}</managed-turn-id>`,
        ]
      : personMessage === undefined
        ? [`<session-link>${escapeXml(sessionUrl)}</session-link>`]
        : []),
    '<result>',
  ].join('');
  const from =
    fromSession ??
    (m && workspaceCwd ? { sessionId, workspaceCwd } : undefined);
  return {
    displayText: m
      ? `Managed sub-session "${subSessionName(label) || sessionId.slice(0, 8)}" (${sessionId.slice(0, 8)}) in Managed workspace "${mWs}" (${m.managedWorkspaceId}) ${displayStatusText}.`
      : personMessage === undefined
        ? `Sub-session ${sessionLink} ${displayStatusText}.`
        : `Session ${sessionLink} replied (${displayStatusText}).`,
    modelText: formatSentCompletionModelText(
      modelTextPrefix,
      safeResult,
      options?.resultBudget,
    ),
    taskId,
    status,
    kind: 'agent' as const,
    ...(from !== undefined ? { fromSession: from } : {}),
    ...(sentMessageContext !== undefined ? { sentMessageContext } : {}),
    // `subSessionName` strips bidi and control marks and trims, so a name that
    // was only those characters leaves an empty label -- which the receiving
    // gate rejects as invalid params. The acceptance wait treats that as
    // retryable and gives up 30 minutes later, so the parent's completion turn
    // never runs. An absent label is valid; an empty one is not.
    ...(modelLabel.trim() ? { label: modelLabel } : {}),
  };
}

/** Build the live and (optional) title-masked outbox copies sharing `<result>`. */
export function buildSentCompletionPair(input: {
  sessionId: string;
  label: string;
  result: string;
  stopReason: string;
  workspaceCwd?: string;
  taskId?: string;
  personMessage?: string;
  fromSession?: BridgeBackgroundNotification['fromSession'];
  sentMessageContext?: string;
  displayTitle?: string;
  managed?: ManagedCompletionMeta;
  redactTitle: boolean;
}): {
  live: BridgeBackgroundNotification;
  persisted: BridgeBackgroundNotification;
} {
  const m = input.managed ? { managed: input.managed } : {};
  const live = buildSentCompletionNotification(
    input.sessionId,
    input.label,
    input.result,
    input.stopReason,
    input.workspaceCwd,
    input.taskId,
    input.personMessage,
    input.fromSession,
    input.sentMessageContext,
    input.displayTitle,
    input.managed ? m : undefined,
  );
  if (!input.redactTitle) {
    return { live, persisted: live };
  }
  // Live keeps its natural budget. Literal quotes around the short id shrink
  // the masked summary so reusing live's <result> budget fits under the cap.
  const persisted = buildSentCompletionNotification(
    input.sessionId,
    input.sessionId.slice(0, 8),
    input.result,
    input.stopReason,
    input.workspaceCwd,
    input.taskId,
    input.personMessage,
    input.fromSession,
    input.sentMessageContext,
    undefined,
    {
      compactSummary: true,
      resultBudget: sentCompletionResultBudget(live.modelText),
      ...m,
    },
  );
  if (persisted.modelText.length <= MAX_SENT_COMPLETION_MODEL_TEXT_CHARS) {
    return { live, persisted };
  }
  // Fallback when an unusual short id needs escaping (longer summary):
  // share the smaller budget so both copies stay under the cap with same result.
  const fallbackBudget = sentCompletionResultBudget(persisted.modelText);
  return {
    live: buildSentCompletionNotification(
      input.sessionId,
      input.label,
      input.result,
      input.stopReason,
      input.workspaceCwd,
      input.taskId,
      input.personMessage,
      input.fromSession,
      input.sentMessageContext,
      input.displayTitle,
      { resultBudget: fallbackBudget, ...m },
    ),
    persisted: buildSentCompletionNotification(
      input.sessionId,
      input.sessionId.slice(0, 8),
      input.result,
      input.stopReason,
      input.workspaceCwd,
      input.taskId,
      input.personMessage,
      input.fromSession,
      input.sentMessageContext,
      undefined,
      { compactSummary: true, resultBudget: fallbackBudget, ...m },
    ),
  };
}

export function readLinkedCompletionResult(
  modelText: unknown,
): string | undefined {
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
export function linkedCompletionNotification(
  link: string,
  binding: { workspaceId: string; workspaceGeneration?: string },
  sessionId: string,
  label: string,
  remote: Record<string, unknown> | undefined,
  result: string,
  taskId = sessionId,
  personMessage?: string,
  options?: { resultBudget?: number; compactSummary?: boolean },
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
  const remoteTitle =
    personMessage === undefined && typeof remote?.['label'] === 'string'
      ? subSessionName(remote['label'])
      : '';
  // For a person's message, neither the local prompt-derived label nor the
  // remote's `ws · label` label is a reliable target title; use the short id.
  const effectiveLabel =
    personMessage === undefined ? remoteTitle || label : sessionId.slice(0, 8);
  const linkTitle = personMessage === undefined ? effectiveLabel : undefined;
  const modelTitleXml = summaryTitleXml(
    truncateUtf16(effectiveLabel, 256),
    options?.compactSummary === true,
  );
  const modelTextPrefix = [
    '<task-notification>',
    `<task-id>${escapeXml(taskId)}</task-id>`,
    `<status>${status}</status>`,
    personMessage === undefined
      ? `<summary>Sub-session ${modelTitleXml} ${statusText}.</summary>`
      : personReplySummary(statusText, personMessage),
    `<daemon>${escapeXml(link)}</daemon>`,
    '<result>',
  ].join('');
  let sessionRef: string;
  if (binding.workspaceGeneration) {
    const defaultLink = remoteSessionMarkdownLink({
      daemon: link,
      sessionId,
      workspaceId: binding.workspaceId,
      workspaceGeneration: binding.workspaceGeneration,
    });
    const shortId = sessionId.slice(0, 8);
    const linkLabel = formatSubSessionTitleWithId(
      sessionId,
      shortId,
      linkTitle,
    );
    const shortIdPrefix = `[${shortId}](`;
    sessionRef =
      linkLabel !== shortId && defaultLink.startsWith(shortIdPrefix)
        ? `[${linkLabel}](${defaultLink.slice(shortIdPrefix.length)}`
        : defaultLink;
  } else {
    sessionRef = formatSubSessionTitleWithId(sessionId, sessionId, linkTitle);
  }
  return {
    displayText: `Sub-session ${sessionRef} on daemon "${link}": ${statusText}.`,
    modelText: formatSentCompletionModelText(
      modelTextPrefix,
      result,
      options?.resultBudget,
    ),
    taskId,
    status,
    kind: 'agent',
    ...(effectiveLabel.trim() ? { label: effectiveLabel } : {}),
  };
}

/** Room for a `/send` message in a record (the child's cap is 65,536). */
const MAX_SENT_MESSAGE_TEXT_CHARS = 60_000;

export interface SentMessageTarget {
  id: string;
  sessionId: string;
  workspaceCwd: string;
  label: string;
  daemonLink?: string;
}

/** What a person sent with `/send`, as a record in the caller's conversation. */
export function sentMessageRecord(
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
