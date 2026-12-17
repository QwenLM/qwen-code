/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import type { AutofixPrToolView } from './autofix-pr-tool';
import { AUTOFIX_PR_TOOL_COMMANDS } from './autofix-pr-tool';
import {
  AUTOFIX_PR_TOOL_MESSAGES,
  formatAutofixPrToolView,
} from './autofix-pr-tool-messages';

const LANGUAGES = ['en', 'zh-CN', 'zh-TW', 'ru', 'ar'] as const;

function shapeOf(value: unknown): unknown {
  if (typeof value === 'function') return 'function';
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, nested]) => [key, shapeOf(nested)]),
    );
  }
  return typeof value;
}

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(value);
  } else if (value !== null && typeof value === 'object') {
    for (const nested of Object.values(value)) collectStrings(nested, out);
  }
  return out;
}

const view = (
  command: AutofixPrToolView['command'],
  pr: number | null,
  result: AutofixPrToolView['result'],
): AutofixPrToolView => ({ command, pr, result });

const SAMPLE_VIEWS: AutofixPrToolView[] = [
  ...AUTOFIX_PR_TOOL_COMMANDS.map((command) => view(command, 20820, null)),
  view('prepare', 20820, {
    kind: 'prepare',
    resumed: false,
    tookOver: false,
    mode: 'worktree',
    autonomous: true,
  }),
  view('prepare', 20820, {
    kind: 'prepare',
    resumed: true,
    tookOver: true,
    mode: 'in_place',
    autonomous: false,
  }),
  view('schedule', 20820, {
    kind: 'schedule',
    every: 2,
    repliesOff: true,
  }),
  view('round-begin', 20820, {
    kind: 'round-action',
    action: 'fix',
    eventCount: 13,
  }),
  view('round-begin', 20820, {
    kind: 'round-action',
    action: 'wait',
    eventCount: 1,
  }),
  view('round-begin', 20820, {
    kind: 'round-action',
    action: 'stop',
    eventCount: 0,
  }),
  view('snapshot', 20820, {
    kind: 'round-action',
    action: 'resync',
    eventCount: null,
  }),
  view('round-begin', 20820, {
    kind: 'round-action',
    action: 'blocked',
    eventCount: 2,
  }),
  view('round-begin', 20820, {
    kind: 'round-action',
    action: 'budget',
    eventCount: null,
  }),
  view('round-finish', 20820, {
    kind: 'round-finish',
    phase: 'done',
    pushed: true,
    adopted: false,
    sha: '685bd95ca4fba79ba0383442a2a76d83c85ed130',
    replied: true,
    reason: null,
    replyErrorCode: null,
    replyErrorMessage: null,
    discardedChanges: false,
  }),
  view('round-finish', 20820, {
    kind: 'round-finish',
    phase: 'done',
    pushed: false,
    adopted: true,
    sha: null,
    replied: false,
    reason: null,
    replyErrorCode: null,
    replyErrorMessage: null,
    discardedChanges: false,
  }),
  view('round-finish', 20820, {
    kind: 'round-finish',
    phase: 'sync',
    pushed: false,
    adopted: false,
    sha: null,
    replied: false,
    reason: 'merge conflict',
    replyErrorCode: null,
    replyErrorMessage: null,
    discardedChanges: false,
  }),
  view('round-finish', 20820, {
    kind: 'round-finish',
    phase: 'push',
    pushed: false,
    adopted: false,
    sha: null,
    replied: false,
    reason: 'no commits to push',
    replyErrorCode: null,
    replyErrorMessage: null,
    discardedChanges: false,
  }),
  view('round-finish', 20820, {
    kind: 'round-finish',
    phase: 'discard',
    pushed: false,
    adopted: false,
    sha: null,
    replied: false,
    reason: null,
    replyErrorCode: null,
    replyErrorMessage: null,
    discardedChanges: false,
  }),
  view('round-finish', 20820, {
    kind: 'round-finish',
    phase: 'budget',
    pushed: true,
    adopted: false,
    sha: '685bd95ca4fba79ba0383442a2a76d83c85ed130',
    replied: false,
    reason: 'ran out of time',
    replyErrorCode: null,
    replyErrorMessage: null,
    discardedChanges: false,
  }),
  view('round-finish', 20820, {
    kind: 'round-finish',
    phase: 'reply_failed',
    pushed: false,
    adopted: false,
    sha: null,
    replied: false,
    reason: null,
    replyErrorCode: 'failed',
    replyErrorMessage: 'GraphQL: API rate limit already exceeded',
    discardedChanges: false,
  }),
  view('round-finish', 20820, {
    kind: 'round-finish',
    phase: 'done',
    pushed: false,
    adopted: false,
    sha: null,
    replied: true,
    reason: null,
    replyErrorCode: null,
    replyErrorMessage: null,
    discardedChanges: true,
  }),
  view('push', 20820, {
    kind: 'push',
    pushed: true,
    action: null,
    sha: '685bd95ca4fba79ba0383442a2a76d83c85ed130',
  }),
  view('push', 20820, {
    kind: 'push',
    pushed: false,
    action: 'resync',
    sha: null,
  }),
  view('push', 20820, {
    kind: 'push',
    pushed: false,
    action: 'stop',
    sha: null,
  }),
  view('push', 20820, {
    kind: 'push',
    pushed: false,
    action: 'budget',
    sha: null,
  }),
  view('push', 20820, {
    kind: 'push',
    pushed: false,
    action: null,
    sha: null,
  }),
  view('sync', 20820, {
    kind: 'sync',
    synced: true,
    moved: true,
    unpushed: 47,
    dropped: 2,
    action: null,
    reason: null,
    discardedChanges: false,
  }),
  view('sync', 20820, {
    kind: 'sync',
    synced: false,
    moved: false,
    unpushed: null,
    dropped: null,
    action: 'merge',
    reason: 'merge conflict',
    discardedChanges: false,
  }),
  view('sync', 20820, {
    kind: 'sync',
    synced: false,
    moved: false,
    unpushed: null,
    dropped: null,
    action: null,
    reason: null,
    discardedChanges: false,
  }),
  view('sync', 20820, {
    kind: 'sync',
    synced: true,
    moved: false,
    unpushed: null,
    dropped: null,
    action: null,
    reason: null,
    discardedChanges: true,
  }),
  view('reply', 20820, {
    kind: 'reply',
    postedCount: 1,
    skipped: 0,
    resolvedCount: 2,
    resolveSkippedCount: 0,
  }),
  view('reply', 20820, {
    kind: 'reply',
    postedCount: 0,
    skipped: 3,
    resolvedCount: 0,
    resolveSkippedCount: 1,
  }),
  view('reply', 20820, {
    kind: 'reply',
    postedCount: 0,
    skipped: 0,
    resolvedCount: 0,
    resolveSkippedCount: 0,
  }),
  view('ci-log', 20820, { kind: 'ci-log', jobCount: 2 }),
  view('ci-log', 20820, { kind: 'ci-log', jobCount: 1 }),
  view('rerun', 20820, {
    kind: 'rerun',
    rerun: true,
    deferred: false,
    checksCount: 2,
    action: null,
    reason: null,
  }),
  view('rerun', 20820, {
    kind: 'rerun',
    rerun: false,
    deferred: true,
    checksCount: 0,
    action: null,
    reason: null,
  }),
  view('rerun', 20820, {
    kind: 'rerun',
    rerun: false,
    deferred: false,
    checksCount: 0,
    action: 'resync',
    reason: 'head moved',
  }),
  view('rerun', 20820, {
    kind: 'rerun',
    rerun: false,
    deferred: false,
    checksCount: 0,
    action: null,
    reason: 'already rerun on this head',
  }),
  view('cleanup', 20820, { kind: 'cleanup', removed: true }),
  view('cleanup', 20820, { kind: 'cleanup', removed: false }),
  view('fix-end', 20820, {
    kind: 'fix-end',
    agentStatus: 'completed',
    lostSnapshot: false,
  }),
  view('fix-end', 20820, {
    kind: 'fix-end',
    agentStatus: 'failed',
    lostSnapshot: false,
  }),
  view('fix-end', 20820, {
    kind: 'fix-end',
    agentStatus: 'cancelled',
    lostSnapshot: false,
  }),
  view('fix-end', 20820, {
    kind: 'fix-end',
    agentStatus: null,
    lostSnapshot: false,
  }),
  view('fix-end', 20820, {
    kind: 'fix-end',
    agentStatus: null,
    lostSnapshot: true,
  }),
  view('round-begin', 20820, { kind: 'cancelled' }),
  ...(
    [
      'needsHuman',
      'ended',
      'merged',
      'closed',
      'fixing',
      'watching',
      'notScheduled',
      'missing',
      'unreadable',
    ] as const
  ).map((selected) =>
    view('status', 20820, {
      kind: 'status',
      watchCount: 1,
      selected,
      needsHumanCount: 2,
      unreadableCount: 1,
    }),
  ),
  view('status', null, {
    kind: 'status',
    watchCount: 2,
    selected: null,
    needsHumanCount: 0,
    unreadableCount: 1,
  }),
  view('status', null, {
    kind: 'status',
    watchCount: 0,
    selected: null,
    needsHumanCount: 0,
    unreadableCount: 0,
  }),
  view('unattended', 20820, {
    kind: 'unattended',
    alreadyAllowed: true,
  }),
  view('unattended', 20820, {
    kind: 'unattended',
    alreadyAllowed: false,
  }),
  view('attended', 20820, { kind: 'attended' }),
  view('push', 20820, {
    kind: 'error',
    code: 'failed',
    message: 'GraphQL: API rate limit already exceeded',
  }),
  view('prepare', 20820, { kind: 'error', code: null, message: null }),
  view('sync', 20820, {
    kind: 'error',
    code: 'worktree_dirty',
    message: `dirty\n${'x'.repeat(300)}`,
  }),
];

