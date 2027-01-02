/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { OutputFormat } from '@qwen-code/qwen-code-core/output/types.js';
import {
  loadModSource,
  loadModDependencies,
} from '@qwen-code/qwen-code-core/mods/discovery.js';
import {
  collectModDependencies,
  orderResolvedModPlugins,
  resolveModDependency,
} from '@qwen-code/qwen-code-core/mods/dependencies.js';
import {
  resolveModOptions,
  resolveModToolDialect,
  resolveModUnsupportedEvents,
} from '@qwen-code/qwen-code-core/mods/options.js';
import { ModRuntime } from '@qwen-code/qwen-code-core/mods/runtime.js';
import { ModStore } from '@qwen-code/qwen-code-core/mods/store.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  ENGINE_NODE,
  invalidRenderText,
  type ModBandInput,
  type ModRenderElement,
  type ModRenderInput,
  type ModRenderSite,
} from '@qwen-code/qwen-code-core/mods/render-tree.js';
import type {
  ModToolCall,
  ModToolRunner,
} from '@qwen-code/qwen-code-core/mods/tool-events.js';
import {
  MOD_END_TIMEOUT_MS,
  MOD_MAX_BYTES,
} from '@qwen-code/qwen-code-core/mods/types.js';
import type {
  ModCommandPresentation,
  ModDependency,
  ModHostReads,
  ModLog,
  ModMessagesRange,
  ModPromptSubmit,
  ModQueuedPrompt,
  ModSessionFacts,
  ModSessionMessage,
  ModTurnComplete,
  ModTurnStart,
  ModTurnUsage,
} from '@qwen-code/qwen-code-core/mods/types.js';
import { runOutsideAgentContext } from '@qwen-code/qwen-code-core/agents/runtime/agent-context.js';
import type { ChatRecordingService } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { stableJson } from '@qwen-code/qwen-code-core/services/execution-environment.js';
import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import {
  LlmEventType,
  type ServerLlmStreamEvent,
} from '@qwen-code/qwen-code-core/core/turn.js';
import type { ApiResponseEvent } from '@qwen-code/qwen-code-core/telemetry/types.js';
import { isTurnToolCallCapWindDown } from '@qwen-code/qwen-code-core/services/turn-tool-call-cap.js';
import {
  EVENT_API_RESPONSE,
  uiTelemetryService,
} from '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js';
import { isInternalPromptId } from '@qwen-code/qwen-code-core/utils/internalPromptIds.js';
import {
  createDebugLogger,
  isDebugLogFileEnabled,
} from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { stripAnsiAndControl } from '@qwen-code/qwen-code-core/utils/textUtils.js';
import type { LoadedSettings } from '../config/settings.js';
import type { ICommandLoader } from '../services/types.js';
import { CommandKind, type SlashCommand } from '../ui/commands/types.js';
import {
  cpLen,
  cpSlice,
  sanitizeTerminalLine,
  sanitizeTerminalText,
  stripUnsafeCharacters,
} from '../ui/utils/textUtils.js';
import { registerCleanup } from '../utils/cleanup.js';
import { flushOutput } from '../utils/flush-output.js';
import { projectJsonStringToByteBudget } from '../utils/json-string-byte-projection.js';
import { completeModModel, modModelUsage } from './mod-model.js';
import { modHostReads } from './mod-host-reads.js';
import { transcriptRows } from './mod-session-messages.js';
import {
  ModRows,
  type ModRowAuthorization,
  type ModRowInput,
} from './mod-rows.js';
import {
  displayTranslationTarget,
  drawsTranslatedRows,
  translateDisplayText,
  type DisplayTranslationTarget,
} from './display-translation-mod.js';
import { t } from '../i18n/index.js';
import type { JsonOutputAdapterInterface } from '../nonInteractive/io/BaseJsonOutputAdapter.js';

const logger = createDebugLogger('MODS');

/**
 * How many turns the Mods' own prompts may start before the person sends one:
 * a hook that submits a prompt at every turn's end would otherwise never stop.
 */
export const MOD_PROMPT_TURN_LIMIT = 8;
// A resize redraws the band once it has settled; renders otherwise run at
// Claude Code's rate for an expanded band, and at its steady rate for a second
// after one ran longer than that.
const RENDER_SETTLE_MS = 150;
const RENDER_LIVE_MS = 34;
const RENDER_STEADY_MS = 100;
const RENDER_SLOW_MS = 1_000;
const ROW_RENDER_TIMEOUT_MS = 30_000;

export interface ModTerminalHost {
  surface: 'terminal';
  log(entry: ModLog, plugin: string, sessionId: string): void;
  presentation(): ModCommandPresentation;
  /** The render sites the terminal draws, read once at load. */
  sites?(): readonly ModRenderSite[];
  /** Whether the terminal raises `prompt.submit`, read once at load. */
  prompts?(): boolean;
  /**
   * Whether the terminal runs the prompts the Mods submit with
   * `$.prompt.submit`, read once at load.
   */
  runsPrompts?(): boolean;
  /** A Mod's prompt was queued, for the terminal to run once idle. */
  promptQueued?(): void;
  /** Draws the tree the band's hooks settled on, drawn by `owner`. */
  draw?(tree: ModRenderElement, owner: string): void;
}

/**
 * An ACP session: it reports each log line itself and raises neither prompts
 * nor tool middleware. Its stdout carries the protocol, so nothing is printed.
 * Its surface is `desktop` where its client draws the rows `sites` names, and
 * none otherwise.
 */
export interface ModAcpHost {
  surface: 'desktop' | null;
  log(entry: ModLog, plugin: string, sessionId: string): void;
  /** The row sites the client draws, read once at load. */
  sites?(): readonly ModRenderSite[];
}

type ModOutput =
  | Pick<JsonOutputAdapterInterface, 'emitSystemMessage'>
  | ModTerminalHost
  | ModAcpHost;

/**
 * A main-loop turn the Mods hear: `turn.start` once its prompt is admitted,
 * then its end. The host hands it every event of the turn's model streams.
 */
export interface ModTurn {
  readonly id: string;
  /** Reads one event: the answer, what the turn cost and whether it failed. */
  saw(event: ServerLlmStreamEvent): void;
  /**
   * Reports the end once and resolves after the `turn.complete` hooks ran.
   * Without `aborted` or `error`, the events say how the turn ended.
   */
  complete(ending?: 'aborted' | 'error'): Promise<void>;
}

/** A remote client's row, as `askRow` answers it. */
export type ModRowAnswer =
  | { status: 'unhooked' }
  | { status: 'unanswered' }
  | { status: 'answered'; props?: Record<string, unknown> };

/** What became of one extension's Mod in this session. */
export interface ModStatus {
  /** Why it does not run; absent while it does. */
  problem?: string;
  /** The events its hooks name that never run here. */
  skipped: readonly string[];
  /** Its hooks that failed and were skipped since the session began. */
  hookFailures: number;
  lastHookFailure?: string;
}

// Each distinct hook failure is told once, up to this many for one Mod: a
// message that changes every time would otherwise fill the transcript.
const TOLD_HOOK_FAILURES = 10;

