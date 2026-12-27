/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  getSettingsWarnings,
  SettingScope,
  type LoadedSettings,
} from './settings.js';
import { REPORTED_MIGRATIONS_ENV } from './shared-env-keys.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';

// Never let an untrusted file grow the child environment without bound.
const MAX_FORWARDED_WARNINGS = 128;

function fingerprint(warning: string, settings: LoadedSettings): string {
  // The same mounted settings file can have different absolute paths.
  for (const scope of [SettingScope.User, SettingScope.Workspace]) {
    const { path } = settings.forScope(scope);
    if (path) warning = warning.replaceAll(path, `\0${scope}\0`);
  }
  return createHash('sha256').update(warning).digest('base64url');
}

/** One invocation, including the interval before the final CLI takes over. */
export class StartupDiagnostics {
  private readonly emitted = new Set<string>();
  private pending?: LoadedSettings;
  private reported: ReadonlySet<string> = new Set();

  write(warnings: readonly string[]): void {
    for (const warning of warnings) {
      if (this.emitted.has(warning)) continue;
      this.emitted.add(warning);
      writeStderrLine(warning);
    }
  }

  loaded(settings: LoadedSettings, reported: ReadonlySet<string>) {
    this.pending = settings;
    this.reported = reported;
    // Migration can rename a file before the child reads it. Report it now
    // and pass only fingerprints, never paths or diagnostic text.
    return this.report(
      settings,
      getSettingsWarnings(settings, { migrationOnly: true }),
    );
  }

  private report(settings: LoadedSettings, warnings: readonly string[]) {
    const ids = warnings.slice(0, MAX_FORWARDED_WARNINGS).map((warning) => {
      const id = fingerprint(warning, settings);
      if (this.reported.has(id)) this.emitted.add(warning);
      return id;
    });
    this.write(warnings);
    return ids.length
      ? { [REPORTED_MIGRATIONS_ENV]: ids.join(',') }
      : undefined;
  }

  // The final process normally reports the full set. A launcher that fails
  // before handoff must do it itself, including on an explicit exit.
  flushSettings = (handoff?: 'container') => {
    const settings = this.pending;
    if (!settings) return;
    this.pending = undefined;
    const warnings = getSettingsWarnings(settings);
    if (handoff || this.reported.size) return this.report(settings, warnings);
    this.write(warnings);
    return undefined;
  };
}
