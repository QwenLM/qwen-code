/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonCapabilities } from '@qwen-code/sdk/daemon';
import type { ManagedAgentProvider } from '../components/managed/managed-agent-provider';

const bindings = new WeakMap<ManagedAgentProvider, string>();

export function bindManagedBootProvider(
  provider: ManagedAgentProvider,
  binding: unknown,
) {
  if (typeof binding === 'string' && binding.trim()) {
    bindings.set(provider, binding);
  }
}

export function managedSendBinding(
  provider: ManagedAgentProvider | undefined,
  capabilities:
    | Pick<DaemonCapabilities, 'features' | 'managedSubSessionBinding'>
    | undefined,
  client: { supportsManagedSubSessionSend?: boolean },
): string | undefined {
  const binding = provider && bindings.get(provider);
  return binding &&
    client.supportsManagedSubSessionSend === true &&
    binding === capabilities?.managedSubSessionBinding &&
    capabilities.features.includes('session_sub_session_send') &&
    capabilities.features.includes('session_sub_session_send_managed')
    ? binding
    : undefined;
}
