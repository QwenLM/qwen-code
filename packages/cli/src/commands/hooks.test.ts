/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Argv } from 'yargs';
import { hooksCommand } from './hooks.js';
import { listCommand } from './hooks/list.js';
import { doctorCommand } from './hooks/doctor.js';
import { disableCommand, enableCommand } from './hooks/toggle.js';
import { removeCommand } from './hooks/remove.js';

describe('qwen hooks command wiring', () => {
  it('registers every public subcommand', () => {
    const command = vi.fn().mockReturnThis();
    const demandCommand = vi.fn().mockReturnThis();
    const version = vi.fn().mockReturnThis();
    const yargs = { command, demandCommand, version } as unknown as Argv;

    (hooksCommand.builder as (argv: Argv) => unknown)(yargs);

    expect(command.mock.calls).toEqual([
      [listCommand],
      [doctorCommand],
      [disableCommand],
      [enableCommand],
      [removeCommand],
    ]);
    expect(demandCommand).toHaveBeenCalledWith(
      1,
      'You need at least one command before continuing.',
    );
    expect(version).toHaveBeenCalledWith(false);
  });
});
