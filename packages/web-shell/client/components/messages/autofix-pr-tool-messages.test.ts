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
type Language = (typeof LANGUAGES)[number];
type Result = NonNullable<AutofixPrToolView['result']>;
type RoundAction = Extract<Result, { kind: 'round-action' }>;
type RoundFinish = Extract<Result, { kind: 'round-finish' }>;
type SyncResult = Extract<Result, { kind: 'sync' }>;
type PushResult = Extract<Result, { kind: 'push' }>;
type RerunResult = Extract<Result, { kind: 'rerun' }>;
type StatusResult = Extract<Result, { kind: 'status' }>;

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
  result: Result | null,
): AutofixPrToolView => ({ command, pr, result });

const round = (
  command: AutofixPrToolView['command'],
  action: RoundAction['action'],
  eventCount: number | null,
  extra: Partial<RoundAction> = {},
) =>
  view(command, 20820, {
    kind: 'round-action',
    action,
    eventCount,
    ...extra,
  });

const finish = (
  phase: RoundFinish['phase'],
  extra: Partial<RoundFinish> = {},
) =>
  view('round-finish', 20820, {
    kind: 'round-finish',
    phase,
    pushed: false,
    adopted: false,
    sha: null,
    replied: false,
    reason: null,
    replyErrorCode: null,
    replyErrorMessage: null,
    discardedChanges: false,
    ...extra,
  });

const push = (
  pushed: boolean,
  action: PushResult['action'] = null,
  sha: string | null = null,
) => view('push', 20820, { kind: 'push', pushed, action, sha });

const sync = (extra: Partial<SyncResult> = {}) =>
  view('sync', 20820, {
    kind: 'sync',
    synced: true,
    moved: false,
    unpushed: null,
    dropped: null,
    action: null,
    reason: null,
    discardedChanges: false,
    ...extra,
  });

const reply = (
  postedCount: number,
  skipped: number,
  resolvedCount: number,
  resolveSkippedCount: number,
) =>
  view('reply', 20820, {
    kind: 'reply',
    postedCount,
    skipped,
    resolvedCount,
    resolveSkippedCount,
  });

const rerun = (extra: Partial<RerunResult> = {}) =>
  view('rerun', 20820, {
    kind: 'rerun',
    rerun: false,
    deferred: false,
    checksCount: 0,
    action: null,
    reason: null,
    ...extra,
  });

const fixEnd = (
  agentStatus: Extract<Result, { kind: 'fix-end' }>['agentStatus'],
  lostSnapshot = false,
) => view('fix-end', 20820, { kind: 'fix-end', agentStatus, lostSnapshot });

const status = (
  pr: number | null,
  selected: StatusResult['selected'],
  extra: Partial<StatusResult> = {},
) =>
  view('status', pr, {
    kind: 'status',
    watchCount: 1,
    selected,
    needsHumanCount: 0,
    unreadableCount: 0,
    ...extra,
  });

const format = (value: AutofixPrToolView, language: Language = 'en') =>
  formatAutofixPrToolView(value, language);

const text = (value: AutofixPrToolView, language: Language = 'en') =>
  format(value, language).result;

