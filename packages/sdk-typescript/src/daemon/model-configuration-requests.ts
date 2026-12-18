/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonModelConfigurationPatch,
  DaemonModelConfigurationUpdateResult,
  DaemonModelConnectionTestResult,
} from './model-configuration-types.js';

export interface ModelMutationClient {
  sendModelMutation<T>(
    path: string,
    method: 'POST' | 'PATCH' | 'DELETE',
    label: string,
    body: unknown,
    clientId?: string,
    mode?: 'transport' | 'rest',
  ): Promise<T>;
}

export function updatePrimaryModelConfig(
  client: ModelMutationClient,
  key: string,
  patch: DaemonModelConfigurationPatch,
  opts?: { clientId?: string },
): Promise<DaemonModelConfigurationUpdateResult> {
  return client.sendModelMutation(
    '/workspace/models',
    'PATCH',
    'PATCH /workspace/models',
    { key, ...patch },
    opts?.clientId,
  );
}

export function testPrimaryModelConn(
  client: ModelMutationClient,
  key: string,
  opts?: { clientId?: string },
): Promise<DaemonModelConnectionTestResult> {
  return client.sendModelMutation(
    '/workspace/models/test',
    'POST',
    'POST /workspace/models/test',
    { key },
    opts?.clientId,
  );
}

export function updateWorkspaceModelConfig(
  client: ModelMutationClient,
  selector: string,
  key: string,
  patch: DaemonModelConfigurationPatch,
  opts?: { clientId?: string },
): Promise<DaemonModelConfigurationUpdateResult> {
  return client.sendModelMutation(
    `/workspaces/${selector}/models`,
    'PATCH',
    'PATCH /workspaces/:workspace/models',
    { key, ...patch },
    opts?.clientId,
    'rest',
  );
}

export function testWorkspaceModelConn(
  client: ModelMutationClient,
  selector: string,
  key: string,
  opts?: { clientId?: string },
): Promise<DaemonModelConnectionTestResult> {
  return client.sendModelMutation(
    `/workspaces/${selector}/models/test`,
    'POST',
    'POST /workspaces/:workspace/models/test',
    { key },
    opts?.clientId,
    'rest',
  );
}