interface RunningTurn {
  id: string;
  sessionId: string;
  startedAt: number;
  abort: () => boolean;
  aborting: boolean;
  // The response arriving now, and the last one that finished.
  streaming: string;
  answer: string;
  failed: boolean;
  usage?: Omit<ModTurnUsage, 'model'>;
  model?: string;
  // The host's prompt id for the turn's requests, when it has one.
  promptId?: string;
  // Its turn.complete dispatch, once the turn has ended.
  ended?: Promise<void>;
}

export class ModSession implements ICommandLoader {
  private readonly mods: Array<{
    id: string;
    name: string;
  }> = [];
  private runtime?: ModRuntime;
  // By extension name, which is what a log line carries.
  private readonly statuses = new Map<
    string,
    ModStatus & { isLinked: boolean }
  >();
  private toolQueue: Promise<unknown> = Promise.resolve();
  private readonly lifetime = new AbortController();
  // A close cancels other hooks at once; a turn.complete that is running or
  // queued gets the end budget first.
  private readonly endLifetime = new AbortController();
  private initialization?: Promise<void>;
  private closing?: Promise<void>;
  private logsReady = false;
  private readonly pendingLogs: Array<
    // A turn.complete text is already cut to its own 4,096.
    ModLog & { plugin: string; sessionId: string; isTurnNote?: true }
  > = [];
  // Text mode prints the answer as the run ends; a turn's note goes beneath.
  private readonly notes: string[] = [];
  private activeCommand?: AbortController;
  private commandSignal?: AbortSignal;
  private toolSignal?: AbortSignal;
  private sessionId: string;
  private sessionGeneration = 0;
  // What `$.session` reports describes `sessionId`. The config switches first
  // on /clear and /resume, so these stay with the old session until its end.
  private adoptedAt = Date.now();
  private startedAt?: number;
  private recorder?: ChatRecordingService;
  private endingSession = false;
  private context = { tokens: 0, window: 0 };
  private turn?: RunningTurn;
  // Prompts the Mods submitted, each waiting for the session to be idle.
  private readonly submitted: Array<ModQueuedPrompt & { sessionId: string }> =
    [];
  // Turns the Mods' prompts started since the person last sent one.
  private modTurns = 0;
  // The person stopped a turn and has not sent a prompt since: what the Mods
  // submit does not run, also a call a hook did not await before it ended.
  private stopped = false;
  // The session each prompt taken to run was queued for.
  private readonly taken = new WeakMap<ModQueuedPrompt, string>();
  // Also runs on every API response, so a session that no hook saw still has
  // its figures when it ends. A subagent's response emits from inside its
  // agent frame, whose model would otherwise answer for the main session.
  private readonly observe = (update?: { event?: { 'event.name'?: string } }) =>
    runOutsideAgentContext(() => {
      if (this.config.getSessionId() !== this.sessionId) return;
      this.recorder = this.config.getChatRecordingService();
      this.context = {
        // One ACP process serves many sessions, so the process-wide count is
        // whichever answered last; the session's own chat keeps its own.
        // Use a passive read because route adoption can emit another update.
        tokens: this.acp
          ? this.chatTokens()
          : uiTelemetryService.getLastPromptTokenCount(),
        window: this.config.getContentGeneratorConfig()?.contextWindowSize || 0,
      };
      // A turn reports the model of its last main-conversation response.
      const event = update?.event;
      if (!this.turn || event?.['event.name'] !== EVENT_API_RESPONSE) return;
      const response = event as unknown as ApiResponseEvent;
      if (
        response.subagent_name === undefined &&
        !isInternalPromptId(response.prompt_id) &&
        // A concurrent /btw answers under a prompt id of its own.
        (this.turn.promptId === undefined ||
          response.prompt_id === this.turn.promptId)
      )
        this.turn.model = response.model;
    });
  private toolGeneration = new AbortController();
  // The render sites the terminal offered at load.
  private sites: readonly ModRenderSite[] = [];
  // The band's renders: the host's latest input, keyed as Claude Code keys
  // it, and the one render that may wait in the queue or run.
  private readonly band: {
    input?: ModBandInput;
    key?: string;
    size?: string;
    settle?: ReturnType<typeof setTimeout>;
    wait?: ReturnType<typeof setTimeout>;
    state: 'idle' | 'waiting' | 'running';
    again: boolean;
    startedAt: number;
    steadyUntil: number;
  } = {
    state: 'idle',
    again: false,
    startedAt: -Infinity,
    steadyUntil: 0,
  };
  // Who hears the Mods adopt another session.
  private readonly sessionListeners = new Set<() => void>();
  // Only installed hooks join the dispatch queue. Translation waits outside it.
  private readonly rows = new ModRows(
    (task) => {
      void task().catch((error) =>
        logger.debug(`Mod ui.render: ${String(error)}`),
      );
    },
    (input, wanted) => this.renderRow(input, wanted),
  );
  private unregisterCleanup: () => void;

  constructor(
    private readonly config: Config,
    private readonly output: ModOutput,
    private readonly optionScopes: readonly unknown[] = [],
    // Installed Mods and display translation have separate opt-ins.
    private readonly sources: {
      extensions: boolean;
      translation?: DisplayTranslationTarget;
    } = { extensions: true },
    // What Mods read of the environment and settings; absent, neither, and
    // no transcript either.
    private readonly reads?: Omit<ModHostReads, 'messages'>,
    private readonly reportedFailures = new Map<string, Set<string>>(),
  ) {
    this.sessionId = config.getSessionId();
    allowTelemetryListener(1);
    uiTelemetryService.on('update', this.observe);
    this.unregisterCleanup = registerCleanup(
      // No result follows an exit, so a note of the turn it ended is due.
      () => this.close().then(() => this.flushOutput()),
      { first: Boolean(this.terminal) },
    );
  }

  static create(
    config: Config,
    settings: LoadedSettings,
    output: ModOutput,
    reportedFailures?: Map<string, Set<string>>,
  ): ModSession | undefined {
    const extensions = settings.merged.experimental?.mods === true;
    // Only a host that draws rows has rows to translate.
    const translation =
      'surface' in output ? displayTranslationTarget(settings) : undefined;
    return extensions || translation
      ? new ModSession(
          config,
          output,
          [
            settings.systemDefaults.settings.pluginConfigs,
            settings.user.settings.pluginConfigs,
            settings.system.settings.pluginConfigs,
          ],
          { extensions, translation },
          modHostReads(settings),
          reportedFailures,
        )
      : undefined;
  }

  private get host(): ModTerminalHost | ModAcpHost | undefined {
    return 'surface' in this.output ? this.output : undefined;
  }

  private get terminal(): ModTerminalHost | undefined {
    return this.host?.surface === 'terminal' ? this.host : undefined;
  }

  private get acp(): boolean {
    return this.host !== undefined && this.host.surface !== 'terminal';
  }

  private chatTokens(): number {
    const client = this.config.getLlmClient();
    return client?.isInitialized()
      ? client.getChat().peekLastPromptTokenCount()
      : 0;
  }

  private permitsMods(): boolean {
    return (
      this.config.isInteractive() === Boolean(this.terminal) &&
      this.config.getExperimentalZedIntegration() === this.acp &&
      !this.config.getDisableAllHooks() &&
      !this.config.getBareMode() &&
      !this.config.isSafeMode() &&
      !this.config.getExecutionEnvironment() &&
      !this.config.getExecutionEnvironmentFactory() &&
      !this.config.getHookSystem()?.isManaged() &&
      !this.config.getSandbox() &&
      !this.config.isSessionAgentSession()
    );
  }

