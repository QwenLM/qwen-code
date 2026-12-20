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
import type {
  DaemonModelDeleteRequest,
  DaemonModelDeleteResult,
  DaemonModelPreferences,
  DaemonModelPreferencesPatch,
} from './types.js';

export interface ModelMutationRequest {
  path: string;
  method: 'POST' | 'PATCH' | 'DELETE';
  label: string;
  body: unknown;
  clientId?: string;
  mode?: 'transport' | 'rest';
  providerTimeout?: boolean;
}

export interface ModelMutationClient {
  sendModelMutation<T>(req: ModelMutationRequest): Promise<T>;
}

export function updatePrimaryModelPrefs(
  client: ModelMutationClient,
  patch: DaemonModelPreferencesPatch,
): Promise<DaemonModelPreferences> {
  return client.sendModelMutation({
    path: '/workspace/model-preferences',
    method: 'PATCH',
    label: 'PATCH /workspace/model-preferences',
    body: patch,
    mode: 'rest',
    providerTimeout: false,
  });
}

export function updatePrimaryModelConfig(
  client: ModelMutationClient,
  key: string,
  patch: DaemonModelConfigurationPatch,
  opts?: { clientId?: string },
): Promise<DaemonModelConfigurationUpdateResult> {
  return client.sendModelMutation({
    path: '/workspace/models',
    method: 'PATCH',
    label: 'PATCH /workspace/models',
    body: { key, ...patch },
    clientId: opts?.clientId,
  });
}

export function testPrimaryModelConn(
  client: ModelMutationClient,
  key: string,
  opts?: { clientId?: string },
): Promise<DaemonModelConnectionTestResult> {
  return client.sendModelMutation({
    path: '/workspace/models/test',
    method: 'POST',
    label: 'POST /workspace/models/test',
    body: { key },
    clientId: opts?.clientId,
  });
}

export function updateWorkspaceModelConfig(
  client: ModelMutationClient,
  selector: string,
  key: string,
  patch: DaemonModelConfigurationPatch,
  opts?: { clientId?: string },
): Promise<DaemonModelConfigurationUpdateResult> {
  return client.sendModelMutation({
    path: `/workspaces/${selector}/models`,
    method: 'PATCH',
    label: 'PATCH /workspaces/:workspace/models',
    body: { key, ...patch },
    clientId: opts?.clientId,
    mode: 'rest',
  });
}

export function deletePrimaryModel(
  client: ModelMutationClient,
  target: DaemonModelDeleteRequest,
  opts?: { clientId?: string },
): Promise<DaemonModelDeleteResult> {
  return client.sendModelMutation({
    path: '/workspace/models',
    method: 'DELETE',
    label: 'DELETE /workspace/models',
    body: target,
    clientId: opts?.clientId,
  });
}

export function testWorkspaceModelConn(
  client: ModelMutationClient,
  selector: string,
  key: string,
  opts?: { clientId?: string },
): Promise<DaemonModelConnectionTestResult> {
  return client.sendModelMutation({
    path: `/workspaces/${selector}/models/test`,
    method: 'POST',
    label: 'POST /workspaces/:workspace/models/test',
    body: { key },
    clientId: opts?.clientId,
    mode: 'rest',
  });
}

export function deleteWorkspaceModel(
  client: ModelMutationClient,
  selector: string,
  target: DaemonModelDeleteRequest,
  opts?: { clientId?: string },
): Promise<DaemonModelDeleteResult> {
  return client.sendModelMutation({
    path: `/workspaces/${selector}/models`,
    method: 'DELETE',
    label: 'DELETE /workspaces/:workspace/models',
    body: target,
    clientId: opts?.clientId,
    mode: 'rest',
  });
}
