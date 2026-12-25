/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Command } from '@commander-js/extra-typings';
import { createCommandDeclarations } from './command-declarations.js';

function terminalCommands() {
  return createCommandDeclarations().flatMap(
    (declaration) => declaration.getTerminalCommands?.() ?? [],
  ) as Command[];
}

describe('createCommandDeclarations', () => {
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('lists serve, daemon and the channel placeholder', () => {
    expect(terminalCommands().map((command) => command.name())).toEqual([
      'serve',
      'daemon',
      'channel',
    ]);
  });

  it.each([
    ['channel', ['start', 'telegram'], '`qwen channel` is not supported'],
    ['channel', ['daemon-worker'], 'npm i -g @qwen-code/qwen-code@0'],
    ['serve', ['--port', '8080'], 'Put `serve` first'],
    ['daemon', ['--help'], 'Put `daemon` first'],
  ])('`qwen %s %s` explains itself and exits 1', async (name, args, text) => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const program = new Command('qwen').exitOverride();
    for (const command of terminalCommands()) program.addCommand(command);

    await program.parseAsync([name, ...args], { from: 'user' });

    expect(process.exitCode).toBe(1);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(text));
  });
});
