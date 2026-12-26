/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createRequire } from 'node:module';
import type { ServeHost } from '@qwen-code/serve/host.js';

const { version } = createRequire(import.meta.url)('../../package.json') as {
  version: string;
};

export const qwenServeHost: ServeHost = {
  // The release version, not the kernel's: Managed mode picks the runtime to
  // download by it, and an SSH runtime must report the same one.
  getVersion: async () => version,
};
