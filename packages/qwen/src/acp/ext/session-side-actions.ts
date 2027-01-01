/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { RequestError } from '@agentclientprotocol/sdk';
import type { SessionForkAgentResult } from '@qwen-code/acp-protocol/child/families/agents.js';
import type {
  BridgeSessionRecapResult,
  BtwGenerationEvent,
  GenerationOutcome,
} from '@qwen-code/acp-protocol/child/families/generation.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { Message, SideQuestionHistoryEntry } from '@qwen-code/core';
import {
  asWireRecord,
  type ProtocolHandler,
  type ProtocolHandlerEntry,
} from '../child-protocol.js';
import { normalizeSessionId } from '../session-id.js';

export type SessionSideActionsMethod =
  | typeof SERVE_CONTROL_EXT_METHODS.sessionBtw
  | typeof SERVE_CONTROL_EXT_METHODS.sessionGenerationStart
  | typeof SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel
  | typeof SERVE_CONTROL_EXT_METHODS.sessionRecap
  | typeof SERVE_CONTROL_EXT_METHODS.sessionForkAgent;

export const BTW_MAX_INPUT_LENGTH = 4096;
export const BTW_CHILD_TIMEOUT_MS = 55_000;
export const BTW_STREAM_TIMEOUT_MS = 305_000;
const MAX_BTW_HISTORY_ENTRIES = 20;

const RECENT_MESSAGE_WINDOW = 30;
const RECAP_BUDGET_BYTES = 8192;
const DEFAULT_RECAP_DEADLINE_MS = 55_000;
const MAX_SHARED_RECAP_WORK_MS = 110_000;
const MAX_PENDING_RECAPS_PER_SESSION = 4;
const FORK_DESCRIPTION_MAX_LENGTH = 60;

export const RECAP_SYSTEM_PROMPT = `You generate session recaps for a programming assistant CLI.

The user stepped away and is coming back. Recap in under 40 words, 1-2 plain sentences, no markdown. Lead with the overall goal and current task, then the one next action. Skip root-cause narrative, fix internals, secondary to-dos, and em-dash tangents.

Output format — strict:
- Wrap your recap in <recap>...</recap> tags.
- Put NOTHING outside the tags. No preamble, no reasoning, no closing remarks.

Example:
<recap>Debugging the auth retry race condition. Next: add deterministic timing to the integration test.</recap>`;

const RECAP_SYSTEM_INSTRUCTION = `${RECAP_SYSTEM_PROMPT}

The recap is shown to the user. Apply the output language preference to the text inside the tags. For this preference, the user's input means the human messages in the conversation. The example shows the format and the final request only triggers recap generation.`;

const RECAP_USER_PROMPT =
  'Generate the recap now. Wrap it in <recap>...</recap>. Nothing outside the tags.';

const RECAP_OPEN_TAG = '<recap>';
const RECAP_TAG_RE = /<recap>([\s\S]*?)<\/recap>/i;
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;

export type BtwGenerationStreamEvent = BtwGenerationEvent;

export interface BtwSideQuestionResult {
  readonly response: string | null;
  readonly synthetic?: boolean;
}

