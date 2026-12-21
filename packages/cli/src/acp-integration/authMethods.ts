/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import type { AuthMethod } from '@agentclientprotocol/sdk';

export function buildAuthMethods(terminal = false): AuthMethod[] {
  if (terminal) {
    return [
      {
        id: AuthType.USE_OPENAI,
        name: 'Connect a Provider',
        type: 'terminal',
        // Zed appends these arguments to the original ACP launch command.
        args: ['--no-acp', '--no-experimental-acp'],
        env: { QWEN_ACP_TERMINAL_AUTH: '1' },
      },
    ];
  }
  return [
    {
      id: AuthType.USE_OPENAI,
      name: 'Use OpenAI API key',
      description: 'Requires setting the `OPENAI_API_KEY` environment variable',
      _meta: {
        type: 'terminal',
        args: ['--auth-type=openai'],
      },
    },
  ];
}

export function pickAuthMethodsForAuthRequired(
  selectedType?: AuthType | string,
  enforcedType?: AuthType | string,
  terminal = false,
): AuthMethod[] {
  const authMethods = buildAuthMethods(terminal);
  if (enforcedType) {
    return authMethods.filter((method) => method.id === enforcedType);
  }
  if (selectedType) {
    const matched = authMethods.filter((method) => method.id === selectedType);
    return matched.length ? matched : authMethods;
  }

  return authMethods;
}
