/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentSideConnection,
  ClientCapabilities,
  CreateElicitationRequest,
  CreateElicitationResponse,
  ElicitationSchema,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import type {
  ToolAskUserQuestionConfirmationDetails,
  ToolCallConfirmationDetails,
} from '@qwen-code/qwen-code-core';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { isAbortError } from '@qwen-code/qwen-code-core/utils/errors.js';
import { QWEN_STRUCTURED_QUESTIONS_CAPABILITY_KEY } from '@qwen-code/acp-protocol/child/meta-keys.js';
import type { SessionContext } from './types.js';

export { QWEN_STRUCTURED_QUESTIONS_CAPABILITY_KEY };

type AskUserQuestionItem =
  ToolAskUserQuestionConfirmationDetails['questions'][number];
type AskUserQuestionOption = AskUserQuestionItem['options'][number];

export type ElicitationRequester = (
  params: CreateElicitationRequest,
  signal: AbortSignal,
) => Promise<CreateElicitationResponse>;

export type AskUserElicitationAttemptResult =
  | {
      readonly outcome: ToolConfirmationOutcome.ProceedOnce;
      readonly answers: Record<string, string>;
      readonly _meta?: Record<string, unknown> | null;
    }
  | {
      readonly outcome: ToolConfirmationOutcome.Cancel;
      readonly answers?: undefined;
      readonly _meta?: Record<string, unknown> | null;
    };

export function hasStructuredQuestionsCapability(
  clientCapabilities: ClientCapabilities | undefined,
): boolean {
  return (
    clientCapabilities?._meta?.[QWEN_STRUCTURED_QUESTIONS_CAPABILITY_KEY] ===
    true
  );
}

export function supportsFormElicitation(
  clientCapabilities: ClientCapabilities | undefined,
): boolean {
  const elicitation = clientCapabilities?.elicitation;
  if (!elicitation) return false;
  if (elicitation.form) return true;
  if (elicitation.form === null) return false;
  return !elicitation.url;
}

export function shouldUseFormElicitationForAskUser(
  clientCapabilities: ClientCapabilities | undefined,
): boolean {
  return (
    !hasStructuredQuestionsCapability(clientCapabilities) &&
    supportsFormElicitation(clientCapabilities)
  );
}

// One marker per match keeps the scan linear; a nested quantifier over
// leading whitespace backtracks quadratically on long non-matching labels.
const TRAILING_RECOMMENDED_MARKER_RE =
  /[（(]\s*(?:recommended|推荐|推薦|推奨|おすすめ|empfohlen|recommandé|рекомендуется|موصى به|recomanat|recomendado)\s*[）)][\s.。!！?？,，、;；:：]*$/iu;

export function formatAskUserOptionTitle(
  label: string,
  recommended?: boolean,
): string {
  if (recommended !== true) return label;
  let stripped = label.trim();
  for (let i = 0; i < 8; i++) {
    const next = stripped.replace(TRAILING_RECOMMENDED_MARKER_RE, '');
    if (next === stripped) break;
    stripped = next.trim();
  }
  return stripped ? `${stripped} (Recommended)` : '(Recommended)';
}

export function uniqueQuestionOptions(
  options: readonly AskUserQuestionOption[] | undefined,
): AskUserQuestionOption[] {
  if (!Array.isArray(options) || options.length === 0) return [];
  const seen = new Set<string>();
  const unique: AskUserQuestionOption[] = [];
  for (const option of options) {
    if (seen.has(option.label)) continue;
    seen.add(option.label);
    unique.push(option);
  }
  return unique;
}

export function buildAskUserElicitationRequest(
  sessionId: string,
  toolCallId: string,
  details: ToolAskUserQuestionConfirmationDetails,
): CreateElicitationRequest {
  const properties: NonNullable<ElicitationSchema['properties']> = {};
  const required: string[] = [];

  details.questions.forEach((question, index) => {
    const key = `q${index}`;
    required.push(key);
    const options = uniqueQuestionOptions(question.options);
    const optionLines = options.map((option) => {
      const optionTitle = formatAskUserOptionTitle(
        option.label,
        option.recommended,
      );
      return option.description
        ? `${optionTitle}: ${option.description}`
        : optionTitle;
    });
    const description = [question.question, ...optionLines].join('\n');
    const title = question.header || question.question;

    if (options.length === 0) {
      properties[key] = {
        type: 'string',
        title,
        description,
      };
    } else if (question.multiSelect) {
      properties[key] = {
        type: 'array',
        title,
        description,
        minItems: 1,
        maxItems: options.length,
        items: {
          anyOf: options.map((option) => ({
            const: option.label,
            title: formatAskUserOptionTitle(option.label, option.recommended),
          })),
        },
      };
    } else {
      properties[key] = {
        type: 'string',
        title,
        description,
        oneOf: options.map((option) => ({
          const: option.label,
          title: formatAskUserOptionTitle(option.label, option.recommended),
        })),
      };
    }
  });

  return {
    mode: 'form',
    sessionId,
    toolCallId,
    message: details.title || 'Please answer the following question(s):',
    requestedSchema: {
      type: 'object',
      title: details.title,
      properties,
      required,
    },
    _meta: {
      toolName: ToolNames.ASK_USER_QUESTION,
    },
  };
}

