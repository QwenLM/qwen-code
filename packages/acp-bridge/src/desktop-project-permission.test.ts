/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  RequestError,
  type RequestPermissionRequest,
} from '@agentclientprotocol/sdk';
import {
  isActiveDesktopProjectPrompt,
  prepareDesktopProjectPermission,
  resolveDesktopProjectPromptEligibility,
} from './desktop-project-permission.js';
import type { BridgeClientSessionEntry } from './bridgeClient.js';
import type {
  BridgeClientRequestContext,
  DesktopProjectResult,
} from './bridgeTypes.js';

const CONFLICT_HINT =
  'Workspace is already registered as "Saved Name". Retry without a conflicting name to restore it.';

const params: RequestPermissionRequest = {
  sessionId: 'sess:test',
  options: [],
  toolCall: {
    toolCallId: 'call-1',
    title: 'create_project',
    rawInput: { kind: 'empty', path: '/tmp/demo' },
  },
};

function previewReturning(result: DesktopProjectResult) {
  return () => ({
    request: { kind: 'empty' as const, path: '/tmp/demo' },
    commit: async () => result,
  });
}

describe('prepareDesktopProjectPermission rejection detail', () => {
  it('carries the preview reason in data.hint past the log-safe channel', () => {
    let caught: unknown;
    try {
      prepareDesktopProjectPermission(
        () => {
          throw new Error('Use an absolute local folder path.');
        },
        params,
        () => true,
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RequestError);
    expect((caught as RequestError).data).toEqual({
      errorKind: 'desktop_project_request',
      hint: 'Use an absolute local folder path.',
    });
  });

  it('carries the commit reason in data.hint past the log-safe channel', async () => {
    const { approve } = prepareDesktopProjectPermission(
      previewReturning({ error: CONFLICT_HINT }),
      params,
      () => true,
    );
    const caught = await approve().catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(RequestError);
    expect((caught as RequestError).data).toEqual({
      errorKind: 'desktop_project_request',
      hint: CONFLICT_HINT,
    });
  });

  it('rejects approve when the Desktop prompt is no longer active', async () => {
    let active = true;
    const { approve } = prepareDesktopProjectPermission(
      () => ({
        request: { kind: 'empty', path: '/tmp/demo' },
        commit: async (assertActive) => {
          try {
            assertActive();
            return { cwd: '/tmp/demo' };
          } catch (error) {
            return {
              error: error instanceof Error ? error.message : String(error),
            };
          }
        },
      }),
      params,
      () => active,
    );
    active = false;
    const caught = await approve().catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(RequestError);
    expect((caught as RequestError).data).toEqual({
      errorKind: 'desktop_project_request',
      hint: 'The Desktop prompt is no longer active.',
    });
  });
});

describe('Desktop project prompt eligibility', () => {
  const eligibleContext: BridgeClientRequestContext = {
    localDesktopRequest: true,
    clientId: 'desktop-1',
    userPrompt: true,
  };

  it.each([
    ['eligible', true, eligibleContext, false, true],
    ['feature disabled', false, eligibleContext, false, false],
    ['blocked retry-continue', true, eligibleContext, true, false],
    ['missing context', true, undefined, false, false],
    [
      'not a local Desktop request',
      true,
      { ...eligibleContext, localDesktopRequest: undefined },
      false,
      false,
    ],
    [
      'missing client id',
      true,
      { ...eligibleContext, clientId: undefined },
      false,
      false,
    ],
    [
      'missing user prompt',
      true,
      { ...eligibleContext, userPrompt: undefined },
      false,
      false,
    ],
    [
      'channel prompt',
      true,
      { ...eligibleContext, channelPrompt: true },
      false,
      false,
    ],
    [
      'forwarded prompt source',
      true,
      {
        ...eligibleContext,
        promptSource: { sessionId: 'other', workspaceCwd: '/tmp/other' },
      },
      false,
      false,
    ],
  ] as const)('%s', (_name, enabled, context, blocked, expected) => {
    const entry: { activeDesktopProjectPrompt?: true } = {
      activeDesktopProjectPrompt: expected ? undefined : true,
    };
    resolveDesktopProjectPromptEligibility(entry, enabled, context, blocked);
    expect(entry.activeDesktopProjectPrompt).toBe(expected ? true : undefined);
  });
});

describe('isActiveDesktopProjectPrompt', () => {
  const activeEntry = (
    overrides: Partial<Record<string, unknown>> = {},
  ): BridgeClientSessionEntry =>
    ({
      clientIds: new Map([['desktop-1', 1]]),
      activeDesktopProjectPrompt: true,
      promptActive: true,
      activePromptId: 'prompt-1',
      currentApprovalMode: 'default',
      ...overrides,
    }) as unknown as BridgeClientSessionEntry;

  it('accepts the active originating Desktop prompt', () => {
    expect(
      isActiveDesktopProjectPrompt(activeEntry(), 'prompt-1', 'desktop-1'),
    ).toBe(true);
  });

  it.each([
    ['stale promptId', activeEntry(), 'prompt-0', 'desktop-1'],
    ['missing promptId', activeEntry(), undefined, 'desktop-1'],
    ['missing clientId', activeEntry(), 'prompt-1', undefined],
    [
      'unknown clientId',
      activeEntry({ clientIds: new Map() }),
      'prompt-1',
      'desktop-1',
    ],
    [
      'suspended workflow approval replaces the live client',
      activeEntry({
        suspendedWorkflowApprovalRefs: new Map([
          ['desktop-1', new Set([Symbol('approval')])],
        ]),
      }),
      'prompt-1',
      'desktop-1',
    ],
    [
      'not a Desktop project prompt',
      activeEntry({ activeDesktopProjectPrompt: undefined }),
      'prompt-1',
      'desktop-1',
    ],
    [
      'inactive prompt',
      activeEntry({ promptActive: false }),
      'prompt-1',
      'desktop-1',
    ],
    [
      'different active prompt',
      activeEntry({ activePromptId: 'prompt-2' }),
      'prompt-1',
      'desktop-1',
    ],
    [
      'cancellation broadcast for this prompt',
      activeEntry({ cancelBroadcastPromptId: 'prompt-1' }),
      'prompt-1',
      'desktop-1',
    ],
    [
      'workspace change fence',
      activeEntry({ workspaceChangeFence: 1 }),
      'prompt-1',
      'desktop-1',
    ],
    [
      'plan mode',
      activeEntry({ currentApprovalMode: 'plan' }),
      'prompt-1',
      'desktop-1',
    ],
    [
      'approval mode roundtrip in flight',
      activeEntry({ approvalModeRoundtripInFlight: true }),
      'prompt-1',
      'desktop-1',
    ],
    [
      'closing session',
      activeEntry({ closing: true }),
      'prompt-1',
      'desktop-1',
    ],
    [
      'goal turn active',
      activeEntry({ goalTurnActive: true }),
      'prompt-1',
      'desktop-1',
    ],
    [
      'background turn active',
      activeEntry({ backgroundTurn: { reason: 'background' } }),
      'prompt-1',
      'desktop-1',
    ],
  ] as const)('rejects when %s', (_name, entry, promptId, clientId) => {
    expect(
      isActiveDesktopProjectPrompt(
        entry as BridgeClientSessionEntry,
        promptId as string | undefined,
        clientId as string | undefined,
      ),
    ).toBe(false);
  });
});
