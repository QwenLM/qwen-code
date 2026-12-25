/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SwarmManager } from './swarm-manager.js';

export type SwarmManagerChangeListener = (manager: SwarmManager | null) => void;

/**
 * Owns the active `SwarmManager` reference and change subscriptions for a
 * `Config` instance so `Config` stays thin.
 */
export class SwarmManagerHolder {
  private manager: SwarmManager | null = null;
  private readonly listeners = new Set<SwarmManagerChangeListener>();

  get(): SwarmManager | null {
    return this.manager;
  }

  set(manager: SwarmManager | null): void {
    this.manager = manager;
    for (const cb of this.listeners) {
      cb(manager);
    }
  }

  onChange(
    cb: SwarmManagerChangeListener | null,
    previous?: SwarmManagerChangeListener,
  ): void {
    if (previous) {
      this.listeners.delete(previous);
    }
    if (cb) {
      this.listeners.add(cb);
    }
  }
}
