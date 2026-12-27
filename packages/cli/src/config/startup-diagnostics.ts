/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { getSettingsWarnings, type LoadedSettings } from './settings.js';
import { REPORTED_MIGRATIONS_ENV } from './shared-env-keys.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';

/** One invocation, including the interval before the final CLI takes over. */
export class StartupDiagnostics {
  private readonly emitted = new Set<string>();
  private pending?: LoadedSettings;

  write(warnings: readonly string[]): void {
    for (const warning of warnings) {
      if (this.emitted.has(warning)) continue;
      this.emitted.add(warning);
      writeStderrLine(warning);
    }
  }

  loaded(settings: LoadedSettings, reported: ReadonlySet<string>) {
    this.pending = settings;
    // Migration can rename a file before the child reads it. Report it now
    // and pass only fingerprints, never paths or diagnostic text.
    const migrations = getSettingsWarnings(settings, { migrationOnly: true });
    const ids = migrations.map((warning) => {
      const id = createHash('sha256').update(warning).digest('base64url');
      if (reported.has(id)) this.emitted.add(warning);
      return id;
    });
    this.write(migrations);
    return ids.length
      ? { [REPORTED_MIGRATIONS_ENV]: ids.join(',') }
      : undefined;
  }

  // The final process normally reports the full set. A launcher that fails
  // before handoff must do it itself, including on an explicit exit.
  flushSettings = (): void => {
    const settings = this.pending;
    if (!settings) return;
    this.pending = undefined;
    this.write(getSettingsWarnings(settings));
  };
}
