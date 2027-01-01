/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { join, sep } from 'node:path';
import { resolveBundleDir } from '@qwen-code/qwen-code-core/utils/bundlePaths.js';
import { resolveOpenTuiAssetRoot } from '../../utils/opentui-assets.js';

const dir = resolveBundleDir(import.meta.url);
const root = resolveOpenTuiAssetRoot(dir);
if (root) {
  process.env['OTUI_ASSET_ROOT'] = root;
} else if (
  dir.endsWith(sep + join('node_modules', '@qwen-code', 'qwen-code'))
) {
  // Direct Bun invocations can bypass the Node handoff. Avoid falling through
  // to @opentui/core's package lookup outside this installation.
  throw new Error('Missing or incomplete OpenTUI assets in this installation');
}
