/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part, SendMessageParameters } from '@google/genai';
import type { Config } from '../config/config.js';
import type { ChatRecordingService } from '../services/chatRecordingService.js';
import { AuthType } from '../utils/auth-type.js';
import { getContextLengthExceededInfo } from '../utils/contextLengthError.js';
import { getErrorStatus } from '../utils/errors.js';
import { isPrivateHost } from '../utils/fetch.js';
import type { ContentGeneratorConfig } from './contentGenerator.js';
import { getRequestModel } from './request-model.js';

export type AssistantRecord = Parameters<
  ChatRecordingService['recordAssistantTurn']
>[0];

export type AttemptParameters = SendMessageParameters & {
  openTurn?: OpenTurn;
  continueFinalMessage?: boolean;
};

export interface OpenTurnHost {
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
    !isPrivateHost(route.baseUrl) ||
    rejectedPrefillEndpoints(config).has(route.baseUrl)
  ) {
    return undefined;
  }
  const resolved = config
    .getModelsConfig?.()
    ?.getResolvedModel?.(
      route.authType,
      getRequestModel(route, model),
      route.baseUrl,
    );
  return resolved?.capabilities?.openTurnContinuation === true
    ? route.baseUrl
    : undefined;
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
  const total = { ...previous, ...next };
  for (const field of [
    'promptTokenCount',
    'candidatesTokenCount',
    'cachedContentTokenCount',
    'thoughtsTokenCount',
    'totalTokenCount',
  ] as const) {
    if (previous[field] != null && next[field] != null) {
      total[field] = previous[field] + next[field];
    }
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
    return true;
  }

  merge(history: Content[]): boolean {
    const active = this.activePrefill;
    this.activePrefill = undefined;
    const next = history.at(-1);
    if (!active || history.at(-2) !== active || next?.role !== 'model') {
      return false;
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

const OUTPUT_RECOVERY_TAIL_CHARS = 1200;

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