  // Workspace trust gates installed Mods, which run third-party code.
  private allowed(): boolean {
    return this.permitsMods() && this.config.isTrustedFolder();
  }

  async initialize(signal: AbortSignal): Promise<void> {
    if (this.closing) throw new Error('Mod session is closed.');
    if (
      !this.permitsMods() ||
      ((this.mods.length > 0 || !this.sources.translation) &&
        !this.config.isTrustedFolder())
    ) {
      if (this.mods.length) {
        await this.close();
        throw new Error('Mods are no longer permitted in this session.');
      }
      return;
    }
    this.initialization ??= this.load(
      AbortSignal.any([signal, this.lifetime.signal]),
    );
    await this.initialization;
  }

  private async load(signal: AbortSignal): Promise<void> {
    const sites = (this.sites = this.host?.sites?.() ?? []);
    if (!this.sources.extensions || !this.config.isTrustedFolder()) return;
    const log = ({ hookFailed, ...entry }: ModLog, plugin: string) => {
      if (this.commandSignal?.aborted || this.toolSignal?.aborted) return;
      if (hookFailed && this.tellsHookFailure(plugin, entry.text))
        entry.to = 'transcript';
      this.pendingLogs.push({ ...entry, plugin, sessionId: this.sessionId });
      if (this.logsReady) this.flushLogs();
    };
    // A Mod that does not load counts as not installed, and the person is told.
    const leaveOut = (plugin: string, reason: unknown) => {
      const problem = reason instanceof Error ? reason.message : String(reason);
      this.statuses.set(plugin, {
        problem,
        skipped: [],
        hookFailures: 0,
        isLinked: false,
      });
      log(
        { text: `This Mod did not load: ${problem}`, to: 'transcript' },
        plugin,
      );
    };
    try {
      const candidates = [];
      for (const extension of this.config
        .getExtensions()
        .filter(
          (item) => item.isActive && item.format !== 'agent-plugins-v1',
        )) {
        signal.throwIfAborted();
        try {
          const source = await loadModSource(extension.path);
          const marketplace =
            extension.installMetadata?.marketplaceConfig?.name;
          candidates.push({
            extension,
            name: extension.name,
            version: extension.version,
            marketplace,
            source,
            dependencies: source?.dependencies ?? [],
            toolDialect: source
              ? resolveModToolDialect(
                  this.optionScopes,
                  extension.name,
                  marketplace,
                )
              : undefined,
            unsupportedEvents: source
              ? resolveModUnsupportedEvents(
                  this.optionScopes,
                  extension.name,
                  marketplace,
                )
              : undefined,
            options: source
              ? resolveModOptions(
                  source.userConfig,
                  this.optionScopes,
                  extension.name,
                  marketplace,
                )
              : {},
          });
        } catch (error) {
          leaveOut(extension.name, error);
        }
      }
      const available = candidates;
      type Candidate = (typeof available)[number];
      const ordinaryDependencies = new Map<
        Candidate,
        Promise<ModDependency[]>
      >();
      const readDependencies = async (plugin: Candidate) => {
        signal.throwIfAborted();
        if (plugin.source) return plugin.dependencies;
        let read = ordinaryDependencies.get(plugin);
        if (!read) {
          read = loadModDependencies(plugin.extension.path).catch(
            (error: unknown) => {
              throw new Error(
                `Mod dependency ${plugin.name}: ${error instanceof Error ? error.message : String(error)}`,
              );
            },
          );
          ordinaryDependencies.set(plugin, read);
        }
        return read;
      };
      const needs = new Map<Candidate, Set<Candidate>>();
      for (const plugin of available.filter((item) => item.source)) {
        try {
          needs.set(
            plugin,
            await collectModDependencies(available, plugin, readDependencies),
          );
        } catch (error) {
          signal.throwIfAborted();
          leaveOut(plugin.name, error);
        }
      }
      // Ordinary providers participate in preflight, not Mod registration order.
      const mods = [...needs].map(([plugin, required]) => {
        const direct = new Set(
          plugin.dependencies.map((dependency) =>
            resolveModDependency(available, plugin, dependency),
          ),
        );
        const { root, entry, source } = plugin.source!;
        return {
          id: plugin.extension.id,
          name: plugin.name,
          source: { root, entry, source },
          options: plugin.options,
          toolDialect: plugin.toolDialect,
          unsupportedEvents: plugin.unsupportedEvents,
          requires: [...required]
            .filter((item) => item.source && item !== plugin)
            .map((item) => ({
              id: item.extension.id,
              direct: direct.has(item),
            })),
        };
      });
      for (const { extension, name } of needs.keys())
        this.statuses.set(name, {
          skipped: [],
          hookFailures: 0,
          isLinked: extension.installMetadata?.type === 'link',
        });
      if (mods.length) {
        this.runtime = await ModRuntime.createGroup(
          mods,
          this.config.getTargetDir(),
          log,
          signal,
          (name) => this.config.getToolRegistry().ensureTool(name),
          this.host?.surface ?? null,
          this.config.getCliVersion() || 'unknown',
          () => this.facts(),
          (turnId) => this.abortTurn(turnId),
          sites.length
            ? { sites, invalidate: (plugin) => this.invalidateRenders(plugin) }
            : undefined,
          this.terminal ? this.terminal.prompts?.() === true : !this.acp,
          // A terminal runs a Mod's own prompts only once it says so.
          this.acp || (this.terminal && this.terminal.runsPrompts?.() !== true)
            ? undefined
            : (prompt) => this.queuePrompt(prompt),
          (input, modelSignal) =>
            completeModModel(
              this.config,
              input,
              // During a session switch, the old session.end still runs
              // after Config has already adopted the new identity.
              this.sessionId === this.config.getSessionId()
                ? modelSignal
                : AbortSignal.abort(),
            ),
          new ModStore(path.join(Storage.getGlobalQwenDir(), 'mods', 'store')),
          !this.acp,
          this.reads && {
            ...this.reads,
            messages: (range) => this.messages(range),
          },
          isDebugLogFileEnabled,
        );
        const { failed, skipped } = this.runtime;
        for (const { id, name } of mods) {
          const reason = failed.get(id);
          if (reason !== undefined) leaveOut(name, reason);
          else this.statuses.get(name)!.skipped = skipped.get(id) ?? [];
        }
        this.mods.push(
          ...orderResolvedModPlugins(
            mods.filter(({ id }) => !failed.has(id)),
          ).map(({ id, name }) => ({ id, name })),
        );
        // The first render runs after session.start.
        this.requestRender();
      }
    } catch (error) {
      await this.runtime?.dispose();
      this.mods.length = 0;
      for (const status of this.statuses.values())
        status.problem ??= String(error);
      throw error;
    }
  }

  /** What became of the Mod of the extension `name`, if it has one. */
  status(name: string): ModStatus | undefined {
    const status = this.statuses.get(name);
    if (!status) return undefined;
    const { skipped, hookFailures, lastHookFailure } = status;
    let problem = status.problem;
    if (problem === undefined) {
      if (!this.allowed()) {
        problem = this.config.getDisableAllHooks()
          ? t('All hooks are disabled by disableAllHooks.')
          : t('Mods are no longer permitted in this session.');
      } else if (!this.active()) {
        // The chain is fixed at load, so losing one Mod stops the rest.
        problem = t(
          'another Mod was disabled or removed; restart to run the rest',
        );
      } else {
        problem = this.runtime?.stopped;
      }
    }
    return { problem, skipped, hookFailures, lastHookFailure };
  }

