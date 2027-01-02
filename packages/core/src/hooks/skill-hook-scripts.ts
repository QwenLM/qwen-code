/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { isAbsolute } from 'node:path';
import type { SkillConfig } from '../skills/types.js';
import { HookType, type CommandHookConfig } from './types.js';

type Skill = Pick<SkillConfig, 'hooks' | 'skillRoot'>;
const MAX_SCRIPT_BYTES = 1024 * 1024;
const MAX_SCRIPTS = 32;

// null denotes a no-op. An unresolved entry script permits one-time consent only.
function scriptPath(
  hook: CommandHookConfig,
  root: string | undefined,
): string | null | undefined {
  const { command, args } = hook;
  if (args !== undefined) {
    // Direct execution skips skill root expansion. Project variables depend on the working directory at dispatch.
    const interpreter = /^(node|python3?|bash|sh)$/.test(command);
    if (!interpreter && args.length) return;
    const file = interpreter ? args[0] : command;
    return file && !file.includes('$') ? file : undefined;
  }
  if (process.platform === 'win32' || hook.shell === 'powershell') return;
  if (command === ':' || command === 'true') return null;

  // Require literal paths and known interpreters. Reject unquoted roots that can split or expand as globs.
  const match =
    /^(?:(node|python3?|bash|sh)[ \t]+)?("[^"]+"|'[^']+'|[^ \t"']+)((?:[ \t]+[\w.@=+-]+)*)$/.exec(
      command,
    );
  if (!match || (!match[1] && match[3])) return;
  const word = match[2];
  const quote = word[0] === '"' || word[0] === "'" ? word[0] : '';
  const file = quote ? word.slice(1, -1) : word;
  const prefix = /^\$(?:QWEN_SKILL_ROOT|\{QWEN_SKILL_ROOT\})(?=\/)/.exec(file);
  const literal = prefix ? file.slice(prefix[0].length) : file;
  if (!/^[\w./@+ -]+$/.test(literal)) return;
  if (!prefix) return literal;
  if (!root || quote === "'" || (!quote && /[\s*?[]/.test(root))) return;
  return root + literal;
}

function digestScripts(skill: Skill): string | undefined {
  try {
    const digest = createHash('sha256');
    let remaining = MAX_SCRIPT_BYTES;
    let scripts = 0;
    for (const group of Object.values(skill.hooks ?? {}).flat()) {
      for (const hook of group.hooks) {
        if (hook.type === HookType.Http) continue;
        if (hook.type !== HookType.Command) return;
        const file = scriptPath(hook, skill.skillRoot);
        if (file === null) continue;
        if (
          !file ||
          ++scripts > MAX_SCRIPTS ||
          !isAbsolute(file) ||
          file.split(/[\\/]/).includes('..')
        )
          return;
        if (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(file)) return;
        const path = realpathSync.native(file);
        if (!statSync(path).isFile()) return;
        const fd = openSync(
          path,
          constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
        );
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile() || stat.size > remaining) return;
          remaining -= stat.size;
          // Read one extra byte to detect growth beyond the remaining budget.
          const bytes = Buffer.alloc(stat.size + 1);
          if (readSync(fd, bytes, 0, bytes.length, 0) !== stat.size) return;
          const content = bytes.subarray(0, stat.size);
          if (content.includes(0)) return;
          digest.update(JSON.stringify([path, stat.size])).update(content);
        } finally {
          closeSync(fd);
        }
      }
    }
    return digest.digest('hex');
  } catch {
    return undefined;
  }
}

/** Pin resolved entry paths and contents. The caller checks the hook definition. */
export function snapshotSkillHookScripts(
  skill: Skill,
): { digest: string; unchanged: () => boolean } | undefined {
  const digest = digestScripts(skill);
  if (!digest) return;
  return { digest, unchanged: () => digestScripts(skill) === digest };
}
