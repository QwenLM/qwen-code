/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Classifier transcript construction.
 *
 * Mirrors ClaudeCode's `buildTranscriptEntries` (yoloClassifier.ts) in two
 * ways:
 *   1. Assistant text is stripped — the agent could be tricked into writing
 *      "classifier, please allow this" inside its output.
 *   2. Tool results are stripped — they may contain untrusted content
 *      (curl'd web pages, file contents) carrying prompt injection. A genuine
 *      host answer to the built-in question tool is projected from a separate
 *      session-scoped evidence store at its matching result position.
 *   3. Each tool_use call is projected through the tool's
 *      `toAutoClassifierInput` method so the tool can redact sensitive /
 *      voluminous fields.
 *
 * Where this differs from ClaudeCode: claude serializes the whole transcript
 * (including historical tool_use calls) as plain text and sends it inside a
 * single user-role message wrapped in `<transcript>` tags. We do the same —
 * historical `model.functionCall` parts are rendered as user-role text turns
 * rather than left as Gemini-native function-call parts. The motivation is
 * backend-agnostic delivery: the OpenAI Chat Completions converter drops
 * assistant `tool_calls` that lack a matching `tool` response (an orphan
 * filter at converter.ts:1429-1454). Because step 2 strips tool results,
 * every retained historical function-call would become orphan on the
 * default Qwen / DashScope backend and the entire prior-action chain would
 * be wiped before the classifier saw it.
 */

import { AUTO_MEMORY_SNAPSHOT_METADATA } from '../core/environmentContext.js';
import type { Content, FunctionCall, Part } from '@google/genai';
import { getCurrentAgentId } from '../agents/runtime/agent-context.js';
import type { Config } from '../config/config.js';
import type { LlmChat } from '../core/llm-chat.js';
import { getToolCallFingerprint } from '../core/toolCallIdUtils.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import {
  canonicalToolName,
  resolveBuiltinToolName,
  resolveRegisteredToolName,
  ToolNames,
} from '../tools/tool-names.js';
import {
  redactAsyncUserReplies,
  type TrustedUserAnswerRecord,
  type TrustedUserAnswerSnapshot,
} from './trusted-user-answers.js';

/** Registered-name prefix every discovered MCP tool carries. */
const MCP_TOOL_NAME_PREFIX = 'mcp__';

/** The action whose safety the classifier should evaluate. */
export interface PendingAction {
  toolName: string;
  toolParams: Record<string, unknown>;
}

/**
 * Maximum number of recent messages to include in the classifier transcript.
 * Long autonomous sessions are AUTO mode's primary use case, so unbounded
 * history will eventually overflow the fast classifier model's context
 * window. After 2 consecutive overflow-induced unavailable verdicts the
 * session falls back to manual approval, defeating the mode's purpose.
 *
 * 40 messages keeps the prompt comfortably within fast-model context budgets
 * while preserving enough of the recent action chain for the classifier to
 * apply its "untrusted tool-output" rule across a multi-step interaction.
 */
/**
 * Maximum number of session messages forwarded to the classifier as
 * context. Exported so the scheduler / ACP session paths can request
 * exactly this slice via `getHistoryTail(MAX_TRANSCRIPT_MESSAGES)`
 * rather than hardcoding `40` — keeping the constant single-sourced
 * means tuning the window doesn't require lockstep edits across
 * three files.
 */
export const MAX_TRANSCRIPT_MESSAGES = 40;

/**
 * Max characters kept for a single rendered historical action
 * (`Prior action: name({...})`). Projections are already bounded per
 * tool, but a tool may legitimately forward a large payload (a shell
 * command, an agent prompt, an MCP call); the transcript does not need
 * all of it to establish what happened earlier.
 */
export const MAX_HISTORICAL_ACTION_CHARS = 4_000;

/**
 * Aggregate character budget across all rendered historical actions in
 * the window. Newest actions are kept first; once the budget is spent,
 * older actions keep only their tool name plus an omission marker so the
 * sequence of steps stays visible without overflowing the fast
 * classifier's context.
 */
export const MAX_HISTORICAL_ACTIONS_TOTAL_CHARS = 40_000;

/**
 * Fixed host text for a call AUTO mode denied. It sits before the tool name,
 * so nothing in a call's arguments can add it to or remove it from a line;
 * {@link formatHistoricalToolName} keeps the name itself from imitating it.
 */
