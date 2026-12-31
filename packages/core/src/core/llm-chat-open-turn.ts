/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part, SendMessageParameters } from '@google/genai';
import type { Config } from '../config/config.js';
import type { ChatRecordingService } from '../services/chatRecordingService.js';
import { AuthType } from '../utils/auth-type.js';
import { getContextLengthExceededInfo } from '../utils/contextLengthError.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getErrorStatus } from '../utils/errors.js';
import { isPrivateHost } from '../utils/fetch.js';
import type { ContentGeneratorConfig } from './contentGenerator.js';

const debugLogger = createDebugLogger('QWEN_CODE_CHAT');

export type AssistantRecord = Parameters<
  ChatRecordingService['recordAssistantTurn']
>[0];

export type AttemptParameters = SendMessageParameters & {
  openTurn?: OpenTurn;
  continueFinalMessage?: boolean;
};

export interface OpenTurnHost {
  dropDanglingThought: (parts: Part[], hasToolCall: boolean) => void;
  appendParts: (
    previousParts: Part[] | undefined,
    continuationParts: Part[] | undefined,
    prefill?: boolean,
  ) => Part[];
  redactPart: (part: Part) => Part | null | undefined;
  withReplNotice: (contents: Content[]) => Content[];
  lastOutputParts: () => Part[] | undefined;
  popPartial: () => void;
  clearAnchor: () => void;
}

// Chats can be rebuilt or forked within a session. A rejection applies to
// the endpoint across those chats, but must not carry over to a new session.
const rejectedPrefills = new WeakMap<
  Config,
  { sessionId: string; endpoints: Set<string> }
>();

function rejectedPrefillEndpoints(config: Config): Set<string> {
  const sessionId = config.getSessionId();
  let state = rejectedPrefills.get(config);
  if (state?.sessionId !== sessionId) {
    state = { sessionId, endpoints: new Set() };
    rejectedPrefills.set(config, state);
  }
  return state.endpoints;
}

function hasVisibleText(parts: Part[] | undefined): boolean {
  return (parts ?? []).some(
    (part) =>
      typeof part.text === 'string' && !part.thought && part.text.trim() !== '',
  );
}

export function resolvePrefillEndpoint(
  config: Config,
  model: string,
  route?: ContentGeneratorConfig,
): string | undefined {
  if (
    route?.authType !== AuthType.USE_OPENAI ||
    !route.baseUrl ||
    rejectedPrefillEndpoints(config).has(route.baseUrl)
  ) {
    return undefined;
  }
  const resolved = config
    .getModelsConfig?.()
    ?.getResolvedModel?.(route.authType, model, route.baseUrl);
  if (resolved?.capabilities?.openTurnContinuation !== true) return undefined;
  if (!isPrivateHost(route.baseUrl)) {
    debugLogger.warn(
      'Ignoring openTurnContinuation because the endpoint is not recognized as a private host',
      { model },
    );
    return undefined;
  }
  return route.baseUrl;
}

export function isPrefillRejection(
  error: unknown,
  params: AttemptParameters,
): boolean {
  return (
    Boolean(params.continueFinalMessage) &&
    [400, 422].includes(getErrorStatus(error) ?? 0)
  );
}

function accumulateUsage(
  previous: AssistantRecord['tokens'],
  next: AssistantRecord['tokens'],
) {
  if (!previous || !next) return previous ?? next;
  // Prompt and cache counts describe the latest context, not cumulative work.
  const total = {
    ...previous,
    ...next,
    promptTokenCount: next.promptTokenCount ?? previous.promptTokenCount,
    cachedContentTokenCount:
      next.cachedContentTokenCount ?? previous.cachedContentTokenCount,
  };
  for (const field of ['candidatesTokenCount', 'thoughtsTokenCount'] as const) {
    if (previous[field] != null && next[field] != null) {
      total[field] = previous[field] + next[field];
    }
  }
  if (
    total.totalTokenCount != null &&
    total.promptTokenCount != null &&
    total.candidatesTokenCount != null
  ) {
    total.totalTokenCount =
      total.promptTokenCount +
      total.candidatesTokenCount +
      (total.thoughtsTokenCount ?? 0);
  }
  return total;
}

export class OpenTurn {
  record?: AssistantRecord;
  activePrefill?: Content;

  constructor(
    private readonly config: Config,
    private readonly model: string,
    readonly endpoint: string,
    private readonly host: OpenTurnHost,
  ) {}

  onError(
    error: unknown,
    streamStarted: boolean,
    params: AttemptParameters,
  ): boolean {
    if (
      streamStarted ||
      !isPrefillRejection(error, params) ||
      getContextLengthExceededInfo(error).isExceeded
    ) {
      return false;
    }
    rejectedPrefillEndpoints(this.config).add(this.endpoint);
    debugLogger.warn(
      'Disabling openTurnContinuation for this endpoint for the rest of the session',
      { host: new URL(this.endpoint).host, status: getErrorStatus(error) },
    );
    return true;
  }