  // Counts a hook failure, and says whether the person is told of it: the
  // author of a linked Mod, and whoever reads a headless run's output, which
  // has no extension manager to look it up in.
  private tellsHookFailure(plugin: string, text: string): boolean {
    const status = this.statuses.get(plugin);
    if (!status) return false;
    status.hookFailures++;
    status.lastHookFailure = text;
    if (this.host && !status.isLinked) return false;
    const reported = this.reportedFailures.get(plugin) ?? new Set<string>();
    if (reported.has(text) || reported.size >= TOLD_HOOK_FAILURES) return false;
    reported.add(text);
    this.reportedFailures.set(plugin, reported);
    return true;
  }

  async loadCommands(signal: AbortSignal): Promise<SlashCommand[]> {
    await this.initialize(signal);
    return this.mods.flatMap((mod) =>
      this.runtime!.getCommands(mod.id).map(
        (command): SlashCommand => ({
          name: command.name,
          ...(command.aliases?.length && { altNames: command.aliases }),
          description: this.terminal
            ? sanitizeTerminalLine(command.description)
            : command.description,
          kind: CommandKind.FILE,
          source: 'plugin-command' as const,
          extensionName: this.terminal
            ? sanitizeTerminalLine(mod.name)
            : mod.name,
          // A headless run knows a terminal-only command and refuses it.
          supportedModes: [
            this.terminal || command.isTerminalOnly
              ? 'interactive'
              : 'non_interactive',
          ],
          argumentHint:
            this.terminal && command.argumentHint !== undefined
              ? sanitizeTerminalLine(command.argumentHint)
              : command.argumentHint,
          modelInvocable: false,
          action: async (context, args) => {
            const active = AbortSignal.any([
              context.abortSignal ??
                (this.terminal ? this.lifetime.signal : signal),
              this.lifetime.signal,
            ]);
            const task = this.toolQueue.then(async () => {
              active.throwIfAborted();
              if (!this.allowed() || !this.active() || this.closing) {
                await this.runtime!.dispose();
                throw new Error(
                  `Mod ${mod.name} is disabled or its middleware chain changed.`,
                );
              }
              if (this.sessionId !== this.config.getSessionId())
                throw new Error(
                  'The Mod command belongs to a previous session.',
                );
              const controller = new AbortController();
              this.activeCommand = controller;
              const commandSignal = AbortSignal.any([
                active,
                controller.signal,
              ]);
              this.commandSignal = commandSignal;
              try {
                const content = await this.runtime!.runCommand(
                  command.name,
                  args,
                  commandSignal,
                  this.terminal?.presentation(),
                );
                commandSignal.throwIfAborted();
                return {
                  type: 'message' as const,
                  messageType: 'info' as const,
                  content: this.terminal
                    ? sanitizeTerminalText(stripUnsafeCharacters(content))
                    : content,
                };
              } finally {
                this.flushLogs();
                this.activeCommand = undefined;
                this.commandSignal = undefined;
              }
            });
            this.toolQueue = task.catch(() => {});
            return task;
          },
        }),
      ),
    );
  }

  invalidateTools(): void {
    this.toolGeneration.abort();
    this.pendingLogs.length = 0;
    this.activeCommand?.abort();
  }

  async restoreTools(): Promise<void> {
    await this.toolQueue;
    if (!this.closing && this.sessionId === this.config.getSessionId()) {
      this.toolGeneration = new AbortController();
      this.requestRender();
      this.refreshRows();
    }
  }

  captureToolSignal(): AbortSignal {
    return this.toolGeneration.signal;
  }

  async syncSession(reason: 'clear' | 'resume'): Promise<void> {
    const current = this.config.getSessionId();
    if (current === this.sessionId) {
      if (this.toolGeneration.signal.aborted) {
        this.toolGeneration = new AbortController();
        this.refreshRows();
      }
      return;
    }
    this.invalidateTools();
    const task = this.toolQueue.then(async () => {
      if (current === this.sessionId || this.closing) return;
      await this.end(reason);
      this.sessionId = current;
      this.sessionGeneration++;
      // Rows are the old session's transcript.
      this.rows.clear();
      // A transcript that took the new session's id before this adoption
      // offers its rows again now.
      for (const listener of this.sessionListeners) listener();
      // The Mods' prompts and the turns they started belong to the old one.
      this.submitted.length = 0;
      this.modTurns = 0;
      this.stopped = false;
      for (const status of this.statuses.values()) {
        status.hookFailures = 0;
        status.lastHookFailure = undefined;
      }
      this.reportedFailures.clear();
      this.adoptedAt = Date.now();
      this.startedAt = undefined;
      this.recorder = undefined;
      this.context = { tokens: 0, window: 0 };
      // The adopted session may end before any hook or API response reads it.
      this.capture();
      this.toolGeneration = new AbortController();
      // The band's facts may differ in the adopted session.
      this.requestRender();
    });
    this.toolQueue = task.catch(() => {});
    await task;
  }

  get hasToolHooks(): boolean {
    return this.runtime?.hasToolHooks === true;
  }

  /** Whether a loaded Mod may hear the tool's calls. */
  hearsTool(name: string): boolean {
    return this.runtime?.hearsTool(name) === true;
  }

  /**
   * Reports the band's input. A change of its key renders, after a change of
   * width or of `maxRows` has settled; a change of height alone does not.
   */
  setRenderInput(input: ModBandInput): void {
    const band = this.band;
    const key = [
      input.viewport?.columns,
      input.viewport?.isFullscreen,
      stableJson(input.props),
    ].join('\0');
    band.input = input;
    if (key === band.key) return;
    const size = `${input.viewport?.columns}\0${input.props.maxRows}`;
    const resized = band.size !== undefined && size !== band.size;
    band.key = key;
    band.size = size;
    if (resized) {
      clearTimeout(band.settle);
      band.settle = setTimeout(() => {
        band.settle = undefined;
        this.requestRender();
      }, RENDER_SETTLE_MS);
    } else this.requestRender();
  }

  // Renders fold: one waits in the queue and reads the latest input when it
  // runs. One that is running is never cancelled, since a cancel the worker
  // cannot settle ends every Mod; a newer request runs after it.
  private requestRender(): void {
    const band = this.band;
    if (
      this.closing ||
      !band.input ||
      !this.sites.includes(band.input.component) ||
      band.settle ||
      band.wait ||
      !this.runtime?.renderHooksFor('AbovePrompt').length ||
      band.state === 'waiting'
    )
      return;
    if (band.state === 'running') {
      band.again = true;
      return;
    }
    const now = Date.now();
    const gap =
      (now < band.steadyUntil ? RENDER_STEADY_MS : RENDER_LIVE_MS) -
      (now - band.startedAt);
    if (gap > 0) {
      band.wait = setTimeout(() => {
        band.wait = undefined;
        this.requestRender();
      }, gap);
      return;
    }
    band.state = 'waiting';
    // A render that fails, even in drawing its fallback, leaves the queue to
    // the hooks behind it.
    this.toolQueue = this.toolQueue
      .then(() => this.render())
      .catch((error) => logger.debug(`Mod ui.render: ${String(error)}`));
  }

