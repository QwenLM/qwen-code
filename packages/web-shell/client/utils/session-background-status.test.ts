/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  classifySessionBackgroundState,
  getSidebarBackgroundTagKeys,
  getSidebarBackgroundTagVariant,
  resolveLastChatTimestamp,
} from './session-background-status';

describe('session-background-status', () => {
  it('classifies none, background-only, and concurrent-background states', () => {
    expect(
      classifySessionBackgroundState({
        hasActivePrompt: false,
        hasRunningBackgroundTasks: false,
      }),
    ).toEqual({
      backgroundOnly: false,
      concurrentBackground: false,
      hasBackgroundTasks: false,
    });

    expect(
      classifySessionBackgroundState({
        hasActivePrompt: false,
        hasRunningBackgroundTasks: true,
      }),
    ).toEqual({
      backgroundOnly: true,
      concurrentBackground: false,
      hasBackgroundTasks: true,
    });

    expect(
      classifySessionBackgroundState({
        hasActivePrompt: true,
        hasRunningBackgroundTasks: true,
      }),
    ).toEqual({
      backgroundOnly: false,
      concurrentBackground: true,
      hasBackgroundTasks: true,
    });
  });

  it('chooses sidebar tag variants without obscuring attention or live-starting rows', () => {
    const bgOnly = classifySessionBackgroundState({
      hasActivePrompt: false,
      hasRunningBackgroundTasks: true,
    });
    const concurrent = classifySessionBackgroundState({
      hasActivePrompt: true,
      hasRunningBackgroundTasks: true,
    });

    expect(
      getSidebarBackgroundTagVariant({
        status: bgOnly,
        useActionSheet: false,
        detailed: false,
        hasAttention: false,
      }),
    ).toBe('background-only');

    expect(
      getSidebarBackgroundTagVariant({
        status: bgOnly,
        useActionSheet: true,
        detailed: false,
        hasAttention: true,
      }),
    ).toBeNull();

    expect(
      getSidebarBackgroundTagVariant({
        status: bgOnly,
        useActionSheet: false,
        detailed: true,
        hasAttention: false,
        liveStarting: true,
      }),
    ).toBeNull();

    expect(
      getSidebarBackgroundTagVariant({
        status: concurrent,
        useActionSheet: false,
        detailed: false,
        hasAttention: false,
      }),
    ).toBeNull();

    expect(
      getSidebarBackgroundTagVariant({
        status: concurrent,
        useActionSheet: true,
        detailed: false,
        hasAttention: false,
      }),
    ).toBe('concurrent');

    expect(
      getSidebarBackgroundTagVariant({
        status: concurrent,
        useActionSheet: false,
        detailed: true,
        hasAttention: false,
      }),
    ).toBe('concurrent');
  });

  it('maps sidebar background tag variants to distinct i18n keys', () => {
    expect(getSidebarBackgroundTagKeys('background-only')).toEqual({
      shortKey: 'bgStatus.sidebar.bgOnlyShort',
      ariaKey: 'bgStatus.sidebar.bgOnlyAria',
    });
    expect(getSidebarBackgroundTagKeys('concurrent')).toEqual({
      shortKey: 'bgStatus.sidebar.concurrentShort',
      ariaKey: 'bgStatus.sidebar.concurrentAria',
    });
  });

  it('prefers lastUserPromptAt over recencyAt when resolving last chat time', () => {
    expect(
      resolveLastChatTimestamp({
        lastUserPromptAt: ' 2026-12-14T08:00:00Z ',
        recencyAt: '2026-12-14T09:00:00Z',
      }),
    ).toBe('2026-12-14T08:00:00Z');

    expect(
      resolveLastChatTimestamp({
        lastUserPromptAt: '   ',
        recencyAt: '2026-12-14T09:00:00Z',
      }),
    ).toBe('2026-12-14T09:00:00Z');

    expect(
      resolveLastChatTimestamp({
        lastUserPromptAt: 'not-a-timestamp',
        recencyAt: '2026-12-14T09:00:00Z',
      }),
    ).toBe('2026-12-14T09:00:00Z');

    expect(
      resolveLastChatTimestamp({ lastUserPromptAt: 'not-a-timestamp' }),
    ).toBeUndefined();
    expect(
      resolveLastChatTimestamp({
        lastUserPromptAt: 'not-a-timestamp',
        recencyAt: 'also-not-a-timestamp',
      }),
    ).toBeUndefined();
    expect(resolveLastChatTimestamp({})).toBeUndefined();
  });
});
