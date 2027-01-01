/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { McpSelectionFlags } from '../config/mcpSelection.js';
import type { ManagedMcpRefreshTarget } from '@qwen-code/core';
import type { ContextUsageV2Detail, ContextUsageV2Response } from '../services/contextUsage/contextUsageV2Projection.js';


import { createCliSettingsService } from '../config/createCliSettingsService.js';

/**
 * 进程内会话承接方：注册表、生命周期、能力路由与磁盘仓库。具体类，不持有协议知识。
 *
 * 不变量：每个会话的终止恰好上报一次；装配期间的终止不会丢，也不会抢在 opened 之前；
 * 同一 sessionId 同时只有一个在世会话。
 */

import {
  beginStartupStep,
  clearStartupMilestones,
  deleteFileCheckpointSession,
  getErrorMessage,
  isSubpath,
  markStartupMilestone,
  resolveToRealPath,
  runLogger,
  raceWithAbortSignal,
  ResumeReadError,
  resolveFileCheckpointRoot,
  type ResumeTranscriptResult,
  type BuiltinPluginContributions,
  type FileSystemService,
  type LoadedPlugin,
  type MCPServerConfig,
} from '@qwen-code/core';
import * as path from 'node:path';
import { sessionManager, type Session } from '@qwen-code/core/sessions';
import type {
  ThreadCallContext,
  ThreadHost,
  ThreadSetModelRequest,
  ThreadTerminationReason,
} from './thread-session/contract/hostContext.js';
import type {
  ThreadInitializeResult,
  ThreadAddDirectoriesResult,
  ThreadDirectoriesOptions,
  ThreadRemoveDirectoriesResult,
  ThreadAppliedFlagSettings,
  ThreadReloadSkillsResult,
  ThreadSkillsDialog,
  ThreadGoalResult,
  ThreadInterruptResult,
  ThreadMcpReloadOutcome,
  ThreadSettingsReloadOptions,
  ThreadSettingsReloadOutcome,
  ThreadPlanModeResult,
  ThreadProxyResult,
  ThreadLanguageOutcome,
  ThreadLanguageResult,
  ThreadSessionTitleResult,
  ThreadSideQuestionResult,
  ThreadTaskResult,
  ThreadRewindResult,
  ThreadSessionDeclarations,
  ThreadSubmission,
  ThreadUserMessage,
} from './thread-session/contract/threadSessionTypes.js';
import type { ThreadResumeData } from './thread-session/contract/threadResumeData.js';
import type { ThreadForkRequest } from './thread-session/contract/threadOpenRequest.js';
import type { ThreadSession } from './thread-session/threadSession.js';
import { SessionPhaseLog } from './thread-session/telemetry/sessionPhaseLog.js';
import type { CliArgs } from '../config/config.js';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import {
  ResourceService,
  type BackgroundWindDownPolicy,
  type ConfigParameters,
  type ModelTransportManager,
  type CustomProviderManager,
  type McpManager,
  type Config,
  type SessionMcpManager,
  type QueryEventRuntime,
} from '@qwen-code/core';
import type { SettingsService } from '@qwen-code/resource';
import { createMcpControlModule, reloadSessionMcpServers } from './mcp/sessionControl.js';
import type { McpControlResult } from './mcp/sessionControl.js';
import { DaemonMcpService } from './mcp/admin/daemonMcpService.js';
import { ThreadSessionAlreadyOpenError } from './sessionAlreadyOpenError.js';
import {
  createForkTranscript,
  rollbackForkTranscript,
  toThreadResumeData,
  type CreatedForkTranscript,
} from './open/createForkTranscript.js';

/**
 * open 请求只携带产品数据；wire 键翻译由宿主完成。
 * fork / resume 的会话创建动作归 Manager：目标副本、checkpoint 复制与 SessionState
 * 都在 `start()` 内完成，Manager 不解析 argv。
 */
/** close 回包前等 transcript 尾部落盘的上界；超时只告警，不改变 close 成功语义。 */
const TRANSCRIPT_FLUSH_CLOSE_WAIT_MS = 5_000;

function combineAbortSignals(
  first?: AbortSignal,
  second?: AbortSignal,
): AbortSignal | undefined {
  if (!first) return second;
  if (!second) return first;
  return AbortSignal.any([first, second]);
}

export interface ThreadOpenRequest {
  readonly businessType?: string;
  readonly businessModelKey?: string;
  /** 会话级模型目录分组（例如 `'quest'`）；缺省沿用进程级默认分组。 */
  readonly modelScene?: string;
  /**
   * 宿主声明的会话 id。缺席时由 Manager 派生：
   * - fork：mint 新 id（绝不使用源 id）；
   * - plain resume：沿用 `cliArgs.resume`（续用源身份）；
   * - 新会话：mint 新 id。
   */
  readonly sessionId?: string;
  /**
   * 会话工作目录，**必填**。daemon 不持有 cwd 概念，进程目录不是任何会话的缺省
   * 工作目录；目录只能由发起方（open_session 帧）逐会话声明。
   */
  readonly cwd: string;
  readonly cliArgs: CliArgs;
  /**
   * 会话所属的产品启动面。影响 `customProviderAccessMode` 等产品分支，不改变会话
   * 能力本身；缺省按 SDK（既有嵌入方）。
   */
  readonly startupMode?: 'sdk' | 'acp' | 'headless';
  /**
   * 会话关闭时等待后台任务的策略。由宿主按入口形态注入；缺省用 core 的
   * `DEFAULT_BACKGROUND_WIND_DOWN_POLICY`。
   */
  readonly backgroundWindDownPolicy?: BackgroundWindDownPolicy;
  /**
   * 宿主已经确立的认证类型。ACP 的 IDE 登录/PAT 与环境凭据可能不写回 settings 的
   * `selectedType`，由宿主显式声明；缺省仍从会话 settings 推导。
   */
  readonly authType?: import('@qwen-code/core').AuthType;
  /** plain resume 的 transcript；fork 与新会话缺席。 */
  readonly resumeTranscriptPath?: string;
  /**
   * 入口已经创建好 fork 副本（headless 的 resume 前置链），Manager 不再重复 fork，
   * 直接使用前置链生成的 resumeData 装配。
   */
  readonly forked?: boolean;
  /** Already-created fork data; avoids reading the target transcript again. */
  readonly resumeData?: ThreadResumeData;
  /** 同进程普通恢复候选，不进入任何宿主协议，且与 fork 互斥。 */
  readonly resumeCandidate?: ResumeTranscriptResult;
  /** 宿主随会话打开声明的动态 MCP server，在 `config.initialize()` 前注入。 */
  readonly dynamicMcpServers?: Record<string, MCPServerConfig>;
  /** 宿主文件系统包装；ACP 用它把读写转给客户端。 */
  readonly fileSystemServiceFactory?: (
    config: import('@qwen-code/core').Config,
    fallback: FileSystemService,
  ) => FileSystemService;
  /**
   * fork 意图。宿主只做 argv / 存储布局翻译；读源、写目标、复制 checkpoint、
   * 建 SessionState 与失败回滚都由 `start()` 执行。
   */
  readonly fork?: ThreadForkRequest;
  /**
   * 阶段耗时日志的起点实例。由 open_session 在**受理帧的那一刻**创建并传进来，
   * 于是汇总表的「自受理起」覆盖的是接入方看到的整段 `run → session`，而不是从
   * ThreadSession 构造才起算（那会漏掉 open_session 的参数翻译与 transcript 探测）。
   * 可选：Manager 也被非 SDK 入口使用，那些入口不创建它，会话自己兜底建一个。
   */
  readonly phaseLog?: SessionPhaseLog;
  /** 请求级取消信号；中止尚未落表的在途 open 与历史读取。 */
  readonly signal?: AbortSignal;
}

export interface ThreadManagerParams {
  readonly mcpSelection?: McpSelectionFlags;
  readonly pluginManagerFactory?: import('@qwen-code/core').PluginManagerFactory;
  readonly getManagedResourcesProvider?: () => Promise<
    import('@qwen-code/core').ManagedResourcesProvider | undefined
  >;
  /**
   * 逐会话建宿主通道。出站事件与八个反向请求都在里面，因此**它就是 Manager 的出站口**——
   * 不需要再单独注入一个 transport：宿主实现 `events.emit` 时自己决定怎么装帧、写到哪。
   */
  readonly createHost?: (sessionId: string) => ThreadHost;
  /**
   * 进程级 ResourceService。daemon（SDKServer）把 root Config 已持有的那一份传进来，使会话面
   * 与 root Config 共用同一个 ResourceService；不传则退化为本类自建（非 daemon 的嵌入入口）。
   */
  readonly resourceService?: ResourceService;
  /** 注入时由宿主回收；未注入时本类自建并在 shutdown 回收。 */
  readonly settingsService?: SettingsService;
  /** 会话级 provider 工厂；沿装配链传给 Config，每个会话构造独立实例。 */
  readonly modelProviderFactory: NonNullable<ConfigParameters['modelProviderFactory']>;
  readonly permissionManager: import('@qwen-code/core').PermissionManager;
  /**
   * 进程级 transport 注册表（Framework 装配单例，构造期钉死）。
   * 新开 ThreadSession 建会话级 provider 时按协议取 transport 要用。
   */
  readonly modelTransportManager: ModelTransportManager;
  readonly customProviderManager?: CustomProviderManager;
  /** Process-level MCP pool owned by the application framework. */
  readonly mcpManager?: McpManager;
  /** Process-level query event runtime owned by the application framework. */
  readonly queryEventRuntime?: QueryEventRuntime;
}

