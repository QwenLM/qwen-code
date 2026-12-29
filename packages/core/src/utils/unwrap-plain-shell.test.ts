/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { unwrapPlainShell } from './shell-utils.js';

describe('unwrapPlainShell', () => {
  it.each([
    ["bash -c 'ls src'", 'ls src'],
    ['sh -c "cat notes.txt"', 'cat notes.txt'],
    [" /usr/bin/bash -lc 'ls\ncat notes.txt' ", 'ls\ncat notes.txt'],
  ])('returns the script of %j', (command, script) => {
    expect(unwrapPlainShell(command)).toBe(script);
  });

  it.each([
    'ls src',
    // More than the script
    "bash -c 'ls' && touch x",
    "bash -c 'ls'; touch x",
    "bash -c 'ls' > x",
    "bash -c 'ls'\ntouch x",
    "bash -c 'ls'x",
    // A script that the outer shell changes first
    'bash -c "cat \\$HOME/x"',
    'bash -c "cat $HOME/x"',
    "bash -c $'cat \\x2e./x'",
    // Another environment, option, shell or program
    "HOME=.. bash -c 'cat ~/x'",
    "bash -O cdable_vars -c 'cd HOME && ls'",
    "zsh -c 'ls'",
    "./bash -c 'ls'",
    "env bash -c 'ls'",
  ])('leaves %j as it is', (command) => {
    expect(unwrapPlainShell(command)).toBe(command);
  });
});
