/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionPrInfo } from '@qwen-code/acp-bridge/bridgeTypes';
import { sessionPrSourceAuthority } from '@qwen-code/qwen-code-core/services/session-pr-service.js';

export function mergeSummaryPrOverLive(
  liveEntry: SessionPrInfo,
  p: SessionPrInfo,
): SessionPrInfo {
  const liveBase = { ...liveEntry };
  delete liveBase.dependsOnPrs;
  delete liveBase.dependsOnPrsUpdatedAt;
  if (
    p.source !== undefined &&
    sessionPrSourceAuthority(p.source) >
      sessionPrSourceAuthority(liveEntry.source)
  ) {
    liveBase.source = p.source;
  }
  const role =
    liveEntry.role === 'review' || liveEntry.role === 'verify'
      ? liveEntry.role
      : (p.role ?? liveEntry.role);
  if (role !== undefined) liveBase.role = role;
  else delete liveBase.role;
  const deliveryEligible =
    (liveBase.source === 'create' || liveBase.source === 'worktree') &&
    role !== 'review' &&
    role !== 'verify';
  const includeDependencies = p.dependsOnPrs !== undefined && deliveryEligible;
  return {
    ...liveBase,
    ...(includeDependencies
      ? {
          dependsOnPrs: p.dependsOnPrs,
          // The wire guard requires the canonical pull URL beside an edge;
          // a non-canonical live spelling would drop the binding.
          url: p.url,
        }
      : {}),
    ...(deliveryEligible && p.dependsOnPrsUpdatedAt
      ? { dependsOnPrsUpdatedAt: p.dependsOnPrsUpdatedAt }
      : {}),
    ...(p.state ? { state: p.state } : {}),
    ...(p.activity ? { activity: p.activity } : {}),
    ...(p.issues ? { issues: p.issues } : {}),
    // Daemon-derived like activity and issues: the sweep writes them to the
    // sidecar only, so a live binding without them publishes the sidecar copy.
    ...(p.headRefName ? { headRefName: p.headRefName } : {}),
    ...(p.baseRefName ? { baseRefName: p.baseRefName } : {}),
  };
}