describe('autofix_pr tool messages', () => {
  it('defines the same five-language shape directly', () => {
    const english = shapeOf(AUTOFIX_PR_TOOL_MESSAGES.en);
    for (const language of LANGUAGES) {
      expect(
        `${language}:${JSON.stringify(shapeOf(AUTOFIX_PR_TOOL_MESSAGES[language]))}`,
      ).toBe(`${language}:${JSON.stringify(english)}`);
    }
    expect(Object.keys(AUTOFIX_PR_TOOL_MESSAGES.en.actions).sort()).toEqual(
      [...AUTOFIX_PR_TOOL_COMMANDS].sort(),
    );
  });

  it('translates every action away from English and keeps zh-TW free of simplified glyphs', () => {
    for (const command of AUTOFIX_PR_TOOL_COMMANDS) {
      const en = AUTOFIX_PR_TOOL_MESSAGES.en.actions[command];
      for (const language of LANGUAGES) {
        const localized = AUTOFIX_PR_TOOL_MESSAGES[language].actions[command];
        expect(localized.trim()).not.toBe('');
        if (language !== 'en') {
          expect(localized).not.toBe(en);
        }
      }
    }
    const staticZhTw = collectStrings(AUTOFIX_PR_TOOL_MESSAGES['zh-TW']);
    expect(staticZhTw.length).toBeGreaterThan(30);
    for (const text of staticZhTw) {
      expect(text).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  });

  it('formats every sample view in every language without simplified glyphs in zh-TW', () => {
    for (const sample of SAMPLE_VIEWS) {
      const en = formatAutofixPrToolView(sample, 'en');
      expect(en.description.trim()).not.toBe('');
      for (const language of LANGUAGES) {
        const formatted = formatAutofixPrToolView(sample, language);
        expect(formatted.description.trim()).not.toBe('');
        if (sample.result) {
          expect(formatted.result.trim()).not.toBe('');
          if (
            language === 'zh-CN' ||
            language === 'zh-TW' ||
            language === 'ru' ||
            language === 'ar'
          ) {
            expect(formatted.result).not.toBe(en.result);
          }
        }
        if (language === 'zh-TW') {
          expect(`${formatted.description} ${formatted.result}`).not.toMatch(
            SIMPLIFIED_ONLY_GLYPHS,
          );
        }
      }
    }
  });

  it('formats the biographical payload fields with grounded units and truncated SHAs', () => {
    expect(
      formatAutofixPrToolView(
        view('prepare', 20820, {
          kind: 'prepare',
          resumed: false,
          tookOver: false,
          mode: 'worktree',
          autonomous: true,
        }),
        'en',
      ),
    ).toEqual({
      description: 'Prepare PR #20820',
      result: 'prepared · worktree · autonomous',
    });

    expect(
      formatAutofixPrToolView(
        view('round-begin', 20820, {
          kind: 'round-action',
          action: 'wait',
          eventCount: 1,
        }),
        'en',
      ).result,
    ).toBe('waiting · 1 event');

    expect(
      formatAutofixPrToolView(
        view('round-finish', 20820, {
          kind: 'round-finish',
          phase: 'done',
          pushed: true,
          adopted: false,
          sha: '685bd95ca4fba79ba0383442a2a76d83c85ed130',
          replied: true,
          reason: null,
          replyErrorCode: null,
          replyErrorMessage: null,
          discardedChanges: false,
        }),
        'en',
      ).result,
    ).toBe('pushed 685bd95 · replied');

    expect(
      formatAutofixPrToolView(
        view('round-finish', 20820, {
          kind: 'round-finish',
          phase: 'done',
          pushed: false,
          adopted: false,
          sha: null,
          replied: true,
          reason: null,
          replyErrorCode: null,
          replyErrorMessage: null,
          discardedChanges: true,
        }),
        'en',
      ).result,
    ).toBe('not pushed · discarded uncommitted changes · replied');
    expect(
      formatAutofixPrToolView(
        view('sync', 20820, {
          kind: 'sync',
          synced: true,
          moved: false,
          unpushed: null,
          dropped: null,
          action: null,
          reason: null,
          discardedChanges: true,
        }),
        'en',
      ).result,
    ).toBe('synced · discarded uncommitted changes');
    expect(
      formatAutofixPrToolView(
        view('fix-end', 20820, {
          kind: 'fix-end',
          agentStatus: null,
          lostSnapshot: true,
        }),
        'en',
      ).result,
    ).toBe('snapshot lost');
    expect(
      formatAutofixPrToolView(
        view('round-begin', 20820, { kind: 'cancelled' }),
        'en',
      ).result,
    ).toBe('cancelled');

    expect(
      formatAutofixPrToolView(
        view('push', 20820, {
          kind: 'error',
          code: 'failed',
          message: `bad\n${'x'.repeat(300)}`,
        }),
        'en',
      ).result,
    ).toMatch(/^refused \(failed\): bad x{100,}…$/);
    expect(
      formatAutofixPrToolView(
        view('push', 20820, {
          kind: 'error',
          code: 'failed',
          message: `bad\n${'x'.repeat(300)}`,
        }),
        'zh-CN',
      ).result,
    ).toMatch(/^已拒绝（failed）：bad /);
    expect(
      formatAutofixPrToolView(
        view('push', 20820, {
          kind: 'error',
          code: null,
          message: 'ok\u202Egnp.exe',
        }),
        'en',
      ).result,
    ).toBe('failed: okgnp.exe');
    expect(
      formatAutofixPrToolView(
        view('push', 20820, {
          kind: 'error',
          code: 'x\u202Egnp.exe',
          message: 'm',
        }),
        'en',
      ).result,
    ).toBe('refused (xgnp.exe): m');
    expect(
      formatAutofixPrToolView(
        view('push', 20820, {
          kind: 'push',
          pushed: true,
          action: null,
          sha: '\u202Eabcdefg',
        }),
        'en',
      ).result,
    ).toBe('pushed abcdefg');
    expect(
      formatAutofixPrToolView(
        view('push', 20820, {
          kind: 'error',
          code: null,
          message: `${'a'.repeat(118)}😀tail`,
        }),
        'en',
      ).result,
    ).toMatch(/😀…$/);
    expect(
      formatAutofixPrToolView(
        view('round-begin', 20820, {
          kind: 'round-action',
          action: 'blocked',
          eventCount: null,
          reason: 'merge conflict',
          autoDiscarded: true,
          dropped: 2,
          unpushed: 1,
          abandonedFix: true,
        }),
        'en',
      ).result,
    ).toBe(
      'blocked · worktree changes discarded automatically · 2 dropped · 1 unpushed · abandoned fix discarded: merge conflict',
    );
    expect(
      formatAutofixPrToolView(
        view('round-finish', 20820, {
          kind: 'round-finish',
          phase: 'done',
          pushed: true,
          adopted: false,
          sha: '685bd95ca4fba79ba0383442a2a76d83c85ed130',
          replied: true,
          reason: null,
          replyErrorCode: null,
          replyErrorMessage: null,
          discardedChanges: true,
          dropped: 2,
          reachedMaxPushes: true,
          resolveRetryError: 'timeout',
        }),
        'en',
      ).result,
    ).toBe(
      'pushed 685bd95 · discarded uncommitted changes · 2 dropped · max pushes reached · resolve retry failed: timeout · replied',
    );
    expect(
      formatAutofixPrToolView(
        view('sync', 20820, {
          kind: 'sync',
          synced: false,
          moved: false,
          unpushed: null,
          dropped: 2,
          action: 'merge',
          reason: 'merge conflict',
          discardedChanges: false,
        }),
        'en',
      ).result,
    ).toBe('needs merge · 2 dropped: merge conflict');
    expect(
      formatAutofixPrToolView(
        view('status', 20820, {
          kind: 'status',
          selected: 'missing',
          needsHumanCount: 0,
          watchCount: 0,
          endedCount: 0,
          stoppedCount: 0,
          fixCount: 0,
          fixingCount: 0,
          watch: null,
          readOnly: false,
          unwritable: false,
          unreadableCount: 1,
        }),
        'en',
      ).result,
    ).toBe('no watch · unreadable: 1');
    expect(
      formatAutofixPrToolView(
        view('snapshot', 20820, {
          kind: 'round-action',
          action: 'skip',
          eventCount: null,
          reason: 'fix_in_flight',
        }),
        'en',
      ).result,
    ).toBe('skipped: fix_in_flight');
  });

  it('formats localized action headers and status labels', () => {
    expect(
      formatAutofixPrToolView(
        view('round-begin', 20820, {
          kind: 'round-action',
          action: 'fix',
          eventCount: 13,
        }),
        'zh-CN',
      ),
    ).toEqual({
      description: '轮次检查 PR #20820',
      result: '需要修复 · 13 个事件',
    });
    expect(
      formatAutofixPrToolView(
        view('round-begin', 20820, {
          kind: 'round-action',
          action: 'fix',
          eventCount: 13,
        }),
        'zh-TW',
      ),
    ).toEqual({
      description: '輪次檢查 PR #20820',
      result: '需要修復 · 13 個事件',
    });
    expect(
      formatAutofixPrToolView(
        view('status', null, {
          kind: 'status',
          watchCount: 2,
          selected: null,
          needsHumanCount: 0,
          unreadableCount: 0,
        }),
        'en',
      ).result,
    ).toBe('2 watches');
    expect(
      formatAutofixPrToolView(
        view('status', 20820, {
          kind: 'status',
          watchCount: 1,
          selected: 'missing',
          needsHumanCount: 0,
          unreadableCount: 0,
        }),
        'en',
      ).result,
    ).toBe('no watch');
    expect(
      formatAutofixPrToolView(
        view('attended', 20820, { kind: 'attended' }),
        'en',
      ).result,
    ).toBe('fixes require approval');
  });
});
