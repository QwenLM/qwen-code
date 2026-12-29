/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  RequestError,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import type { BridgeClientSessionEntry } from './bridgeClient.js';
import type { BridgeOptions } from './bridgeOptions.js';
import {
  DESKTOP_PROJECT_RESULT_META_KEY,
  type BridgeClientRequestContext,
} from './bridgeTypes.js';

type Preview = NonNullable<BridgeOptions['previewDesktopProject']>;

export function resolveDesktopProjectPromptEligibility(
  entry: {
    activeDesktopProjectPrompt?: true;
  },
  enabled: unknown,
  context: BridgeClientRequestContext | undefined,
  blocked: unknown,
): void {
  if (
    !enabled ||
    blocked ||
    !context?.localDesktopRequest ||
    !context.clientId ||
    !context.userPrompt ||
    context.channelPrompt ||
    context.promptSource
  ) {
    entry.activeDesktopProjectPrompt = undefined;
    return;
  }
  entry.activeDesktopProjectPrompt = true;
}

export function desktopVoteContext(
  context: BridgeClientRequestContext | undefined,
): { localDesktopRequest?: true } {
  return {
    localDesktopRequest: context?.clientId
      ? context.localDesktopRequest
      : undefined,
  };
}

export function isActiveDesktopProjectPrompt(
  entry: BridgeClientSessionEntry,
  promptId: string | undefined,
  clientId: string | undefined,
): boolean {
  return Boolean(
    clientId &&
      (entry.clientIds.get(clientId) ?? 0) >
        (entry.suspendedWorkflowApprovalRefs?.get(clientId)?.size ?? 0) &&
      entry.activeDesktopProjectPrompt &&
      entry.promptActive &&
      promptId &&
      entry.activePromptId === promptId &&
      entry.cancelBroadcastPromptId !== promptId &&
      entry.workspaceChangeFence === undefined &&
      entry.currentApprovalMode !== 'plan' &&
      !entry.approvalModeRoundtripInFlight &&
      !entry.closing &&
      !entry.goalTurnActive &&
      !entry.backgroundTurn,
  );
}

// The log-safe ACP channel replaces a RequestError message with its generic
// code label and keeps only `data.errorKind` / `data.hint`, so the actionable
// rejection reason has to ride in `hint` to reach the caller at all.
function desktopProjectError(message: string): RequestError {
  return RequestError.invalidParams(
    { errorKind: 'desktop_project_request', hint: message },
    message,
  );
}

export function prepareDesktopProjectPermission(
  preview: Preview,
  params: RequestPermissionRequest,
  isActive: () => boolean,
): {
  params: RequestPermissionRequest;
  approve: () => Promise<RequestPermissionResponse>;
} {
  let project: ReturnType<Preview>;
  try {
    project = preview(params.toolCall.rawInput);
  } catch (error) {
    throw desktopProjectError(
      error instanceof Error ? error.message : 'Invalid Desktop project',
    );
  }
  const { kind, path, name } = project.request;
  const title =
    kind === 'empty'
      ? 'Create and add an empty project'
      : 'Add an existing folder as a project';
  const promptText = name ? `${title} "${name}": ${path}` : `${title}: ${path}`;
  return {
    params: {
      ...params,
      options: [
        { optionId: 'proceed_once', name: 'Confirm', kind: 'allow_once' },
        { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
      ],
      toolCall: {
        ...params.toolCall,
        title,
        rawInput: project.request,
        content: [
          {
            type: 'content',
            content: { type: 'text', text: promptText },
          },
        ],
      },
    },
    async approve() {
      const result = await project.commit(() => {
        if (!isActive())
          throw new Error('The Desktop prompt is no longer active.');
      });
      if ('error' in result) throw desktopProjectError(result.error);
      const summary = result.displayName
        ? `${result.displayName} (${result.cwd})`
        : result.cwd;
      return {
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
        _meta: { [DESKTOP_PROJECT_RESULT_META_KEY]: summary },
      };
    },
  };
}
