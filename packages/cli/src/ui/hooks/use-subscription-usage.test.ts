/** @vitest-environment jsdom */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { useSubscriptionUsage } from './use-subscription-usage.js';

const session = vi.hoisted(() => ({
  getIdentity: vi.fn<() => string | undefined>(),
  onChange: vi.fn((_notify: () => void) => () => {}),
  getUsage: vi.fn(),
  getUserInfo: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    constructor() {
      return session;
    }
  },
}));

it('hides usage without an active subscription and drops results on sign-out', async () => {
  session.getIdentity.mockReturnValue('first');
  session.getUserInfo.mockResolvedValue({ email: 'first@example.test' });
  session.getUsage.mockResolvedValue({
    memberType: 'lite',
    remainingPercent: 0,
    lowCredits: { zeroCredits: false },
    resetAt: 1797748200000,
    status: 'PENDING',
  });
  const { result, rerender, unmount } = renderHook(
    ({ auth, selected }) => useSubscriptionUsage(auth, selected),
    { initialProps: { auth: AuthType.QWEN_OAUTH, selected: false } },
  );
  expect(result.current).toBeUndefined();
  expect(session.getUsage).not.toHaveBeenCalled();
  const auth = AuthType.QWEN_SUBSCRIPTION;
  rerender({ auth, selected: false });
  await waitFor(() =>
    expect(result.current).toContainEqual(['Remaining credits', '0%']),
  );
  expect(result.current).toContainEqual(['Subscription plan', 'Qwen Go']);
  expect(result.current).toContainEqual([
    'Estimated weekly reset',
    new Date(1797748200000).toLocaleString(),
  ]);
  rerender({ auth, selected: true });
  expect(session.getUsage).toHaveBeenCalledTimes(1);
  const notify = session.onChange.mock.calls.at(-1)![0];
  session.getIdentity.mockReturnValue('second');
  session.getUserInfo.mockRejectedValue(new Error('profile unavailable'));
  session.getUsage.mockResolvedValue({ lowCredits: { zeroCredits: true } });
  act(notify);
  await waitFor(() =>
    expect(result.current).toContainEqual([
      'Remaining credits',
      'Credits exhausted',
    ]),
  );
  expect(result.current).toContainEqual(['Account', '-']);
  const calls = session.getUsage.mock.calls.length;
  rerender({ auth, selected: false });
  expect(session.getUsage).toHaveBeenCalledTimes(calls);
  session.getIdentity.mockReturnValue(undefined);
  act(notify);
  expect(result.current).toBeUndefined();
  unmount();
});

it('refreshes expired usage when reopening the tab', async () => {
  session.getIdentity.mockReturnValue('expired');
  session.getUserInfo.mockResolvedValue({ email: 'expired@example.test' });
  session.getUsage
    .mockResolvedValueOnce({ remainingPercent: 80 })
    .mockResolvedValueOnce({ remainingPercent: 60 });
  const { result, rerender, unmount } = renderHook(
    (selected) => useSubscriptionUsage(AuthType.QWEN_SUBSCRIPTION, selected),
    { initialProps: false },
  );
  await waitFor(() =>
    expect(result.current).toContainEqual(['Remaining credits', '80%']),
  );
  const later = Date.now() + 60_001;
  const now = vi.spyOn(Date, 'now').mockReturnValue(later);
  try {
    rerender(true);
    await waitFor(() =>
      expect(result.current).toContainEqual(['Remaining credits', '60%']),
    );
  } finally {
    now.mockRestore();
    unmount();
  }
});

it('retries a failed quota request when entering Usage', async () => {
  session.getIdentity.mockReturnValue('retry');
  session.getUsage
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValue({ remainingPercent: 72 });
  session.getUserInfo.mockResolvedValue({ email: 'quota@example.test' });
  const { result, rerender, unmount } = renderHook(
    (selected) => useSubscriptionUsage(AuthType.QWEN_SUBSCRIPTION, selected),
    { initialProps: false },
  );
  await waitFor(() =>
    expect(result.current).toContainEqual(['Remaining credits', '-']),
  );
  expect(result.current).toContainEqual(['Account', 'quota@example.test']);
  rerender(true);
  await waitFor(() =>
    expect(result.current).toContainEqual(['Remaining credits', '72%']),
  );
  unmount();
});
