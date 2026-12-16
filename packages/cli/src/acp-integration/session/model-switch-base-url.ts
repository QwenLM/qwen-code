/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AUTH_ENV_MAPPINGS } from '@qwen-code/qwen-code-core/models/constants.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import type { ConfigSource } from '@qwen-code/qwen-code-core/utils/configResolver.js';
import { getAuthTypeFromEnv } from '../../utils/modelConfigUtils.js';

function compatibleAuthType(scope: string, authType: AuthType): boolean {
  return (
    scope === authType ||
    ((scope === AuthType.USE_OPENAI ||
      scope === AuthType.USE_OPENAI_RESPONSES) &&
      (authType === AuthType.USE_OPENAI ||
        authType === AuthType.USE_OPENAI_RESPONSES))
  );
}

export function modelSwitchBaseUrlOverride(
  auth: { selectedType?: string; baseUrl?: string } | undefined,
  authType: AuthType,
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
): { value: string; source: ConfigSource } | undefined {
  if (
    authType === AuthType.QWEN_OAUTH ||
    authType === AuthType.QWEN_SUBSCRIPTION
  ) {
    return undefined;
  }
  for (const envKey of AUTH_ENV_MAPPINGS[authType].baseUrl) {
    const value = environment[envKey];
    if (value?.trim()) return { value, source: { kind: 'env', envKey } };
  }
  if (!auth?.baseUrl?.trim()) return undefined;
  const scope = auth.selectedType ?? getAuthTypeFromEnv({ ...environment });
  if (!scope || !compatibleAuthType(scope, authType)) return undefined;
  return {
    value: auth.baseUrl,
    source: { kind: 'settings', settingsPath: 'security.auth.baseUrl' },
  };
}
