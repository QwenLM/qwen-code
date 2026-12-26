/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { t } from '../../i18n/index.js';
import { CommandKind, type SlashCommand } from './types.js';

export const artifactsCommand: SlashCommand = {
  name: 'artifacts',
  get description() {
    return t('Browse files produced across workspace sessions');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'],
  action: async () => ({ type: 'dialog', dialog: 'artifacts' }),
};
