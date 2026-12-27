/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core';
import type { RegisterSessionFields } from '@qwen-code/qwen-code-core/services/session-registry.js';
import { manualSessionDisplayName } from '@qwen-code/qwen-code-core/services/session-title-sidecar.js';

/**
 * Snapshot the session before the first await. The caller tracks the whole
 * promise immediately so /cd, /clear and exit queue behind the lookup.
 */
export async function sessionRegistrationFields(
  config: Config,
  fields: Pick<
    RegisterSessionFields,
    'sessionId' | 'kind' | 'qwenVersion' | 'slot'
  >,
): Promise<RegisterSessionFields> {
  const cwd = config.getTargetDir();
  const projectRoot = config.storage?.getProjectRoot?.();
  const projectDir = config.storage?.getProjectDir?.();
  const name = projectDir
    ? await manualSessionDisplayName(
        join(projectDir, 'chats'),
        fields.sessionId,
      )
    : undefined;
  return {
    ...fields,
    cwd,
    ...(projectRoot ? { projectRoot } : {}),
    ...(name ? { name } : {}),
  };
}
