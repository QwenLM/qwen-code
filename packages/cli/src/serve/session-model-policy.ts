/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { SessionStartupConfigError } from '@qwen-code/acp-bridge/sessionStartupConfig';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import {
  buildAcpModelOptions,
  sanitizeProviderBaseUrl,
} from '@qwen-code/serve/support/utils/acpModelUtils.js';
import { filterModelEntriesForDisplay } from '@qwen-code/serve/support/utils/model-display-order.js';
import { readSettingsSnapshot } from '../config/settings.js';

type Snapshot = ReturnType<typeof readSettingsSnapshot>;
type PolicyKey = 'serve.newSessionModel' | 'serve.subSessionModel';
export function isSessionModelPolicy(key: string): key is PolicyKey {
  return key === 'serve.newSessionModel' || key === 'serve.subSessionModel';
}

// Even unique ACP selectors omit the endpoint. Bind pins and inheritance to
// the same channel attributes as the live ACP catalog, not to a display id.
function channel(auth: string, id: string, url?: string, envKey?: string) {
  return createHash('sha256')
    .update(JSON.stringify([auth, id, url, envKey]))
    .digest('hex');
}

const currentModels = z.object({
  currentModelId: z.string(),
  availableModels: z.array(
    z.object({
      modelId: z.string(),
      _meta: z
        .object({
          authType: z.string(),
          baseModelId: z.string(),
          baseUrl: z.string().optional(),
          envKey: z.string().optional(),
          isRuntime: z.boolean(),
        })
        .optional(),
    }),
  ),
});
export function confirmedModelChannel(models: unknown) {
  const state = currentModels.safeParse(models);
  if (!state.success) return undefined;
  const meta = state.data.availableModels.find(
    (row) => row.modelId === state.data.currentModelId,
  )?._meta;
  return meta && !meta.isRuntime
    ? channel(meta.authType, meta.baseModelId, meta.baseUrl, meta.envKey)
    : undefined;
}

function catalog({ merged }: Snapshot) {
  const config = new ModelsConfig({
    modelProvidersConfig: merged.modelProviders,
    providerProtocolConfig: merged.providerProtocol,
  });
  return filterModelEntriesForDisplay(
    buildAcpModelOptions(config.getAllConfiguredModels()),
  )
    .filter(({ model }) => !model.isRuntimeModel && !model.visionOnly)
    .map(({ model, modelId }) => {
      const value = channel(
        model.authType,
        model.id,
        model.baseUrl === undefined
          ? undefined
          : sanitizeProviderBaseUrl(model.baseUrl),
        model.envKey,
      );
      return {
        value,
        modelId,
        baseModelId: model.id,
        label: `${model.label} · ${model.authType} · ${value.slice(0, 6)}`,
      };
    });
}

export function createsThreadSession(
  sessionScope: 'single' | 'thread' | undefined,
  body: Record<string, unknown>,
  requestedSessionId?: string,
): boolean {
  return (
    sessionScope === 'thread' ||
    requestedSessionId !== undefined ||
    (body['branch'] !== undefined && body['branch'] !== null) ||
    (body['worktree'] !== undefined && body['worktree'] !== null)
  );
}

export function policyOptions(loaded: Snapshot, key: PolicyKey) {
  const options = [{ value: 'default', label: 'Agent default' }];
  if (key === 'serve.subSessionModel')
    options.push({ value: 'inherit', label: 'Parent’s current model' });
  try {
    const rows = catalog(loaded);
    for (const { value, label } of rows) {
      if (rows.filter((row) => row.value === value).length === 1)
        options.push({ value, label });
    }
  } catch {
    // A broken provider catalog must not block resetting a stale policy.
  }
  return options;
}

export function validPolicyWrite(
  cwd: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  key: string,
  scope: string,
  value: unknown,
) {
  if (!isSessionModelPolicy(key)) return true;
  if (scope !== 'workspace') return false;
  if (value === undefined) return true;
  try {
    const loaded = readSettingsSnapshot(cwd, {
      environment,
      workspaceTrusted: true,
    });
    return policyOptions(loaded, key).some((option) => option.value === value);
  } catch {
    return false;
  }
}

export async function resolveSessionModelPolicy(
  cwd: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  parent?: () => Promise<string | undefined>,
  explicitModel?: string,
) {
  let loaded: Snapshot;
  try {
    loaded = readSettingsSnapshot(cwd, {
      environment,
      workspaceTrusted: true,
      tolerateUnsupportedVersion: true,
    });
  } catch {
    // Keep the previous agent-default behavior when settings cannot be read.
    return undefined;
  }
  const serve = loaded.workspace.settings.serve;
  let value = parent ? serve?.subSessionModel : serve?.newSessionModel;
  if (value === undefined || value === 'default') return undefined;
  if (!explicitModel && parent && value === 'inherit') {
    value = await parent();
    if (!value)
      throw new Error(
        'Cannot confirm the parent model. Specify a model explicitly.',
      );
  }
  try {
    const rows = catalog(loaded);
    const exact =
      explicitModel && rows.find((row) => row.modelId === explicitModel);
    if (exact) return { modelServiceId: exact.modelId };
    const matches = rows.filter((row) =>
      explicitModel ? row.baseModelId === explicitModel : row.value === value,
    );
    if (matches.length === 1) return { modelServiceId: matches[0]!.modelId };
  } catch {
    // Do not expose provider configuration through a delegation error.
  }
  throw new SessionStartupConfigError(
    'invalid_startup_config',
    'The selected model channel is unavailable in the target workspace. Choose another model or reset the workspace policy.',
  );
}