export interface BtwStreamExecutionResult {
  readonly textContent: string;
  readonly synthetic: boolean;
  readonly model?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface RecapDialogMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

export type RecapOutcome = NonNullable<BridgeSessionRecapResult['outcome']>;

export interface RecapResult {
  readonly recap: string | null;
  readonly outcome: RecapOutcome;
  readonly contentVersion?: string;
}

export interface ForkPreconditionSnapshot {
  readonly model: string | undefined;
  readonly agentSessionsEnabled: boolean;
  readonly hasRenderedSystemPrompt: boolean;
  readonly messages: readonly Message[];
  readonly isInForkChild: boolean;
}

export interface SessionSideActionsHost {
  isLive(sessionId: string): boolean;
  getModel(sessionId: string): string | undefined;
  getOutputLanguage?(sessionId: string): string | undefined;
  sideQuestion(
    sessionId: string,
    request: {
      question: string;
      history?: readonly SideQuestionHistoryEntry[];
    },
  ): Promise<BtwSideQuestionResult>;
  runBtwStream?(
    sessionId: string,
    request: {
      question: string;
      history: readonly SideQuestionHistoryEntry[];
      signal: AbortSignal;
      onDelta: (text: string) => void;
      onReset: () => void;
      onThinking: () => void;
    },
  ): Promise<BtwStreamExecutionResult>;
  emitGenerationEvent?(
    sessionId: string,
    requestId: string,
    event: BtwGenerationStreamEvent,
  ): Promise<void>;
  getConversationMessages(sessionId: string): readonly Message[];
  runRecapInference(
    sessionId: string,
    request: {
      systemInstruction: string;
      messages: readonly RecapDialogMessage[];
      userPrompt: string;
      signal: AbortSignal;
    },
  ): Promise<{ text: string }>;
  getForkPreconditions(sessionId: string): ForkPreconditionSnapshot;
  spawnFork(
    sessionId: string,
    directive: string,
  ): Promise<{ name: string; agentId: string }>;
}

export interface SessionSideActionsController {
  handlers(): readonly [
    ProtocolHandlerEntry<typeof SERVE_CONTROL_EXT_METHODS.sessionBtw>,
    ProtocolHandlerEntry<
      typeof SERVE_CONTROL_EXT_METHODS.sessionGenerationStart
    >,
    ProtocolHandlerEntry<
      typeof SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel
    >,
    ProtocolHandlerEntry<typeof SERVE_CONTROL_EXT_METHODS.sessionRecap>,
    ProtocolHandlerEntry<typeof SERVE_CONTROL_EXT_METHODS.sessionForkAgent>,
  ];
  clearBtwHistory(sessionId: string): void;
  cleanupSession(sessionId: string): void;
  dispose(): void;
}

interface PendingRecap {
  promise: Promise<RecapResult>;
  activeWaiters: number;
  abort: () => void;
}

interface SessionRecapState {
  readonly lifetime: AbortController;
  readonly pending: Map<string, PendingRecap>;
  completed?: { key: string; result: RecapResult };
  latestKey?: string;
}

interface ActiveGenerationRecord {
  readonly sessionId: string;
  readonly controller: AbortController;
  clientCancelled: boolean;
}

export function createSessionSideActionsController(
  host: SessionSideActionsHost,
): SessionSideActionsController {
  const btwHistories = new Map<string, SideQuestionHistoryEntry[]>();
  const recapStates = new Map<string, SessionRecapState>();
  const activeGenerations = new Map<string, ActiveGenerationRecord>();

  const appendBtwHistory = (
    sessionId: string,
    question: string,
    response: string,
  ): void => {
    let list = btwHistories.get(sessionId);
    if (!list) {
      list = [];
      btwHistories.set(sessionId, list);
    }
    list.push({ question, response });
    if (list.length > MAX_BTW_HISTORY_ENTRIES) {
      list.splice(0, list.length - MAX_BTW_HISTORY_ENTRIES);
    }
  };

  const recapStateFor = (sessionId: string): SessionRecapState => {
    let state = recapStates.get(sessionId);
    if (!state) {
      state = {
        lifetime: new AbortController(),
        pending: new Map(),
      };
      recapStates.set(sessionId, state);
    }
    return state;
  };

  const disposeRecapState = (sessionId: string): void => {
    const state = recapStates.get(sessionId);
    if (!state) return;
    recapStates.delete(sessionId);
    state.lifetime.abort();
    state.completed = undefined;
    for (const entry of state.pending.values()) {
      entry.abort();
    }
    state.pending.clear();
  };

  const cancelGenerationsForSession = (sessionId: string): void => {
    for (const [requestId, record] of activeGenerations) {
      if (record.sessionId !== sessionId) continue;
      record.clientCancelled = true;
      record.controller.abort();
      activeGenerations.delete(requestId);
    }
  };

  const handleSessionBtw: ProtocolHandler<
    typeof SERVE_CONTROL_EXT_METHODS.sessionBtw
  > = async (params) => {
    const raw = asWireRecord(params);
    const sessionId = requireLiveSessionId(raw, host);
    const rawQuestion = raw['question'];
    if (
      typeof rawQuestion !== 'string' ||
      rawQuestion.trim().length === 0 ||
      rawQuestion.length > BTW_MAX_INPUT_LENGTH
    ) {
      throw RequestError.invalidParams(
        undefined,
        `Invalid or missing question (max ${BTW_MAX_INPUT_LENGTH} chars)`,
      );
    }
    const question = rawQuestion.trim();
    const history = [...(btwHistories.get(sessionId) ?? [])];

    const result = await withTimeout(
      host.sideQuestion(sessionId, {
        question,
        ...(history.length > 0 ? { history } : {}),
      }),
      BTW_CHILD_TIMEOUT_MS,
      `Side question timed out after ${Math.round(BTW_CHILD_TIMEOUT_MS / 1000)}s`,
    );

    const trimmedAnswer =
      typeof result.response === 'string' && result.response.trim().length > 0
        ? result.response.trim()
        : null;
    if (trimmedAnswer && result.synthetic !== true) {
      appendBtwHistory(sessionId, question, trimmedAnswer);
    }
    return {
      sessionId,
      answer: trimmedAnswer,
    };
  };

  const handleSessionGenerationStart: ProtocolHandler<
    typeof SERVE_CONTROL_EXT_METHODS.sessionGenerationStart
  > = async (
    params,
  ): Promise<{ sessionId: string; requestId: string } & GenerationOutcome> => {
    const raw = asWireRecord(params);
    const purpose = raw['purpose'];
    if (purpose !== 'btw') {
      throw RequestError.methodNotFound(
        SERVE_CONTROL_EXT_METHODS.sessionGenerationStart,
      );
    }
    const sessionId = requireLiveSessionId(raw, host);
    const requestId = raw['requestId'];
    const rawPrompt = raw['prompt'];
    if (
      typeof requestId !== 'string' ||
      requestId.length === 0 ||
      typeof rawPrompt !== 'string' ||
      rawPrompt.trim().length === 0 ||
      rawPrompt.length > BTW_MAX_INPUT_LENGTH
    ) {
      throw RequestError.invalidParams(undefined, 'Invalid generation request');
    }
    if (activeGenerations.has(requestId)) {
      throw RequestError.invalidParams(
        undefined,
        'Duplicate generation requestId',
      );
    }

    const question = rawPrompt.trim();
    const history = [...(btwHistories.get(sessionId) ?? [])];
    const controller = new AbortController();
    const activeRecord: ActiveGenerationRecord = {
      sessionId,
      controller,
      clientCancelled: false,
    };
    activeGenerations.set(requestId, activeRecord);

    let timedOut = false;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, BTW_STREAM_TIMEOUT_MS);
    timeoutTimer.unref?.();

    const model = host.getModel(sessionId) ?? '';
    let seq = 0;
    let emitted = '';
    let emitChain = Promise.resolve();
    const enqueueEmit = (event: BtwGenerationStreamEvent): void => {
      if (!host.emitGenerationEvent || controller.signal.aborted) return;
      emitChain = emitChain
        .then(() => {
          if (controller.signal.aborted) return;
          return host.emitGenerationEvent!(sessionId, requestId, event);
        })
        .catch(() => {});
    };

    try {
      enqueueEmit({ type: 'started', model, modelSource: 'main' });
      await emitChain;
      if (controller.signal.aborted) {
        if (timedOut) {
          throw RequestError.internalError(
            undefined,
            'Side question stream timed out',
          );
        }
        return { sessionId, requestId, cancelled: true };
      }

      let execution: BtwStreamExecutionResult;
      if (host.runBtwStream) {
        execution = await host.runBtwStream(sessionId, {
          question,
          history,
          signal: controller.signal,
          onDelta: (text) => {
            if (!text || controller.signal.aborted) return;
            emitted += text;
            enqueueEmit({ type: 'delta', seq: seq++, text });
          },
          onReset: () => {
            if (controller.signal.aborted) return;
            emitted = '';
            enqueueEmit({ type: 'reset' });
          },
          onThinking: () => {
            if (controller.signal.aborted) return;
            enqueueEmit({ type: 'thinking' });
          },
        });
      } else {
        const res = await raceSignal(controller.signal, () =>
          host.sideQuestion(sessionId, {
            question,
            ...(history.length > 0 ? { history } : {}),
          }),
        );
        execution = {
          textContent: res.response ?? '',
          synthetic: res.synthetic === true,
          model,
        };
      }

      await emitChain;
      if (controller.signal.aborted) {
        if (timedOut) {
          throw RequestError.internalError(
            undefined,
            'Side question stream timed out',
          );
        }
        return { sessionId, requestId, cancelled: true };
      }

      const finalText = execution.textContent.trim();
      if (
        execution.synthetic &&
        finalText.length > 0 &&
        emitted.trim().length > 0 &&
        emitted.trim() !== finalText
      ) {
        enqueueEmit({ type: 'reset' });
        enqueueEmit({ type: 'delta', seq: seq++, text: finalText });
        await emitChain;
      } else if (emitted.trim().length === 0) {
        const fallback = finalText || 'No response received.';
        enqueueEmit({ type: 'delta', seq: seq++, text: fallback });
        await emitChain;
      }
      if (finalText.length > 0 && !execution.synthetic) {
        appendBtwHistory(sessionId, question, finalText);
      }

      return {
        sessionId,
        requestId,
        model: execution.model ?? model,
        modelSource: 'main',
        ...(typeof execution.inputTokens === 'number'
          ? { inputTokens: execution.inputTokens }
          : {}),
        ...(typeof execution.outputTokens === 'number'
          ? { outputTokens: execution.outputTokens }
          : {}),
      };
    } catch (error) {
      if (activeRecord.clientCancelled) {
        return { sessionId, requestId, cancelled: true };
      }
      if (timedOut) {
        throw RequestError.internalError(
          undefined,
          'Side question stream timed out',
        );
      }
      if (controller.signal.aborted || isAbortError(error)) {
        return { sessionId, requestId, cancelled: true };
      }
      throw error;
    } finally {
      clearTimeout(timeoutTimer);
      if (activeGenerations.get(requestId) === activeRecord) {
        activeGenerations.delete(requestId);
      }
    }
  };

