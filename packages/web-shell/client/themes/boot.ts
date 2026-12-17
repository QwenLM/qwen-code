/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readCareMode } from '../care-mode/care-mode';
import {
  paintDocument,
  readAppearance,
  readMode,
  resolveMode,
} from './browser-theme';

try {
  paintDocument(
    resolveMode(readMode()) ?? 'dark',
    readAppearance(),
    readCareMode(),
  );
} catch (error) {
  console.warn('theme-init:', error);
}