const SHA = '685bd95ca4fba79ba0383442a2a76d83c85ed130';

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
  view('schedule', 20820, { kind: 'schedule', every: 2, repliesOff: true }),
  round('round-begin', 'fix', 13),
  round('round-begin', 'wait', 1),
  round('round-begin', 'stop', 0),
  round('snapshot', 'resync', null),
  round('round-begin', 'blocked', 2),
  round('round-begin', 'budget', null),
  round('round-begin', 'skip', null, { reason: 'fix_in_flight' }),
  finish('done', { pushed: true, sha: SHA, replied: true }),
  finish('done', { adopted: true }),
  finish('sync', { reason: 'merge conflict' }),
  finish('push', { reason: 'no commits to push' }),
  finish('discard'),
  finish('budget', { pushed: true, sha: SHA, reason: 'ran out of time' }),
  finish('reply_failed', {
    replyErrorCode: 'failed',
    replyErrorMessage: 'GraphQL: API rate limit already exceeded',
  }),
  finish('done', { replied: true, discardedChanges: true }),
  push(true, null, SHA),
  push(false, 'resync'),
  push(false, 'stop'),
  push(false, 'budget'),
  push(false),
  sync({ moved: true, unpushed: 47, dropped: 2 }),
  sync({ synced: false, action: 'merge', reason: 'merge conflict' }),
  sync({ synced: false }),
  sync({ discardedChanges: true }),
  reply(1, 0, 2, 0),
  reply(0, 3, 0, 1),
  reply(0, 0, 0, 0),
  view('ci-log', 20820, { kind: 'ci-log', jobCount: 2 }),
  view('ci-log', 20820, { kind: 'ci-log', jobCount: 1 }),
  rerun({ rerun: true, checksCount: 2 }),
  rerun({ deferred: true }),
  rerun({ action: 'resync', reason: 'head moved' }),
  rerun({ reason: 'already rerun on this head' }),
  view('cleanup', 20820, { kind: 'cleanup', removed: true }),
  view('cleanup', 20820, { kind: 'cleanup', removed: false }),
  fixEnd('completed'),
  fixEnd('failed'),
  fixEnd('cancelled'),
  fixEnd(null),
  fixEnd(null, true),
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
    status(20820, selected, {
      watchCount: 1,
      needsHumanCount: 2,
      unreadableCount: 1,
    }),
  ),
  status(null, null, { watchCount: 2, unreadableCount: 1 }),
  status(null, null, { watchCount: 0, unreadableCount: 0 }),
  view('unattended', 20820, { kind: 'unattended', alreadyAllowed: true }),
  view('unattended', 20820, { kind: 'unattended', alreadyAllowed: false }),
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
      const en = format(sample, 'en');
      expect(en.description.trim()).not.toBe('');
      for (const language of LANGUAGES) {
        const formatted = format(sample, language);
        expect(formatted.description.trim()).not.toBe('');
        if (sample.result) {
          expect(formatted.result.trim()).not.toBe('');
          if (language !== 'en') {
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

  it('formats grounded payload fields and sanitizes details', () => {
    expect(
      format(
        view('prepare', 20820, {
          kind: 'prepare',
          resumed: false,
          tookOver: false,
          mode: 'worktree',
          autonomous: true,
        }),
      ),
    ).toEqual({
      description: 'Prepare PR #20820',
      result: 'prepared · worktree · autonomous',
    });
    expect(text(round('round-begin', 'wait', 1))).toBe('waiting · 1 event');
    expect(
      text(finish('done', { pushed: true, sha: SHA, replied: true })),
    ).toBe('pushed 685bd95 · replied');
    expect(
      text(finish('done', { replied: true, discardedChanges: true })),
    ).toBe('not pushed · discarded uncommitted changes · replied');
    expect(text(sync({ discardedChanges: true }))).toBe(
      'synced · discarded uncommitted changes',
    );
    expect(text(fixEnd(null, true))).toBe('snapshot lost');
    expect(text(view('round-begin', 20820, { kind: 'cancelled' }))).toBe(
      'cancelled',
    );
    const longError = view('push', 20820, {
      kind: 'error',
      code: 'failed',
      message: `bad\n${'x'.repeat(300)}`,
    });
    expect(text(longError)).toMatch(/^refused \(failed\): bad x{100,}…$/);
    expect(text(longError, 'zh-CN')).toMatch(/^已拒绝（failed）：bad /);
    expect(
      text(
        view('push', 20820, {
          kind: 'error',
          code: null,
          message: 'ok\u202Egnp.exe',
        }),
      ),
    ).toBe('failed: okgnp.exe');
    expect(
      text(
        view('push', 20820, {
          kind: 'error',
          code: 'x\u202Egnp.exe',
          message: 'm',
        }),
      ),
    ).toBe('refused (xgnp.exe): m');
    expect(text(push(true, null, '\u202Eabcdefg'))).toBe('pushed abcdefg');
    expect(
      text(
        view('push', 20820, {
          kind: 'error',
          code: null,
          message: `${'a'.repeat(118)}😀tail`,
        }),
      ),
    ).toMatch(/😀…$/);
    expect(
      text(
        round('round-begin', 'blocked', null, {
          reason: 'merge conflict',
          autoDiscarded: true,
          dropped: 2,
          unpushed: 1,
          abandonedFix: true,
        }),
      ),
    ).toBe(
      'blocked · worktree changes discarded automatically · 2 dropped · 1 unpushed · abandoned fix discarded: merge conflict',
    );
    expect(
      text(
        finish('done', {
          pushed: true,
          sha: SHA,
          replied: true,
          discardedChanges: true,
          dropped: 2,
          reachedMaxPushes: true,
          resolveRetryError: 'timeout',
        }),
      ),
    ).toBe(
      'pushed 685bd95 · discarded uncommitted changes · 2 dropped · max pushes reached · resolve retry failed: timeout · replied',
    );
    expect(
      text(
        sync({
          synced: false,
          dropped: 2,
          action: 'merge',
          reason: 'merge conflict',
        }),
      ),
    ).toBe('needs merge · 2 dropped: merge conflict');
    expect(text(status(20820, 'missing', { unreadableCount: 1 }))).toBe(
      'no watch · unreadable: 1',
    );
    expect(
      text(round('snapshot', 'skip', null, { reason: 'fix_in_flight' })),
    ).toBe('skipped: fix_in_flight');
  });

  it('formats localized action headers and status labels', () => {
    const fix = round('round-begin', 'fix', 13);
    expect(format(fix, 'zh-CN')).toEqual({
      description: '轮次检查 PR #20820',
      result: '需要修复 · 13 个事件',
    });
    expect(format(fix, 'zh-TW')).toEqual({
      description: '輪次檢查 PR #20820',
      result: '需要修復 · 13 個事件',
    });
    expect(
      text(status(null, null, { watchCount: 2, unreadableCount: 0 })),
    ).toBe('2 watches');
    expect(text(status(20820, 'missing', { unreadableCount: 0 }))).toBe(
      'no watch',
    );
    expect(text(view('attended', 20820, { kind: 'attended' }))).toBe(
      'fixes require approval',
    );
  });
});
