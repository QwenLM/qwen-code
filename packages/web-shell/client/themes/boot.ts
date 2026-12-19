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
  const mode = resolveMode(readMode()) ?? 'dark';
  const appearance = readAppearance();
  const care = readCareMode();
  paintDocument(mode, appearance, care);
  if (mode === 'light' && appearance.light === 'classic-light' && !care) {
    // The legacy retry page used a softer foreground than the conversation.
    const style = document.documentElement.style;
    style.setProperty(
      '--web-shell-boot-text',
      appearance.overrides?.['classic-light']?.foreground ?? '#1a1a1a',
    );
    style.setProperty('--web-shell-boot-border', '#ccc');
    style.setProperty('--web-shell-boot-button', '#f5f5f5');
  }
} catch (error) {
  console.warn('theme-init:', error);
}