  private async render(): Promise<void> {
    const band = this.band;
    const runtime = this.runtime!;
    const hooks = runtime.renderHooksFor('AbovePrompt');
    const owner = hooks.length === 1 ? hooks[0] : 'hooks';
    band.state = 'running';
    band.startedAt = Date.now();
    const signal = AbortSignal.any([
      this.lifetime.signal,
      this.toolGeneration.signal,
    ]);
    const isCurrent = () =>
      !signal.aborted && this.sessionId === this.config.getSessionId();
    try {
      // A switch in progress renders once it is done.
      if (this.closing || this.sessionId !== this.config.getSessionId()) return;
      if (!this.allowed() || !this.active()) {
        this.terminal?.draw?.(ENGINE_NODE, owner);
        return;
      }
      const { tree, notes } = await runtime.render(band.input!, signal);
      for (const note of notes) logger.debug(note);
      if (isCurrent()) this.terminal?.draw?.(tree, owner);
    } catch (error) {
      // The worker has failed or closed; the band draws nothing.
      logger.debug(`Mod ui.render: ${String(error)}`);
      if (isCurrent()) this.terminal?.draw?.(ENGINE_NODE, owner);
    } finally {
      if (Date.now() - band.startedAt > RENDER_LIVE_MS)
        band.steadyUntil = Date.now() + RENDER_SLOW_MS;
      band.state = 'idle';
      if (band.again) {
        band.again = false;
        this.requestRender();
      }
      this.flushLogs();
    }
  }

  /** The session whose transcript rows the Mods draw. */
  get rowSession(): string {
    return this.sessionId;
  }

  /** Hears each adoption of another session, after its rows were cleared. */
  readonly subscribeSession = (listener: () => void): (() => void) => {
    this.sessionListeners.add(listener);
    return () => this.sessionListeners.delete(listener);
  };

  private rowTranslationTarget(
    component: ModRenderSite,
  ): DisplayTranslationTarget | undefined {
    return this.sources.translation && drawsTranslatedRows([component])
      ? this.sources.translation
      : undefined;
  }

  canTranslateRow(component: ModRenderSite): boolean {
    return (
      this.sites.includes(component) &&
      this.rowTranslationTarget(component) !== undefined &&
      !this.closing &&
      this.sessionId === this.config.getSessionId() &&
      this.permitsMods()
    );
  }

  /**
   * Shows a transcript row the Mods may draw, calling `listener` when what it
   * draws changes. Returns the release, or undefined where no hook hears the
   * row's site or the row is too large to hand to the Mods.
   */
  watchRow(
    sessionId: string,
    input: ModRenderInput,
    listener: () => void,
  ): (() => void) | undefined {
    if (
      this.closing ||
      sessionId !== this.sessionId ||
      !this.sites.includes(input.component) ||
      (!this.runtime?.renderHooksFor(input.component).length &&
        !this.rowTranslationTarget(input.component)) ||
      Buffer.byteLength(JSON.stringify(input)) > MOD_MAX_BYTES / 2
    )
      return undefined;
    return this.rows.watch(input, listener);
  }

  /**
   * Asks once for a row a remote client draws: `unhooked` where no hook hears
   * its site, `unanswered` when the ask ended first, and otherwise the props
   * its hooks rewrote, if they did. Answers are reused when both the props and
   * the host's authorization to translate them match.
   */
  async askRow(
    component: ModRenderSite,
    props: ModRenderInput['props'],
    signal: AbortSignal,
    authorization?: ModRowAuthorization,
  ): Promise<ModRowAnswer> {
    const surface = this.host?.surface;
    const hasHooks = this.runtime?.renderHooksFor(component).length;
    const target = this.rowTranslationTarget(component);
    if (
      surface !== 'desktop' ||
      !this.sites.includes(component) ||
      (!hasHooks && !target)
    )
      return { status: 'unhooked' };
    if (this.closing) return { status: 'unanswered' };
    const translationAuthorization =
      target && authorization?.isCurrent() ? authorization : false;
    if (!hasHooks && !translationAuthorization) return { status: 'unanswered' };
    const input = {
      surface,
      component,
      requestId: createHash('sha256')
        .update(stableJson({ component, props }))
        .digest('hex')
        .slice(0, 32),
      props,
    } as ModRenderInput;
    // Too large to hand the hooks whole: drawn as it is.
    if (Buffer.byteLength(JSON.stringify(input)) > MOD_MAX_BYTES / 2)
      return { status: 'answered' };
    const answer = await this.rows.ask(
      { ...input, translationAuthorization },
      signal,
    );
    if (translationAuthorization && !translationAuthorization.isCurrent())
      return { status: 'unanswered' };
    return !answer
      ? { status: 'unanswered' }
      : answer.props
        ? { status: 'answered', props: { ...answer.props } }
        : { status: 'answered' };
  }

  /** The props a row draws with once its hooks answered, if they rewrote it. */
  rowProps(
    sessionId: string,
    input: ModRenderInput,
  ): ModRenderInput['props'] | undefined {
    return sessionId === this.sessionId ? this.rows.get(input) : undefined;
  }

  // Rows answered while dispatches were cancelled render again.
  private refreshRows(): void {
    for (const site of this.sites)
      if (site !== 'AbovePrompt') this.rows.invalidate(site);
  }

  private invalidateRenders(plugin: string): void {
    const runtime = this.runtime;
    if (!runtime) return;
    for (const site of this.sites) {
      if (!runtime.renderHooksFor(site).includes(plugin)) continue;
      if (site === 'AbovePrompt') this.requestRender();
      else this.rows.invalidate(site);
    }
  }

  private async renderRow(
    { translationAuthorization, ...input }: ModRowInput,
    wanted: () => boolean,
  ): Promise<ModRenderInput['props'] | undefined | null> {
    const runtime = this.runtime;
    const generation = this.toolGeneration.signal;
    const canRender = () =>
      !this.closing &&
      !generation.aborted &&
      this.sessionId === this.config.getSessionId() &&
      this.permitsMods();
    const startRender = () =>
      AbortSignal.any([
        this.lifetime.signal,
        generation,
        // Provider I/O pauses the runtime's dispatch clock.
        AbortSignal.timeout(ROW_RENDER_TIMEOUT_MS),
      ]);
    let signal: AbortSignal | undefined;
    let props = input.props;
    if (runtime?.renderHooksFor(input.component).length) {
      const render = this.toolQueue.then(async () => {
        if (
          !wanted() ||
          !canRender() ||
          !this.config.isTrustedFolder() ||
          !this.active()
        )
          return null;
        const rowSignal = (signal = startRender());
        try {
          const reply = await runtime.render(input, rowSignal);
          rowSignal.throwIfAborted();
          for (const note of reply.notes) logger.debug(note);
          return reply.props ?? input.props;
        } finally {
          this.flushLogs();
        }
      });
      this.toolQueue = render.catch(() => {});
      const rendered = await render;
      if (!rendered) return null;
      props = rendered;
    }
    if (!canRender()) return null;
    const target =
      translationAuthorization !== false &&
      this.rowTranslationTarget(input.component);
    if (target && 'text' in props) {
      const canTranslate = () =>
        canRender() &&
        (!translationAuthorization || translationAuthorization.isCurrent());
      if (!wanted() || !canTranslate()) return null;
      const rowSignal = (signal ??= startRender());
      const text = await translateDisplayText(
        props.text,
        target,
        (request, modelSignal) =>
          runOutsideAgentContext(() =>
            completeModModel(
              this.config,
              request,
              canTranslate() ? modelSignal : AbortSignal.abort(),
              canTranslate,
            ),
          ),
        translationAuthorization
          ? AbortSignal.any([rowSignal, translationAuthorization.signal])
          : rowSignal,
        input.surface,
      );
      if (!canTranslate()) return null;
      if (text !== undefined && !invalidRenderText(text))
        props = { ...props, text };
    }
    return stableJson(props) === stableJson(input.props) ? undefined : props;
  }

