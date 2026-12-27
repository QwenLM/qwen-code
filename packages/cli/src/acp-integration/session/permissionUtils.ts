/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  USER_CANCEL_ABORT_REASON,
  DAEMON_PERMISSION_CANCEL_REASON_META_KEY,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { PERMISSION_REJECTION_REASON_META_KEY } from '@qwen-code/acp-bridge/permission';
import type { ToolCallConfirmationDetails } from '@qwen-code/qwen-code-core';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { ToolErrorType } from '@qwen-code/qwen-code-core/tools/tool-error.js';
import {
  USER_MESSAGE_INTERRUPT_ABORT_REASON,
  cancelledAfterCompletionMessage,
  cancelledBeforeCompletionMessage,
} from '@qwen-code/qwen-code-core/core/tool-interruption.js';
import type {
  AgentSideConnection,
  PermissionOption,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionUpdate,
  ToolCallContent,
} from '@agentclientprotocol/sdk';
import {
  formatAskUserOptionTitle,
  uniqueQuestionOptions,
} from './ask-user-elicitation.js';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { isStandardAutoModeMessage } from '../../i18n/auto-mode.js';

export function unattendedPermissionNotice(cause: unknown): string | undefined {
  return cause === 'timeout'
    ? 'Permission request timed out. Stop and await further instructions; do not retry.'
    : cause === 'session_closed'
      ? 'The session closed during permission approval. Stop and do not retry.'
      : undefined;
}

// Nested feedback extends an existing cancellation notice. Direct permission
// denials use inline "Reason:" in buildPermissionCancellation to identify
// the tool that was denied. Keep the nested suffix stable across settlement.
export function appendRejectionReason(notice: string, reason?: string): string {
  if (reason === undefined) return notice;
  const suffix = '\nRejection reason: ' + reason;
  return notice.endsWith(suffix) ? notice : notice + suffix;
}

export function describeToolCancellation(
  interrupted: boolean,
  signal: AbortSignal,
  rejectionReason?: string,
): string {
  if (
    !interrupted &&
    signal.reason !== USER_CANCEL_ABORT_REASON &&
    signal.reason !== USER_MESSAGE_INTERRUPT_ABORT_REASON
  ) {
    return 'The tool had already completed; its output was discarded. Stop and await further instructions; do not retry.';
  }
  const notice = interrupted
    ? cancelledBeforeCompletionMessage(signal)
    : cancelledAfterCompletionMessage(signal);
  return appendRejectionReason(notice, rejectionReason);
}

export interface PermissionCancellationOptions {
  skipPersistence?: boolean;
  isRejectionReason?: boolean;
}

export function buildPermissionCancellation(
  toolName: string,
  isHostRefusal: boolean,
  message?: string,
  opts?: PermissionCancellationOptions,
) {
  const notice = isHostRefusal
    ? `Tool "${toolName}" requires approval, which is unavailable on this read-only Agent Host.`
    : `Tool "${toolName}" was canceled by the user.`;
  return {
    error: new Error(
      opts?.isRejectionReason && message !== undefined
        ? `${notice} Reason: ${message}`
        : (message ?? notice),
    ),
    options: {
      status: isHostRefusal ? ('error' as const) : ('cancelled' as const),
      errorType: isHostRefusal ? ToolErrorType.EXECUTION_DENIED : undefined,
      executionStatus: 'not_started' as const,
      stopAfterPermissionCancel: !isHostRefusal,
      ...(opts?.skipPersistence === true ? { skipPersistence: true } : {}),
    },
  };
}

export function buildWorkflowApprovalUpdate(
  toolCall: RequestPermissionRequest['toolCall'],
  success: boolean,
  rejectionReason?: string,
  daemonCause?: 'timeout' | 'session_closed',
): SessionUpdate {
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId: toolCall.toolCallId,
    status: success ? 'completed' : 'failed',
    content: [],
    _meta: {
      ...toolCall._meta,
      approvalOutcome: success ? 'approved' : daemonCause ? 'cancel' : 'denied',
      ...(daemonCause
        ? { [DAEMON_PERMISSION_CANCEL_REASON_META_KEY]: daemonCause }
        : {}),
      ...(rejectionReason !== undefined
        ? { [PERMISSION_REJECTION_REASON_META_KEY]: rejectionReason }
        : {}),
    },
  };
}