/** 生命周期事件。中立词汇，翻译成上游形状是消费方的事。 */
export type ThreadManagerEvent =
  | { type: 'sessionStarted'; sessionId: string }
  | {
      type: 'sessionTerminated';
      sessionId: string;
      termination: ThreadTerminationReason;
    }
  | { type: 'sessionOpened'; sessionId: string }
  | {
      type: 'sessionClosed';
      sessionId: string;
      /** 被关闭的是哪一代（每次 open 自增，区分同 ID 的新旧两代）。 */
      generation: number;
    }
  | { type: 'sessionDeleted'; sessionId: string; deleted: boolean }
  | { type: 'sessionRenamed'; sessionId: string; title: string };

/** active：绑定当前信道的会话；generation 每次 open 自增。 */
interface ActiveEntry {
  readonly session: ThreadSession;
  readonly generation: number;
}

/** retiring：信道已关、后台任务还在跑的旧会话。 */
interface RetiringEntry {
  readonly session: ThreadSession;
  readonly generation: number;
  /** 唯一会挡住新 open 的东西：旧 writer 内存尾部落盘。 */
  readonly transcriptFlushed: Promise<void>;
  /** drain → dispose → 资源释放；open 绝不等它。 */
  teardown: Promise<void>;
}

export type ThreadManagerObserver = (
  event: ThreadManagerEvent,
) => void | Promise<void>;

export class ThreadManager {
  private createHost?: (sessionId: string) => ThreadHost;
  private resolveHost!: () => void;
  private rejectHost!: (error: Error) => void;
  private readonly hostProvided = new Promise<void>((resolve, reject) => {
    this.resolveHost = resolve;
    this.rejectHost = reject;
  });
  private initialization?: Promise<void>;
  private ready = false;
  private builtinPlugins?: BuiltinPluginContributions;

  /** 对象先存在，握手只提交宿主能力，不负责创建或补启动 Manager。 */
  provideHost(input: { createHost: (sessionId: string) => ThreadHost }): void {
    if (this.shutdownPromise) throw new Error('ThreadManager is shut down');
    this.createHost ??= input.createHost;
    this.resolveHost();
  }

  initializeRuntime(input: {
    builtinPlugins?: BuiltinPluginContributions;
    singleSession?: boolean;
    signal: AbortSignal;
  }): Promise<void> {
    this.initialization ??= (async () => {
      const done = beginStartupStep('thread_manager.initialize_runtime');
      const hostWaitDone = beginStartupStep(
        'thread_manager.initialize_runtime.wait_host',
      );
      try {
        try {
          await raceWithAbortSignal(this.hostProvided, input.signal);
        } finally {
          hostWaitDone();
        }
        input.signal.throwIfAborted();
        if (this.shutdownPromise) throw new Error('ThreadManager is shut down');
        createCliSettingsService({
          service: this.settingsService,
          environmentPolicy: input.singleSession ? 'session' : 'shared',
        });
        this.builtinPlugins = input.builtinPlugins;
        this.ready = true;
      } finally {
        done();
      }
    })();
    void this.initialization.catch(() => {});
    return this.initialization;
  }
  /** 已启动的会话（active：绑定当前信道）。 */
  private readonly sessions = new Map<string, ActiveEntry>();
  /**
   * 信道已关、后台任务还在跑的旧会话。同一个 sessionId 允许 1 个 active + N 个
   * retiring；open 只等最近一代的 transcriptFlushed，绝不等 teardown。
   */
  private readonly retiring = new Map<string, Set<RetiringEntry>>();
  /** 每个 sessionId 最近一次的 generation；每次 open 自增。 */
  private readonly lastGeneration = new Map<string, number>();
  /** 装配中（尚未 open 成功）的代际；用于让旧代在新一代装配期间就交出清理权。 */
  private readonly pendingGeneration = new Map<string, number>();
  /** 装配中的会话：同 id 的第二次 open 直接拒绝，不会装两遍。 */
  private readonly opening = new Map<string, Promise<ThreadSession>>();
  /** 装配中会话对应的外部取消信号；已取消且正处于收尾窗口的条目允许后续重试等待其出清。 */
  private readonly openingSignals = new Map<string, AbortSignal>();
  /** 收尾中的会话：并发 close 只跑一次收尾。 */
  private readonly closing = new Map<string, Promise<void>>();
  /**
   * daemon 级全局代理。`undefined` = 从未设置（不覆盖会话自身 argv 的值）；
   * `null` = 显式清除。设置后同步到在世会话，并在之后每次 open 装配完成后继承。
   */
  private daemonProxy: string | null | undefined;
  /** 关停是终态；并发调用共用会话收尾与共享资源回收的结果。 */
  private shutdownPromise: Promise<void> | undefined;
  private readonly observers = new Set<ThreadManagerObserver>();
  /**
   * 借用 Framework 注入的共享资源，随会话传递，不负责关闭。
   * 独立嵌入且未注入时才自建，并在 manager 关闭时回收。
   */
  private readonly resourceService: ResourceService;
  private readonly settingsService: SettingsService;
  private readonly mcpAdmin: DaemonMcpService;

  constructor(private readonly params: ThreadManagerParams) {
    this.resourceService = params.resourceService ?? new ResourceService();
    this.settingsService =
      params.settingsService ??
      createCliSettingsService({ environmentPolicy: 'session' });
    this.mcpAdmin = new DaemonMcpService({
      getMcpManager: () => this.params.mcpManager,
      mcpSelection: params.mcpSelection,
      getSettingsService: () => this.settingsService,
      getPluginManagerFactory: () => this.params.pluginManagerFactory,
      getManagedResourcesProvider: this.params.getManagedResourcesProvider,
      refreshSessions: (options) => this.reloadMcpForAllSessions(options),
    });
    void this.hostProvided.catch(() => {});
    // 直接嵌入也显式 initialize；构造时提供的 host 只满足输入条件。
    if (params.createHost) this.provideHost({ createHost: params.createHost });
  }

  // ===========================================================================
  // 注册表与生命周期
  // ===========================================================================

  subscribe(observer: ThreadManagerObserver): () => void {
    this.observers.add(observer);
    return () => {
      this.observers.delete(observer);
    };
  }