  toolCall(onRepeat: () => void): ModToolCall | undefined {
    if (!this.hasToolHooks) return undefined;
    const run: ModToolRunner = (input, next, signal) => {
      const generation = this.toolGeneration;
      const sessionId = this.sessionId;
      const active = AbortSignal.any([
        signal,
        this.lifetime.signal,
        generation.signal,
      ]);
      const assertAllowed = () => {
        active.throwIfAborted();
        if (
          generation !== this.toolGeneration ||
          sessionId !== this.config.getSessionId() ||
          !this.allowed() ||
          !this.active() ||
          this.closing
        )
          throw new Error(
            'Mod tool middleware is disabled or its chain changed.',
          );
      };
      const task = this.toolQueue.then(async () => {
        assertAllowed();
        let attempts = 0;
        this.toolSignal = active;
        try {
          return await this.runtime!.runTool(
            input,
            async (changed, hostSignal, check) => {
              assertAllowed();
              if (attempts++) onRepeat();
              active.throwIfAborted();
              return next(
                changed,
                hostSignal,
                async (question, verdict, checkSignal) => {
                  assertAllowed();
                  const result = await check(question, verdict, checkSignal);
                  assertAllowed();
                  checkSignal.throwIfAborted();
                  return result;
                },
              );
            },
            active,
          );
        } finally {
          if (this.toolSignal === active) this.toolSignal = undefined;
        }
      });
      this.toolQueue = task.catch(() => {});
      return task;
    };
    return Object.assign(run, {
      hears: (tool: string) => this.hearsTool(tool),
    });
  }

  // `$.prompt.submit` lands here once the hooks let the prompt through.
  private queuePrompt(prompt: ModQueuedPrompt): string | undefined {
    // A switch to another session ends this one, as /clear or /resume do;
    // the hooks that hear it end cannot queue a prompt for it.
    if (this.closing || this.sessionId !== this.config.getSessionId())
      return 'the session is ending';
    const refused = this.stopped
      ? 'the person stopped a turn and has not sent a prompt since'
      : this.modTurns + this.submitted.length >= MOD_PROMPT_TURN_LIMIT
        ? `the Mods have started ${MOD_PROMPT_TURN_LIMIT} turns since the last prompt from the person`
        : undefined;
    if (refused) {
      this.pendingLogs.push({
        text: `$.prompt.submit refused: ${refused}`,
        to: 'transcript',
        plugin: prompt.plugin,
        sessionId: this.sessionId,
      });
      this.flushLogs();
      return refused;
    }
    this.submitted.push({ ...prompt, sessionId: this.sessionId });
    this.terminal?.promptQueued?.();
    return undefined;
  }

  /**
   * Takes the next prompt a Mod submitted for the current session, to run as
   * a turn of its own now that the session is idle. It counts toward
   * {@link MOD_PROMPT_TURN_LIMIT}.
   */
  takeSubmittedPrompt(): ModQueuedPrompt | undefined {
    const sessionId = this.config.getSessionId();
    let next = this.submitted.shift();
    while (next && next.sessionId !== sessionId) next = this.submitted.shift();
    if (!next || this.closing) return undefined;
    this.modTurns++;
    const { sessionId: queuedFor, ...prompt } = next;
    this.taken.set(prompt, queuedFor);
    return prompt;
  }

  /**
   * Puts back a prompt {@link takeSubmittedPrompt} took, at the front of the
   * queue, when the turn it was taken for could not start. It no longer counts
   * toward {@link MOD_PROMPT_TURN_LIMIT}.
   */
  returnSubmittedPrompt(prompt: ModQueuedPrompt): void {
    const sessionId = this.taken.get(prompt);
    this.taken.delete(prompt);
    // A session that ended since takes nothing back.
    if (
      sessionId === undefined ||
      this.closing ||
      this.stopped ||
      sessionId !== this.config.getSessionId()
    )
      return;
    this.modTurns = Math.max(0, this.modTurns - 1);
    this.submitted.unshift({ ...prompt, sessionId });
  }

  /** Whether a prompt a Mod submitted for the current session waits to run. */
  get hasSubmittedPrompts(): boolean {
    const sessionId = this.config.getSessionId();
    return (
      !this.closing &&
      this.submitted.some((prompt) => prompt.sessionId === sessionId)
    );
  }

  /** The person sent a prompt, so the Mods' prompts may start turns again. */
  notePersonPrompt(): void {
    this.modTurns = 0;
    this.stopped = false;
  }

  /**
   * Drops the prompts the Mods submitted that have not started: a headless
   * run that stopped early does not run them, and neither does the next one.
   */
  discardSubmittedPrompts(): void {
    this.submitted.length = 0;
  }

  /**
   * The person stopped the running turn: drops the prompts the Mods submitted
   * that have not started, and refuses those they submit until the person
   * sends a prompt again. A `turn.complete` hook of the stopped turn that
   * submits, awaited or not, starts no turn.
   */
  stopSubmittedPrompts(): void {
    this.discardSubmittedPrompts();
    this.stopped = true;
  }

  /** Whether a loaded Mod hooks `prompt.submit`. */
  get hearsPrompts(): boolean {
    return !this.closing && (this.runtime?.promptHooks.length ?? 0) > 0;
  }

  /**
   * Raises `prompt.submit` for a prompt a person submitted, before
   * UserPromptSubmit. Returns the prompt that enters, with the context the
   * hooks attached, or the line saying why it was dropped. A hook that fails
   * never blocks a prompt, and neither does a prompt too long for a Mod
   * payload, which no hook hears. `signal` is the prompt's own.
   */
  async submitPrompt(
    text: string,
    signal: AbortSignal,
  ): Promise<{ text: string; context?: string[] } | { drop: string }> {
    const plugins = this.runtime?.promptHooks ?? [];
    if (!plugins.length || this.closing) return { text };
    const input: ModPromptSubmit = {
      text,
      wait: false,
      origin: { kind: this.terminal ? 'composer' : 'sdk' },
    };
    if (fitTurnText(text).truncated) {
      this.pendingLogs.push({
        text: 'prompt.submit hook skipped: the prompt is too long for a Mod payload',
        to: 'transcript',
        plugin: plugins.join('+'),
        sessionId: this.sessionId,
      });
      this.flushLogs();
      return { text };
    }
    const sessionId = this.sessionId;
    const task = this.toolQueue.then(async () => {
      signal.throwIfAborted();
      if (
        this.closing ||
        sessionId !== this.config.getSessionId() ||
        !this.allowed() ||
        !this.active()
      )
        return { text };
      try {
        return await this.runtime!.submitPrompt(
          input,
          AbortSignal.any([signal, this.lifetime.signal]),
        );
      } catch (error) {
        signal.throwIfAborted();
        logger.debug(`Mod prompt.submit: ${String(error)}`);
        return { text };
      } finally {
        this.flushLogs();
      }
    });
    this.toolQueue = task.catch(() => {});
    const result = await task;
    if (!('drop' in result)) {
      // A rewrite to nothing would send the model an empty prompt.
      if (!result.text.trim() && text.trim())
        return { drop: 'Prompt dropped by a hook: it left the prompt empty' };
      return result;
    }
    if (!result.byHook) return { drop: `Prompt not submitted: ${result.drop}` };
    // A drop's reason is one line, kept to its first 4,096 characters.
    const reason = (this.terminal ? sanitizeTerminalLine : stripAnsiAndControl)(
      result.drop.replace(/\r?\n/g, ' ').trim(),
    );
    if (cpLen(reason) > 4096)
      logger.debug(
        `${plugins.join('+')}: prompt.submit hook: a drop of ${cpLen(reason)} characters, kept up to its first 4096`,
      );
    return {
      drop: `Prompt dropped by a hook: ${cpLen(reason) > 4096 ? `${cpSlice(reason, 0, 4096)}…` : reason}`,
    };
  }