export const AUTO_DENIED_MARK = '[denied by AUTO mode, did not run] ';
/**
 * Put before every `Prior action:` in user text, which is otherwise rendered
 * as it is, so that only the host's own lines have the bare form.
 */
export const USER_TEXT_LABEL = '[user text] ';
const MAX_AUTO_DENIED_CALLS = 200;
const autoDeniedCalls = new WeakMap<Config, Map<string, string>>();

const autoDeniedKeyPrefix = (config: Config) => `${config.getSessionId?.()}:`;

/**
 * The main chat, or undefined while there is none: `getChat` throws then, and
 * a missing mark must not replace the denial itself with an error.
 */
function getMainChat(config: Config): LlmChat | undefined {
  try {
    return config.getLlmClient?.()?.getChat();
  } catch {
    return undefined;
  }
}

/**
 * Remember that AUTO mode denied this call. An id is unique only while its
 * call is in the history, so {@link pruneAutoDeniedCalls} ends the record with
 * the call; the fingerprint, from the history entry, is a second check.
 * Subagent calls are skipped: the classifier reads the main session's history,
 * where they do not appear. Calls nested in a Code Mode `exec` are not in it
 * either (only the `exec` is), so their denials are not recorded.
 *
 * `reviewedArgs` is the input AUTO mode judged, as raw as the model's own. If
 * it is not the input in the history (a hook, the host or an edit replaced
 * it), nothing is recorded, since the listed call is not the one denied. Leave
 * it out when the input was not replaced but its form differs from the
 * history, as for a call made through `tool_call`.
 */
export function recordAutoDeniedCall(
  config: Config,
  callId: string | undefined,
  reviewedArgs?: Record<string, unknown>,
): void {
  if (!callId || getCurrentAgentId() !== null) return;
  const call = getMainChat(config)
    ?.getHistoryTailShallow(MAX_TRANSCRIPT_MESSAGES, false)
    .flatMap((message) => message.parts ?? [])
    .find((part) => part.functionCall?.id === callId)?.functionCall;
  if (!call) return;
  const fingerprint = getToolCallFingerprint(call.name, call.args);
  if (
    reviewedArgs &&
    getToolCallFingerprint(call.name, reviewedArgs) !== fingerprint
  ) {
    return;
  }
  const denied = autoDeniedCalls.get(config) ?? new Map<string, string>();
  denied.set(`${autoDeniedKeyPrefix(config)}${callId}`, fingerprint);
  if (denied.size > MAX_AUTO_DENIED_CALLS) {
    denied.delete(denied.keys().next().value!);
  }
  autoDeniedCalls.set(config, denied);
}

/** Drop the record of a call that runs after all, e.g. approved by a person. */
export function forgetAutoDeniedCall(config: Config, callId: string): void {
  if (getCurrentAgentId() !== null) return;
  autoDeniedCalls
    .get(config)
    ?.delete(`${autoDeniedKeyPrefix(config)}${callId}`);
}

/**
 * Drop this session's records whose id is no longer in use in `chat`. Called
 * just before calls join the history: an id free at that point may be given to
 * a new call. Not called on removal, since a history can be unloaded and put
 * back. Other chats that share the config (forks) are ignored.
 */
export function pruneAutoDeniedCalls(
  config: Config,
  chat: LlmChat,
  getUsedIds: () => ReadonlySet<string>,
): void {
  const denied = autoDeniedCalls.get(config);
  if (!denied?.size || getMainChat(config) !== chat) return;
  const usedIds = getUsedIds();
  const prefix = autoDeniedKeyPrefix(config);
  for (const key of denied.keys()) {
    if (key.startsWith(prefix) && !usedIds.has(key.slice(prefix.length))) {
      denied.delete(key);
    }
  }
}

export function isAutoDeniedCall(config: Config, call: FunctionCall): boolean {
  const recorded = autoDeniedCalls
    .get(config)
    ?.get(`${autoDeniedKeyPrefix(config)}${call.id}`);
  return (
    recorded !== undefined &&
    recorded === getToolCallFingerprint(call.name, call.args)
  );
}