  /**
   * 打开一个会话，返回其 sessionId。装配抛错则 open 失败、不留表项。
   *
   * opening / active 的 id 不再幂等复用：第二个请求直接回 `SESSION_ALREADY_OPEN`
   * （带状态）。close 之后的顺序重开不走这里的分支——close 已把会话移出 active，
   * open 会等 retiring 的 transcriptFlushed 后新建。
   */
  async open(request: ThreadOpenRequest): Promise<string> {
    const effectiveSignal = combineAbortSignals(
      request.signal,
      request.resumeCandidate?.attempt.signal,
    );
    effectiveSignal?.throwIfAborted();
    if (!this.ready && this.initialization) {
      await (effectiveSignal
        ? raceWithAbortSignal(this.initialization, effectiveSignal)
        : this.initialization);
    }
    if (this.shutdownPromise) {
      throw new Error('ThreadManager is shut down');
    }
    const sessionId = this.resolveOpenSessionId(request);
    // 声明 id 的入口（SDKServer）从受理帧就带着 phaseLog；由 Manager mint id 的入口
    // 在这里补建，fork 的耗时仍然落在「从 open 受理起」的同一张表里。
    const phaseLog = request.phaseLog ?? new SessionPhaseLog(sessionId);
    if (!this.ready && this.initialization) {
      const initialization = this.initialization;
      await phaseLog.phase(
        'ThreadManager 初始化',
        'daemon 级会话运行时初始化：共享资源、插件与宿主能力就绪',
        () =>
          effectiveSignal
            ? raceWithAbortSignal(initialization, effectiveSignal)
            : initialization,
      );
    }
    if (!this.ready) throw new Error('ThreadManager is not initialized');
    if (this.shutdownPromise) {
      throw new Error('ThreadManager is shut down');
    }
    const existingOpening = this.opening.get(sessionId);
    if (existingOpening && this.openingSignals.get(sessionId)?.aborted) {
      const waitAbortedCleanup = existingOpening.then(
        () => undefined,
        () => undefined,
      );
      await (effectiveSignal
        ? raceWithAbortSignal(waitAbortedCleanup, effectiveSignal)
        : waitAbortedCleanup);
      if (this.shutdownPromise) {
        throw new Error('ThreadManager is shut down');
      }
    }
    if (this.opening.has(sessionId)) {
      runLogger.log('[thread-manager] session already opening', { sessionId });
      throw new ThreadSessionAlreadyOpenError(sessionId, 'opening');
    }
    if (this.sessions.has(sessionId)) {
      runLogger.log('[thread-manager] session already open', { sessionId });
      throw new ThreadSessionAlreadyOpenError(sessionId, 'active');
    }

    this.validateResumeCandidate(request, sessionId);
    const candidate = request.resumeCandidate;
    // 此点之后所有失败均由 Manager / ThreadSession 收尾，不能靠 open 最终是否成功推断。
    let pending: Promise<ThreadSession>;
    try {
      pending = candidate
        ? candidate.attempt.run(() =>
            this.startWithBarrier(request, sessionId, phaseLog, effectiveSignal),
          )
        : this.startWithBarrier(request, sessionId, phaseLog, effectiveSignal);
    } catch (error) {
      await candidate?.attempt.finish();
      throw error;
    }
    pending = pending.catch(async (error: unknown) => {
      await candidate?.attempt.finish();
      throw error;
    });
    this.opening.set(sessionId, pending);
    if (effectiveSignal) {
      this.openingSignals.set(sessionId, effectiveSignal);
    }
    // 整条链路的入口。cwd 与 resume 意图必须在这里留痕：后续任何一步失败，
    // 都要能回答「当初是按什么参数开的」。resume 只记有无与路径，不记内容。
    runLogger.log('[thread-manager] opening session', {
      sessionId,
      cwd: request.cwd,
      resuming:
        request.resumeTranscriptPath !== undefined ||
        request.fork !== undefined,
      fork: request.fork !== undefined,
      ...(request.fork === undefined
        ? {}
        : { sourceSessionId: request.fork.sourceSessionId }),
      ...(request.fork !== undefined || request.cliArgs.resume === undefined
        ? {}
        : { sourceSessionId: request.cliArgs.resume }),
    });
    let session: ThreadSession;
    try {
      session = await pending;
    } finally {
      if (this.opening.get(sessionId) === pending) {
        this.opening.delete(sessionId);
        this.openingSignals.delete(sessionId);
      }
      this.pendingGeneration.delete(sessionId);
    }
    // open 的外层 run() 已结束，归还恢复读取名额，供其他会话使用。
    session.releaseResumeLease();

    const generation = (this.lastGeneration.get(sessionId) ?? 0) + 1;
    this.lastGeneration.set(sessionId, generation);
    this.sessions.set(sessionId, { session, generation });
    markStartupMilestone('session_opened', sessionId, {
      resuming:
        request.resumeTranscriptPath !== undefined ||
        request.fork !== undefined,
    });
    // 推理就绪在会话 initialize 时才跑，这里写入的 Config proxy 会先于它生效。
    if (this.daemonProxy !== undefined) {
      session.applyDaemonProxy(this.daemonProxy ?? undefined);
    }
    this.notifyObservers({ type: 'sessionStarted', sessionId });
    this.notifyObservers({ type: 'sessionOpened', sessionId });
    // attach 排在 sessionOpened 之后：会话可能在装配期间就已自行终止，先 attach 会让
    // sessionTerminated 抢在 sessionOpened 前面到观察者手上，而上游按这两个事件维护会话
    // 列表，顺序反了等于先删一个还没加进来的会话。推迟不丢事件——已 resolve 的 promise
    // 事后 attach 照样触发。
    const sessionRef = new WeakRef(session);
    void session.termination.then((termination) => {
      const current = sessionRef.deref();
      if (current) this.retire(sessionId, current, termination);
    });
    return sessionId;
  }

  /**
   * 会话 id 的最终决定权在 Manager：宿主显式声明就用它；fork 必须 mint 新 id，
   * 绝不能落到源 id；plain resume 续用源 id；新会话 mint。
   */
  private resolveOpenSessionId(request: ThreadOpenRequest): string {
    if (request.sessionId !== undefined) return request.sessionId;
    if (request.fork) return randomUUID();
    return request.cliArgs.resume ?? randomUUID();
  }

  /**
   * open 的唯一串行点：若同 ID 有 retiring 的旧会话，等**最近一代**的 transcriptFlushed
   * 再建新会话。旧 writer 内存里可能还有未落盘的尾部，新会话 resume 从磁盘读 transcript，
   * 先读后写会缺尾巴；teardown（memory / evolution / autoDream）不在这里等。
   */
  private async startWithBarrier(
    request: ThreadOpenRequest,
    sessionId: string,
    phaseLog: SessionPhaseLog,
    signal?: AbortSignal,
  ): Promise<ThreadSession> {
    const retiringForId = this.retiring.get(sessionId);
    if (retiringForId && retiringForId.size > 0) {
      const latest = [...retiringForId].reduce((a, b) =>
        a.generation >= b.generation ? a : b,
      );
      await phaseLog.phase(
        '等待旧会话收尾',
        '同 id 上一代会话的 transcript flush',
        () =>
          signal
            ? raceWithAbortSignal(
                latest.transcriptFlushed.catch(() => undefined),
                signal,
              )
            : latest.transcriptFlushed.catch(() => undefined),
      );
    }
    return this.start(request, sessionId, phaseLog, signal);
  }

