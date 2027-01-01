/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState } from 'react';
import {
  QwenSubscriptionSession,
  type SubscriptionUsage,
} from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { t } from '../../i18n/index.js';
import { stripAnsiAndControl } from '../../utils/stdioHelpers.js';

interface UsageDetails {
  email?: string;
  usage?: SubscriptionUsage;
}

let cache:
  | {
      identity: string;
      expires: number;
      result: Promise<UsageDetails>;
    }
  | undefined;

function loadUsage(session: QwenSubscriptionSession, identity: string) {
  if (cache?.identity === identity && cache.expires > Date.now()) {
    return cache.result;
  }
  const result = Promise.all([
    session.getUsage().catch(() => undefined),
    session.getUserInfo().catch(() => undefined),
  ]).then(([usage, profile]) => {
    if (cache?.identity === identity && (!usage || !profile)) cache = undefined;
    return { usage, email: profile?.email };
  });
  cache = { identity, expires: Date.now() + 60_000, result };
  return result;
}

export function useSubscriptionUsage(
  auth: AuthType | undefined,
  selected: boolean,
) {
  const session = useMemo(
    () =>
      auth === AuthType.QWEN_SUBSCRIPTION
        ? new QwenSubscriptionSession()
        : undefined,
    [auth],
  );
  const [identity, setIdentity] = useState(() => session?.getIdentity());
  useEffect(() => {
    const update = () => setIdentity(session?.getIdentity());
    const unsubscribe = session?.onChange(update);
    update();
    return unsubscribe;
  }, [session]);
  const [data, setData] = useState<{
    identity: string;
    details: UsageDetails;
  }>();
  const shouldLoad = selected || data?.identity !== identity;
  useEffect(() => {
    if (!session || !identity) {
      cache = undefined;
      setData(undefined);
      return;
    }
    if (!shouldLoad) return;
    let stale = false;
    void loadUsage(session, identity).then((details) => {
      if (!stale && session.getIdentity() === identity)
        setData({ identity, details });
    });
    return () => {
      stale = true;
    };
  }, [session, identity, shouldLoad]);

  if (!session || !identity) return undefined;
  if (data?.identity !== identity) return [[t('Loading...'), '']];
  const { usage, email } = data.details;
  const plan = usage?.memberType;
  const remaining = usage?.remainingPercent;
  return [
    [t('Account'), email ? stripAnsiAndControl(email) : '-'],
    [
      t('Subscription plan'),
      plan
        ? 'Qwen ' +
          stripAnsiAndControl(
            plan === 'lite'
              ? 'Go'
              : plan.charAt(0).toUpperCase() + plan.slice(1),
          )
        : '-',
    ],
    [
      t('Remaining credits'),
      usage?.lowCredits?.zeroCredits
        ? t('Credits exhausted')
        : remaining === undefined
          ? '-'
          : `${remaining}%`,
    ],
    [
      usage?.status === 'PENDING'
        ? t('Estimated weekly reset')
        : t('Weekly reset'),
      usage?.resetAt === undefined
        ? '-'
        : new Date(usage.resetAt).toLocaleString(),
    ],
  ];
}
