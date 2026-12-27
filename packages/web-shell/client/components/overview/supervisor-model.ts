/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { DaemonWorkspaceProvidersStatus } from '@qwen-code/sdk/daemon';

const digest = (...parts: string[]) =>
  bytesToHex(sha256(JSON.stringify(parts)));

export function supervisorModelKey(
  baseUrl: string | undefined,
  id: string,
  cwd: string,
) {
  if (baseUrl === undefined || !cwd) return;
  try {
    const url = new URL(baseUrl.trim() || '/', window.location.href);
    if (url.origin !== 'null')
      return `qwen:supervisor-model:${digest(url.origin, url.pathname.replace(/\/+$/, ''), id, cwd)}`;
  } catch {
    return undefined;
  }
}

export function supervisorModels(
  data: DaemonWorkspaceProvidersStatus,
  cwd: string,
) {
  if (data.workspaceCwd !== cwd || data.initialized === false) return [];
  const routes = new Map<string, SupervisorModel | null>();
  for (const provider of data.providers) {
    if (
      (provider.authType !== 'openai' && provider.authType !== 'anthropic') ||
      (provider.status && provider.status !== 'ok')
    )
      continue;
    for (const m of provider.models) {
      const key = m.registryRouteKey;
      if (
        m.isRuntime !== false ||
        !m.modelId?.trim() ||
        !m.envKey?.trim() ||
        !m.endpointHost?.trim() ||
        !key?.trim() ||
        m.preferenceKey !== key
      )
        continue;
      routes.set(
        key,
        routes.has(key)
          ? null
          : {
              id: m.modelId,
              registryRouteKey: key,
              label: `${m.name} · ${m.endpointHost} · ${m.modelId}`,
              fingerprint: digest(key, m.modelId, m.endpointHost),
            },
      );
    }
  }
  return [...routes.values()].filter((model) => model !== null);
}

export interface SupervisorModel {
  id: string;
  registryRouteKey: string;
  label: string;
  fingerprint: string;
}

export function readSupervisorModel(key: string | undefined) {
  try {
    return key ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

export function rememberSupervisorModel(
  key: string | undefined,
  model?: SupervisorModel,
) {
  if (!key) return;
  try {
    if (model) localStorage.setItem(key, model.fingerprint);
    else localStorage.removeItem(key);
  } catch {
    // Storage is optional; the current selection still works.
  }
}
