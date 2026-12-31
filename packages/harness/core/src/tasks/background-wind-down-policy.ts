/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 会话关闭时等待后台任务的策略。具体取值由宿主注入；本模块只给缺省值，
 * 不读取任何环境变量。
 */
export interface BackgroundWindDownPolicy {
  /** print 阶段按后台子 Agent 和主会话普通后台 Bash 的每次执行分别计时；最终收尾阶段在没有可排续跑时计时。0 表示不设此上限。 */
  readonly waitCeilingMs: number;
  /** 最终收尾阶段的硬上限（ms），从进入该阶段起算。缺省表示不设硬上限。 */
  readonly boundMs?: number;
}

/** 缺省策略（daemon / ACP / SDK）：600s 等待，10s 有界退出。 */
export const DEFAULT_BACKGROUND_WIND_DOWN_POLICY = {
  waitCeilingMs: 600_000,
  boundMs: 10_000,
} as const satisfies BackgroundWindDownPolicy;
