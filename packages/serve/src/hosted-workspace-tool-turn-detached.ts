/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';

export const UNSUPERVISED_WORK_REFUSAL =
  'Background commands and Monitors are unavailable on this Worker. Run the command in the foreground instead.';

/**
 * A Worker that runs packages in plain process groups cannot supervise work
 * that outlives its call. On an external Workspace the Broker refuses such a
 * call, but only after it was admitted, and the Turn cannot settle that. The
 * tool declarations stay the same on every Worker, because a saved approval is
 * checked against them.
 */
export function supervisesDetachedWork(broker: HostedWorkspaceBroker): boolean {
  return (
    broker.capabilityDigest !== MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST
  );
}
