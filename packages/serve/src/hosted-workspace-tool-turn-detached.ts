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
 * Whether the Broker pulls the output of background work from this Worker. An
 * external Worker cannot reach the publisher of the Harness.
 */
export function pullsDetachedWork(broker: HostedWorkspaceBroker): boolean {
  return (
    broker.capabilityDigest === MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST
  );
}

/**
 * An external Worker declares whether it supervises work that outlives its
 * call. Without that the Broker refuses such a call, but only after it was
 * admitted, and the Turn cannot settle that. The tool declarations stay the
 * same on every Worker, because a saved approval is checked against them.
 */
export function supervisesDetachedWork(broker: HostedWorkspaceBroker): boolean {
  return !pullsDetachedWork(broker) || broker.backgroundWork;
}
