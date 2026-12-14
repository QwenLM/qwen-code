/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { createAgentCollaborationSettingsReader } from './agent-collaboration-settings.js';

type SettingsReader = ReturnType<typeof createAgentCollaborationSettingsReader>;

export function createAgentCollaborationEnabledFor(
  reader: SettingsReader,
): SettingsReader {
  const enabledByEnvironment =
    process.env['QWEN_CODE_ENABLE_AGENT_COLLABORATION'] === '1';
  return Object.assign(
    (workspaceCwd: string): boolean =>
      enabledByEnvironment || reader(workspaceCwd),
    {
      forPass: (): ((workspaceCwd: string) => boolean) =>
        enabledByEnvironment ? () => true : reader.forPass(),
    },
  );
}
