/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import path from 'node:path';
import {
  extractSlashCommandToken,
  extractCommandStyleToken,
  extractPotentialCommandStyleToken,
} from './slashCommandToken.js';

describe('slashCommandToken', () => {
  describe('extractSlashCommandToken', () => {
    it('returns the command name for a plain slash command', () => {
      expect(extractSlashCommandToken('/model')).toBe('model');
      expect(extractSlashCommandToken('  /model sonnet  ')).toBe('model');
    });

    it('accepts the full command-name character set', () => {
      expect(extractSlashCommandToken('/server:prompt')).toBe('server:prompt');
      expect(extractSlashCommandToken('/my_command-2')).toBe('my_command-2');
      expect(extractSlashCommandToken('/apps/web:deploy')).toBe(
        'apps/web:deploy',
      );
      expect(
        extractSlashCommandToken('/packages/frontend:jit-demo arg1'),
      ).toBe('packages/frontend:jit-demo');
    });

    it('returns null for nested paths', () => {
      expect(extractSlashCommandToken('/etc/hosts')).toBeNull();
      expect(extractSlashCommandToken('/home/user/x.txt')).toBeNull();
    });

    it.each(['/Users/me/src/app.ts:42', '/tmp/file.ts:10:8 看下这里'])(
      'leaves source locations in the prompt when the catalog has no match: %s',
      (input) => {
        expect(extractSlashCommandToken(input)).toBeNull();
        expect(extractCommandStyleToken(input)).toBeNull();
      },
    );

    it('returns null when the token names an existing absolute path', () => {
      const cwd = process.cwd();
      const rootEntry = path
        .relative(path.parse(cwd).root, cwd)
        .split(path.sep)[0];
      expect(extractSlashCommandToken(`/${rootEntry}`)).toBeNull();
    });

    it('returns null for unsupported character sets', () => {
      expect(extractSlashCommandToken('/über')).toBeNull();
      expect(extractSlashCommandToken('/hello world')).toBe('hello');
      expect(extractSlashCommandToken('/')).toBeNull();
    });

    it('returns null for input that is not slash-prefixed', () => {
      expect(extractSlashCommandToken('model')).toBeNull();
      expect(extractSlashCommandToken('?help')).toBeNull();
    });
  });

  describe('extractCommandStyleToken', () => {
    it('accepts both the slash and question-mark prefixes', () => {
      expect(extractCommandStyleToken('/help')).toBe('help');
      expect(extractCommandStyleToken('?help')).toBe('help');
      expect(extractCommandStyleToken('  ?help me  ')).toBe('help');
    });

    it('applies the same rejections as the slash-only variant', () => {
      expect(extractCommandStyleToken('/etc/hosts')).toBeNull();
      expect(extractCommandStyleToken('?über')).toBeNull();
      expect(extractCommandStyleToken('help')).toBeNull();
    });
  });

  describe('extractPotentialCommandStyleToken', () => {
    it('keeps ambiguous root paths and non-ASCII names until catalog resolution', () => {
      expect(extractPotentialCommandStyleToken('/tmp')).toBe('tmp');
      expect(extractPotentialCommandStyleToken('/中文命令')).toBe('中文命令');
    });

    it('keeps unambiguous directory-scoped commands and rejects paths without a command separator', () => {
      expect(extractPotentialCommandStyleToken('/apps/web:deploy')).toBe(
        'apps/web:deploy',
      );
      expect(extractPotentialCommandStyleToken('?apps/web:deploy')).toBe(
        'apps/web:deploy',
      );
      expect(extractPotentialCommandStyleToken('/Users/me/project')).toBeNull();
      expect(extractPotentialCommandStyleToken('// comment')).toBeNull();
      expect(extractPotentialCommandStyleToken('/* comment */')).toBeNull();
    });
  });
});