  merge(history: Content[]): boolean {
    const active = this.activePrefill;
    this.activePrefill = undefined;
    const next = history.at(-1);
    if (!active || history.at(-2) !== active || next?.role !== 'model') {
      return false;
    }
    if (active.parts) {
      this.host.dropDanglingThought(
        active.parts,
        (next.parts ?? []).some((part) => part.functionCall),
      );
    }
    active.parts = this.host.appendParts(active.parts, next.parts, true);
    history.pop();
    this.host.clearAnchor();
    return true;
  }

  tryAttempt(
    route: ContentGeneratorConfig | undefined,
    successfulRecoveries: number,
    lastEntry: Content,
    iterationParams: AttemptParameters,
    getContents: () => Content[],
  ):
    | {
        requestContents: Content[];
        params: AttemptParameters;
        rollback: () => void;
      }
    | undefined {
    if (
      !this.record ||
      successfulRecoveries > 0 ||
      this.endpoint !==
        resolvePrefillEndpoint(this.config, this.model, route) ||
      !hasVisibleText(this.host.lastOutputParts())
    ) {
      return undefined;
    }
    const contents = getContents();
    // Request-only context (e.g. reattached images) can add a trailing user message.
    if (this.host.withReplNotice(contents).at(-1)?.role !== 'model') {
      return undefined;
    }
    this.activePrefill = lastEntry;
    return {
      requestContents: contents,
      params: { ...iterationParams, continueFinalMessage: true },
      rollback: () => {
        this.activePrefill = undefined;
        this.host.popPartial();
      },
    };
  }

  capture(
    recordArgs: AssistantRecord,
    eligibleCutoff: boolean,
    acceptedTurnParts: Part[],
  ): boolean {
    if (
      !this.record &&
      !(
        eligibleCutoff &&
        hasVisibleText(acceptedTurnParts) &&
        !acceptedTurnParts.some((part) => part.functionCall)
      )
    ) {
      return false;
    }
    this.record = {
      ...recordArgs,
      tokens: accumulateUsage(this.record?.tokens, recordArgs.tokens),
    };
    return true;
  }

  finalize(
    history: Content[],
    pending: AssistantRecord | null,
  ): AssistantRecord | null {
    if (!this.record) return pending;
    const parts = history.at(-1)?.parts;
    return {
      ...this.record,
      tokens: accumulateUsage(this.record.tokens, pending?.tokens),
      message: parts?.map((part) => this.host.redactPart(part) ?? part),
    };
  }
}

export function startOpenTurn(
  config: Config,
  model: string,
  route: ContentGeneratorConfig | undefined,
  disabled: boolean,
  host: OpenTurnHost,
): OpenTurn | undefined {
  if (disabled) return undefined;
  const endpoint = resolvePrefillEndpoint(config, model, route);
  return endpoint ? new OpenTurn(config, model, endpoint, host) : undefined;
}

/**
 * Maximum length of the previous-response tail embedded inside the
 * `<previous_response_suffix>` block of the recovery user-turn. Chosen as a
 * pragmatic balance: large enough to give the model enough trailing context to
 * resume coherently (covers ~200–400 tokens of prose, or a multi-row Markdown
 * table), and small enough to keep the recovery prompt well under any
 * provider's input budget even when combined with the rest of history.
 */
const OUTPUT_RECOVERY_TAIL_CHARS = 1200;

/**
 * Sanitize the previous-response tail before embedding it inside the
 * `<previous_response_suffix>...</previous_response_suffix>` block.
 *
 * If the model's own truncated output happened to contain the literal
 * closing delimiter (e.g. while generating XML/HTML examples), the
 * recovery prompt's structure would break — the model would see a
 * prematurely closed tag and misinterpret the suffix boundary. We
 * neutralize any literal opening/closing delimiter occurrences by
 * inserting a zero-width space between the angle bracket and the rest
 * of the tag. The text remains visually identical to the model and
 * preserves the recovery instruction's intent, but no longer collides
 * with our delimiter scan.
 */
function sanitizeRecoverySuffixTail(tail: string): string {
  if (
    !tail.includes('</previous_response_suffix>') &&
    !tail.includes('<previous_response_suffix>')
  ) {
    return tail;
  }
  return tail
    .replace(
      /<\/previous_response_suffix>/g,
      '<\u200b/previous_response_suffix>',
    )
    .replace(/<previous_response_suffix>/g, '<\u200bprevious_response_suffix>');
}

export function buildRecoveryMessageFromText(
  lead: string,
  previousText: string,
): string {
  if (previousText.trim().length === 0) {
    return lead;
  }

  const rawTail =
    previousText.length > OUTPUT_RECOVERY_TAIL_CHARS
      ? previousText.slice(-OUTPUT_RECOVERY_TAIL_CHARS)
      : previousText;
  const tail = sanitizeRecoverySuffixTail(rawTail);

  return (
    `${lead}\n\n` +
    'The previous assistant response ended with this exact suffix. ' +
    'Do not repeat any line, table row, code line, or prose that already ' +
    'appears in it; output only text that comes after this suffix:\n\n' +
    '<previous_response_suffix>\n' +
    tail +
    '\n</previous_response_suffix>'
  );
}