  /**
   * Starts a main-loop turn once its prompt is admitted, before its first
   * model request. `signal` is the turn's own: cancelling the turn ends its
   * `turn.start` hooks too. `abort` ends the turn as a cancel does, without
   * the notice a person's cancel leaves, and returns whether it did;
   * `$.turn.abort` calls it. `promptId`, the id the turn's requests carry,
   * keeps another prompt's response from naming the turn's model.
   */
  startTurn(
    text: string,
    signal: AbortSignal,
    abort: () => boolean,
    promptId?: string,
  ): ModTurn | undefined {
    const hooks = this.runtime?.turnHooks;
    if (!hooks || (!hooks.start && !hooks.complete.length) || this.closing)
      return undefined;
    const turn: RunningTurn = {
      id: randomUUID(),
      sessionId: this.sessionId,
      startedAt: Date.now(),
      abort,
      aborting: false,
      streaming: '',
      answer: '',
      failed: false,
      ...(promptId !== undefined && { promptId }),
    };
    this.turn = turn;
    // The model request does not wait for these hooks; the turn's tool calls
    // and its end queue behind them.
    if (hooks.start) {
      const fitted = fitTurnText(text);
      const input: ModTurnStart = {
        text: fitted.text,
        turnId: turn.id,
        ...(fitted.truncated && { isTextTruncated: true as const }),
      };
      void this.queueTurnEvent(turn, (lifetime) =>
        this.runtime!.startTurn(input, AbortSignal.any([lifetime, signal])),
      );
    }
    let ending: Promise<void> | undefined;
    return {
      id: turn.id,
      saw: (event) => this.see(turn, event),
      complete: (reason) => (ending ??= this.completeTurn(turn, reason)),
    };
  }

  private see(turn: RunningTurn, event: ServerLlmStreamEvent): void {
    // Only a turn.complete reads what the turn streamed.
    if (turn.ended || !this.runtime?.turnHooks.complete.length) return;
    switch (event.type) {
      case LlmEventType.Content:
        turn.streaming += event.value;
        break;
      case LlmEventType.Finished:
        turn.answer = turn.streaming;
        turn.streaming = '';
        turn.usage = addTurnUsage(
          turn.usage,
          event.value.usageMetadata,
          this.config.getContentGeneratorConfig()?.authType,
        );
        break;
      case LlmEventType.Retry:
        // A fresh attempt replaces what the failed one streamed. A
        // continuation appends, also to a response MAX_TOKENS finished.
        if (!event.isContinuation) turn.streaming = '';
        else if (!turn.streaming) turn.streaming = turn.answer;
        break;
      case LlmEventType.ModelFallback:
        turn.streaming = '';
        break;
      case LlmEventType.Error:
        turn.failed = true;
        break;
      case LlmEventType.LoopDetected:
        if (!isTurnToolCallCapWindDown(event.value)) {
          turn.failed = true;
        }
        break;
      case LlmEventType.MaxSessionTurns:
      case LlmEventType.SessionTokenLimitExceeded:
        turn.failed = true;
        break;
      default:
        break;
    }
  }

  private completeTurn(
    turn: RunningTurn,
    ending?: 'aborted' | 'error',
  ): Promise<void> {
    if (turn.ended) return turn.ended;
    if (this.turn === turn) this.turn = undefined;
    const plugins = this.runtime?.turnHooks.complete ?? [];
    if (!plugins.length) return Promise.resolve();
    const reason =
      turn.aborting || ending === 'aborted'
        ? 'aborted'
        : ending === 'error' || turn.failed
          ? 'error'
          : 'answer';
    const answer = fitTurnText((turn.streaming || turn.answer).trim());
    const input: ModTurnComplete = {
      answer: answer.text,
      durationMs: Date.now() - turn.startedAt,
      isAborted: reason === 'aborted',
      turnId: turn.id,
      reason,
      ...(turn.usage
        ? {
            usage: {
              ...turn.usage,
              model:
                turn.model ??
                runOutsideAgentContext(() => this.config.getModel()),
            },
          }
        : {}),
      ...(answer.truncated && { isAnswerTruncated: true as const }),
    };
    const run = async (signal: AbortSignal) => {
      const text = await this.runtime!.completeTurn(input, signal);
      // A different text is shown beneath the answer; the record keeps it.
      if (text === input.answer || !text.trim()) return;
      const note = {
        text: cpLen(text) > 4096 ? `${cpSlice(text, 0, 4096)}…` : text,
        to: 'transcript' as const,
        plugin: plugins.join('+'),
        sessionId: turn.sessionId,
        isTurnNote: true as const,
      };
      if (!this.host && this.config.getOutputFormat() === OutputFormat.TEXT)
        this.notes.push(
          `[Mod ${note.plugin}] ${stripAnsiAndControl(note.text)}`,
        );
      else this.pendingLogs.push(note);
    };
    return (turn.ended = this.queueTurnEvent(turn, run, true));
  }

  private queueTurnEvent(
    turn: RunningTurn,
    run: (signal: AbortSignal) => Promise<void>,
    isEnd = false,
  ): Promise<void> {
    const task = this.toolQueue
      .then(async () => {
        if (
          (this.closing && !isEnd) ||
          turn.sessionId !== this.sessionId ||
          !this.allowed() ||
          !this.active()
        )
          return;
        try {
          await run(isEnd ? this.endLifetime.signal : this.lifetime.signal);
        } finally {
          this.flushLogs();
        }
      })
      // A failing hook leaves the turn and its answer as they were.
      .catch((error) => logger.debug(`Mod turn event: ${String(error)}`));
    this.toolQueue = task;
    return task;
  }

  // The host owns the running turn, so the id is judged here.
  private abortTurn(turnId: string): void {
    const turn = this.turn;
    if (!turn)
      throw new Error(`$.turn.abort: no turn is running (asked for ${turnId})`);
    if (turn.id !== turnId)
      throw new Error(
        `$.turn.abort: ${turnId} is not the running turn (${turn.id}); a hook ends the turn turn.start told it about`,
      );
    if (turn.aborting)
      throw new Error(`$.turn.abort: ${turnId} is already ending`);
    turn.aborting = true;
    let cancelled = false;
    try {
      cancelled = turn.abort();
    } finally {
      // A turn the host finds already over or cancelled, or fails to cancel,
      // is not the Mod's end.
      turn.aborting = cancelled;
    }
    if (!cancelled)
      throw new Error(`$.turn.abort: ${turnId} is already ending`);
    logger.debug(`$.turn.abort: cancelled turn ${turnId}`);
  }