  const handleSessionGenerationCancel: ProtocolHandler<
    typeof SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel
  > = async (params) => {
    const raw = asWireRecord(params);
    const rawSessionId = raw['sessionId'];
    const requestId = raw['requestId'];
    if (
      typeof rawSessionId !== 'string' ||
      rawSessionId.trim().length === 0 ||
      typeof requestId !== 'string' ||
      requestId.length === 0
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid generation cancellation request',
      );
    }
    const sessionId = normalizeSessionId(rawSessionId);
    const active = activeGenerations.get(requestId);
    const cancelled = active?.sessionId === sessionId;
    if (cancelled && active) {
      active.clientCancelled = true;
      active.controller.abort();
      activeGenerations.delete(requestId);
    }
    return { sessionId, requestId, cancelled };
  };

  const handleSessionRecap: ProtocolHandler<
    typeof SERVE_CONTROL_EXT_METHODS.sessionRecap
  > = async (params): Promise<BridgeSessionRecapResult> => {
    const raw = asWireRecord(params);
    const sessionId = requireLiveSessionId(raw, host);
    const automatic = raw['trigger'] === 'automatic';
    const result = await generateRecapForSession(sessionId, automatic);
    return { sessionId, ...result };
  };

  const generateRecapForSession = async (
    sessionId: string,
    automatic: boolean,
  ): Promise<RecapResult> => {
    const state = recapStateFor(sessionId);
    const callerTimeout = new AbortController();
    const callerTimer = setTimeout(() => {
      callerTimeout.abort(
        new DOMException('Recap request timed out', 'TimeoutError'),
      );
    }, DEFAULT_RECAP_DEADLINE_MS);
    callerTimer.unref?.();

    const abortSignal = AbortSignal.any([
      state.lifetime.signal,
      callerTimeout.signal,
    ]);
    let contentVersion: string | undefined;

    try {
      abortSignal.throwIfAborted();
      const model = host.getModel(sessionId);
      if (!model) {
        return { recap: null, outcome: 'model_unavailable' };
      }

      const rawMessages = host.getConversationMessages(sessionId);
      const dialog = takeRecentDialog(
        filterRuntimeMessagesToDialog(rawMessages),
        RECENT_MESSAGE_WINDOW,
      );
      if (dialog.length < 2) {
        return { recap: null, outcome: 'insufficient_context' };
      }

      const language = host.getOutputLanguage?.(sessionId)?.trim();
      const systemInstruction =
        language && language.toLowerCase() !== 'auto'
          ? `${RECAP_SYSTEM_INSTRUCTION}\n\nRespond in ${language}.`
          : RECAP_SYSTEM_INSTRUCTION;

      const recent = budgetDialog(dialog, systemInstruction);
      if (recent.length === 0) {
        return { recap: null, outcome: 'insufficient_context' };
      }
      contentVersion = sha256Hex(recent);
      const key = sha256Hex([
        contentVersion,
        model,
        systemInstruction,
        RECAP_USER_PROMPT,
      ]);

      abortSignal.throwIfAborted();
      let entry = state.pending.get(key);
      if (!entry) {
        if (automatic && state.completed?.key === key) {
          return state.completed.result;
        }
        if (state.pending.size >= MAX_PENDING_RECAPS_PER_SESSION) {
          return {
            recap: null,
            outcome: 'generation_failed',
            contentVersion,
          };
        }

        state.latestKey = key;
        const workController = new AbortController();
        const workSignal = workController.signal;
        const created: PendingRecap = {
          promise: undefined as unknown as Promise<RecapResult>,
          activeWaiters: 0,
          abort: () => {
            clearTimeout(workTimer);
            if (state.pending.get(key) === created) {
              state.pending.delete(key);
            }
            if (!workSignal.aborted) {
              workController.abort();
            }
          },
        };
        const workTimer = setTimeout(() => {
          created.abort();
        }, MAX_SHARED_RECAP_WORK_MS);
        workTimer.unref?.();

        created.promise = raceSignal(workSignal, () =>
          host.runRecapInference(sessionId, {
            systemInstruction,
            messages: recent,
            userPrompt: RECAP_USER_PROMPT,
            signal: workSignal,
          }),
        )
          .then(({ text }): RecapResult => {
            workSignal.throwIfAborted();
            if (!text) {
              return {
                recap: null,
                outcome: 'generation_failed',
                contentVersion,
              };
            }
            const recap = extractRecap(text);
            if (!recap) {
              return {
                recap: null,
                outcome: 'generation_failed',
                contentVersion,
              };
            }
            const result: RecapResult = {
              recap,
              outcome: 'success',
              contentVersion,
            };
            if (!state.lifetime.signal.aborted && state.latestKey === key) {
              state.completed = { key, result };
            }
            return result;
          })
          .catch((error: unknown): RecapResult => {
            if (
              workSignal.aborted ||
              state.lifetime.signal.aborted ||
              isAbortError(error)
            ) {
              return { recap: null, outcome: 'cancelled', contentVersion };
            }
            return {
              recap: null,
              outcome: 'generation_failed',
              contentVersion,
            };
          })
          .finally(() => {
            clearTimeout(workTimer);
            if (state.pending.get(key) === created) {
              state.pending.delete(key);
            }
          });

        state.pending.set(key, created);
        entry = created;
      }

      return await awaitSharedRecap(entry, abortSignal);
    } catch (error) {
      if (abortSignal.aborted || isAbortError(error)) {
        return { recap: null, outcome: 'cancelled', contentVersion };
      }
      return { recap: null, outcome: 'generation_failed', contentVersion };
    } finally {
      clearTimeout(callerTimer);
    }
  };

  const handleSessionForkAgent: ProtocolHandler<
    typeof SERVE_CONTROL_EXT_METHODS.sessionForkAgent
  > = async (params): Promise<SessionForkAgentResult> => {
    const raw = asWireRecord(params);
    const sessionId = requireLiveSessionId(raw, host);
    const rawDirective = raw['directive'];
    const directive =
      typeof rawDirective === 'string' ? rawDirective.trim() : '';
    if (!directive) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid or missing directive',
      );
    }

    const pre = host.getForkPreconditions(sessionId);
    if (!pre.model) {
      throw RequestError.invalidParams(undefined, 'No model configured.');
    }
    if (!pre.agentSessionsEnabled) {
      throw RequestError.invalidParams(
        undefined,
        '/fork requires agent sessions, which are disabled.',
      );
    }
    if (!pre.hasRenderedSystemPrompt || pre.messages.length === 0) {
      throw RequestError.invalidParams(
        undefined,
        'Cannot fork before the first conversation turn.',
      );
    }
    if (pre.isInForkChild) {
      throw RequestError.invalidParams(
        undefined,
        'Cannot start a subtask from inside a forked worker.',
      );
    }

    try {
      const spawned = await host.spawnFork(sessionId, directive);
      const description =
        deriveForkDescription(directive) || spawned.name || 'fork';
      return {
        sessionId,
        description,
        launched: true,
      };
    } catch (error) {
      if (error instanceof RequestError) throw error;
      const reason =
        error instanceof Error && error.message.trim().length > 0
          ? error.message.trim()
          : 'the background agent could not be started.';
      throw RequestError.invalidParams(
        undefined,
        `Failed to launch fork: ${reason}`,
      );
    }
  };

  return {
    handlers: () =>
      [
        [SERVE_CONTROL_EXT_METHODS.sessionBtw, handleSessionBtw],
        [
          SERVE_CONTROL_EXT_METHODS.sessionGenerationStart,
          handleSessionGenerationStart,
        ],
        [
          SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel,
          handleSessionGenerationCancel,
        ],
        [SERVE_CONTROL_EXT_METHODS.sessionRecap, handleSessionRecap],
        [SERVE_CONTROL_EXT_METHODS.sessionForkAgent, handleSessionForkAgent],
      ] as const,
    clearBtwHistory: (sessionId) => {
      btwHistories.delete(normalizeSessionId(sessionId));
    },
    cleanupSession: (sessionId) => {
      const key = normalizeSessionId(sessionId);
      btwHistories.delete(key);
      disposeRecapState(key);
      cancelGenerationsForSession(key);
    },
    dispose: () => {
      btwHistories.clear();
      for (const sessionId of [...recapStates.keys()]) {
        disposeRecapState(sessionId);
      }
      for (const record of activeGenerations.values()) {
        record.clientCancelled = true;
        record.controller.abort();
      }
      activeGenerations.clear();
    },
  };
}

