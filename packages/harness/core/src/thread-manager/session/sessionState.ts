/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_FIXED_ENV_PREFIX } from '../../config/brand.js';
import { parseBoolean } from '../../config-service/features/gateParseUtils.js';

/**
 * 会话级状态容器。
 *
 * 单进程多会话改造中，所有「per-session 生命周期」的对象都逐步迁移到这里，并在
 * {@link createSessionState} / `SessionState` 的初始化过程中按依赖顺序完成创建。
 * 一个 Config 对应一个 SessionState，在 Config 构造过程中创建、随会话结束释放。
 * ResourceService 存放共享资源；本类预留会话状态，不改变当前 Config 的归属。
 *
 * 迁移按业务域逐个进行——每迁一个会话级对象或启动快照，就在 SessionStateInit
 * 增加其入参、在构造函数里完成其初始化，并避免在会话中途重复读取全局可变状态。
 */

export const MODEL_IDENTITY_ATTACHMENT_ENV = `${BRAND_FIXED_ENV_PREFIX}MODEL_IDENTITY_ATTACHMENT`;

export function isModelIdentityAttachmentEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return parseBoolean(env[MODEL_IDENTITY_ATTACHMENT_ENV]) ?? true;
}

/** SessionState 的初始化入参。迁移进来的会话级对象在此声明其创建所需依赖。 */
export interface SessionStateInit {
  /** 所属会话 ID。 */
  sessionId: string;
  /** Whether the session started in YOLO (bypass permissions) mode. */
  startedInYolo?: boolean;
  /**
   * 是否在请求上下文中附带上游模型身份附件。
   * 缺省时在会话创建期从环境变量快照一次，避免会话中途 env 漂移破坏前缀缓存。
   */
  modelIdentityAttachmentEnabled?: boolean;
}

/**
 * 会话级状态。一个会话一个实例，在 Config 构造过程中通过 {@link createSessionState}
 * 创建。构造私有，强制走工厂入口，保证创建路径唯一、清晰。
 */
export class SessionState {
  /** 所属会话 ID。 */
  readonly sessionId: string;
  /** Lean Bash uses the startup mode for its tool description. */
  readonly startedInYolo: boolean;
  // Snapshot both Bash prompt changes together so the session's tool prefix stays stable.
  readonly leanBashGuidanceEnabled =
    parseBoolean(process.env[`${BRAND_FIXED_ENV_PREFIX}LEAN_BASH_GUIDANCE`]) ??
    true;
  /** 会话创建期固化的模型身份附件开关快照。 */
  readonly modelIdentityAttachmentEnabled: boolean;

  private activeRetrySkip?: () => boolean;

  registerRetrySkip(skip: () => boolean): () => void {
    this.activeRetrySkip = skip;

    return () => {
      // 上一次等待的清理可能晚于下一次注册，只能移除自己注册的回调。
      if (this.activeRetrySkip === skip) {
        this.activeRetrySkip = undefined;
      }
    };
  }

  skipRetryDelay(): boolean {
    const skip = this.activeRetrySkip;
    // 先清空再调用，避免连续点击时重复触发同一个回调。
    this.activeRetrySkip = undefined;
    return skip?.() ?? false;
  }

  private constructor(init: SessionStateInit) {
    this.sessionId = init.sessionId;
    this.startedInYolo = init.startedInYolo ?? false;
    this.modelIdentityAttachmentEnabled =
      init.modelIdentityAttachmentEnabled ??
      isModelIdentityAttachmentEnabled();
  }

  /** 唯一创建入口。 */
  static create(init: SessionStateInit): SessionState {
    return new SessionState(init);
  }
}

/** 会话级创建入口：Config 构造过程中调用。 */
export function createSessionState(init: SessionStateInit): SessionState {
  return SessionState.create(init);
}
