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

// null 表示空操作。无法确定入口脚本的命令只允许单次确认。
function scriptPath(
  hook: CommandHookConfig,
  root: string | undefined,
): string | null | undefined {
  const { command, args } = hook;
  if (args !== undefined) {
    // 直接执行时不展开 Skill 根变量，项目变量则依赖触发事件时的工作目录。
    const interpreter = /^(node|python3?|bash|sh)$/.test(command);
    if (!interpreter && args.length) return;
    const file = interpreter ? args[0] : command;
    return file && !file.includes('$') ? file : undefined;
  }
  if (process.platform === 'win32' || hook.shell === 'powershell') return;
  if (command === ':' || command === 'true') return null;

  // 只接受字面路径和已知解释器。未加引号的根目录不能引发分词或通配。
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
          // 多读一字节，确保文件增长也不会突破总量限制。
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

/** 调用方另行校验 Hook 定义，此处只固定入口文件的实际路径与内容。 */
export function snapshotSkillHookScripts(
  skill: Skill,
): { digest: string; unchanged: () => boolean } | undefined {
  const digest = digestScripts(skill);
  if (!digest) return;
  return { digest, unchanged: () => digestScripts(skill) === digest };
}
