/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingDefinition } from './settingsSchema.js';

/**
 * OpenTUI-only UI settings, extracted from settingsSchema.ts to keep that file
 * under its size ratchet. Spread into `ui.properties` at the position the
 * setting used to occupy so generated schema order stays stable.
 */
export const OPEN_TUI_SCROLLBAR_SETTINGS = {
  showScrollbar: {
    type: 'boolean',
    label: 'Show Scrollbar (Virtualized History)',
    category: 'UI',
    requiresRestart: false,
    default: true,
    description:
      'Show the auto-hiding scrollbar in the in-app scrollable viewport (Virtualized History). The bar appears while scrolling and fades out when idle. Disable to hide it entirely. The OpenTUI renderer does not read this setting; see ui.showOpenTuiScrollbar.',
    showInDialog: true,
  },
  showOpenTuiScrollbar: {
    type: 'boolean',
    label: 'Show Scrollbar (OpenTUI)',
    category: 'UI',
    requiresRestart: true,
    default: false,
    description:
      'Show the native OpenTUI transcript scrollbar. Hidden by default so the conversation can use the extra column; enable and restart to show the bar whenever the transcript overflows. Independent of ui.showScrollbar, which the OpenTUI renderer does not read.',
    showInDialog: true,
  },
} as const satisfies Record<string, SettingDefinition>;
