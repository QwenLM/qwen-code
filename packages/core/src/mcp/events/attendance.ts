/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../../config/config.js';

const listeners = new WeakMap<Config, () => void>();

export function onMcpEventAttendance(
  config: Config,
  listener: () => void,
): void {
  listeners.set(config, listener);
}

export function recordMcpEventAttendance(config: Config): void {
  listeners.get(config)?.();
}