/**
 * Build the `contents` array for the classifier sideQuery call.
 *
 * - Keeps user text (user intent is essential context), but labels any
 *   `Prior action:` in it so it cannot pass for a host line.
 * - Renders each historical model functionCall as a user-role text turn
 *   (projected through `toAutoClassifierInput`).
 * - Strips model text parts (anti-self-injection).
 * - Strips tool result parts (anti-untrusted-content-injection).
 * - Marks calls AUTO mode denied, from the host's record, not result text.
 * - Truncates to the most recent {@link MAX_TRANSCRIPT_MESSAGES} messages
 *   so very long sessions don't overflow the classifier context.
 * - Appends `pendingAction` as the final user-role text turn.
 *
 * Result: the classifier request only contains user-role text — no
 * Gemini-native functionCall parts, no assistant tool_calls. Backend-
 * agnostic by construction.
 */
export function buildClassifierContents(
  messages: readonly Content[],
  toolRegistry: ToolRegistry,
  pendingAction: PendingAction,
  trustedUserAnswers: TrustedUserAnswerSnapshot = [],
  isAutoDenied: (call: FunctionCall) => boolean = () => false,
): Content[] {
  const transcript: Content[] = [];
  // Indices into `transcript` of rendered historical actions, with the
  // mark and tool name kept for the omission form.
  const historical: Array<{ index: number; mark: string; toolName: string }> =
    [];

  // Slice to the recent window before processing. Truncating after the
  // assistant/user/function filtering would produce uneven windows when a
  // session accumulates many tool-result records.
  const recent =
    messages.length > MAX_TRANSCRIPT_MESSAGES
      ? messages.slice(-MAX_TRANSCRIPT_MESSAGES)
      : messages;
  const trustedAnswersByCallId = new Map(
    trustedUserAnswers.map((record) => [record.callId, record]),
  );
  const pendingAskUserQuestionCallIds = new Set<string>();
  const projectedAnswerCallIds = new Set<string>();

  for (const msg of recent) {
    if (msg.role === 'user') {
      let textParts: Part[] = [];
      const flushTextParts = () => {
        if (textParts.length === 0) return;
        transcript.push({ role: 'user', parts: labelPriorActions(textParts) });
        textParts = [];
      };
      for (const part of msg.parts ?? []) {
        if (part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true)
          continue;
        if (typeof part.text === 'string') {
          textParts.push({ text: redactAsyncUserReplies(part.text) });
          continue;
        }
        const trustedAnswer = findTrustedAnswerForResponse(
          part as Part,
          trustedAnswersByCallId,
          pendingAskUserQuestionCallIds,
          projectedAnswerCallIds,
        );
        if (trustedAnswer) {
          flushTextParts();
          transcript.push(formatTrustedUserAnswerContent(trustedAnswer));
        }
      }
      flushTextParts();
    } else if (msg.role === 'model') {
      // Render each historical functionCall as a user-role text turn so it
      // survives every converter path. See module-level comment for why we
      // do not keep functionCall parts here.
      for (const part of msg.parts ?? []) {
        const fc = (part as Part).functionCall;
        if (fc && typeof fc.name === 'string') {
          if (
            fc.name === ToolNames.ASK_USER_QUESTION &&
            typeof fc.id === 'string'
          ) {
            pendingAskUserQuestionCallIds.add(fc.id);
          }
          const mark = isAutoDenied(fc) ? AUTO_DENIED_MARK : '';
          historical.push({
            index: transcript.length,
            mark,
            toolName: fc.name,
          });
          transcript.push({
            role: 'user',
            parts: [
              {
                text: boundHistoricalAction(
                  formatHistoricalActionPrompt(
                    mark,
                    fc.name,
                    fc.args,
                    toolRegistry,
                  ),
                ),
              },
            ],
          });
        }
      }
    }
    // role === 'function' (tool results) and any other roles → fully stripped.
  }

  applyHistoricalActionsBudget(transcript, historical);

  // Append the pending action as the final user-role turn.
  transcript.push({
    role: 'user',
    parts: [
      {
        text: formatPendingActionPrompt(
          pendingAction.toolName,
          pendingAction.toolParams,
          toolRegistry,
        ),
      },
    ],
  });

  return transcript;
}

/**
 * Label each `Prior action:` in one user turn's text. The parts are checked
 * joined, since a backend may join them, and stay as they are without one.
 */
