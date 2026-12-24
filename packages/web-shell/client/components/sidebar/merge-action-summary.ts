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
): DaemonSessionSummary {
  const before = Date.parse(previous.updatedAt ?? '');
  const after = Date.parse(incoming.updatedAt ?? '');
  const [session, other] =
    Number.isFinite(before) && (!Number.isFinite(after) || before > after)
      ? [previous, incoming]
      : [incoming, previous];
  const candidates = other.prs;
  if (!session.prs?.length || !candidates?.length) return session;

  // Session mtime determines bindings, not the freshness of a PR poll.
  const prs = session.prs.map((pr) => {
    const key = normalizePrUrlKey(pr.url);
    const match =
      key && candidates.find((p) => normalizePrUrlKey(p.url) === key);
    if (!match || !isPrOpenForAutofix(pr.state)) return pr;
    if (!isPrOpenForAutofix(match.state)) return { ...pr, state: match.state };
    if (!match.activity) return pr;
    return { ...pr, activity: mergeActionActivity([pr, match]).activity };
  });
  return { ...session, prs };
}
