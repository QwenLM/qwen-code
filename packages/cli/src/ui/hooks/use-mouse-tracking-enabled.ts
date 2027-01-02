/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext } from 'react';
import { SettingsContext } from '../contexts/SettingsContext.js';
import { supportsWindowsVtMouseInput } from '../utils/mouse.js';

/**
 * Whether in-app SGR mouse tracking is on (`ui.mouseTracking`, default true)
 * and supported by the current runtime. On Windows, Node.js versions without
 * `UV_TTY_MODE_RAW_VT` (`<22.17.0`, `23.x`, `24.0–24.1`) cannot deliver VT
 * mouse sequences through `process.stdin`, so tracking is disabled there to
 * keep native terminal selection working. Reads the raw context, not the
 * throwing useSettings, so callers still render outside a SettingsProvider
 * (e.g. unit tests). Shared by the useMouseEvents gate and the mouse-dependent
 * affordances so they cannot drift apart.
 */
export function useMouseTrackingEnabled(): boolean {
  const settingEnabled =
    useContext(SettingsContext)?.merged?.ui?.mouseTracking !== false;
  return settingEnabled && supportsWindowsVtMouseInput();
}
