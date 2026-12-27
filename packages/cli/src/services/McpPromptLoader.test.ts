/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { McpPromptLoader } from './McpPromptLoader.js';
import type { Config } from '@qwen-code/qwen-code-core';
import type { PromptArgument } from '@modelcontextprotocol/sdk/types.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CommandKind, type CommandContext } from '../ui/commands/types.js';
import * as cliCore from '@qwen-code/qwen-code-core/prompts/mcp-prompts.js';

// Define the mock prompt data at a higher scope
const mockPrompt = {
  name: 'test-prompt',
  description: 'A test prompt.',
  serverName: 'test-server',
  arguments: [
    { name: 'name', required: true, description: "The animal's name." },
    { name: 'age', required: true, description: "The animal's age." },
    { name: 'species', required: true, description: "The animal's species." },
    {
      name: 'enclosure',
      required: false,
      description: "The animal's enclosure.",
    },
    { name: 'trail', required: false, description: "The animal's trail." },
  ],
  invoke: vi.fn().mockResolvedValue({
    messages: [{ content: { type: 'text', text: 'Hello, world!' } }],
  }),
};

describe('McpPromptLoader', () => {
  const mockConfig = {} as Config;

  // Use a beforeEach to set up and clean a spy for each test
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(cliCore, 'getMCPServerPrompts').mockReturnValue([mockPrompt]);
  });

  // --- `parseArgs` tests remain the same ---

  describe('parseArgs', () => {
    it('should handle multi-word positional arguments', () => {
      const loader = new McpPromptLoader(mockConfig);
      const promptArgs: PromptArgument[] = [
        { name: 'arg1', required: true },
        { name: 'arg2', required: true },
      ];
      const userArgs = 'hello world';
      const result = loader.parseArgs(userArgs, promptArgs);
      expect(result).toEqual({ arg1: 'hello', arg2: 'world' });
    });

    it('should handle quoted multi-word positional arguments', () => {
      const loader = new McpPromptLoader(mockConfig);
      const promptArgs: PromptArgument[] = [
        { name: 'arg1', required: true },
        { name: 'arg2', required: true },
      ];
      const userArgs = '"hello world" foo';
      const result = loader.parseArgs(userArgs, promptArgs);
      expect(result).toEqual({ arg1: 'hello world', arg2: 'foo' });
    });

    it('should handle a single positional argument with multiple words', () => {
      const loader = new McpPromptLoader(mockConfig);
      const promptArgs: PromptArgument[] = [{ name: 'arg1', required: true }];
      const userArgs = 'hello world';
      const result = loader.parseArgs(userArgs, promptArgs);
      expect(result).toEqual({ arg1: 'hello world' });
    });

    it('should handle escaped quotes in positional arguments', () => {
      const loader = new McpPromptLoader(mockConfig);
      const promptArgs: PromptArgument[] = [{ name: 'arg1', required: true }];
      const userArgs = '"hello \\"world\\""';
      const result = loader.parseArgs(userArgs, promptArgs);
      expect(result).toEqual({ arg1: 'hello "world"' });
    });

    it('should handle escaped backslashes in positional arguments', () => {
      const loader = new McpPromptLoader(mockConfig);
      const promptArgs: PromptArgument[] = [{ name: 'arg1', required: true }];
      const userArgs = '"hello\\\\world"';
      const result = loader.parseArgs(userArgs, promptArgs);
      expect(result).toEqual({ arg1: 'hello\\world' });
    });

    it('should handle named args followed by positional args', () => {
      const loader = new McpPromptLoader(mockConfig);
      const promptArgs: PromptArgument[] = [
        { name: 'named', required: true },
        { name: 'pos', required: true },
      ];
      const userArgs = '--named="value" positional';
      const result = loader.parseArgs(userArgs, promptArgs);
      expect(result).toEqual({ named: 'value', pos: 'positional' });
    });

    it('should preserve empty optional named arguments', () => {
      const loader = new McpPromptLoader(mockConfig);
      const promptArgs: PromptArgument[] = [{ name: 'trail', required: false }];
      const userArgs = '--trail=""';
      const result = loader.parseArgs(userArgs, promptArgs);
      expect(result).toEqual({ trail: '' });
    });

    it('should map positional args to optional parameters (#7314)', () => {
      const loader = new McpPromptLoader(mockConfig);
      const promptArgs: PromptArgument[] = [{ name: 'input', required: false }];
      const userArgs = 'abc';
      const result = loader.parseArgs(userArgs, promptArgs);
      expect(result).toEqual({ input: 'abc' });
    });

    it('should map positional args to a mix of required and optional params (#7314)', () => {
      const loader = new McpPromptLoader(mockConfig);
      const promptArgs: PromptArgument[] = [
        { name: 'name', required: true },
        { name: 'detail', required: false },
      ];
      const userArgs = 'alice extra-info';
      const result = loader.parseArgs(userArgs, promptArgs);
      expect(result).toEqual({ name: 'alice', detail: 'extra-info' });
    });

    it('should not error when optional params lack positional values (#7314)', () => {
      const loader = new McpPromptLoader(mockConfig);
      const promptArgs: PromptArgument[] = [
        { name: 'name', required: true },
        { name: 'detail', required: false },
      ];
      const userArgs = 'alice';
      const result = loader.parseArgs(userArgs, promptArgs);
      expect(result).toEqual({ name: 'alice' });
    });

    it('should not assign empty string to optional params when no positional input exists', () => {
      const loader = new McpPromptLoader(mockConfig);
      const promptArgs: PromptArgument[] = [
        { name: 'name', required: true },
        { name: 'detail', required: false },
      ];
      const userArgs = '--name="alice"';
      const result = loader.parseArgs(userArgs, promptArgs);
      expect(result).toEqual({ name: 'alice' });
    });

    it('should error on missing required args even without positional input', () => {
      const loader = new McpPromptLoader(mockConfig);
      const promptArgs: PromptArgument[] = [
        { name: 'name', required: true },
        { name: 'age', required: true },
        { name: 'species', required: true },
      ];
      const userArgs = '--name="alice"';
      const result = loader.parseArgs(userArgs, promptArgs);
      expect(result).toBeInstanceOf(Error);
      expect((result as Error).message).toBe(
        'Missing required argument(s): --age, --species',
      );
    });

    it('should map positional args to required params before optional regardless of declaration order', () => {
      const loader = new McpPromptLoader(mockConfig);
      const promptArgs: PromptArgument[] = [
        { name: 'detail', required: false },
        { name: 'name', required: true },
      ];
      const userArgs = 'alice';
      const result = loader.parseArgs(userArgs, promptArgs);
      expect(result).toEqual({ name: 'alice' });
    });

    it('should treat empty required named arguments as provided', () => {
      const loader = new McpPromptLoader(mockConfig);
      const promptArgs: PromptArgument[] = [
        { name: 'name', required: true },
        { name: 'age', required: true },
      ];
      const userArgs = '--name="" --age=""';
      const result = loader.parseArgs(userArgs, promptArgs);
      expect(result).toEqual({ name: '', age: '' });
    });

    it('should handle positional args followed by named args', () => {
      const loader = new McpPromptLoader(mockConfig);
      const promptArgs: PromptArgument[] = [
        { name: 'pos', required: true },
        { name: 'named', required: true },
      ];
      const userArgs = 'positional --named="value"';
      const result = loader.parseArgs(userArgs, promptArgs);
      expect(result).toEqual({ pos: 'positional', named: 'value' });
    });

    it('should handle positional args interspersed with named args', () => {
      const loader = new McpPromptLoader(mockConfig);
      const promptArgs: PromptArgument[] = [
        { name: 'pos1', required: true },
        { name: 'named', required: true },
        { name: 'pos2', required: true },
      ];
      const userArgs = 'p1 --named="value" p2';
      const result = loader.parseArgs(userArgs, promptArgs);
      expect(result).toEqual({ pos1: 'p1', named: 'value', pos2: 'p2' });
    });

    it('should treat an escaped quote at the start as a literal', () => {
      const loader = new McpPromptLoader(mockConfig);
      const promptArgs: PromptArgument[] = [
        { name: 'arg1', required: true },
        { name: 'arg2', required: true },
      ];
      const userArgs = '\\"hello world';
      const result = loader.parseArgs(userArgs, promptArgs);
      expect(result).toEqual({ arg1: '"hello', arg2: 'world' });
    });

    it('should handle a complex mix of args', () => {
      const loader = new McpPromptLoader(mockConfig);
      const promptArgs: PromptArgument[] = [
        { name: 'pos1', required: true },
        { name: 'named1', required: true },
        { name: 'pos2', required: true },
        { name: 'named2', required: true },
        { name: 'pos3', required: true },
      ];
      const userArgs =
        'p1 --named1="value 1" "p2 has spaces" --named2=value2 "p3 \\"with quotes\\""';
      const result = loader.parseArgs(userArgs, promptArgs);
      expect(result).toEqual({
        pos1: 'p1',
        named1: 'value 1',
        pos2: 'p2 has spaces',
        named2: 'value2',
        pos3: 'p3 "with quotes"',
      });
    });

    it('should forward positional input as "input" when promptArgs is undefined', () => {
      const loader = new McpPromptLoader(mockConfig);
      const result = loader.parseArgs('hello world', undefined);
      expect(result).toEqual({ input: 'hello world' });
    });

    it('should forward positional input as "input" when promptArgs is empty', () => {
      const loader = new McpPromptLoader(mockConfig);
      const result = loader.parseArgs('hello world', []);
      expect(result).toEqual({ input: 'hello world' });
    });

    it('should return empty object when promptArgs is undefined and no input', () => {
      const loader = new McpPromptLoader(mockConfig);
      const result = loader.parseArgs('', undefined);
      expect(result).toEqual({});
    });

    it('should forward named args when promptArgs is undefined', () => {
      const loader = new McpPromptLoader(mockConfig);
      const result = loader.parseArgs('--key="value"', undefined);
      expect(result).toEqual({ key: 'value' });
    });

    it('should forward both named and positional args when promptArgs is undefined', () => {
      const loader = new McpPromptLoader(mockConfig);
      const result = loader.parseArgs('--key="value" some text', undefined);
      expect(result).toEqual({ key: 'value', input: 'some text' });
    });

    it('should strip quotes from positional input when promptArgs is undefined', () => {
      const loader = new McpPromptLoader(mockConfig);
      const result = loader.parseArgs('"hello world"', undefined);
      expect(result).toEqual({ input: 'hello world' });
    });

    it('should not overwrite a named "input" arg with positional text', () => {
      const loader = new McpPromptLoader(mockConfig);
      const result = loader.parseArgs(
        '--input="named value" some text',
        undefined,
      );
      expect(result).toEqual({ input: 'named value' });
    });
  });

  describe('loadCommands', () => {
    const mockConfigWithPrompts = {
      getMcpServers: () => ({
        'test-server': { httpUrl: 'https://test-server.com' },
      }),
    } as unknown as Config;

    it('should load prompts as slash commands', async () => {
      const loader = new McpPromptLoader(mockConfigWithPrompts);
      const commands = await loader.loadCommands(new AbortController().signal);
      expect(commands).toHaveLength(1);
      expect(commands[0].name).toBe('test-prompt');
      expect(commands[0].description).toBe('A test prompt.');
      expect(commands[0].kind).toBe(CommandKind.MCP_PROMPT);
    });

    it('should handle prompt invocation successfully', async () => {
      const loader = new McpPromptLoader(mockConfigWithPrompts);
      const commands = await loader.loadCommands(new AbortController().signal);
      const action = commands[0].action!;
      const context = {} as CommandContext;
      const result = await action(context, 'test-name 123 tiger');
      expect(mockPrompt.invoke).toHaveBeenCalledWith({
        name: 'test-name',
        age: '123',
        species: 'tiger',
      });
      expect(result).toEqual({
        type: 'submit_prompt',
        content: JSON.stringify('Hello, world!'),
      });
    });

    it('should return an error for missing required arguments', async () => {
      const loader = new McpPromptLoader(mockConfigWithPrompts);
      const commands = await loader.loadCommands(new AbortController().signal);
      const action = commands[0].action!;
      const context = {} as CommandContext;
      const result = await action(context, 'test-name');
      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: 'Missing required argument(s): --age, --species',
      });
    });

    it('should forward user input when prompt has no declared arguments', async () => {
      vi.spyOn(cliCore, 'getMCPServerPrompts').mockReturnValue([
        { ...mockPrompt, arguments: undefined },
      ]);
      const loader = new McpPromptLoader(mockConfigWithPrompts);
      const commands = await loader.loadCommands(new AbortController().signal);
      const action = commands[0].action!;
      const context = {} as CommandContext;
      const result = await action(context, 'some user input');
      expect(mockPrompt.invoke).toHaveBeenCalledWith({
        input: 'some user input',
      });
      expect(result).toEqual({
        type: 'submit_prompt',
        content: JSON.stringify('Hello, world!'),
      });
    });

    it('should return an error message if prompt invocation fails', async () => {
      vi.spyOn(mockPrompt, 'invoke').mockRejectedValue(
        new Error('Invocation failed!'),
      );
      const loader = new McpPromptLoader(mockConfigWithPrompts);
      const commands = await loader.loadCommands(new AbortController().signal);
      const action = commands[0].action!;
      const context = {} as CommandContext;
      const result = await action(context, 'test-name 123 tiger');
      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: 'Error: Invocation failed!',
      });
    });

    it('should return an empty array if config is not available', async () => {
      const loader = new McpPromptLoader(null);
      const commands = await loader.loadCommands(new AbortController().signal);
      expect(commands).toEqual([]);
    });

    describe('completion', () => {
      it('should suggest no arguments when using positional arguments', async () => {
        const loader = new McpPromptLoader(mockConfigWithPrompts);
        const commands = await loader.loadCommands(
          new AbortController().signal,
        );
        const completion = commands[0].completion!;
        const context = {
          invocation: {
            raw: '/find "Fluffy" 5 "Cat" ',
            name: 'find',
            args: '"Fluffy" 5 "Cat"',
          },
        } as CommandContext;
        const suggestions = await completion(context, '');
        // Positional args fill the required params, so nothing is suggested
        // and Enter executes the prompt (#7991).
        expect(suggestions).toEqual([]);
      });

      it('should handle mixed named and positional arguments', async () => {
        const loader = new McpPromptLoader(mockConfigWithPrompts);
        const commands = await loader.loadCommands(
          new AbortController().signal,
        );
        const completion = commands[0].completion!;
        const context = {
          invocation: {
            raw: '/find --name="test-name" Fluffy 5 ',
            name: 'find',
            args: '--name="test-name" Fluffy 5',
          },
        } as CommandContext;
        const suggestions = await completion(context, '');
        // --name fills "name" by name; the two positional tokens fill the
        // remaining required args (age, species), so nothing is suggested
        // and Enter executes the prompt (#7991).
        expect(suggestions).toEqual([]);
      });

      it('should handle multi-word quoted positional arguments', async () => {
        const loader = new McpPromptLoader(mockConfigWithPrompts);
        const commands = await loader.loadCommands(
          new AbortController().signal,
        );
        const completion = commands[0].completion!;
        const context = {
          invocation: {
            raw: '/find "Fluffy Cat" 5 ',
            name: 'find',
            args: '"Fluffy Cat" 5',
          },
        } as CommandContext;
        const suggestions = await completion(context, '');
        expect(suggestions).toEqual(['--species="']);
      });

      it('should suggest all arguments when none are present', async () => {
        const loader = new McpPromptLoader(mockConfigWithPrompts);
        const commands = await loader.loadCommands(
          new AbortController().signal,
        );
        const completion = commands[0].completion!;
        const context = {
          invocation: {
            raw: '/find ',
            name: 'find',
            args: '',
          },
        } as CommandContext;
        const suggestions = await completion(context, '');
        // Only required args are suggested; optional args don't block
        // Enter-to-execute (#7991).
        expect(suggestions).toEqual(['--name="', '--age="', '--species="']);
      });

      it('should suggest no arguments when all required arguments are present', async () => {
        const loader = new McpPromptLoader(mockConfigWithPrompts);
        const commands = await loader.loadCommands(
          new AbortController().signal,
        );
        const completion = commands[0].completion!;
        const context = {
          invocation: {
            raw: '/find --name="test-name" --age="6" --species="tiger" ',
            name: 'find',
            args: '--name="test-name" --age="6" --species="tiger"',
          },
        } as CommandContext;
        const suggestions = await completion(context, '');
        // All required args are filled; only optional remain → empty list
        // so Enter executes the prompt with defaults (#7991).
        expect(suggestions).toEqual([]);
      });

      it('should suggest optional arguments matching a partial argument once required are filled', async () => {
        const loader = new McpPromptLoader(mockConfigWithPrompts);
        const commands = await loader.loadCommands(
          new AbortController().signal,
        );
        const completion = commands[0].completion!;
        const context = {
          invocation: {
            raw: '/find --name="test-name" --age="6" --species="tiger" --enc',
            name: 'find',
            args: '--name="test-name" --age="6" --species="tiger" --enc',
          },
        } as CommandContext;
        const suggestions = await completion(context, '--enc');
        // Required args are filled; typing an optional flag discovers it
        // without blocking Enter-to-execute for an empty partial (#7991).
        expect(suggestions).toEqual(['--enclosure="']);
      });

      it('should recognize unquoted named arguments as provided', async () => {
        const loader = new McpPromptLoader(mockConfigWithPrompts);
        const commands = await loader.loadCommands(
          new AbortController().signal,
        );
        const completion = commands[0].completion!;
        const context = {
          invocation: {
            raw: '/find --name=alice --age=6 ',
            name: 'find',
            args: '--name=alice --age=6',
          },
        } as CommandContext;
        const suggestions = await completion(context, '');
        expect(suggestions).toEqual(['--species="']);
      });

      it('should suggest all arguments when required args are still missing', async () => {
        const loader = new McpPromptLoader(mockConfigWithPrompts);
        const commands = await loader.loadCommands(
          new AbortController().signal,
        );
        const completion = commands[0].completion!;
        const context = {
          invocation: {
            raw: '/find --name="test-name" --age="6" ',
            name: 'find',
            args: '--name="test-name" --age="6"',
          },
        } as CommandContext;
        const suggestions = await completion(context, '');
        // Only the remaining required arg is suggested; optional args
        // are not suggested until all required are filled (#7991).
        expect(suggestions).toEqual(['--species="']);
      });

      it('should suggest no arguments when all are present', async () => {
        const loader = new McpPromptLoader(mockConfigWithPrompts);
        const commands = await loader.loadCommands(
          new AbortController().signal,
        );
        const completion = commands[0].completion!;
        const context = {} as CommandContext;
        const suggestions = await completion(
          context,
          '--name="test-name" --age="6" --species="tiger" --enclosure="Tiger Den" --trail="Jungle"',
        );
        expect(suggestions).toEqual([]);
      });

      it('should suggest nothing for prompts with no arguments', async () => {
        // Temporarily override the mock to return a prompt with no args
        vi.spyOn(cliCore, 'getMCPServerPrompts').mockReturnValue([
          { ...mockPrompt, arguments: [] },
        ]);
        const loader = new McpPromptLoader(mockConfigWithPrompts);
        const commands = await loader.loadCommands(
          new AbortController().signal,
        );
        const completion = commands[0].completion!;
        const context = {} as CommandContext;
        const suggestions = await completion(context, '');
        expect(suggestions).toEqual([]);
      });

      it('should suggest arguments matching a partial argument', async () => {
        const loader = new McpPromptLoader(mockConfigWithPrompts);
        const commands = await loader.loadCommands(
          new AbortController().signal,
        );
        const completion = commands[0].completion!;
        const context = {
          invocation: {
            raw: '/find --s',
            name: 'find',
            args: '--s',
          },
        } as CommandContext;
        const suggestions = await completion(context, '--s');
        expect(suggestions).toEqual(['--species="']);
      });

      it('should suggest optional arguments matching a partial even when required args are missing', async () => {
        const loader = new McpPromptLoader(mockConfigWithPrompts);
        const commands = await loader.loadCommands(
          new AbortController().signal,
        );
        const completion = commands[0].completion!;
        const context = {
          invocation: {
            raw: '/find --enc',
            name: 'find',
            args: '--enc',
          },
        } as CommandContext;
        const suggestions = await completion(context, '--enc');
        expect(suggestions).toEqual(['--enclosure="']);
      });

      it('should suggest arguments even when a partial argument is parsed as a value', async () => {
        const loader = new McpPromptLoader(mockConfigWithPrompts);
        const commands = await loader.loadCommands(
          new AbortController().signal,
        );
        const completion = commands[0].completion!;
        const context = {
          invocation: {
            raw: '/find --name="test" --a',
            name: 'find',
            args: '--name="test" --a',
          },
        } as CommandContext;
        const suggestions = await completion(context, '--a');
        expect(suggestions).toEqual(['--age="']);
      });

      it('should auto-close the quote for a named argument value', async () => {
        const loader = new McpPromptLoader(mockConfigWithPrompts);
        const commands = await loader.loadCommands(
          new AbortController().signal,
        );
        const completion = commands[0].completion!;
        const context = {
          invocation: {
            raw: '/find --name="test',
            name: 'find',
            args: '--name="test',
          },
        } as CommandContext;
        const suggestions = await completion(context, '--name="test');
        expect(suggestions).toEqual(['--name="test"']);
      });

      it('should auto-close the quote for an empty named argument value', async () => {
        const loader = new McpPromptLoader(mockConfigWithPrompts);
        const commands = await loader.loadCommands(
          new AbortController().signal,
        );
        const completion = commands[0].completion!;
        const context = {
          invocation: {
            raw: '/find --name="',
            name: 'find',
            args: '--name="',
          },
        } as CommandContext;
        const suggestions = await completion(context, '--name="');
        expect(suggestions).toEqual(['--name=""']);
      });

      it('should not add a quote if already present', async () => {
        const loader = new McpPromptLoader(mockConfigWithPrompts);
        const commands = await loader.loadCommands(
          new AbortController().signal,
        );
        const completion = commands[0].completion!;
        const context = {
          invocation: {
            raw: '/find --name="test"',
            name: 'find',
            args: '--name="test"',
          },
        } as CommandContext;
        const suggestions = await completion(context, '--name="test"');
        expect(suggestions).toEqual([]);
      });
    });
  });
});
