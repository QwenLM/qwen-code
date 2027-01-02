/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import {
  isLocalInfoTool,
  resumeRequirements,
  workerInfo,
} from './hosted-worker-info.js';

const facts = { platform: 'linux', arch: 'arm64' };
const binding = {
  runtimeSessionId: 'runtime',
  bindingId: 'binding',
  generation: '1',
  workspaceGeneration: '1',
};
const broker = {
  runtime: binding,
  workerEnvironment: facts,
} as unknown as HostedWorkspaceBroker;

describe('workerInfo', () => {
  it('serves the live snapshot and the declared Shell only', () => {
    expect(workerInfo(broker, [{ name: 'run_shell_command' }])).toEqual({
      workerEnvironment: facts,
      shellAvailable: true,
    });
    expect(workerInfo(broker, [])).toEqual({
      workerEnvironment: facts,
      shellAvailable: false,
    });
  });

  it('withholds facts from a resumed plan pinned to another binding', () => {
    expect(
      workerInfo(broker, [{ name: 'run_shell_command' }], {
        ...binding,
        workspaceGeneration: '2',
      }),
    ).toEqual({ workerEnvironment: null, shellAvailable: true });
  });

  it('reports unknown without a live binding', () => {
    expect(
      workerInfo(
        {
          runtime: undefined,
          workerEnvironment: facts,
        } as unknown as HostedWorkspaceBroker,
        [],
      ),
    ).toEqual({ workerEnvironment: null, shellAvailable: false });
  });
});

describe('isLocalInfoTool', () => {
  it.each(['get_worker_info', 'list_sub_sessions', 'wait_sub_sessions'])(
    'recognizes %s as a local info tool',
    (name) => {
      expect(isLocalInfoTool(name)).toBe(true);
    },
  );

  it('does not classify other tools as local info', () => {
    expect(isLocalInfoTool('read_file')).toBe(false);
    expect(isLocalInfoTool('create_sub_session')).toBe(false);
    expect(isLocalInfoTool(undefined)).toBe(false);
  });
});

describe('resumeRequirements', () => {
  const plan = (...names: string[]) =>
    ({
      calls: names.map((name) => ({ call: { name, args: {} } })),
    }) as never;

  it.each(['get_worker_info', 'list_sub_sessions', 'wait_sub_sessions'])(
    'treats a %s plan as local',
    (name) => {
      expect(resumeRequirements(plan(name))).toEqual({
        infoOnly: true,
        needsRuntime: false,
      });
    },
  );

  it('keeps a runtime requirement for a mixed plan', () => {
    expect(resumeRequirements(plan('get_worker_info', 'edit'))).toEqual({
      infoOnly: false,
      needsRuntime: true,
    });
  });

  it.each(['agent', 'create_sub_session'])(
    'does not require a runtime for a delegated %s call',
    (name) => {
      expect(resumeRequirements(plan(name))).toEqual({
        infoOnly: false,
        needsRuntime: false,
      });
    },
  );
});