  /**
   * 关闭会话：只封信道并把会话移入 retiring，后台排干 teardown；
   * close 回包不等待记忆、evolution 等后台任务。
   */
  async close(sessionId: string): Promise<void> {
    const existingClose = this.closing.get(sessionId);
    if (existingClose) return existingClose;
    const opening = this.opening.get(sessionId);
    const activeEntry = this.sessions.get(sessionId);
    if (!opening && !activeEntry) {
      runLogger.log('[thread-manager] session already closed', { sessionId });
      return;
    }

    // 先登记 Promise 再执行收尾，让 shutdown 也能等到已在途的 close。
    const closing = Promise.resolve().then(async () => {
      // terminate() 可能在本轮微任务前摘掉 active；仍要用 close 开始时捕获的
      // entry 完成 teardown，否则终止与 close 并发时会留下未释放会话。
      const entry = this.sessions.get(sessionId) ?? activeEntry;
      if (!entry) {
        const opened = opening ? await opening.catch(() => undefined) : undefined;
        if (!opened) return;
      }
      const current = this.sessions.get(sessionId) ?? entry;
      if (!current) return;
      const { session, generation } = current;
      // 1. 关信道：不 dispose、不退订 turnReview。失败也不阻断退休流程。
      let transcriptFlushed: Promise<void> = Promise.resolve();
      try {
        ({ transcriptFlushed } = await session.closeChannel());
      } catch (error) {
        runLogger.warn('[thread-manager] closeChannel failed, retiring anyway', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      // 2. active → retiring（teardown 之前必须落位，open 的屏障读这里）。
      if (this.sessions.get(sessionId) === current) {
        this.sessions.delete(sessionId);
        clearStartupMilestones(sessionId);
      }
      const retiringForId = this.retiring.get(sessionId) ?? new Set<RetiringEntry>();
      this.retiring.set(sessionId, retiringForId);
      const retiringEntry: RetiringEntry = {
        session,
        generation,
        transcriptFlushed,
        teardown: Promise.resolve(),
      };
      retiringForId.add(retiringEntry);
      runLogger.log('[thread-manager] session channel closed, retiring', {
        sessionId,
        generation,
      });
// close 回包前有界等待 transcript 尾部落盘；超时只告警，retiring 保留原 promise。
      const flushSettled = await Promise.race([
        transcriptFlushed.then(() => 'flushed' as const),
        new Promise<'timeout'>((resolveTimeout) => {
          const timer = setTimeout(
            () => resolveTimeout('timeout'),
            TRANSCRIPT_FLUSH_CLOSE_WAIT_MS,
          );
          timer.unref?.();
        }),
      ]);
      if (flushSettled === 'timeout') {
        runLogger.warn('[thread-manager] transcript flush did not settle before close wait bound', {
          sessionId,
          generation,
          waitMs: TRANSCRIPT_FLUSH_CLOSE_WAIT_MS,
        });
      }
      // 4. 后台 teardown：不 await。排干后台管线 → dispose 旧 Config 与其余资源。
      retiringEntry.teardown = Promise.resolve()
        .then(() => session.retire())
        .catch((error: unknown) => {
          runLogger.warn('[thread-manager] retiring teardown failed', {
            sessionId,
            generation,
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          retiringForId.delete(retiringEntry);
          if (retiringForId.size === 0) this.retiring.delete(sessionId);
          this.notifyObservers({
            type: 'sessionClosed',
            sessionId,
            generation,
          });
        });
    }).finally(() => {
      this.closing.delete(sessionId);
    });
    this.closing.set(sessionId, closing);
    return closing;
  }

  /** 等某个 sessionId 的全部 retiring 代排干（delete_session 删盘前必须先做）。 */
  private async drainRetiring(sessionId: string): Promise<void> {
    const entries = this.retiring.get(sessionId);
    if (!entries || entries.size === 0) return;
    await Promise.allSettled([...entries].map((entry) => entry.teardown));
  }

  shutdown(): Promise<void> {
    this.rejectHost(new Error('ThreadManager is shut down'));
    // 同步封住 open；微任务内再收会话，避免收尾回调在登记终态前重入。
    this.shutdownPromise ??= Promise.resolve().then(async () => {
      const sessionIds = [
        ...new Set([
          ...this.sessions.keys(),
          ...this.opening.keys(),
          ...this.closing.keys(),
        ]),
      ];
      // daemon 关停是整条链路的终点，收了几个会话必须留痕：否则「会话怎么都没了」
      // 分不清是被 shutdown 收掉、还是各自 close、还是进程被打死。
      runLogger.log('[thread-manager] shutdown', {
        sessionCount: sessionIds.length,
        sessionIds,
      });
      const results = await Promise.allSettled(
        sessionIds.map((sessionId) => this.close(sessionId)),
      );
      // close 只关信道；退休收尾（Config dispose / 后台写盘）必须等干净再回收共享资源。
      await Promise.allSettled(
        [...this.retiring.keys()].map((id) => this.drainRetiring(id)),
      );
      const errors = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      // 全部会话的释放尝试完成后，最后回收共享资源；任何失败都必须报告。
      await this.mcpAdmin.dispose().catch((error: unknown) => errors.push(error));
      // ResourceService 和 SettingsService 都只回收自建实例，注入实例由宿主回收。
      if (!this.params.resourceService) {
        try {
          await this.resourceService.dispose();
        } catch (error) {
          errors.push(error);
        }
      }
      if (!this.params.settingsService) {
        try {
          await this.settingsService.dispose();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length) {
        throw new AggregateError(errors, 'ThreadManager shutdown failed');
      }
    });
    return this.shutdownPromise;
  }

  /**
   * daemon 级代理同步：记录给之后打开（或装配中）的会话，并立即写入所有在世会话的
   * Config。全局网络出口的重建由宿主在调用前完成。
   */
  setDaemonProxy(proxy: string | undefined): void {
    this.daemonProxy = proxy ?? null;
    for (const { session } of this.sessions.values()) {
      session.applyDaemonProxy(proxy);
    }
  }

  /**
   * Applies the reply language to every live session and reports per session;
   * one failure does not stop the rest. Each session switches from its next
   * model request, see `applyLanguage`. In-memory only and not remembered: the
   * host persists settings first, and sessions opened later read the language
   * while they are assembled. Live sessions also follow a change to `language`
   * in their settings files, which replaces a value set for one session.
   */
  setLanguageForAllSessions(
    language: string | null | undefined,
  ): ThreadLanguageOutcome[] {
    return [...this.sessions].map(([sessionId, { session }]) => {
      try {
        session.applyLanguage(language);
        return { sessionId, ok: true };
      } catch (err) {
        return {
          sessionId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });
  }

  get(sessionId: string): ThreadSession | undefined {
    return this.sessions.get(sessionId)?.session;
  }

  /**
   * 路由原语：按 id 取会话，不存在则抛。
   *
   * 所有能力透传都经它，因此「未知会话」的错误语义只有一处。错误文本由宿主决定是否
   * 再翻译成上游的形状。
   */
  requireSession(sessionId: string): ThreadSession {
    const session = this.sessions.get(sessionId)?.session;
    if (!session) {
      // 抛错前把「当时到底有哪些会话」记下来：Unknown session 是联调最高频的错误，
      // 而错误文本里只有找不到的那个 id，没有可对照的现状——是 id 传错、会话已被
      // 关闭、还是压根没 open 成功，光看错误分不出来。带上活跃与装配中两份名单，
      // 一眼就能定位是哪一种。
      runLogger.warn('[thread-manager] unknown session requested', {
        sessionId,
        activeSessionIds: [...this.sessions.keys()],
        openingSessionIds: [...this.opening.keys()],
      });
      throw new Error(`Unknown session: ${sessionId}`);
    }
    return session;
  }

  /** 活着或正在装配都算活：宿主用它判 ready / inactive，装配中不该被当成已死。 */
  isLive(sessionId: string): boolean {
    return this.sessions.has(sessionId) || this.opening.has(sessionId);
  }

  /** 等待某 sessionId 的全部退休收尾（测试 / shutdown / delete 用）。 */
  waitForRetiring(sessionId: string): Promise<void> {
    return this.drainRetiring(sessionId);
  }

  getActiveSessionIds(): readonly string[] {
    return [...this.sessions.keys()];
  }

/** 会话级 `list_plugins`：只列本会话 Config 已启用的插件，不聚合其他会话。 */
  listPlugins(
    _ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<readonly LoadedPlugin[]> {
    return Promise.resolve(this.requireSession(sessionId).getEnabledPlugins());
  }

// 磁盘会话仓库：列出、重命名、删除落盘 transcript，与运行时会话无关；
// 删除前先关闭活会话属于本类的编排职责。

/**
 * 列出磁盘会话。`projectDir` 缺省表示不过滤（全量扫盘），不退回落 daemon 进程目录。
 * 结果不缓存，保证刚落盘的会话可见。
 */
  async listSessions(projectDir?: string): Promise<readonly Session[]> {
    // projectDir 缺省与否是两条完全不同的语义（缺省=全盘扫描，不给目录过滤），
    // 联调时「为什么列出来这么多/这么少」第一个要分清的就是这个。
    const sessions =
      projectDir === undefined
        ? await sessionManager.listAll()
        : await sessionManager.list(projectDir);
    runLogger.log('[thread-manager] listSessions', {
      scoped: projectDir !== undefined,
      count: sessions.length,
    });
    return sessions;
  }

  async renameSession(
    projectDir: string,
    sessionId: string,
    title: string,
  ): Promise<Session> {
    const session = await sessionManager.rename(projectDir, sessionId, title);
    runLogger.log('[thread-manager] session renamed', { sessionId });
    this.notifyObservers({ type: 'sessionRenamed', sessionId, title });
    return session;
  }

  async deleteSession(projectDir: string, sessionId: string): Promise<boolean> {
    // 删记录之前先把活会话关掉：留着的话它会继续往一条已经不存在的记录上写 transcript。
    const wasLive = this.isLive(sessionId);
    if (wasLive) {
      await this.close(sessionId);
    }
    // close 只关信道：旧 writer / 后台任务可能还在写记录，删盘前必须等退休收尾。
    await this.drainRetiring(sessionId);
    const deleted = await sessionManager.delete(projectDir, sessionId);
    if (deleted) {
      await deleteFileCheckpointSession(
        resolveFileCheckpointRoot(),
        sessionId,
      ).catch((error) =>
        runLogger.warn('Failed to remove deleted session checkpoints.', error),
      );
    }
    // deleted=false 是「记录本来就不在」，与「删失败」在调用方看是同一个 false，
    // 只有日志能分清；wasLive 说明这次删除顺带收掉了一个活会话。
    runLogger.log('[thread-manager] session deleted', {
      sessionId,
      deleted,
      wasLive,
    });
    this.notifyObservers({ type: 'sessionDeleted', sessionId, deleted });
    return deleted;
  }

  // 能力路由：一行透传给对应会话，不做校验或翻译。
  // 全部写成 async：未知会话的同步 throw 会变成 rejected promise，而不是逃出方法。

  async initialize(
    ctx: ThreadCallContext,
    sessionId: string,
    declarations: ThreadSessionDeclarations,
  ): Promise<ThreadInitializeResult> {
    return this.requireSession(sessionId).initialize(ctx, declarations);
  }

  async submitMessage(
    ctx: ThreadCallContext,
    sessionId: string,
    message: ThreadUserMessage,
  ): Promise<ThreadSubmission> {
    return this.requireSession(sessionId).submitMessage(ctx, message);
  }

  async interrupt(
    ctx: ThreadCallContext,
    sessionId: string,
    options?: { cancelQueued?: boolean },
  ): Promise<ThreadInterruptResult> {
    return this.requireSession(sessionId).interrupt(ctx, options);
  }

  /** 直接结束当前的重试等待。若随消息排队，轮到它执行时倒计时早已结束。 */
  async skipRetryDelay(sessionId: string): Promise<{ skipped: boolean }> {
    return this.requireSession(sessionId).skipRetryDelay();
  }

  async applyWorktreeStartupRequest(
    ctx: ThreadCallContext,
    sessionId: string,
    request: import('../utils/worktreeStartupRequest.js').WorktreeStartupRequest,
  ): Promise<void> {
    return this.requireSession(sessionId).applyWorktreeStartupRequest(request);
  }

  /**
   * 作废一条仍在排队的消息（wire 的 `cancel_async_message`）。会话侧是同步判定，
   * 这里仍声明 async 与其余路由方法同形：未知会话必须经 Promise 拒绝报出，而不是
   * 在返回 Promise 的签名里同步抛（那会让调用方的 catch 抓不到）。
   */
  async cancelQueuedMessage(
    sessionId: string,
    commandUuid: string,
  ): Promise<{ cancelled: boolean }> {
    return this.requireSession(sessionId).cancelQueuedMessage(commandUuid);
  }

  async updateQueuedMessage(
    sessionId: string,
    queueId: string,
    nextContent: ThreadUserMessage['message']['content'],
  ): Promise<{ updated: boolean }> {
    return this.requireSession(sessionId).updateQueuedMessage(
      queueId,
      nextContent,
    );
  }

  async cancelQueuedMessageByQueueId(
    sessionId: string,
    queueId: string,
  ): Promise<{ cancelled: boolean }> {
    return this.requireSession(sessionId).cancelQueuedMessageByQueueId(queueId);
  }

  async setModel(
    ctx: ThreadCallContext,
    sessionId: string,
    request: ThreadSetModelRequest,
  ): Promise<void> {
    return this.requireSession(sessionId).setModel(ctx, request);
  }

  async setContextWindow(
    ctx: ThreadCallContext,
    sessionId: string,
    value: unknown,
  ): Promise<void> {
    return this.requireSession(sessionId).setContextWindow(ctx, value);
  }

  async setMaxThinkingTokens(
    ctx: ThreadCallContext,
    sessionId: string,
    maxThinkingTokens: number,
  ): Promise<void> {
    return this.requireSession(sessionId).setMaxThinkingTokens(
      ctx,
      maxThinkingTokens,
    );
  }

  async setPermissionMode(
    ctx: ThreadCallContext,
    sessionId: string,
    request: { mode: string; preservePlanMode?: boolean },
  ): Promise<void> {
    return this.requireSession(sessionId).setPermissionMode(ctx, request);
  }

  async setPlanMode(
    ctx: ThreadCallContext,
    sessionId: string,
    active: boolean,
  ): Promise<ThreadPlanModeResult> {
    return this.requireSession(sessionId).setPlanMode(ctx, active);
  }

  async getPlanMode(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<ThreadPlanModeResult> {
    return this.requireSession(sessionId).getPlanMode(ctx);
  }

  async setGoal(
    ctx: ThreadCallContext,
    sessionId: string,
    goal: {
      objective?: string;
      status?: string;
      creditsBudget?: number | null;
      customContext?: Readonly<Record<string, string>>;
    },
  ): Promise<ThreadGoalResult> {
    return this.requireSession(sessionId).setGoal(ctx, goal);
  }

  async setGoalMaxTurns(
    ctx: ThreadCallContext,
    sessionId: string,
    maxTurns: number | null,
  ): Promise<{ goalMaxTurns: number }> {
    return this.requireSession(sessionId).setGoalMaxTurns(ctx, maxTurns);
  }

  async getGoal(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<ThreadGoalResult> {
    return this.requireSession(sessionId).getGoal(ctx);
  }

  async resumeGoal(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<ThreadGoalResult> {
    return this.requireSession(sessionId).resumeGoal(ctx);
  }

  async clearGoal(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<{ cleared: boolean }> {
    return this.requireSession(sessionId).clearGoal(ctx);
  }

  async addDirectories(
    ctx: ThreadCallContext,
    sessionId: string,
    directories: readonly string[],
    options?: ThreadDirectoriesOptions,
  ): Promise<ThreadAddDirectoriesResult> {
    return this.requireSession(sessionId).addDirectories(
      ctx,
      directories,
      options,
    );
  }

  async removeDirectories(
    ctx: ThreadCallContext,
    sessionId: string,
    directories: readonly string[],
    options?: ThreadDirectoriesOptions,
  ): Promise<ThreadRemoveDirectoriesResult> {
    return this.requireSession(sessionId).removeDirectories(
      ctx,
      directories,
      options,
    );
  }

  async seedReadState(
    ctx: ThreadCallContext,
    sessionId: string,
    entries: ReadonlyArray<{ path: string; mtime: number }>,
  ): Promise<void> {
    return this.requireSession(sessionId).seedReadState(ctx, entries);
  }

  async rewind(
    ctx: ThreadCallContext,
    sessionId: string,
    request: { userMessageId: string; scope?: string; dryRun?: boolean },
  ): Promise<ThreadRewindResult> {
    return this.requireSession(sessionId).rewind(ctx, request);
  }

  async rewindFiles(
    ctx: ThreadCallContext,
    sessionId: string,
    request: { userMessageId: string; dryRun?: boolean },
  ): Promise<ThreadRewindResult> {
    return this.requireSession(sessionId).rewindFiles(ctx, request);
  }

  async getContextUsageV2(
    ctx: ThreadCallContext,
    sessionId: string,
    detail: ContextUsageV2Detail = 'full',
  ): Promise<ContextUsageV2Response> {
    return this.requireSession(sessionId).getContextUsageV2(ctx, detail);
  }

  async getContextUsage(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<Record<string, unknown>> {
    return this.requireSession(sessionId).getContextUsage(ctx);
  }

  async getSettings(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<Record<string, unknown>> {
    return this.requireSession(sessionId).getSettings(ctx);
  }

  async applyFlagSettings(
    ctx: ThreadCallContext,
    sessionId: string,
    settings: Record<string, unknown>,
  ): Promise<ThreadAppliedFlagSettings> {
    return this.requireSession(sessionId).applyFlagSettings(ctx, settings);
  }

  async reloadPlugins(
    ctx: ThreadCallContext,
    sessionId: string,
    options: { readonly pluginIds?: readonly string[] } = {},
  ): Promise<Record<string, unknown>> {
    return this.requireSession(sessionId).reloadPlugins(ctx, options);
  }

  async reloadSkills(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<ThreadReloadSkillsResult> {
    return this.requireSession(sessionId).reloadSkills(ctx);
  }

  async getSkillsDialog(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<ThreadSkillsDialog> {
    return this.requireSession(sessionId).getSkillsDialog(ctx);
  }

  async setProxy(
    ctx: ThreadCallContext,
    sessionId: string,
    proxy: string | undefined,
  ): Promise<ThreadProxyResult> {
    return this.requireSession(sessionId).setProxy(ctx, proxy);
  }

  async setLanguage(
    ctx: ThreadCallContext,
    sessionId: string,
    language: string | null | undefined,
  ): Promise<ThreadLanguageResult> {
    return this.requireSession(sessionId).setLanguage(ctx, language);
  }

  async flushMemory(ctx: ThreadCallContext, sessionId: string): Promise<void> {
    return this.requireSession(sessionId).flushMemory(ctx);
  }

  async refreshMemory(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<void> {
    return this.requireSession(sessionId).refreshMemory(ctx);
  }

  async flushSkillEvolution(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<void> {
    return this.requireSession(sessionId).flushSkillEvolution(ctx);
  }

  async stopTask(
    ctx: ThreadCallContext,
    sessionId: string,
    taskId: string,
  ): Promise<ThreadTaskResult> {
    return this.requireSession(sessionId).stopTask(ctx, taskId);
  }

  async backgroundTasks(
    ctx: ThreadCallContext,
    sessionId: string,
    options?: { toolUseId?: string },
  ): Promise<ThreadTaskResult> {
    return this.requireSession(sessionId).backgroundTasks(ctx, options);
  }

  async generateSessionTitle(
    ctx: ThreadCallContext,
    sessionId: string,
    request: {
      sourceUserMessageId?: string;
      description?: string;
      persist?: boolean;
      customContext?: Readonly<Record<string, string>>;
    },
  ): Promise<ThreadSessionTitleResult> {
    return this.requireSession(sessionId).generateSessionTitle(ctx, request);
  }

  async setSessionTitle(
    ctx: ThreadCallContext,
    sessionId: string,
    title: string,
  ): Promise<void> {
    return this.requireSession(sessionId).setSessionTitle(ctx, title);
  }

  async getSessionIdentity(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<Record<string, unknown>> {
    return this.requireSession(sessionId).getSessionIdentity(ctx);
  }

  async sideQuestion(
    ctx: ThreadCallContext,
    sessionId: string,
    request: {
      question: string;
      history?: readonly unknown[];
      customContext?: Readonly<Record<string, string>>;
    },
  ): Promise<ThreadSideQuestionResult> {
    return this.requireSession(sessionId).sideQuestion(ctx, request);
  }

  async setMcpServers(
    _ctx: ThreadCallContext,
    sessionId: string,
    servers: readonly unknown[],
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_set_servers', { servers });
  }

  async reconnectMcp(
    _ctx: ThreadCallContext,
    sessionId: string,
    serverName?: string,
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_reconnect', { serverName });
  }

  /** Adds or replaces one dynamic server; other connections are untouched. */
  async addDynamicMcpServer(
    _ctx: ThreadCallContext,
    sessionId: string,
    name: string,
    config: MCPServerConfig,
  ): Promise<McpControlResult> {
    return this.dispatchMcp(sessionId, 'mcp_add_server', { name, config });
  }

  async removeDynamicMcpServer(
    _ctx: ThreadCallContext,
    sessionId: string,
    name: string,
  ): Promise<McpControlResult> {
    return this.dispatchMcp(sessionId, 'mcp_remove_server', { name });
  }

  async reloadMcp(
    _ctx: ThreadCallContext,
    sessionId: string,
    options: {
      readonly serverNames?: readonly string[];
    } = {},
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_reload', {
      ...(options.serverNames !== undefined
        ? { serverNames: options.serverNames }
        : {}),
    });
  }

  async reloadMcpForAllSessions(
    options: {
      readonly serverNames?: readonly string[];
      readonly projectTargets?: ReadonlyMap<string, readonly string[]>;
      readonly enterprise?: { targets?: readonly ManagedMcpRefreshTarget[]; assertCurrent: () => void };
    } = {},
  ): Promise<ThreadMcpReloadOutcome[]> {
    const targets = [...this.sessions.keys()].flatMap((sessionId) => {
      if (!options.projectTargets)
        return [{ sessionId, serverNames: options.serverNames }];
      const config = this.sessionMcpManager(
        sessionId,
      )?.getContext() as unknown as Config | undefined;
      let projectNames: readonly string[] | undefined;
      if (
        config?.getMcpSettingsSourcesEnabled() &&
        (config.isSettingSourceAllowed('project') ||
          config.isSettingSourceAllowed('local'))
      ) {
        try {
          projectNames = options.projectTargets.get(
            realpathSync(config.getSessionArtifactProjectRoot()),
          );
        } catch {
          // The session directory may have been removed while it was open.
        }
      }
      const serverNames = [
        ...new Set([...(options.serverNames ?? []), ...(projectNames ?? [])]),
      ];
      return serverNames.length || options.enterprise?.targets?.length
        ? [{ sessionId, serverNames }]
        : [];
    });
    const settled = await Promise.allSettled(
      targets.map(({ sessionId, serverNames }) => {
        if (options.enterprise) {
          const manager = this.sessionMcpManager(sessionId);
          return manager
            ? reloadSessionMcpServers(
                manager.getContext() as unknown as Config,
                { serverNames },
                options.enterprise,
              )
            : Promise.resolve(missingMcpResult('mcp_reload'));
        }
        return this.dispatchMcp(sessionId, 'mcp_reload', {
          ...(serverNames !== undefined ? { serverNames } : {}),
        });
      }),
    );
    return settled.map((outcome, index) => {
      const { sessionId } = targets[index]!;
      if (outcome.status === 'rejected') {
        return { sessionId, ok: false, error: getErrorMessage(outcome.reason) };
      }
      const result = outcome.value;
      return result.ok
        ? {
            sessionId,
            ok: true,
            ...(result.response ? { response: result.response } : {}),
          }
        : { sessionId, ok: false, error: result.error };
    });
  }

  /**
   * Reloads selected settings scopes from disk across live sessions, optionally
   * restricted to sessions under `options.cwd`. Each session reloads its own
   * `LoadedSettings` snapshot and runs independently; one failure does not
   * block the remaining sessions.
   */
  async reloadSettingsForAllSessions(
    options: ThreadSettingsReloadOptions,
  ): Promise<ThreadSettingsReloadOutcome[]> {
    const targetRoot =
      options.cwd !== undefined ? resolveToRealPath(options.cwd) : undefined;
    const targets = [...this.sessions.entries()].filter(([, { session }]) => {
      if (targetRoot === undefined) return true;
      if (!session.cwd) return false;
      try {
        if (isSubpath(targetRoot, resolveToRealPath(session.cwd))) {
          return true;
        }
        const projectRoot = session.getProjectRoot?.();
        return (
          projectRoot !== undefined &&
          projectRoot !== session.cwd &&
          isSubpath(targetRoot, resolveToRealPath(projectRoot))
        );
      } catch {
        return false;
      }
    });
    const settled = await Promise.allSettled(
      targets.map(([, { session }]) =>
        session.reloadSettingsFromDisk(
          undefined,
          options.scopes,
          options.onBusy,
        ),
      ),
    );
    return settled.map((outcome, index) => {
      const [sessionId] = targets[index]!;
      if (outcome.status === 'rejected') {
        return {
          sessionId,
          ok: false,
          error: getErrorMessage(outcome.reason),
          failedScopes: [...new Set(options.scopes)],
        };
      }
      const result = outcome.value;
      return result.ok
        ? {
            sessionId,
            ok: true,
            applied: result.applied,
            skipped: result.skipped,
          }
        : {
            sessionId,
            ok: false,
            error: result.error,
            failedScopes: result.failedScopes,
          };
    });
  }

  async toggleMcp(
    _ctx: ThreadCallContext,
    sessionId: string,
    serverName: string,
    enabled: boolean,
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_toggle', { serverName, enabled });
  }

  async mcpStatus(
    _ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_status', {});
  }

  async getMcpServerInfo(
    _ctx: ThreadCallContext,
    sessionId: string,
    serverName: string,
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_get_server_info', { serverName });
  }

  async getMcpServerTools(
    _ctx: ThreadCallContext,
    sessionId: string,
    serverName: string,
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_get_server_tools', { serverName });
  }

  async cancelMcpAuthorization(
    _ctx: ThreadCallContext,
    sessionId: string,
    serverName: string,
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_cancel_authorization', {
      serverName,
    });
  }

  async listMcpResources(
    ctx: ThreadCallContext,
    sessionId: string,
    serverName: string,
    cursor?: string,
  ): Promise<unknown> {
    return this.dispatchMcp(
      sessionId,
      'mcp_list_resources',
      {
        serverName,
        cursor,
      },
      ctx.signal,
    );
  }

  async readMcpResource(
    ctx: ThreadCallContext,
    sessionId: string,
    serverName: string,
    uri: string,
  ): Promise<unknown> {
    return this.dispatchMcp(
      sessionId,
      'mcp_read_resource',
      {
        serverName,
        uri,
      },
      ctx.signal,
    );
  }

  async subscribeMcpResource(
    ctx: ThreadCallContext,
    sessionId: string,
    serverName: string,
    uri: string,
  ): Promise<unknown> {
    return this.dispatchMcp(
      sessionId,
      'mcp_subscribe_resource',
      {
        serverName,
        uri,
      },
      ctx.signal,
    );
  }

  async unsubscribeMcpResource(
    ctx: ThreadCallContext,
    sessionId: string,
    serverName: string,
    uri: string,
  ): Promise<unknown> {
    return this.dispatchMcp(
      sessionId,
      'mcp_unsubscribe_resource',
      {
        serverName,
        uri,
      },
      ctx.signal,
    );
  }

  async deliverSdkMcpMessage(
    _ctx: ThreadCallContext,
    sessionId: string,
    serverName: string,
    message: unknown,
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_message', {
      serverName,
      message,
    });
  }

  async callMcpTool(
    ctx: ThreadCallContext,
    sessionId: string,
    payload: unknown,
  ): Promise<unknown> {
    return this.dispatchMcp(
      sessionId,
      'mcp_call_tool',
      asMcpRequest(payload),
      ctx.signal,
    );
  }

  async injectMcpToken(
    _ctx: ThreadCallContext,
    sessionId: string,
    payload: unknown,
  ): Promise<unknown> {
    return this.dispatchMcp(
      sessionId,
      'mcp_inject_token',
      asMcpRequest(payload),
    );
  }

  async authenticateMcp(
    _ctx: ThreadCallContext,
    sessionId: string,
    payload: unknown,
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_authenticate', asMcpRequest(payload));
  }

  async mcpOAuthCallbackUrl(
    _ctx: ThreadCallContext,
    sessionId: string,
    payload: unknown,
  ): Promise<unknown> {
    return this.dispatchMcp(
      sessionId,
      'mcp_oauth_callback_url',
      asMcpRequest(payload),
    );
  }

  async clearMcpAuth(
    _ctx: ThreadCallContext,
    sessionId: string,
    payload: unknown,
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_clear_auth', asMcpRequest(payload));
  }

  // ── daemon 级项目 & MCP 管理面 ─────────────────────────────────────────

  loadProject(
    cwds: readonly string[],
  ): ReturnType<DaemonMcpService['loadProject']> {
    return this.mcpAdmin.loadProject(cwds);
  }

  listMcpServers(
    options: Parameters<DaemonMcpService['list']>[0] = {},
  ): ReturnType<DaemonMcpService['list']> {
    return this.mcpAdmin.list(options);
  }

  getMcpServer(
    serverId: string,
  ): ReturnType<DaemonMcpService['getServer']> {
    return this.mcpAdmin.getServer(serverId);
  }

  editMcpServers(
    request: Parameters<DaemonMcpService['edit']>[0],
  ): ReturnType<DaemonMcpService['edit']> {
    return this.mcpAdmin.edit(request);
  }

  reloadMcpServers(
    options: Parameters<DaemonMcpService['reload']>[0] = {},
  ): ReturnType<DaemonMcpService['reload']> {
    return this.mcpAdmin.reload(options);
  }

  reconnectMcpServer(
    serverId: string,
  ): ReturnType<DaemonMcpService['reconnect']> {
    return this.mcpAdmin.reconnect(serverId);
  }

  callMcpServerTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    options?: {
      readonly signal?: AbortSignal;
      readonly _meta?: Record<string, unknown>;
    },
  ): ReturnType<DaemonMcpService['callTool']> {
    return this.mcpAdmin.callTool(serverId, toolName, args, options);
  }

  listMcpServerResources(
    serverId: string,
    cursor?: string,
    options?: { readonly signal?: AbortSignal },
  ): ReturnType<DaemonMcpService['listResources']> {
    return this.mcpAdmin.listResources(serverId, cursor, options);
  }

  readMcpServerResource(
    serverId: string,
    uri: string,
    options?: { readonly signal?: AbortSignal },
  ): ReturnType<DaemonMcpService['readResource']> {
    return this.mcpAdmin.readResource(serverId, uri, options);
  }

  subscribeMcpServerResource(
    serverId: string,
    uri: string,
    options?: { readonly signal?: AbortSignal },
  ): ReturnType<DaemonMcpService['subscribeResource']> {
    return this.mcpAdmin.subscribeResource(serverId, uri, options);
  }

  unsubscribeMcpServerResource(
    serverId: string,
    uri: string,
    options?: { readonly signal?: AbortSignal },
  ): ReturnType<DaemonMcpService['unsubscribeResource']> {
    return this.mcpAdmin.unsubscribeResource(serverId, uri, options);
  }

  authMcpServer(
    request: Parameters<DaemonMcpService['auth']>[0],
  ): ReturnType<DaemonMcpService['auth']> {
    return this.mcpAdmin.auth(request);
  }

  onMcpServerEvent(
    listener: Parameters<DaemonMcpService['onEvent']>[0],
  ): () => void {
    this.mcpAdmin.ensureEventSubscription();
    return this.mcpAdmin.onEvent(listener);
  }

  private sessionMcpManager(sessionId: string): SessionMcpManager | undefined {
    return (
      this.sessions.get(sessionId)?.session.getSessionMcpManager?.() ??
      this.params.mcpManager?.getSession(sessionId)
    );
  }

  private async dispatchMcp(
    sessionId: string,
    subtype: string,
    request: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpControlResult> {
    const session = this.sessionMcpManager(sessionId);
    if (!session) {
      const result = missingMcpResult(subtype);
      runLogger.warn('[thread-manager] MCP session manager unavailable', {
        sessionId,
        subtype,
        serverName: mcpServerNameOf(request),
        error: result.ok ? undefined : result.error,
      });
      return result;
    }
    const module = createMcpControlModule({
      config: session.getContext() as unknown as Config,
      runLogger,
    });
    try {
      const result =
        (await module.handle(subtype, request, { signal })) ?? {
          ok: false,
          error: `MCP control module did not claim subtype "${subtype}"`,
        };
      if (!result.ok) {
        runLogger.warn('[thread-manager] MCP control request failed', {
          sessionId,
          subtype,
          serverName: mcpServerNameOf(request),
          error: result.error,
        });
      }
      return result;
    } catch (error) {
      runLogger.warn('[thread-manager] MCP control request threw', {
        sessionId,
        subtype,
        serverName: mcpServerNameOf(request),
        error: getErrorMessage(error),
      });
      throw error;
    }
  }

  // ===========================================================================
  // 内部
  // ===========================================================================

  /**
   * 会话级 MCP 门面：共享池原样委托，只把“清理权”收紧到最新代际。
   * 同 sessionId 允许 1 active + N retiring，池却按 sessionId 整组记账；
   * 若旧代 dispose 直接调池.unregisterSession，会注销新代刚登记的 server。
   * 这里让被取代的旧代把 unregister / 清 meta 变成 no-op（交接给新代），
   * 池与 SessionMcpManager 的语义保持不变。
   */
  private createSessionMcpFacade(
    pool: McpManager,
    sessionId: string,
    generation: number,
  ): McpManager {
    const isCurrent = (): boolean => {
      const latest = Math.max(
        this.sessions.get(sessionId)?.generation ?? 0,
        this.pendingGeneration.get(sessionId) ?? 0,
        this.lastGeneration.get(sessionId) ?? 0,
      );
      return generation >= latest;
    };
    const facade = new Proxy(pool, {
      get(target, prop) {
        if (prop === 'unregisterSession') {
          return async (sid: string): Promise<void> => {
            if (!isCurrent()) return;
            return target.unregisterSession(sid);
          };
        }
        if (prop === 'setSessionRequestMeta') {
          return (
            sid: string,
            meta: Record<string, unknown> | undefined,
          ): void => {
            if (meta === undefined && !isCurrent()) return;
            target.setSessionRequestMeta(sid, meta);
          };
        }
        const value = (target as unknown as Record<string | symbol, unknown>)[
          prop
        ];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as McpManager;
    return facade;
  }

  private async start(
    request: ThreadOpenRequest,
    sessionId: string,
    phaseLog: SessionPhaseLog,
    signal?: AbortSignal,
  ): Promise<ThreadSession> {
    signal?.throwIfAborted();
    // 代际在装配期就登记：旧代 retire 若与新一代装配重叠，必须立刻交出 MCP 清理权，
    // 不能等 open 成功落表后才生效，否则旧代 dispose 会注销新代刚登记的 server。
    const generation = (this.lastGeneration.get(sessionId) ?? 0) + 1;
    this.pendingGeneration.set(sessionId, generation);
    const { ThreadSession } = await phaseLog.phase(
      '加载会话模块',
      '动态 import ThreadSession 实现',
      () => import('./thread-session/threadSession.js'),
    );
    signal?.throwIfAborted();
    // fork 的会话创建动作在 Manager 内部完成：入口只告诉 Manager「源在哪」。
    // 这样打开前的重复 id 门禁已经生效，且 fork 成功后如果装配失败，产物由这里回滚。
    const prepared = await phaseLog.phase(
      '准备恢复数据',
      'resume 路径解析；fork 源 transcript 复制与 checkpoint 建立',
      () => this.prepareResume(request, sessionId, signal),
    );
    try {
      signal?.throwIfAborted();
      // `ThreadSession.create` 内部已 await 过 `start()`，返回即已启动完毕——Manager 拿到
      // 句柄就可能开始往它身上转调用，一个没启动完的会话会把这些调用丢进未装配的状态里。
      // 装配失败直接抛，open 按失败处理、不留表项。
      const session = await ThreadSession.create({
        businessType: request.businessType,
        businessModelKey: request.businessModelKey,
        ...(request.modelScene === undefined
          ? {}
          : { modelScene: request.modelScene }),
        sessionId,
        cwd: request.cwd,
        host: this.createHost!(sessionId),
        cliArgs: request.cliArgs,
        ...(request.startupMode === undefined
          ? {}
          : { startupMode: request.startupMode }),
        ...(request.backgroundWindDownPolicy === undefined
          ? {}
          : {
              backgroundWindDownPolicy: request.backgroundWindDownPolicy,
            }),
        ...(request.authType === undefined
          ? {}
          : { authType: request.authType }),
        resourceService: this.resourceService,
        pluginManagerFactory: this.params.pluginManagerFactory,
        getManagedResourcesProvider: this.params.getManagedResourcesProvider,
        settingsService: this.settingsService,
        builtinPlugins: this.builtinPlugins,
        modelProviderFactory: this.params.modelProviderFactory,
        permissionManager: this.params.permissionManager,

        modelTransportManager: this.params.modelTransportManager,
        customProviderManager: this.params.customProviderManager,
        mcpManager: this.params.mcpManager
          ? this.createSessionMcpFacade(
              this.params.mcpManager,
              sessionId,
              generation,
            )
          : undefined,
        queryEventRuntime: this.params.queryEventRuntime,
        ...(signal === undefined ? {} : { openSignal: signal }),
        phaseLog,
        ...(prepared.resumeTranscriptPath === undefined
          ? {}
          : { resumeTranscriptPath: prepared.resumeTranscriptPath }),
        ...(prepared.resumeData === undefined
          ? {}
          : { resumeData: prepared.resumeData }),
        ...(prepared.resumeCandidate === undefined
          ? {}
          : { resumeCandidate: prepared.resumeCandidate }),
        ...(request.dynamicMcpServers === undefined
          ? {}
          : { dynamicMcpServers: request.dynamicMcpServers }),
        ...(request.fileSystemServiceFactory === undefined
          ? {}
          : { fileSystemServiceFactory: request.fileSystemServiceFactory }),
        forked: prepared.forked,
      });
      if (signal?.aborted) {
        await session.close().catch(() => {});
        signal.throwIfAborted();
      }
      runLogger.log('[thread-manager] session assembled', { sessionId });
      return session;
    } catch (error) {
      if (prepared.fork) {
        await rollbackForkTranscript({
          fork: prepared.fork,
          sessionId,
          originalError: error,
        }).catch((rollbackError: unknown) => {
          runLogger.warn('[thread-manager] fork rollback failed', {
            sessionId,
            error: rollbackError,
          });
        });
      }
      throw error;
    }
  }

  /**
   * 把 open 请求里的 resume/fork 意图落成会话装配数据。
   *
   * fork 在这里执行：读源、写目标 transcript、复制 checkpoint、建 SessionState。
   * `ForkSessionService.createFork` 负责自身中途失败的回滚；成功之后、会话装配之前的
   * 失败由 `start()` 调 `rollbackForkTranscript` 收尾。
   */
  private async prepareResume(
    request: ThreadOpenRequest,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly resumeTranscriptPath?: string;
    readonly resumeData?: ThreadResumeData;
    readonly resumeCandidate?: ResumeTranscriptResult;
    readonly fork?: CreatedForkTranscript;
    readonly forked: boolean;
  }> {
    signal?.throwIfAborted();
    this.validateResumeCandidate(request, sessionId);
    if (request.resumeCandidate) {
      return {
        resumeTranscriptPath: request.resumeTranscriptPath!,
        resumeCandidate: request.resumeCandidate,
        forked: false,
      };
    }
    if (request.forked && request.resumeData) {
      if (
        request.fork ||
        request.resumeTranscriptPath === undefined ||
        request.resumeData.resumeState.sessionId !== sessionId ||
        path.resolve(request.resumeData.resumeState.filePath) !==
          path.resolve(request.resumeTranscriptPath) ||
        request.resumeData.sourceSessionId === sessionId ||
        (request.resumeData.messages.at(-1)?.uuid ?? null) !==
          request.resumeData.resumeState.runtimeTailUuid
      ) {
        throw new Error(
          'Fork resume data does not match the target transcript',
        );
      }
      return {
        resumeTranscriptPath: request.resumeTranscriptPath,
        resumeData: request.resumeData,
        forked: true,
      };
    }
    if (request.fork) {
      if (sessionId === request.fork.sourceSessionId) {
        throw new Error(
          `fork session "${sessionId}" must not reuse its source session id`,
        );
      }
      if (request.fork.sourceTranscriptPath === undefined) {
        throw new Error(
          `fork session "${sessionId}" is missing its source transcript`,
        );
      }
      const fork = await createForkTranscript({
        sourceRepository: this.get(request.fork.sourceSessionId)?.getForkSourceRepository(),
        sourcePath: request.fork.sourceTranscriptPath,
        sessionMirror: request.cliArgs.sessionMirror,
        sourceSessionId: request.fork.sourceSessionId,
        sourceProjectRoot: request.fork.sourceProjectRoot,
        sourceSessionInfo: request.fork.sourceSessionInfo,
        targetSessionId: sessionId,
        targetProjectRoot: request.fork.targetProjectRoot,
        targetCwd: request.fork.targetCwd,
        targetWorktreeSession: request.fork.targetWorktreeSession,
        targetTitle: request.fork.targetTitle,
        strictFileHistoryRestore: request.fork.strictFileHistoryRestore,
        cwd: request.cwd,
        resumeSessionAt: request.fork.resumeSessionAt,
        resumeDropsTurn: request.fork.resumeDropsTurn,
        ...(signal === undefined ? {} : { signal }),
      });
      return {
        resumeTranscriptPath: fork.sessionPath,
        resumeData: toThreadResumeData(fork),
        fork,
        forked: true,
      };
    }

    // resume 请求却没拿到源路径：入口解析失败不能被静默降级成全新会话。
    if (
      request.cliArgs.resume !== undefined &&
      request.resumeTranscriptPath === undefined
    ) {
      throw new Error(
        `resume session "${sessionId}" is missing its source transcript`,
      );
    }
    return {
      ...(request.resumeTranscriptPath === undefined
        ? {}
        : { resumeTranscriptPath: request.resumeTranscriptPath }),
      forked: request.forked === true,
    };
  }

  /** 不合法的候选明确失败，绝不能丢掉候选后重新读源文件。 */
  private validateResumeCandidate(
    request: ThreadOpenRequest,
    sessionId: string,
  ): void {
    const candidate = request.resumeCandidate;
    if (!candidate) return;
    candidate.attempt.check();
    if (
      request.fork !== undefined ||
      request.forked === true ||
      request.resumeData !== undefined ||
      candidate.sessionId !== sessionId ||
      (request.cliArgs.resume !== undefined &&
        request.cliArgs.resume !== sessionId) ||
      request.resumeTranscriptPath === undefined ||
      path.resolve(candidate.filePath) !==
        path.resolve(request.resumeTranscriptPath)
    ) {
      throw new ResumeReadError('unsafe');
    }
  }

  /**
   * 会话自行终止：摘表 + 上报，恰好一次。
   *
   * 以「表里还是这一个对象」为准入条件，因此与 `close()` 互斥。比身份而不是比存在：
   * 同一个 id 有可能在旧会话终止之前就被重新 open，只判存在会把新会话的表项当旧的摘掉。
   */
  private retire(
    sessionId: string,
    session: ThreadSession,
    termination: ThreadTerminationReason,
  ): void {
    const active = this.sessions.get(sessionId);
    if (active?.session !== session) {
      // close() 已经接管时仍要把终止事实报给上游；会话真正释放由 close 的
      // retiring teardown 负责，避免两条路径重复 closeChannel / retire。
      if (this.closing.has(sessionId)) {
        this.notifyObservers({
          type: 'sessionTerminated',
          sessionId,
          termination,
        });
      }
      return;
    }
    this.sessions.delete(sessionId);
    clearStartupMilestones(sessionId);
    if (this.closing.has(sessionId)) {
      this.notifyObservers({
        type: 'sessionTerminated',
        sessionId,
        termination,
      });
      return;
    }

    // 自行终止必须和 close() 一样进入 retiring 并完成 teardown；否则
    // sessionBroadcast / runner / Config 的进程级订阅会一直持有整个会话。
    const generation = active.generation;
    const retiringForId =
      this.retiring.get(sessionId) ?? new Set<RetiringEntry>();
    this.retiring.set(sessionId, retiringForId);
    let resolveTranscriptFlushed!: () => void;
    const transcriptFlushed = new Promise<void>((resolve) => {
      resolveTranscriptFlushed = resolve;
    });
    const retiringEntry: RetiringEntry = {
      session,
      generation,
      transcriptFlushed,
      teardown: Promise.resolve(),
    };
    retiringForId.add(retiringEntry);
    runLogger.warn('[thread-manager] session terminated', {
      sessionId,
      kind: termination.kind,
      generation,
    });
    this.notifyObservers({ type: 'sessionTerminated', sessionId, termination });

    retiringEntry.teardown = Promise.resolve()
      .then(async () => {
        let flushed: Promise<void> = Promise.resolve();
        try {
          ({ transcriptFlushed: flushed } = await session.closeChannel());
        } catch (error) {
          runLogger.warn(
            '[thread-manager] terminated session closeChannel failed',
            {
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            },
          );
        }
        flushed.then(resolveTranscriptFlushed, resolveTranscriptFlushed);
        await flushed.catch(() => undefined);
        await session.retire();
      })
      .catch((error: unknown) => {
        runLogger.warn('[thread-manager] terminated teardown failed', {
          sessionId,
          generation,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        retiringForId.delete(retiringEntry);
        if (retiringForId.size === 0) this.retiring.delete(sessionId);
        this.notifyObservers({
          type: 'sessionClosed',
          sessionId,
          generation,
        });
      });
  }

  private notifyObservers(event: ThreadManagerEvent): void {
    for (const observer of this.observers) {
      try {
        const result = observer(event);
        if (result instanceof Promise) {
          result.catch(() => {});
        }
      } catch {
        // observer 异常不影响主流程
      }
    }
  }
}


function mcpServerNameOf(request: Record<string, unknown>): string | undefined {
  const value = request['serverName'];
  return typeof value === 'string' ? value : undefined;
}

function asMcpRequest(payload: unknown): Record<string, unknown> {
  return payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {};
}

function missingMcpResult(subtype: string): McpControlResult {
  if (subtype === 'mcp_status') {
    return { ok: true, response: { servers: [] } };
  }
  if (subtype === 'mcp_reload') {
    return { ok: true, response: { skipped: 'not_started' } };
  }
  return {
    ok: false,
    error: 'MCP client manager is not available in this session',
  };
}