// Every question is required, and each answer must satisfy the property the
// builder generated for it, so an incomplete or off-menu form never reaches
// confirmation or trusted-answer recording.
function readAcceptedAnswer(
  question: AskUserQuestionItem,
  value: unknown,
): string | undefined {
  const options = uniqueQuestionOptions(question.options);
  if (options.length === 0) {
    return typeof value === 'string' && value.trim().length > 0
      ? value
      : undefined;
  }
  const labels = new Set(options.map((option) => option.label));
  if (!question.multiSelect) {
    return typeof value === 'string' && labels.has(value) ? value : undefined;
  }
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (value.length > options.length) return undefined;
  for (const item of value) {
    if (typeof item !== 'string' || !labels.has(item)) return undefined;
  }
  return value.join(', ');
}

export function resolveAskUserElicitationResult(
  questions: readonly AskUserQuestionItem[],
  response: CreateElicitationResponse | null | undefined,
): AskUserElicitationAttemptResult | undefined {
  if (!response || typeof response !== 'object') {
    return undefined;
  }

  if (response.action === 'decline' || response.action === 'cancel') {
    return {
      outcome: ToolConfirmationOutcome.Cancel,
      ...(response._meta !== undefined ? { _meta: response._meta } : {}),
    };
  }

  if (response.action !== 'accept') {
    return undefined;
  }

  const content =
    response.content &&
    typeof response.content === 'object' &&
    !Array.isArray(response.content)
      ? response.content
      : undefined;
  if (!content) return undefined;

  const answers: Record<string, string> = {};
  for (let index = 0; index < questions.length; index++) {
    const key = `q${index}`;
    if (!Object.hasOwn(content, key)) return undefined;
    const answer = readAcceptedAnswer(questions[index], content[key]);
    if (answer === undefined) return undefined;
    answers[String(index)] = answer;
  }

  return {
    outcome: ToolConfirmationOutcome.ProceedOnce,
    answers,
    ...(response._meta !== undefined ? { _meta: response._meta } : {}),
  };
}

function elicitationAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('Elicitation request was aborted.');
}

export function createElicitationWithAbort(
  client: Partial<Pick<AgentSideConnection, 'unstable_createElicitation'>>,
  params: CreateElicitationRequest,
  signal: AbortSignal,
): Promise<CreateElicitationResponse> {
  if (signal.aborted) {
    return Promise.reject(elicitationAbortError(signal));
  }
  if (typeof client.unstable_createElicitation !== 'function') {
    return Promise.reject(
      new Error('ACP client does not implement unstable_createElicitation.'),
    );
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(elicitationAbortError(signal)));

    signal.addEventListener('abort', onAbort, { once: true });
    let request: Promise<CreateElicitationResponse>;
    try {
      request = client.unstable_createElicitation!(params);
    } catch (error) {
      finish(() => reject(error));
      return;
    }
    request.then(
      (response) => finish(() => resolve(response)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

export async function tryAskUserQuestionViaElicitation(options: {
  sessionId: string;
  toolCallId: string;
  details: ToolAskUserQuestionConfirmationDetails;
  signal: AbortSignal;
  requestElicitation: ElicitationRequester;
  logWarn?: (message: string, error?: unknown) => void;
}): Promise<AskUserElicitationAttemptResult | undefined> {
  const {
    sessionId,
    toolCallId,
    details,
    signal,
    requestElicitation,
    logWarn,
  } = options;
  if (!Array.isArray(details.questions) || details.questions.length === 0) {
    return undefined;
  }

  const request = buildAskUserElicitationRequest(
    sessionId,
    toolCallId,
    details,
  );
  try {
    const response = await requestElicitation(request, signal);
    const resolved = resolveAskUserElicitationResult(
      details.questions,
      response,
    );
    if (!resolved) {
      logWarn?.(
        '[ACP] Form elicitation returned an unrecognized response; falling back to requestPermission.',
      );
      return undefined;
    }
    return resolved;
  } catch (error) {
    if (signal.aborted || isAbortError(error)) {
      throw error;
    }
    logWarn?.(
      '[ACP] Form elicitation failed; falling back to requestPermission.',
      error,
    );
    return undefined;
  }
}

export interface AskUserElicitationPermissionResolution {
  readonly outcome: ToolConfirmationOutcome;
  readonly output: RequestPermissionResponse & {
    answers?: Record<string, string>;
    expectedPlanExecutionMode?: string;
  };
}

export async function maybeAskUserViaElicitation(options: {
  ctx: Pick<SessionContext, 'sessionId' | 'clientCapabilities'>;
  toolCallId: string;
  details: ToolCallConfirmationDetails;
  signal: AbortSignal;
  requestElicitation: ElicitationRequester;
  logWarn?: (message: string, error?: unknown) => void;
}): Promise<AskUserElicitationPermissionResolution | undefined> {
  if (
    options.details.type !== 'ask_user_question' ||
    !shouldUseFormElicitationForAskUser(options.ctx.clientCapabilities)
  ) {
    return undefined;
  }
  const result = await tryAskUserQuestionViaElicitation({
    sessionId: options.ctx.sessionId,
    toolCallId: options.toolCallId,
    details: options.details,
    signal: options.signal,
    requestElicitation: options.requestElicitation,
    logWarn: options.logWarn,
  });
  if (!result) return undefined;
  return {
    outcome: result.outcome,
    output: {
      outcome:
        result.outcome === ToolConfirmationOutcome.ProceedOnce
          ? {
              outcome: 'selected',
              optionId: ToolConfirmationOutcome.ProceedOnce,
            }
          : { outcome: 'cancelled' },
      ...(result.answers !== undefined ? { answers: result.answers } : {}),
      ...(result._meta !== undefined ? { _meta: result._meta } : {}),
    },
  };
}
