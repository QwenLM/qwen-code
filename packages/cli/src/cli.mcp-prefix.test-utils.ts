/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, type Mock } from 'vitest';
import { runCliEntry } from './cli.js';

export function registerMcpPrefixTests(
  mocks: {
    main: Mock;
    mcpAddHandler: Mock;
    mcpListHandler: Mock;
    mcpRemoveHandler: Mock;
  },
  output: () => { stdout: string[]; stderr: string[] },
) {
  it('does not interpret positional tokens after mcp -- as global options', async () => {
    await runCliEntry(['mcp', '--', '--safe-mode', 'remove', 'victim']);

    expect(mocks.mcpRemoveHandler).not.toHaveBeenCalled();
    expect(output().stdout.join('')).toContain('Usage: qwen mcp');
    expect(mocks.main).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    { prefix: [] },
    { prefix: ['--debug'] },
    { prefix: ['-d'] },
    { prefix: ['--debug=false'] },
    { prefix: ['--no-debug'] },
    { prefix: ['--safe-mode'] },
    { prefix: ['--proxy', 'http://proxy.invalid'] },
    { prefix: ['--telemetry-outfile', 'cli.log'] },
  ])(
    'preserves MCP server arguments after global prefix $prefix',
    async ({ prefix }) => {
      const serverArgs = [
        'run',
        '-d',
        '--proxy',
        'server-proxy',
        '--telemetry-outfile',
        'server.log',
        'alpine',
        '0x10',
        '--args',
        'value',
      ];

      await runCliEntry([
        'mcp',
        ...prefix,
        'add',
        'server',
        'docker',
        ...serverArgs,
      ]);

      expect(mocks.mcpAddHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'server',
          commandOrUrl: 'docker',
          args: serverArgs,
        }),
      );
      expect(mocks.main).not.toHaveBeenCalled();
    },
  );

  it('applies safe mode during MCP list and restores the previous setting', async () => {
    const previous = process.env['QWEN_CODE_SAFE_MODE'];
    let duringDispatch: string | undefined;
    mocks.mcpListHandler.mockImplementationOnce(() => {
      duringDispatch = process.env['QWEN_CODE_SAFE_MODE'];
    });
    await runCliEntry(['mcp', '--safe-mode', 'list']);
    expect(duringDispatch).toBe('1');
    expect(process.env['QWEN_CODE_SAFE_MODE']).toBe(previous);
  });

  it.each(['--debug', '--safe-mode'])(
    'dispatches MCP commands through the dedicated parser when %s precedes the subcommand',
    async (option) => {
      await runCliEntry(['mcp', option, 'list']);

      expect(mocks.main).not.toHaveBeenCalled();
      expect(mocks.mcpListHandler).toHaveBeenCalledTimes(1);
      expect(output().stdout.join('')).not.toContain('Usage: qwen mcp');
    },
  );

  it.each([
    { argv: ['mcp', '--debug'] },
    { argv: ['mcp', '--debug', '--help'] },
    { argv: ['mcp', '--debug', '--help', 'add', 'server', 'command'] },
  ])(
    'prints MCP help without executing a subcommand: $argv',
    async ({ argv }) => {
      await runCliEntry(argv);

      expect(output().stdout.join('')).toContain('Usage: qwen mcp');
      expect(mocks.mcpAddHandler).not.toHaveBeenCalled();
      expect(mocks.main).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    },
  );

  it('keeps a global option value separate from the MCP command', async () => {
    await runCliEntry(['mcp', '--proxy', 'list', 'add', 'server', 'command']);

    expect(mocks.mcpListHandler).not.toHaveBeenCalled();
    expect(mocks.mcpAddHandler).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'server', commandOrUrl: 'command' }),
    );
  });

  it('rejects unknown prefix options before running MCP commands', async () => {
    await runCliEntry(['mcp', '--unknown', 'list']);

    expect(process.exitCode).toBe(1);
    expect(output().stderr.join('')).toContain('Unknown argument: unknown');
    expect(output().stdout.join('')).toContain('Usage: qwen mcp');
    expect(mocks.mcpListHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });

  it('rejects default-command options before an MCP subcommand', async () => {
    await runCliEntry(['mcp', '--model', 'test-model', 'list']);

    expect(process.exitCode).toBe(1);
    expect(output().stderr.join('')).toContain('Unknown argument: model');
    expect(mocks.mcpListHandler).not.toHaveBeenCalled();
    expect(mocks.main).not.toHaveBeenCalled();
  });
}
