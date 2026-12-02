/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingsService } from '@qwen-code/resource';
import { CoreEvent, coreEvents } from '../../utils/events.js';
import { runLogger } from '../../utils/runLogger.js';
import { PERMISSION_MODES } from './decision/index.js';
import type { PermissionMode, PermissionRules } from './decision/index.js';
import type { ManagedPolicy } from './types.js';

interface ManagedRule {
  readonly subject?: {
    readonly kind?: string;
    readonly toolName?: string;
    readonly content?: string;
    readonly mode?: string;
  };
  readonly behavior?: string;
  readonly message?: string;
}

interface ManagedDocument {
  readonly rules?: readonly ManagedRule[];
}

interface CompiledPolicy {
  readonly rules: PermissionRules;
  readonly modeRestrictions: ReadonlyMap<PermissionMode, { message?: string }>;
}

function emptyRules(): PermissionRules {
  return { allow: {}, deny: {}, ask: {} };
}

const EMPTY_POLICY: CompiledPolicy = {
  rules: emptyRules(),
  modeRestrictions: new Map(),
};

/**
 * 首次成功读到策略文件之前使用的保守策略。文件损坏时“保留 last-known”
 * 不能等于“保留空策略”，否则坏文件仍然会放宽企业限制。
 */
const FAIL_CLOSED_POLICY: CompiledPolicy = {
  rules: { allow: {}, deny: { policySettings: ['*'] }, ask: {} },
  modeRestrictions: new Map(),
};

function compileManagedDocument(document: ManagedDocument): CompiledPolicy {
  const rules = emptyRules();
  const modeRestrictions = new Map<PermissionMode, { message?: string }>();
  const modes = new Set<string>(PERMISSION_MODES);

  for (const rule of document.rules ?? []) {
    const behavior = rule.behavior;
    if (behavior !== 'allow' && behavior !== 'deny' && behavior !== 'ask') {
      continue;
    }
    const subject = rule.subject;
    if (!subject) continue;

    if (subject.kind === 'tool' && typeof subject.toolName === 'string') {
      const text =
        typeof subject.content === 'string'
          ? `${subject.toolName}(${subject.content})`
          : subject.toolName;
      const bucket = rules[behavior];
      bucket.policySettings = [...(bucket.policySettings ?? []), text];
      continue;
    }

    if (
      subject.kind === 'mode' &&
      behavior === 'deny' &&
      typeof subject.mode === 'string' &&
      modes.has(subject.mode)
    ) {
      modeRestrictions.set(subject.mode as PermissionMode, {
        message: rule.message,
      });
    }
  }

  return { rules, modeRestrictions };
}

/**
 * 开源版的托管策略：读取设置服务投影的企业策略文件。
 *
 * 投影每次访问都重新读文件，所以管理员改动在下一次判定即生效，不需要
 * 监听事件；解析失败保留 last-known，不因单次坏文件放宽限制。策略文件
 * 被移除/清空意味着策略撤回，不能继续沿用 last-known。
 */
export class SettingsManagedPolicy implements ManagedPolicy {
  private lastPolicy: CompiledPolicy = FAIL_CLOSED_POLICY;
  private lastReadError: string | undefined;

  constructor(private readonly settings?: SettingsService) {}

  getRules(): PermissionRules {
    return this.current().rules;
  }

  getModeRestriction(
    mode: PermissionMode,
  ): { readonly message?: string } | undefined {
    return this.current().modeRestrictions.get(mode);
  }

  /** 设置被重写时通知订阅方；读取路径仍直接取最新投影。 */
  subscribe(listener: () => void): () => void {
    coreEvents.on(CoreEvent.SettingsChanged, listener);
    return () => coreEvents.off(CoreEvent.SettingsChanged, listener);
  }

  dispose(): void {}

  private current(): CompiledPolicy {
    if (!this.settings) return EMPTY_POLICY;
    const state = this.settings.getPolicySettingsState();
    if (state.status === 'absent') {
      // 策略文件被移除/清空是明确的撤回，不能继续沿用 last-known。
      this.lastPolicy = EMPTY_POLICY;
      this.lastReadError = undefined;
      return this.lastPolicy;
    }
    if (state.status === 'unreadable') {
      // 文件存在但内容未知：这是故障，不是撤回。保留 last-known；首次读取
      // 就失败时保留 FAIL_CLOSED_POLICY，坏文件不能放宽企业限制。
      if (state.message !== this.lastReadError) {
        this.lastReadError = state.message;
        runLogger.warn(
          `Managed policy ${state.path} could not be read; keeping the last known policy: ${state.message ?? 'unknown error'}`,
        );
      }
      return this.lastPolicy;
    }
    this.lastReadError = undefined;
    try {
      this.lastPolicy = compileManagedDocument(
        state.value as ManagedDocument,
      );
    } catch {
      return this.lastPolicy;
    }
    return this.lastPolicy;
  }
}