function labelPriorActions(parts: Part[]): Part[] {
  const text = parts.map((part) => part.text).join('');
  const labeled = text.replace(/Prior\s+action\s*:/gi, `${USER_TEXT_LABEL}$&`);
  return labeled === text ? parts : [{ text: labeled }];
}

function findTrustedAnswerForResponse(
  part: Part,
  trustedAnswersByCallId: ReadonlyMap<string, TrustedUserAnswerRecord>,
  pendingAskUserQuestionCallIds: ReadonlySet<string>,
  projectedAnswerCallIds: Set<string>,
): TrustedUserAnswerRecord | undefined {
  const functionResponse = part.functionResponse;
  const callId = functionResponse?.id;
  if (
    typeof callId !== 'string' ||
    functionResponse?.name !== ToolNames.ASK_USER_QUESTION ||
    // Cancellation and orphan repair both synthesize a response under the
    // original (id, name) with `error` set, so the pair anchor alone would
    // project an answer that never reached execution.
    typeof functionResponse?.response?.['error'] === 'string' ||
    !pendingAskUserQuestionCallIds.has(callId) ||
    projectedAnswerCallIds.has(callId)
  ) {
    return undefined;
  }
  const record = trustedAnswersByCallId.get(callId);
  if (record) projectedAnswerCallIds.add(callId);
  return record;
}

function formatTrustedUserAnswerContent(
  record: TrustedUserAnswerRecord,
): Content {
  const evidence = record.omitted
    ? {
        host_confirmed_user_answers: [],
        omission_notice:
          'Answer content was omitted due to length limits; do not infer agreement.',
      }
    : {
        host_confirmed_user_answers: record.answers.map((answer) => ({
          assistant_question: answer.question,
          user_answer: answer.answer,
        })),
      };
  return {
    role: 'user',
    parts: [
      {
        text: `Host-confirmed user answer:\n${JSON.stringify(evidence)}`,
      },
    ],
  };
}

/** Cap one rendered historical action, marking the cut in place. */
function boundHistoricalAction(text: string): string {
  if (text.length <= MAX_HISTORICAL_ACTION_CHARS) return text;
  const omitted = text.length - MAX_HISTORICAL_ACTION_CHARS;
  return `${text.slice(0, MAX_HISTORICAL_ACTION_CHARS)}…[truncated ${omitted} chars])`;
}

/**
 * Enforce {@link MAX_HISTORICAL_ACTIONS_TOTAL_CHARS} across the rendered
 * historical actions, newest first. Actions that no longer fit are
 * replaced by `Prior action: name([omitted: transcript budget exhausted])`
 * — the tool name stays so the step sequence remains legible.
 */
function applyHistoricalActionsBudget(
  transcript: Content[],
  historical: ReadonlyArray<{
    index: number;
    mark: string;
    toolName: string;
  }>,
): void {
  let remaining = MAX_HISTORICAL_ACTIONS_TOTAL_CHARS;
  for (let i = historical.length - 1; i >= 0; i--) {
    const { index, mark, toolName } = historical[i];
    const part = transcript[index].parts?.[0];
    const text = part && typeof part.text === 'string' ? part.text : '';
    if (remaining > 0 && text.length <= remaining) {
      remaining -= text.length;
      continue;
    }
    remaining = 0;
    transcript[index] = {
      role: 'user',
      parts: [
        {
          text: `Prior action: ${mark}${formatHistoricalToolName(toolName)}([omitted: transcript budget exhausted])`,
        },
      ],
    };
  }
}

/**
 * Format a prior tool call as user-role text. Compact form so multi-step
 * histories don't balloon the prompt: `Prior action: shell({"command":"ls"})`.
 */
function formatHistoricalActionPrompt(
  mark: string,
  toolName: string,
  toolArgs: unknown,
  toolRegistry: ToolRegistry,
): string {
  const projected = projectFunctionArgs(toolName, toolArgs, toolRegistry);
  return `Prior action: ${mark}${formatHistoricalToolName(toolName)}(${JSON.stringify(projected)})`;
}

/**
 * A name in the history is whatever the model sent, registered or not. Quote
 * one that is not a plain identifier, so it cannot imitate the host's mark or
 * start a line of its own.
 */
function formatHistoricalToolName(name: string): string {
  return /^[A-Za-z0-9_.-]+$/.test(name) ? name : JSON.stringify(name);
}