const basicPermissionOptions = [
  {
    optionId: ToolConfirmationOutcome.ProceedOnce,
    name: 'Allow',
    kind: 'allow_once',
  },
  {
    optionId: ToolConfirmationOutcome.Cancel,
    name: 'Reject',
    kind: 'reject_once',
  },
] as const satisfies readonly PermissionOption[];

export interface PermissionPersistencePolicy {
  readonly allowProjectPersistence: boolean;
  readonly allowUserPersistence: boolean;
}

function filterPermissionPersistenceOptions(
  options: PermissionOption[],
  policy: PermissionPersistencePolicy | undefined,
): PermissionOption[] {
  if (!policy) return options;
  return options.filter((option) => {
    if (
      option.optionId === ToolConfirmationOutcome.ProceedAlwaysProject &&
      !policy.allowProjectPersistence
    ) {
      return false;
    }
    if (
      option.optionId === ToolConfirmationOutcome.ProceedAlwaysUser &&
      !policy.allowUserPersistence
    ) {
      return false;
    }
    return true;
  });
}

function supportsHideAlwaysAllow(
  confirmation: ToolCallConfirmationDetails,
): confirmation is Exclude<
  ToolCallConfirmationDetails,
  { type: 'ask_user_question' }
> {
  return confirmation.type !== 'ask_user_question';
}

function filterAlwaysAllowOptions(
  confirmation: ToolCallConfirmationDetails,
  options: PermissionOption[],
  forceHideAlwaysAllow = false,
): PermissionOption[] {
  const hideAlwaysAllow =
    forceHideAlwaysAllow ||
    confirmation.autoModeFallback !== undefined ||
    (confirmation.type === 'info' &&
      confirmation.permissionRules?.length === 0) ||
    (supportsHideAlwaysAllow(confirmation) &&
      confirmation.hideAlwaysAllow === true);
  const visibleOptions = hideAlwaysAllow
    ? options.filter((option) => option.kind !== 'allow_always')
    : options;
  if (
    confirmation.autoModeFallback?.reason !== 'classifier_unavailable' &&
    confirmation.autoModeFallback?.reason !== 'consecutive_unavailable'
  ) {
    return visibleOptions;
  }

  const switchOption: PermissionOption = {
    optionId: ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
    name: 'Switch to Default Mode and allow once (recommended)',
    kind: 'allow_once',
  };
  const rejectIndex = visibleOptions.findIndex(
    (option) => option.kind === 'reject_once',
  );
  if (rejectIndex === -1) return [...visibleOptions, switchOption];
  return [
    ...visibleOptions.slice(0, rejectIndex),
    switchOption,
    ...visibleOptions.slice(rejectIndex),
  ];
}

function formatExecPermissionScopeLabel(
  confirmation: Extract<ToolCallConfirmationDetails, { type: 'exec' }>,
): string {
  const permissionRules = confirmation.permissionRules ?? [];
  const bashRules = permissionRules
    .map((rule) => {
      const match = /^Bash\((.*)\)$/.exec(rule.trim());
      return match?.[1]?.trim() || undefined;
    })
    .filter((rule): rule is string => Boolean(rule));

  const uniqueRules = [...new Set(bashRules)];
  if (uniqueRules.length === 1) {
    return uniqueRules[0];
  }
  if (uniqueRules.length > 1) {
    return uniqueRules.join(', ');
  }
  return confirmation.rootCommand;
}

/** Metadata that lets daemon session polling distinguish questions from tools. */
export function interactionMetaFields(
  confirmation: ToolCallConfirmationDetails,
): Record<string, unknown> {
  return confirmation.type === 'ask_user_question'
    ? {
        [META_KEYS.interactionKind]: 'user_question',
        [META_KEYS.questions]: confirmation.questions,
      }
    : {};
}

export function stripFallbackQuestionData(
  toolCall: RequestPermissionRequest['toolCall'],
  structuredQuestions: boolean,
): void {
  if (
    !structuredQuestions &&
    toolCall._meta?.[META_KEYS.interactionKind] === 'user_question'
  ) {
    // Older form clients recognize questions by rawInput or metadata alone.
    delete toolCall.rawInput;
    delete toolCall._meta[META_KEYS.questions];
  }
}

