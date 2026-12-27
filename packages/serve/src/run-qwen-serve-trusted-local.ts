/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface ServeFeatureOptions {
  executionSandboxEnabled?: boolean;
  channelsDisabled?: boolean;
}

export function channelsError(): Error {
  return Object.assign(
    new Error('Channels are disabled in trusted-local Managed mode.'),
    { code: 'channel_worker_not_enabled' },
  );
}

function hasConfiguredChannels(
  bootChannels: unknown,
  startupWorkspaces: ReadonlyArray<{ workspaceCwd: string }>,
  loadChannels: (workspaceCwd: string) => unknown,
): boolean {
  const requested = (raw: unknown): boolean =>
    raw !== undefined && !(Array.isArray(raw) && raw.length === 0);
  return (
    requested(bootChannels) ||
    startupWorkspaces.some(({ workspaceCwd }) =>
      requested(loadChannels(workspaceCwd)),
    )
  );
}

export function assertChannelsDisabledForTrustedLocal(
  channelsDisabled: boolean,
  bootChannels: unknown,
  startupWorkspaces: ReadonlyArray<{ workspaceCwd: string }>,
  loadChannels: (workspaceCwd: string) => unknown,
): void {
  if (
    channelsDisabled &&
    hasConfiguredChannels(bootChannels, startupWorkspaces, loadChannels)
  ) {
    throw new Error('trusted-local does not support Channels.');
  }
}