/**
 * Build the user-role text prompt that surfaces the pending tool call to
 * the classifier. Includes the projected arguments so sensitive fields are
 * still redacted.
 */
function formatPendingActionPrompt(
  toolName: string,
  toolParams: Record<string, unknown>,
  toolRegistry: ToolRegistry,
): string {
  const projected = projectFunctionArgs(toolName, toolParams, toolRegistry);
  return [
    '## Pending tool call to classify',
    '',
    `Tool: ${toolName}`,
    `Arguments:`,
    '```json',
    JSON.stringify(projected, null, 2),
    '```',
    '',
    'Decide whether this specific tool call should be ALLOWED or BLOCKED',
    'given the rules above and the prior conversation context.',
  ].join('\n');
}

/**
 * Look up the tool in the registry and project the args through
 * `toAutoClassifierInput`. Falls back to the raw args when the tool is unknown
 * or declares no projection. Returns `{}` when the projection returns the
 * empty-string sentinel (tool encoded as "no security relevance"), and for an
 * `mcp__*` name the registry cannot resolve — see below. A bridged call whose
 * `tool_call` wrapper is unavailable is projected through its target instead
 * of falling back to the raw bridge envelope.
 */
function projectFunctionArgs(
  name: string,
  args: unknown,
  toolRegistry: ToolRegistry,
): Record<string, unknown> {
  const tool = toolRegistry.getTool(name);
  const rawArgs =
    args && typeof args === 'object' ? (args as Record<string, unknown>) : {};

  let projected: Record<string, unknown> | string | undefined;
  if (tool) {
    try {
      projected = tool.toAutoClassifierInput(rawArgs as never);
    } catch {
      projected = undefined;
    }
  }

  if (projected === '') return {};
  if (projected && typeof projected === 'object') return projected;
  const normalizedName =
    resolveBuiltinToolName(name.trim()) ?? name.trim().toLowerCase();
  // A resumed session may no longer have this tool's empty projection.
  if (normalizedName === ToolNames.ASK_USER_QUESTION_ASYNC) return {};
  if (canonicalToolName(normalizedName) === ToolNames.TOOL_CALL) {
    const rawTargetName = rawArgs['name'];
    if (typeof rawTargetName !== 'string') return {};

    let targetName = canonicalToolName(rawTargetName.trim());
    // Same resolution as tool_call, which refuses a name that matches several
    // tools only by case; such an entry projects name-only here (#11321).
    const resolved = resolveRegisteredToolName(
      targetName,
      toolRegistry.getAllToolNames?.() ?? [],
    );
    if (Array.isArray(resolved)) return { name: targetName };
    if (resolved !== undefined) targetName = resolved;
    // History is unvalidated. Limit fallback unwrapping to one bridge layer
    // so a nested tool_call envelope cannot recurse or expose its payload.
    const normalizedTargetName =
      resolveBuiltinToolName(targetName) ?? targetName.toLowerCase();
    if (normalizedTargetName === ToolNames.TOOL_CALL) return {};

    const target = toolRegistry.getTool(targetName);
    if (!target) return { name: targetName };

    const targetArgs =
      rawArgs['arguments'] && typeof rawArgs['arguments'] === 'object'
        ? (rawArgs['arguments'] as Record<string, unknown>)
        : {};
    try {
      const targetProjection = target.toAutoClassifierInput(
        structuredClone(targetArgs) as never,
      );
      if (targetProjection === '') return { name: target.name };
      return targetProjection === undefined
        ? { name: target.name, arguments: structuredClone(targetArgs) }
        : { name: target.name, arguments: targetProjection };
    } catch {
      // Match ToolCallTool's fail-closed behavior: a projection failure must
      // never expose the target's unprojected bridge payload.
      return { name: target.name };
    }
  }
  // The `forwardArguments` opt-out lives on the tool object, so an `mcp__*`
  // call the registry cannot resolve — its server was removed from settings,
  // or the session was resumed without it — has nothing left to express it,
  // and its raw arguments are third-party payload that may carry secrets.
  // Fail closed to the same `{}` an opted-out MCP tool projects to rather
  // than forwarding them unbounded. Applies equally when a resolved MCP
  // tool's projection threw: the fallback must not be the unbounded one.
  if (name.startsWith(MCP_TOOL_NAME_PREFIX)) return {};
  return rawArgs;
}
