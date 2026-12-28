/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import type { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';

/** The background lane of a Session, which outlives its Turns. */
interface DetachedLane {
  capabilityDigest?: string;
}

/**
 * A Worker that runs packages in plain process groups cannot supervise work
 * that outlives its call. On an external Workspace the Broker refuses such a
 * call, but only after it was admitted, and the Turn cannot settle that.
 */
export function supervisesDetachedWork(lane: DetachedLane | undefined) {
  return (
    lane?.capabilityDigest !== MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST
  );
}

/** Asks once per Session, and not at all once the Runtime is warm. */
export async function learnCapability(
  lane: DetachedLane | undefined,
  broker: HostedWorkspaceBroker,
): Promise<void> {
  if (!lane || lane.capabilityDigest !== undefined) return;
  await broker.resolveCapabilities();
  lane.capabilityDigest = broker.capabilityDigest;
}

export function asksForDetachedWork(call: ToolCallRequestInfo): boolean {
  return (
    call.name === 'monitor' ||
    (call.name === 'run_shell_command' && !!call.args['is_background'])
  );
}
