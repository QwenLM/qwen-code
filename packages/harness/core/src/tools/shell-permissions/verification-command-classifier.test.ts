/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { initializeShellParsers } from '../../utils/shell-utils.js';
import { classifyVerificationCommand } from './verification-command-classifier.js';

describe('classifyVerificationCommand', () => {
  beforeAll(async () => {
    await initializeShellParsers();
  });

  it.each([
    ['npm test', 'test'],
    ['python -m pytest', 'test'],
    ['npx vitest run', 'test'],
    ['cmake --build build', 'build'],
    ['tsc -b', 'build'],
    ['pnpm exec eslint .', 'lint'],
    ['ruff check .', 'lint'],
    ['tsc --noEmit', 'typecheck'],
    ['env CI=1 npm run typecheck', 'typecheck'],
  ])('classifies %s as %s', (command, expected) => {
    expect(classifyVerificationCommand(command)).toMatchObject({
      type: expected,
      commandCount: 1,
      version: 'verification_command_v1',
    });
  });

  it('classifies multiple verification types as mixed', () => {
    expect(
      classifyVerificationCommand('npm run lint && npm test'),
    ).toMatchObject({
      type: 'mixed',
      commandCount: 2,
      exitCodeAttributable: false,
    });
  });

  it.each([
    ['npm test', true],
    ['env CI=1 npm test', true],
    ['pytest > result.txt', true],
    ['cd repo && npm test', false],
    ['pytest | tee result.txt', false],
    ['pytest || true', false],
    ['pytest &', false],
  ])('exposes reliable shell shape for %s', (command, reliable) => {
    expect(classifyVerificationCommand(command).exitCodeAttributable).toBe(
      reliable,
    );
  });

  it.each(['npm run verify', 'npm run check', 'timeout 30 pytest', 'echo test']) (
    'keeps unsupported command %s as none',
    (command) => {
      expect(classifyVerificationCommand(command)).toMatchObject({
        type: 'none',
        commandCount: 0,
      });
    },
  );
});
