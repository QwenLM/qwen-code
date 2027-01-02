/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { getSettingsDiagnostics, type LoadedSettings } from './settings.js';
import { REPORTED_MIGRATIONS_ENV } from './shared-env-keys.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';

// Never let an untrusted file grow the child environment without bound.
const MAX_FORWARDED_WARNINGS = 128;

/** One invocation, including the interval before the final CLI takes over. */
export class StartupDiagnostics {
  private readonly emitted = new Set<string>();

  write(warnings: readonly string[]): void {
    for (const warning of warnings) {
      if (this.emitted.has(warning)) continue;
      this.emitted.add(warning);
      writeStderrLine(warning);
    }
  }

  // Hashing only bounds the marker size. Rendered warnings can contain
  // host paths and resolved environment values, so never hash them.
  reportSettings(settings: LoadedSettings, reported: ReadonlySet<string>) {
    const diagnostics = getSettingsDiagnostics(settings);
    const ids: string[] = [];
    for (const [warning, key] of diagnostics) {
      if (ids.length === MAX_FORWARDED_WARNINGS) break;
      if (key === undefined) continue;
      const id = createHash('sha256').update(key).digest('base64url');
      if (reported.has(id)) this.emitted.add(warning);
      ids.push(id);
    }
    this.write([...diagnostics.keys()]);
    return ids.length
      ? { [REPORTED_MIGRATIONS_ENV]: ids.join(',') }
      : undefined;
  }
}
