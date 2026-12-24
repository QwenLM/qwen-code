/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { Parser, Tree, Query } from 'web-tree-sitter';
import {
  initializeShellParsers,
  parseBashCommandDetails,
  hasRedirection,
  withBashSyntaxTree,
  getBashClampCommandSegments,
} from './shell-utils.js';

beforeAll(initializeShellParsers);
beforeEach(() => {
  vi.spyOn(os, 'platform').mockReturnValue('linux');
});
afterEach(() => vi.restoreAllMocks());

describe('Bash WASM resource ownership', () => {
  it.each([
    'true',
    'echo $(cat input.txt) > output.txt',
    'echo "unterminated',
    'echo ${foo@P}',
  ])('releases parser and tree after parsing %s', (command) => {
    const parserDelete = vi.spyOn(Parser.prototype, 'delete');
    const treeDelete = vi.spyOn(Tree.prototype, 'delete');
    const result = parseBashCommandDetails(command);
    expect(result).not.toBeNull();
    expect(parserDelete).toHaveBeenCalledTimes(1);
    expect(treeDelete).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['echo hello > output.txt', true],
    ['echo "a > b"', false],
    ['echo hello > /dev/null', false],
    ['cat <<EOF\nhello\nEOF', true],
  ])(
    'preserves redirection detection and cleanup for %s',
    (command, expected) => {
      const parserDelete = vi.spyOn(Parser.prototype, 'delete');
      const treeDelete = vi.spyOn(Tree.prototype, 'delete');
      expect(hasRedirection(command as string)).toBe(expected);
      const allocated = expected || command === 'echo "a > b"' ? 1 : 0;
      expect(parserDelete).toHaveBeenCalledTimes(allocated);
      expect(treeDelete).toHaveBeenCalledTimes(allocated);
    },
  );

  it('does not allocate a parser for whitespace', () => {
    const setLanguage = vi.spyOn(Parser.prototype, 'setLanguage');
    expect(parseBashCommandDetails('   ')).toBeNull();
    expect(setLanguage).not.toHaveBeenCalled();
  });

  it('releases the parser when assigning its language fails', () => {
    vi.spyOn(Parser.prototype, 'setLanguage').mockImplementationOnce(() => {
      throw new Error('language failure');
    });
    const parserDelete = vi.spyOn(Parser.prototype, 'delete');
    expect(parseBashCommandDetails('true')).toBeNull();
    expect(parserDelete).toHaveBeenCalledTimes(1);
  });

  it('releases the parser on parse failure', () => {
    vi.spyOn(Parser.prototype, 'parse').mockImplementationOnce(() => {
      throw new Error('parse failure');
    });
    const parserDelete = vi.spyOn(Parser.prototype, 'delete');
    expect(parseBashCommandDetails('true')).toBeNull();
    expect(parserDelete).toHaveBeenCalledTimes(1);
  });

  it('releases a discarded tree when the deadline expires', () => {
    const parse = Parser.prototype.parse;
    vi.spyOn(Parser.prototype, 'parse').mockImplementationOnce(function (
      this: Parser,
      command,
      oldTree,
      options,
    ) {
      const tree = parse.call(this, command, oldTree);
      options?.progressCallback?.({ currentOffset: 0, hasError: false });
      return tree;
    });
    vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValue(2000);
    const parserDelete = vi.spyOn(Parser.prototype, 'delete');
    const treeDelete = vi.spyOn(Tree.prototype, 'delete');
    expect(parseBashCommandDetails('true')).toBeNull();
    expect(parserDelete).toHaveBeenCalledTimes(1);
    expect(treeDelete).toHaveBeenCalledTimes(1);
  });

  it('releases the tree if traversal throws', () => {
    vi.spyOn(Tree.prototype, 'rootNode', 'get').mockImplementationOnce(() => {
      throw new Error('traversal failure');
    });
    const treeDelete = vi.spyOn(Tree.prototype, 'delete');
    expect(() => parseBashCommandDetails('true')).toThrow('traversal failure');
    expect(treeDelete).toHaveBeenCalledTimes(1);
  });

  it('releases the tree if error diagnostics fail', () => {
    vi.spyOn(Query.prototype, 'captures').mockImplementationOnce(() => {
      throw new Error('query failure');
    });
    const treeDelete = vi.spyOn(Tree.prototype, 'delete');
    const queryDelete = vi.spyOn(Query.prototype, 'delete');
    expect(parseBashCommandDetails('echo "unterminated')?.hasError).toBe(true);
    expect(queryDelete).toHaveBeenCalledTimes(1);
    expect(treeDelete).toHaveBeenCalledTimes(1);
  });

  it('keeps callback nodes alive after parser disposal and releases all resources in repeated calls', () => {
    const parserDelete = vi.spyOn(Parser.prototype, 'delete');
    const treeDelete = vi.spyOn(Tree.prototype, 'delete');
    for (let i = 0; i < 1000; i++) {
      expect(
        parseBashCommandDetails(
          'echo $(cat input.txt) > output.txt',
        )?.details.map((d) => d.name),
      ).toEqual(['echo', 'cat', 'redirection (>)']);
      expect(hasRedirection('echo hello > output.txt')).toBe(true);
      expect(withBashSyntaxTree('true', (root) => root.text)).toBe('true');
      expect(getBashClampCommandSegments('echo hello && true')).toEqual([
        'echo hello',
        'true',
      ]);
    }
    expect(parserDelete).toHaveBeenCalledTimes(4000);
    expect(treeDelete).toHaveBeenCalledTimes(4000);
  });
});