export function extractRecap(raw: string): string {
  const tagged = RECAP_TAG_RE.exec(raw);
  if (tagged) return tagged[1]!.trim();
  const openIdx = raw.toLowerCase().indexOf(RECAP_OPEN_TAG);
  if (openIdx === -1) return '';
  return raw.slice(openIdx + RECAP_OPEN_TAG.length).trim();
}

export function filterRuntimeMessagesToDialog(
  messages: readonly Message[],
): RecapDialogMessage[] {
  const out: RecapDialogMessage[] = [];
  for (const msg of messages) {
    if (
      msg.isMeta === true ||
      msg.isVirtual === true ||
      msg.isVisibleInTranscriptOnly === true ||
      msg.isCompactSummary === true ||
      msg.agentId
    ) {
      continue;
    }
    if (msg.type === 'user') {
      if (msg.parent_tool_use_id || msg.toolUseResult !== undefined) continue;
      const text = extractUserVisibleText(msg.message.content);
      if (text) out.push({ role: 'user', content: text });
      continue;
    }
    if (msg.type === 'assistant') {
      if (
        msg.parent_tool_use_id ||
        msg.isApiErrorMessage === true ||
        msg.isContentFilteredMessage === true
      ) {
        continue;
      }
      const text = extractAssistantVisibleText(msg.message.content);
      if (text) out.push({ role: 'assistant', content: text });
    }
  }
  return out;
}

