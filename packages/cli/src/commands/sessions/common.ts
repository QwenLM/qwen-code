/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { loadSettings } from '../../config/settings.js';

export function initSessionService(): SessionService {
  const settings = loadSettings();
  Storage.setRuntimeBaseDir(
    settings.merged.advanced?.runtimeOutputDir,
    process.cwd(),
  );
  const worktreeRoot = settings.merged.worktree?.root;
  return worktreeRoot !== undefined
    ? new SessionService(process.cwd(), { worktreeRoot })
    : new SessionService(process.cwd());
}
