/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { MAX_MANAGED_EXTENSION_PASSTHROUGH_ENV_KEYS } from './managed-extension-environment.js';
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

  it('accepts --publication-port with a container boot', () => {
    expect(
      parseManagedRuntimeWorkerOptions([
        '--container-boot',
        '/boot.json',
        '--port',
        '4096',
        '--publication-port',
        '4097',
      ]),
    ).toEqual({
      bootPath: '/boot.json',
      containerPort: 4096,
      publicationPort: 4097,
    });
    expect(
      parseManagedRuntimeWorkerOptions([
        '--publication-port=4097',
        '--container-boot=/boot.json',
      ]),
    ).toEqual({
      bootPath: '/boot.json',
      publicationPort: 4097,
    });
  });

  it('accepts --passthrough-env in stdin, standby, and container-boot modes', () => {
    expect(
      parseManagedRuntimeWorkerOptions([
        '--passthrough-env',
        'XDG_CONFIG_HOME,MYCLI_CONFIG_DIR',
      ]),
    ).toEqual({
      passthroughEnv: ['XDG_CONFIG_HOME', 'MYCLI_CONFIG_DIR'],
    });
    expect(
      parseManagedRuntimeWorkerOptions([
        '--standby',
        '--passthrough-env',
        'XDG_CONFIG_HOME',
      ]),
    ).toEqual({
      standby: true,
      passthroughEnv: ['XDG_CONFIG_HOME'],
    });
    expect(
      parseManagedRuntimeWorkerOptions([
        '--container-boot',
        '/boot.json',
        '--port',
        '4096',
        '--passthrough-env',
        'XDG_CONFIG_HOME',
        '--passthrough-env=CARGO_HOME,XDG_CONFIG_HOME',
      ]),
    ).toEqual({
      bootPath: '/boot.json',
      containerPort: 4096,
      passthroughEnv: ['XDG_CONFIG_HOME', 'CARGO_HOME'],
    });
  });

  it.each([
    [['--standby', '--standby']],
    [['--standby', '--container-boot', '/boot.json']],
    [['--container-boot', '/boot.json', '--standby']],
    [['--standby', '--port', '4096']],
    [['--standby', '--publication-port', '4097']],
    [['--publication-port', '4097']],
    [
      [
        '--container-boot',
        '/boot.json',
        '--publication-port',
        '4097',
        '--publication-port',
        '4098',
      ],
    ],
    [['--container-boot', '/boot.json', '--publication-port', '0']],
    [['--container-boot', '/boot.json', '--publication-port', '65536']],
    [['--container-boot', '/boot.json', '--publication-port']],
    [
      [
        '--container-boot',
        '/boot.json',
        '--port',
        '4096',
        '--publication-port',
        '4096',
      ],
    ],
    [['--standby', '--container']],
    [['--standby=true']],
    [['--standby=false']],
    [['--standby', 'extra']],
    [['--container']],
    [['--port', '4096']],
    [['--port', '4096', '--passthrough-env', 'XDG_CONFIG_HOME']],
    [['--container-boot']],
    [['--container-boot', '']],
    [['--container-boot', '/a', '--container-boot', '/b']],
    [['--container-boot', '/boot.json', '--port', '0']],
    [['--container-boot', '/boot.json', '--port', '65536']],
    [['--container-boot', '/boot.json', '--port', '4096', '--port', '4097']],
    [['--passthrough-env']],
    [['--passthrough-env', '']],
    [['--passthrough-env', '   ']],
    [['--passthrough-env', 'XDG_CONFIG_HOME,']],
    [['--passthrough-env', '*_CONFIG_DIR']],
    [['--passthrough-env', 'PYTHONDONTWRITEBYTECODE']],
    [['--passthrough-env', 'HOME']],
    [['--passthrough-env', 'OPENAI_API_KEY']],
    [['--passthrough-env', 'QWEN_MANAGED_RUNTIME_BROKER_TOKEN']],
    [['--passthrough-env', 'NODE_OPTIONS']],
    [
      [
        '--container-boot',
        '/boot.json',
        '--passthrough-env',
        Array.from(
          { length: MAX_MANAGED_EXTENSION_PASSTHROUGH_ENV_KEYS + 1 },
          (_, index) => `TOOL_DIR_${index}`,
        ).join(','),
      ],
    ],
    [['--help']],
  ])('rejects invalid or conflicting argument list: %j', (args) => {
    expect(parseManagedRuntimeWorkerOptions(args)).toBeUndefined();
  });
});