export function takeRecentDialog(
  dialog: readonly RecapDialogMessage[],
  windowSize: number,
): RecapDialogMessage[] {
  if (dialog.length <= windowSize) return [...dialog];
  let start = dialog.length - windowSize;
  while (start < dialog.length && dialog[start]?.role !== 'user') {
    start++;
  }
  return dialog.slice(start);
}

export function budgetDialog(
  dialog: readonly RecapDialogMessage[],
  system: string,
): RecapDialogMessage[] {
  if (dialog.length === 0) return [];
  const remaining =
    RECAP_BUDGET_BYTES -
    Buffer.byteLength(system) -
    Buffer.byteLength(RECAP_USER_PROMPT);
  const share = Math.floor(remaining / dialog.length);
  if (share < 4) return [];
  return dialog.map(({ role, content }) => {
    const bytes = Buffer.from(content.slice(-share));
    let start = Math.max(0, bytes.length - share);
    while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) {
      start++;
    }
    return { role, content: bytes.toString('utf8', start) };
  });
}

function extractUserVisibleText(content: string | readonly unknown[]): string {
  if (typeof content === 'string') {
    return stripSystemReminders(content);
  }
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (
      typeof block !== 'object' ||
      block === null ||
      (block as { type?: unknown }).type !== 'text'
    ) {
      continue;
    }
    const text = (block as { text?: unknown }).text;
    if (typeof text !== 'string') continue;
    const cleaned = stripSystemReminders(text);
    if (cleaned) parts.push(cleaned);
  }
  return parts.join('\n').trim();
}