export function buildPermissionRequestContent(
  confirmation: ToolCallConfirmationDetails,
  structuredQuestions = false,
): ToolCallContent[] {
  const content: ToolCallContent[] = [];

  if (confirmation.autoModeFallback) {
    const { reason, message, detail } = confirmation.autoModeFallback;
    content.push({
      type: 'content',
      content: {
        type: 'text',
        text: message,
        ...(isStandardAutoModeMessage(confirmation.autoModeFallback) && {
          _meta: { autoModeFallback: { reason, detail } },
        }),
      },
    });
  }

  const warnings =
    confirmation.type === 'exec' || confirmation.type === 'edit'
      ? (confirmation.warnings ?? [])
      : [];
  for (const warning of warnings) {
    content.push({
      type: 'content',
      content: { type: 'text', text: warning },
    });
  }

  if (confirmation.type === 'edit') {
    content.push({
      type: 'diff',
      path: confirmation.filePath ?? confirmation.fileName,
      oldText: confirmation.originalContent ?? '',
      newText: confirmation.newContent,
    });
  }

  if (confirmation.type === 'plan') {
    content.push({
      type: 'content',
      content: {
        type: 'text',
        text: confirmation.plan,
      },
    });
  }

  if (confirmation.type === 'exec' && confirmation.approvalText !== undefined) {
    content.push({
      type: 'content',
      content: { type: 'text', text: confirmation.approvalText },
    });
  }

  if (confirmation.type === 'info' && confirmation.renderPromptAsPlainText) {
    content.push({
      type: 'content',
      content: { type: 'text', text: confirmation.prompt },
    });
  }

  if (confirmation.type === 'ask_user_question') {
    const lines = confirmation.questions.map((question) =>
      [
        question.question,
        ...uniqueQuestionOptions(question.options).map(
          ({ label, description, recommended }) =>
            `- ${formatAskUserOptionTitle(label, recommended)} — ${description}`,
        ),
      ].join('\n'),
    );
    if (!structuredQuestions) {
      lines.push(
        'To reply in chat, cancel this request and send your answer as a new message.',
      );
    }
    content.push({
      type: 'content',
      content: { type: 'text', text: lines.join('\n\n') },
    });
  }

  return content;
}

function permissionAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('Permission request was aborted.');
}

