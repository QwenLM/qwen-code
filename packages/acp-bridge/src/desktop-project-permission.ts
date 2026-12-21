/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { timingSafeEqual } from 'node:crypto';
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

export function clientProofDigestsEqual(
  a: Uint8Array | undefined,
  b: Uint8Array | undefined,
): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    a.length === b.length &&
    timingSafeEqual(a, b)
  );
}

export type ClientRegistrationSource =
  | string
  | { clientId?: string; clientProofDigest?: Uint8Array }
  | undefined;

export function resolveDesktopProjectPromptDigest(
  entry: {
    clientAuthDigests: ReadonlyMap<string, Uint8Array>;
    activeDesktopProjectOriginatorDigest?: Uint8Array;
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
    entry.activeDesktopProjectOriginatorDigest = undefined;
    return;
  }
  const bound = entry.clientAuthDigests.get(context.clientId);
  entry.activeDesktopProjectOriginatorDigest = clientProofDigestsEqual(
    bound,
    context.clientProofDigest,
  )
    ? bound
    : undefined;
}

export function registerSessionClient(
  entry: {
    clientIds: Map<string, number>;
    clientAuthDigests: Map<string, Uint8Array>;
  },
  source: ClientRegistrationSource,
  createClientId: () => string,
): string {
  const requested = typeof source === 'string' ? source : source?.clientId;
  if (requested && entry.clientIds.has(requested)) {
    entry.clientIds.set(requested, (entry.clientIds.get(requested) ?? 0) + 1);
    return requested;
  }
  const clientId = createClientId();
  entry.clientIds.set(clientId, 1);
  if (typeof source !== 'string' && source?.clientProofDigest) {
    entry.clientAuthDigests.set(clientId, source.clientProofDigest);
  }
  return clientId;
}

export function desktopVoteContext(
  context: BridgeClientRequestContext | undefined,
): { localDesktopRequest?: true; clientProofDigest?: Uint8Array } {
  return {
    localDesktopRequest: context?.clientId
      ? context.localDesktopRequest
      : undefined,
    clientProofDigest: context?.clientProofDigest,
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
      entry.activeDesktopProjectOriginatorDigest &&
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
    throw RequestError.invalidParams(
      undefined,
      error instanceof Error ? error.message : 'Invalid Desktop project',
    );
  }
  const { operation, path } = project.request;
  const title =
    operation === 'create'
      ? 'Create and add an empty project'
      : 'Add an existing folder as a project';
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
            content: { type: 'text', text: `${title}: ${path}` },
          },
        ],
      },
    },
    async approve() {
      const result = await project.commit(() => {
        if (!isActive())
          throw new Error('The Desktop prompt is no longer active.');
      });
      if ('error' in result)
        throw RequestError.invalidParams(undefined, result.error);
      return {
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
        _meta: { [DESKTOP_PROJECT_RESULT_META_KEY]: result.cwd },
      };
    },
  };
}
