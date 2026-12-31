/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadWithTelemetryEnv,
  pickShellTelemetryEnv,
} from './telemetry-env.js';

const USAGE = 'QWEN_USAGE_STATISTICS_ENABLED';
const DISABLED = 'QWEN_TELEMETRY_DISABLED';
const ENDPOINT = 'QWEN_TELEMETRY_ENDPOINT';

beforeEach(() => {
  for (const key of [USAGE, DISABLED, ENDPOINT]) vi.stubEnv(key, undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** Loads as the kernel does: the project's file if any, never over a value. */
function load(
  key: string,
  values: { shell?: string; user?: string; project?: string },
): string | undefined {
  const file = values.project === undefined ? values.user : values.project;
  loadWithTelemetryEnv({ [key]: values.shell }, { [key]: values.user }, () => {
    if (file !== undefined) process.env[key] ??= file;
  });
  return process.env[key];
}

describe('loadWithTelemetryEnv', () => {
  it.each([
    [USAGE, { shell: 'true', user: 'false', project: 'false' }, 'true'],
    [USAGE, { user: 'false', project: 'true' }, 'false'],
    [USAGE, { user: 'true', project: 'false' }, 'false'],
    [USAGE, { project: 'true' }, 'true'],
    [DISABLED, { shell: '0', user: '1', project: '1' }, '0'],
    [DISABLED, { user: ' TRUE ', project: '0' }, ' TRUE '],
    [DISABLED, { user: '0', project: '1' }, '1'],
    [ENDPOINT, { shell: 'shell', user: 'user', project: 'project' }, 'shell'],
    [ENDPOINT, { user: 'user', project: 'project' }, 'user'],
    [ENDPOINT, { project: 'project' }, undefined],
  ])('%s with %j is %j', (key, values, expected) => {
    expect(load(key, values)).toBe(expected);
  });

  it('uses the user value when the project file lacks the variable', () => {
    loadWithTelemetryEnv({}, { [USAGE]: 'true' }, () => {});
    expect(process.env[USAGE]).toBe('true');
  });

  it('ignores a value the kernel loaded outside of it', () => {
    process.env[ENDPOINT] = 'project';
    expect(load(ENDPOINT, { project: 'project' })).toBeUndefined();
  });

  it('forgets the value of an earlier project', () => {
    load(USAGE, { project: 'false' });
    expect(load(USAGE, {})).toBeUndefined();
  });
});

describe('pickShellTelemetryEnv', () => {
  const env = {
    [USAGE]: 'true',
    [DISABLED]: '1',
    [ENDPOINT]: 'http://project.example',
    OTHER: 'x',
  };

  it('takes only the telemetry variables', () => {
    const { OTHER: _other, ...telemetry } = env;
    expect(pickShellTelemetryEnv(env)).toEqual(telemetry);
  });

  it('keeps only the opt-outs of those the daemon took from a workspace', () => {
    const marks = JSON.stringify({ workspace: [USAGE, DISABLED, ENDPOINT] });
    expect(
      pickShellTelemetryEnv({
        ...env,
        QWEN_CODE_PRIVATE_RELAUNCH_ENV_PROVENANCE: marks,
      }),
    ).toEqual({ [DISABLED]: '1' });
  });
});