export function requestPermissionWithAbort(
  client: Pick<AgentSideConnection, 'requestPermission'>,
  params: RequestPermissionRequest,
  signal: AbortSignal,
): Promise<RequestPermissionResponse> {
  if (signal.aborted) {
    return Promise.reject(permissionAbortError(signal));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(permissionAbortError(signal)));

    signal.addEventListener('abort', onAbort, { once: true });
    let request: Promise<RequestPermissionResponse>;
    try {
      request = client.requestPermission(params);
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

/**
 * The log-safe ACP channel reduces a rejected permission request to its generic
 * code label and keeps only the bounded `data.hint`, so the daemon's actionable
 * reason has to be read back from there. An unguarded channel leaves the reason
 * inside `message`, where appending it again would duplicate it.
 */
export function permissionFailureHint(error: unknown): string {
  const shape = error as
    | { message?: string; data?: { hint?: string } }
    | null
    | undefined;
  const hint = shape?.data?.hint;
  if (typeof hint !== 'string' || hint.length === 0) return '';
  return shape?.message?.includes(hint) ? '' : `: ${hint}`;
}

export function resolvePermissionOutcome(
  response: RequestPermissionResponse & { answers?: Record<string, string> },
  offeredOptions: readonly PermissionOption[],
  confirmation: ToolCallConfirmationDetails,
): { outcome: ToolConfirmationOutcome; answers?: Record<string, string> } {
  if (response.outcome.outcome === 'cancelled') {
    return { outcome: ToolConfirmationOutcome.Cancel };
  }

  const optionId = response.outcome.optionId;
  const index = offeredOptions.findIndex(
    (option) => option.optionId === optionId,
  );
  if (index === -1) {
    throw new Error(
      `Permission response selected unoffered option: ${optionId}`,
    );
  }
  if (
    confirmation.type === 'ask_user_question' &&
    optionId.startsWith('question:')
  ) {
    return {
      outcome: ToolConfirmationOutcome.ProceedOnce,
      answers: { '0': confirmation.questions[0].options[index].label },
    };
  }
  if (
    !Object.values(ToolConfirmationOutcome).includes(
      optionId as ToolConfirmationOutcome,
    )
  ) {
    throw new Error(`Permission response selected invalid option: ${optionId}`);
  }
  return {
    outcome: optionId as ToolConfirmationOutcome,
    answers:
      optionId === ToolConfirmationOutcome.ProceedOnce
        ? response.answers
        : undefined,
  };
}

export function toPermissionOptions(
  confirmation: ToolCallConfirmationDetails,
  forceHideAlwaysAllow = false,
  persistencePolicy?: PermissionPersistencePolicy,
  structuredQuestions = false,
): PermissionOption[] {
  switch (confirmation.type) {
    case 'edit':
      return filterAlwaysAllowOptions(
        confirmation,
        [
          {
            optionId: ToolConfirmationOutcome.ProceedAlways,
            name: 'Allow All Edits',
            kind: 'allow_always',
          },
          ...basicPermissionOptions,
        ],
        forceHideAlwaysAllow,
      );
    case 'exec': {
      const label = formatExecPermissionScopeLabel(confirmation);
      return filterAlwaysAllowOptions(
        confirmation,
        filterPermissionPersistenceOptions(
          [
            {
              optionId: ToolConfirmationOutcome.ProceedAlwaysProject,
              name: `Always Allow in project: ${label}`,
              kind: 'allow_always',
            },
            {
              optionId: ToolConfirmationOutcome.ProceedAlwaysUser,
              name: `Always Allow for user: ${label}`,
              kind: 'allow_always',
            },
            ...basicPermissionOptions,
          ],
          persistencePolicy,
        ),
        forceHideAlwaysAllow,
      );
    }
    case 'mcp':
      return filterAlwaysAllowOptions(
        confirmation,
        filterPermissionPersistenceOptions(
          [
            {
              optionId: ToolConfirmationOutcome.ProceedAlwaysProject,
              name: `Always Allow in project: ${confirmation.toolName}`,
              kind: 'allow_always',
            },
            {
              optionId: ToolConfirmationOutcome.ProceedAlwaysUser,
              name: `Always Allow for user: ${confirmation.toolName}`,
              kind: 'allow_always',
            },
            ...basicPermissionOptions,
          ],
          persistencePolicy,
        ),
        forceHideAlwaysAllow,
      );
    case 'info':
      return filterAlwaysAllowOptions(
        confirmation,
        filterPermissionPersistenceOptions(
          [
            {
              optionId: ToolConfirmationOutcome.ProceedAlwaysProject,
              name: 'Always Allow in project',
              kind: 'allow_always',
            },
            {
              optionId: ToolConfirmationOutcome.ProceedAlwaysUser,
              name: 'Always Allow for user',
              kind: 'allow_always',
            },
            ...basicPermissionOptions,
          ],
          persistencePolicy,
        ),
        forceHideAlwaysAllow,
      );
    case 'plan':
      return [
        {
          optionId: ToolConfirmationOutcome.RestorePrevious,
          name: `Yes, restore previous mode (${confirmation.prePlanMode ?? 'default'})`,
          kind: 'allow_once',
        },
        {
          optionId: ToolConfirmationOutcome.ProceedAlways,
          name: 'Yes, and auto-accept edits',
          kind: 'allow_always',
        },
        {
          optionId: ToolConfirmationOutcome.ProceedOnce,
          name: 'Yes, and manually approve edits',
          kind: 'allow_once',
        },
        {
          optionId: ToolConfirmationOutcome.Cancel,
          name: 'No, keep planning (esc)',
          kind: 'reject_once',
        },
      ];
    case 'ask_user_question':
      if (!structuredQuestions) {
        const [question] = confirmation.questions;
        const cancel: PermissionOption = {
          optionId: ToolConfirmationOutcome.Cancel,
          name: 'Cancel (reply in chat)',
          kind: 'reject_once',
        };
        if (confirmation.questions.length !== 1 || question.multiSelect) {
          return [cancel];
        }
        return [
          ...question.options.map(
            ({ label }): PermissionOption => ({
              optionId: `question:${randomUUID()}`,
              name: label.trim() === cancel.name ? `Answer “${label}”` : label,
              kind: 'allow_once',
            }),
          ),
          cancel,
        ];
      }
      return [
        {
          optionId: ToolConfirmationOutcome.ProceedOnce,
          name: 'Submit',
          kind: 'allow_once',
        },
        {
          optionId: ToolConfirmationOutcome.Cancel,
          name: 'Cancel',
          kind: 'reject_once',
        },
      ];
    default: {
      const unreachable: never = confirmation;
      throw new Error(`Unexpected: ${unreachable}`);
    }
  }
}
