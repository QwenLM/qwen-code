/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseManagedRuntimeWorkerOptions } from './managed-runtime-worker-options.js';

describe('parseManagedRuntimeWorkerOptions', () => {
  it('accepts empty arguments for standard stdin boot mode', () => {
    expect(parseManagedRuntimeWorkerOptions([])).toEqual({});
  });

  it('accepts --standby alone for anonymous standby mode', () => {
    expect(parseManagedRuntimeWorkerOptions(['--standby'])).toEqual({
      standby: true,
    });
  });

  it('accepts --container-boot with optional --port', () => {
    expect(
      parseManagedRuntimeWorkerOptions(['--container-boot', '/boot.json']),
    ).toEqual({
      bootPath: '/boot.json',
    });
    expect(
      parseManagedRuntimeWorkerOptions([
        '--container-boot',
        '/boot.json',
        '--port',
        '4096',
      ]),
    ).toEqual({
      bootPath: '/boot.json',
      containerPort: 4096,
    });
    expect(
      parseManagedRuntimeWorkerOptions([
        '--port=65535',
        '--container-boot=/boot.json',
      ]),
    ).toEqual({
      bootPath: '/boot.json',
      containerPort: 65535,
    });
  });

  it.each([
    [['--standby', '--standby']],
    [['--standby', '--container-boot', '/boot.json']],
    [['--container-boot', '/boot.json', '--standby']],
    [['--standby', '--port', '4096']],
    [['--standby', '--container']],
    [['--standby=true']],
    [['--standby=false']],
    [['--standby', 'extra']],
    [['--container']],
    [['--port', '4096']],
    [['--container-boot']],
    [['--container-boot', '']],
    [['--container-boot', '/a', '--container-boot', '/b']],
    [['--container-boot', '/boot.json', '--port', '0']],
    [['--container-boot', '/boot.json', '--port', '65536']],
    [['--container-boot', '/boot.json', '--port', '4096', '--port', '4097']],
    [['--help']],
  ])('rejects invalid or conflicting argument list: %j', (args) => {
    expect(parseManagedRuntimeWorkerOptions(args)).toBeUndefined();
  });
});
