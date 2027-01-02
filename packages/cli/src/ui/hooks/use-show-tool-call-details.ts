/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext } from 'react';
import { SettingsContext } from '../contexts/SettingsContext.js';

export function useShowToolCallDetails(): boolean {
  return useContext(SettingsContext)?.merged.ui?.showToolCallDetails !== false;
}
