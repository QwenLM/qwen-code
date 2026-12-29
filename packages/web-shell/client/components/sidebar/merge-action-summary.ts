/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  isPrOpenForAutofix,
  normalizePrUrlKey,
} from '../../utils/autofixPrWatches';
import { mergeActionActivity } from './session-action-queue';

export function mergeActionSummary(
  previous: DaemonSessionSummary,
  incoming: DaemonSessionSummary,
  bindingSource?: 'previous' | 'incoming' | 'server',
): DaemonSessionSummary {
  const before = Date.parse(previous.updatedAt ?? '');
  const after = Date.parse(incoming.updatedAt ?? '');
  const session =
    Number.isFinite(before) && (!Number.isFinite(after) || before > after)
      ? previous
      : incoming;
  // Bindings are persisted separately. Only an explicit list can replace them.
  const preferred =
    bindingSource === 'previous'
      ? previous
      : bindingSource
        ? incoming
        : session;
  const candidates = preferred === previous ? incoming.prs : previous.prs;
  const bindings = preferred.prs ?? candidates;
  if (!preferred.prs?.length || !candidates?.length)
    return bindings === session.prs ? session : { ...session, prs: bindings };

  const prs = preferred.prs.map((pr) => {
    const key = normalizePrUrlKey(pr.url);
    const match =
      key && candidates.find((p) => normalizePrUrlKey(p.url) === key);
    if (!match || !isPrOpenForAutofix(pr.state)) return pr;
    // Only ordered server reads can confirm a reopen, not sidebar churn.
    if (
      match.state === 'closed' &&
      pr.state === 'open' &&
      (bindingSource === 'server' || bindingSource === 'previous')
    )
      return pr;
    if (!isPrOpenForAutofix(match.state)) return { ...pr, state: match.state };
    if (!match.activity) return pr;
    return { ...pr, activity: mergeActionActivity([pr, match]).activity };
  });
  return { ...session, prs };
}
