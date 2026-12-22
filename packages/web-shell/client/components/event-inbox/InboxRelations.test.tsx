/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { deriveSessionCards } from '../overview/overview-model';
import { indexInboxRelations } from './InboxRelations';
import { inboxRetryTarget } from './InboxRetry';

const trusted = new Set(['/a', '/b', '/c']);
const [parent] = deriveSessionCards(
  [{ sessionId: 'parent', workspaceCwd: '/a', hasTurnError: true }],
  undefined,
);
const child = { ...parent, sessionId: 'child', parentSessionId: 'parent' };
const other = { ...parent, workspaceCwd: '/b' };
const standalone = { ...parent, sourceType: 'standalone', workspaceCwd: '' };

it('prefers a local parent, keeps standalone isolated and refuses ambiguous, missing or untrusted targets', () => {
  const resolve = (...cards: (typeof parent)[]) =>
    indexInboxRelations(cards, trusted).parent(child);
  expect(resolve(other, standalone, parent)).toBe(parent);
  expect(resolve(other)).toBe(other);
  expect(resolve(other, { ...parent, workspaceCwd: '/c' })).toBeUndefined();
  expect(resolve(standalone)).toBeUndefined();
  expect(resolve({ ...other, workspaceCwd: '/unknown' })).toBeUndefined();
  expect(resolve()).toBeUndefined();
  expect(
    indexInboxRelations([standalone, parent], trusted).parent({
      ...standalone,
      sessionId: 's',
      parentSessionId: 'parent',
    }),
  ).toBe(standalone);
});

it('counts distinct owners not events or duplicate bindings, only for the same canonical PR', () => {
  const pr = {
    url: 'https://github.com/Org/Repo/pull/42',
    number: 42,
    state: 'open' as const,
  };
  const first = { ...parent, prs: [pr, pr] };
  const second = {
    ...other,
    prs: [{ ...pr, url: pr.url.toLowerCase() + '/?tab=checks#x' }],
  };
  const unrelated = {
    ...child,
    prs: [
      { ...pr, url: pr.url.replace('Repo', 'Different') },
      { ...pr, number: 41 },
    ],
  };
  const index = indexInboxRelations([first, second, unrelated], trusted);
  expect([...index.counts(first).values()]).toEqual([2]);
  expect(index.counts(unrelated).size).toBe(0);
  expect(index.canRetry(first)).toBe(false);
  expect(index.canRetry(unrelated)).toBe(true);
  expect(index.canRetry({ ...unrelated, updatedAt: 'older' })).toBe(false);
  expect(
    indexInboxRelations(
      [{ ...child, pendingPromptCount: 1 }],
      trusted,
    ).canRetry(child),
  ).toBe(false);
});

it('only retries the exact adjacent plain user turn; rejects stale or partial replay', () => {
  const base = {
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    promptId: 'p',
  };
  const user = { ...base, kind: 'user' as const, id: 'u', text: 'try me' };
  const error = {
    ...base,
    kind: 'error' as const,
    id: 'e',
    text: 'HTTP 429',
    source: 'turn_error',
  };
  expect(inboxRetryTarget([user, error])).toEqual({ user, error });
  for (const blocks of [
    [error],
    [user, error, user],
    [user, { ...error, promptId: 'q' }],
    [user, { ...error, promptId: undefined }],
    [user, { ...error, errorKind: 'loop_detected' as const }],
    [user, { ...error, code: 'goal_subscription_quota' }],
    [{ ...user, text: '!command' }, error],
    [{ ...user, meta: { source: 'background_notification' } }, error],
    [{ ...user, images: [{ data: 'x', mimeType: 'image/png' }] }, error],
    [user, { ...user, kind: 'assistant' as const }, error],
  ])
    expect(inboxRetryTarget(blocks)).toBeUndefined();
});
