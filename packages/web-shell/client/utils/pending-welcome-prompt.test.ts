/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  createPendingWelcomePrompt,
  resolveActivePendingWelcomePrompt,
  shouldShowPendingWelcomePrompt,
} from './pending-welcome-prompt';

describe('pending-welcome-prompt', () => {
  it('allows normal text or attachment prompts on an idle welcome page', () => {
    expect(
      shouldShowPendingWelcomePrompt({
        startedWithoutSession: true,
        preserveComposer: false,
        hasInFlightCreate: false,
        text: 'Hello',
      }),
    ).toBe(true);
    expect(
      shouldShowPendingWelcomePrompt({
        startedWithoutSession: true,
        preserveComposer: false,
        hasInFlightCreate: false,
        text: '   ',
        files: [{ name: 'a.txt', text: 'x', media_type: 'text/plain' }],
      }),
    ).toBe(true);
  });

  it('rejects slash/shell commands, retries, overload pauses, and non-welcome sends', () => {
    const base = {
      startedWithoutSession: true,
      preserveComposer: false,
      hasInFlightCreate: false,
      text: 'Hello',
    };
    expect(
      shouldShowPendingWelcomePrompt({ ...base, startedWithoutSession: false }),
    ).toBe(false);
    expect(
      shouldShowPendingWelcomePrompt({ ...base, preserveComposer: true }),
    ).toBe(false);
    expect(shouldShowPendingWelcomePrompt({ ...base, retry: true })).toBe(
      false,
    );
    expect(
      shouldShowPendingWelcomePrompt({ ...base, optimisticUserMessage: false }),
    ).toBe(false);
    expect(
      shouldShowPendingWelcomePrompt({ ...base, hasInFlightCreate: true }),
    ).toBe(false);
    expect(
      shouldShowPendingWelcomePrompt({ ...base, overloadPaused: true }),
    ).toBe(false);
    expect(shouldShowPendingWelcomePrompt({ ...base, text: ' /help' })).toBe(
      false,
    );
    expect(shouldShowPendingWelcomePrompt({ ...base, text: ' !ls' })).toBe(
      false,
    );
    expect(shouldShowPendingWelcomePrompt({ ...base, text: '！ls' })).toBe(
      false,
    );
    expect(
      shouldShowPendingWelcomePrompt({
        ...base,
        text: '！ls',
        shellCommandEnabled: false,
      }),
    ).toBe(true);
    expect(
      shouldShowPendingWelcomePrompt({
        ...base,
        text: '！quoted\nsecond line',
        shellCommandEnabled: true,
      }),
    ).toBe(true);
    expect(
      shouldShowPendingWelcomePrompt({
        ...base,
        text: '!quoted\nsecond line',
        shellCommandEnabled: true,
      }),
    ).toBe(true);
    expect(
      shouldShowPendingWelcomePrompt({
        ...base,
        text: '!ls',
        shellCommandEnabled: true,
      }),
    ).toBe(false);
    expect(shouldShowPendingWelcomePrompt({ ...base, text: '   ' })).toBe(
      false,
    );
  });

  it('resolves only while matching sourceVersion, workspace, session allocation, and empty transcript', () => {
    const token = Symbol('p');
    const pending = createPendingWelcomePrompt({
      token,
      sourceVersion: 3,
      workspaceCwd: '/ws/a',
      text: 'Hi',
      now: 1234,
    });
    expect(pending.message).toMatchObject({
      id: 'pending-welcome-user',
      role: 'user',
      content: 'Hi',
      timestamp: 1234,
    });

    const baseArgs = {
      pending,
      managedMode: false,
      currentSourceVersion: 3,
      currentWorkspaceCwd: '/ws/a',
      currentSessionId: undefined as string | undefined,
      projectedMessageCount: 0,
    };
    expect(resolveActivePendingWelcomePrompt(baseArgs)).toBe(pending);
    expect(
      resolveActivePendingWelcomePrompt({ ...baseArgs, managedMode: true }),
    ).toBeNull();
    expect(
      resolveActivePendingWelcomePrompt({
        ...baseArgs,
        currentSourceVersion: 4,
      }),
    ).toBeNull();
    expect(
      resolveActivePendingWelcomePrompt({
        ...baseArgs,
        currentWorkspaceCwd: '/ws/b',
      }),
    ).toBeNull();
    expect(
      resolveActivePendingWelcomePrompt({
        ...baseArgs,
        projectedMessageCount: 1,
      }),
    ).toBeNull();
    expect(
      resolveActivePendingWelcomePrompt({
        ...baseArgs,
        currentSessionId: 's-other',
      }),
    ).toBeNull();

    const allocated = { ...pending, allocatedSessionId: 's-1' };
    expect(
      resolveActivePendingWelcomePrompt({
        ...baseArgs,
        pending: allocated,
        currentSessionId: 's-1',
      }),
    ).toBe(allocated);
    expect(
      resolveActivePendingWelcomePrompt({
        ...baseArgs,
        pending: allocated,
        currentSessionId: 's-2',
      }),
    ).toBeNull();
  });
});