  flushLogs(): void {
    this.logsReady = true;
    for (const entry of this.pendingLogs.splice(0)) {
      logger.debug(`[${entry.plugin}] ${entry.text}`);
      if (entry.to === 'debug') continue;
      const text = this.terminal
        ? sanitizeTerminalText(stripUnsafeCharacters(entry.text))
        : stripAnsiAndControl(entry.text);
      if ('surface' in this.output) {
        const { isTurnNote, ...log } = entry;
        this.output.log(
          { ...log, text: isTurnNote ? text : cpSlice(text, 0, 2000) },
          entry.plugin,
          entry.sessionId,
        );
      } else if (this.config.getOutputFormat() === OutputFormat.TEXT) {
        process.stderr.write(`[Mod ${entry.plugin}] ${text}\n`);
      } else {
        this.output.emitSystemMessage('ui_log', {
          plugin: entry.plugin,
          text,
        });
      }
    }
  }

  async flushOutput(): Promise<void> {
    // The answer on stdout drains first, so a note lands beneath it.
    if (this.notes.length && !this.host)
      await flushOutput(process.stdout, AbortSignal.timeout(1_500));
    for (const note of this.notes.splice(0)) process.stderr.write(`${note}\n`);
    await this.flushStreams();
  }

  private async flushStreams(): Promise<void> {
    if (this.host) return;
    const signal = AbortSignal.timeout(1_500);
    await Promise.allSettled([
      flushOutput(process.stdout, signal),
      flushOutput(process.stderr, signal),
    ]);
  }

  private capture(): number {
    this.observe();
    if (this.startedAt !== undefined) return this.startedAt;
    // A resumed session began at its first record; a new one when adopted.
    const resumed = this.config.getResumedSessionData()?.conversation;
    const first =
      resumed?.sessionId === this.sessionId
        ? Date.parse(resumed.startTime)
        : NaN;
    return (this.startedAt = Number.isFinite(first) ? first : this.adoptedAt);
  }

  // The main session's facts, even when a dispatch starts in an agent frame.
  private facts(): ModSessionFacts {
    return runOutsideAgentContext(() => this.readFacts());
  }

  private readFacts(): ModSessionFacts {
    const startedAt = this.capture();
    const { tokens, window } = this.context;
    return {
      id: this.sessionId,
      generation: this.sessionGeneration,
      cwd: this.config.getTargetDir(),
      root: this.config.getProjectRoot(),
      model: this.config.getModel(),
      turns: this.recorder?.getUserTurnCount() ?? 0,
      identity: {
        kind: identityKind(this.config.getContentGeneratorConfig()?.authType),
        isVerified: false,
      },
      usage: {
        startedAt,
        context: {
          tokens,
          window,
          ...(window > 0
            ? { percent: Math.min(100, Math.round((tokens / window) * 100)) }
            : {}),
        },
        rateLimits: [],
      },
    };
  }

  // The main conversation's rows, from the transcript the session keeps.
  private async messages(
    range: ModMessagesRange,
  ): Promise<ModSessionMessage[] | { deny: string }> {
    const recorder = runOutsideAgentContext(() =>
      this.config.getSessionId() === this.sessionId
        ? this.config.getChatRecordingService()
        : this.endingSession
          ? this.recorder
          : undefined,
    );
    // A session that has written no record yet has no transcript to load.
    const records =
      recorder && recorder.getTranscriptCursor().recordId !== null
        ? await recorder.readActiveTranscriptChain()
        : [];
    return transcriptRows(records, range);
  }

  private active(): boolean {
    const extensions = this.config.getExtensions();
    return this.mods.every((mod) =>
      extensions.some(
        (extension) => extension.id === mod.id && extension.isActive,
      ),
    );
  }

  private async end(reason: 'clear' | 'resume' | 'other'): Promise<void> {
    if (!this.allowed() || !this.active()) return;
    this.endingSession = true;
    try {
      await this.runtime?.end(
        this.sessionId,
        reason,
        AbortSignal.timeout(MOD_END_TIMEOUT_MS),
      );
    } catch (error) {
      logger.warn(`Mod session.end: ${String(error)}`);
    } finally {
      this.endingSession = false;
    }
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      this.unregisterCleanup();
      uiTelemetryService.off('update', this.observe);
      allowTelemetryListener(-1);
      clearTimeout(this.band.settle);
      clearTimeout(this.band.wait);
      // A turn the close cuts short ends as aborted. Its end and every end
      // already queued run in order before session.end, within one budget.
      if (this.turn) void this.completeTurn(this.turn, 'aborted');
      const endBudget = setTimeout(
        () => this.endLifetime.abort(),
        MOD_END_TIMEOUT_MS,
      );
      this.lifetime.abort();
      this.invalidateTools();
      await this.initialization?.catch(() => {});
      try {
        await this.toolQueue;
        clearTimeout(endBudget);
        await this.end('other');
      } finally {
        clearTimeout(endBudget);
        this.endLifetime.abort();
        this.lifetime.abort();
        await this.runtime?.dispose();
        await this.flushStreams();
      }
    })();
    return this.closing;
  }
}

// An ACP process holds a Mod session for each of its sessions, each listening
// to the process's telemetry, so one more listener is no sign of a leak. An
// unlimited count stays unlimited.
function allowTelemetryListener(change: 1 | -1): void {
  const max = uiTelemetryService.getMaxListeners();
  if (max > 0) uiTelemetryService.setMaxListeners(max + change);
}

// A provider's count as the Mods take it: a whole number, or 0 when it is
// missing or not a count at all.
// The API's four counts, summed over the turn's responses.
function addTurnUsage(
  usage: RunningTurn['usage'],
  metadata: GenerateContentResponseUsageMetadata | undefined,
  authType: string | undefined,
): RunningTurn['usage'] {
  if (!metadata) return usage;
  const added = modModelUsage(metadata, authType);
  return {
    input_tokens: (usage?.input_tokens ?? 0) + added.input_tokens,
    output_tokens: (usage?.output_tokens ?? 0) + added.output_tokens,
    cache_read_input_tokens:
      (usage?.cache_read_input_tokens ?? 0) + added.cache_read_input_tokens,
    cache_creation_input_tokens:
      (usage?.cache_creation_input_tokens ?? 0) +
      added.cache_creation_input_tokens,
  };
}

// A text too long for a Mod payload keeps its head and tail around a marker,
// as tool results do on the headless and ACP transports.
function fitTurnText(text: string): { text: string; truncated: boolean } {
  const fitted = projectJsonStringToByteBudget(
    text,
    MOD_MAX_BYTES / 2,
    '\n[... truncated for Mods ...]\n',
  );
  return { text: fitted, truncated: fitted !== text };
}

// How the session is authenticated, in the contract's kinds where one fits.
function identityKind(authType: string | undefined): string {
  switch (authType) {
    case undefined:
      return 'none';
    case 'openai':
    case 'openai-responses':
    case 'anthropic':
    case 'gemini':
      return 'api-key';
    case 'vertex-ai':
      return 'vertex';
    default:
      return authType;
  }
}
