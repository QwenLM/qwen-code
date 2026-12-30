/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { Storage } from '../config/storage.js';
import type { Config } from '../config/config.js';
import type { SkillConfig } from '../skills/types.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { formatCommandHook, HookType } from './types.js';
import { snapshotSkillHookScripts } from './skill-hook-scripts.js';

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export interface SkillHookPin {
  digest: string;
  unchanged: () => boolean;
}

function trustDirectory(): string {
  return path.join(Storage.getGlobalQwenDir(), 'hooks', 'skill-trust');
}

function isLocalDirectory(dir: string): boolean {
  return (
    realpathSync.native(dir) ===
    path.join(
      realpathSync.native(Storage.getGlobalQwenDir()),
      'hooks',
      'skill-trust',
    )
  );
}

function matches(file: string, digest: string): boolean {
  try {
    if (!isLocalDirectory(path.dirname(file))) return false;
    const stat = lstatSync(file);
    return (
      stat.isFile() && stat.size === 64 && readFileSync(file, 'utf8') === digest
    );
  } catch {
    return false;
  }
}

function snapshot(skill: SkillConfig) {
  const scripts = snapshotSkillHookScripts({
    hooks: skill.hooks,
    skillRoot: skill.skillRoot,
  });
  if (!scripts) return;
  const source = [skill.level, skill.name, skill.filePath, skill.skillRoot];
  const fingerprint = () => {
    try {
      return hash([
        source,
        realpathSync.native(skill.filePath),
        skill.skillRoot && realpathSync.native(skill.skillRoot),
        skill.hooks,
        skill.allowedTools,
        scripts.digest,
      ]);
    } catch {
      return undefined;
    }
  };
  const digest = fingerprint();
  if (!digest) return;
  const pin: SkillHookPin = {
    digest,
    unchanged: () => scripts.unchanged() && fingerprint() === digest,
  };
  const file = (scope: string) =>
    path.join(trustDirectory(), hash([source, scope]) + '.sha256');
  return { pin, file };
}

// 安装器在校验发布物后显式写入，不能从仓库内的 frontmatter 推断受管身份。
export function managedSkillHookApproval(skill: SkillConfig) {
  if (!Object.keys(skill.hooks ?? {}).length || skill.allowedTools?.length)
    return;
  const state = snapshot(skill);
  if (!state) return;
  return { file: state.file('managed'), digest: state.pin.digest };
}

// 授权只来自用户目录中的精确记录。工作区规则、安装位置和同名 Skill 都不能代替确认。
export function reviewSkillHooks(config: Config, skill: SkillConfig) {
  const state = snapshot(skill);
  if (!state) return;
  const { pin, file } = state;
  const cwd = config.getProjectRoot?.();
  const dir = trustDirectory();
  const projectScope = cwd && 'project:' + cwd;

  const count = Object.values(skill.hooks ?? {})
    .flat()
    .reduce((sum, group) => sum + group.hooks.length, 0);
  function trusted() {
    if (dir !== trustDirectory()) return false;
    if (skill.level === 'bundled') return true;
    if (!config.isTrustedFolder()) return false;
    if (
      matches(file('managed'), pin.digest) ||
      matches(file('user'), pin.digest) ||
      (projectScope && matches(file(projectScope), pin.digest))
    )
      return true;
    // 单次授权仅在原注册仍完整存在时复用。once 已消费或手动卸载后必须重新确认。
    const registered = config
      .getHookSystem()
      ?.getSessionHooksManager()
      ?.getAllSessionHooks?.(config.getSessionId());
    return (
      count > 0 &&
      registered?.filter((entry) => entry.skillPin?.digest === pin.digest)
        .length === count
    );
  }
  async function remember(project: boolean) {
    const scope = project ? projectScope : 'user';
    if (!config.isTrustedFolder() || !pin.unchanged() || !scope) return;
    if (dir !== trustDirectory())
      throw new Error('Skill approval location changed.');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!isLocalDirectory(dir) || dir !== trustDirectory())
      throw new Error('Skill approval directory must not be a symbolic link.');
    await atomicWriteFile(file(scope), pin.digest, {
      mode: 0o600,
      forceMode: true,
      noFollow: true,
    });
  }
  return { pin, trusted, remember };
}

export function describeSkillHooks(skill: SkillConfig): string {
  const lines = [JSON.stringify(skill.filePath)];
  for (const [event, groups] of Object.entries(skill.hooks ?? {})) {
    for (const group of groups) {
      for (const hook of group.hooks) {
        let action: string = hook.type;
        if (hook.type === HookType.Command) action = formatCommandHook(hook);
        if (hook.type === HookType.Http && URL.canParse(hook.url)) {
          const url = new URL(hook.url);
          action = url.origin + url.pathname;
        }
        lines.push(JSON.stringify([event, group.matcher, action]));
      }
    }
  }
  return lines.join('\n');
}