function extractAssistantVisibleText(content: readonly unknown[]): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (
      typeof block !== 'object' ||
      block === null ||
      (block as { type?: unknown }).type !== 'text'
    ) {
      continue;
    }
    const text = (block as { text?: unknown }).text;
    if (typeof text !== 'string') continue;
    const cleaned = stripSystemReminders(text);
    if (cleaned) parts.push(cleaned);
  }
  return parts.join('\n').trim();
}

function stripSystemReminders(text: string): string {
  return text.replace(SYSTEM_REMINDER_RE, '').trim();
}

function deriveForkDescription(directive: string): string {
  const collapsed = directive.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= FORK_DESCRIPTION_MAX_LENGTH) return collapsed;
  return `${collapsed.slice(0, FORK_DESCRIPTION_MAX_LENGTH - 1)}…`;
}

function sha256Hex(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function requireLiveSessionId(
  params: Record<string, unknown>,
  host: Pick<SessionSideActionsHost, 'isLive'>,
): string {
  const raw = params['sessionId'];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const sessionId = normalizeSessionId(raw);
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }
  return sessionId;
}

async function awaitSharedRecap(
  entry: PendingRecap,
  abortSignal: AbortSignal,
): Promise<RecapResult> {
  if (abortSignal.aborted) {
    if (entry.activeWaiters === 0) entry.abort();
    abortSignal.throwIfAborted();
  }
  entry.activeWaiters++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    entry.activeWaiters--;
    if (entry.activeWaiters === 0) {
      entry.abort();
    }
  };
  abortSignal.addEventListener('abort', release, { once: true });
  try {
    return await raceSignal(abortSignal, () => entry.promise);
  } finally {
    abortSignal.removeEventListener('abort', release);
    if (abortSignal.aborted) release();
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(RequestError.internalError(undefined, timeoutMessage));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function raceSignal<T>(
  signal: AbortSignal,
  fn: () => Promise<T>,
): Promise<T> {
  if (signal.aborted) {
    throw (
      signal.reason ??
      new DOMException('The operation was aborted', 'AbortError')
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason ??
          new DOMException('The operation was aborted', 'AbortError'),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(fn)
      .then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
  });
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  );
}
