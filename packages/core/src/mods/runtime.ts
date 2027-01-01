/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Worker } from 'node:worker_threads';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Semaphore } from 'async-mutex';
import { resolveBundleDir } from '../utils/bundlePaths.js';
import { ToolNames } from '../tools/tool-names.js';
import type { ModStore } from './store.js';
import type { AnyDeclarativeTool } from '../tools/tools.js';
import {
  ModBudget,
  assertModDepth,
  record,
  validateResult,
  validModelResult,
} from './dispatch.js';
import {
  ENGINE_NODE,
  MOD_RENDER_PINNED_PROPS,
  MOD_ROW_SITES,
  adjustRenderTree,
  invalidRenderText,
  validateRenderTree,
  type ModRenderElement,
  type ModRenderInput,
  type ModRenderSite,
  type ModRenderSurface,
} from './render-tree.js';
import type {
  ModToolCallInput,
  ModToolNext,
  ModToolCheckResult,
  ModToolResult,
  ModToolsHeard,
} from './tool-events.js';
import {
  MOD_END_TIMEOUT_MS,
  MOD_MAX_BYTES,
  MOD_MAX_SOURCE_BYTES,
  type ModCommand,
  type ModCommandPresentation,
  type ModHostReads,
  type ModInspection,
  type ModLog,
  type ModModelHost,
  type ModReply,
  type ModRequest,
  type ModSessionFacts,
  type ModPromptSubmit,
  type ModPromptSubmitted,
  type ModQueuedPrompt,
  type ModTurnComplete,
  type ModTurnStart,
  type ModWorkerReply,
  type ModSource,
  type ModOptions,
  type ModPlugin,
} from './types.js';

const MAX_MOD_PLUGINS = 32;
const MAX_LOAD_BYTES = MAX_MOD_PLUGINS * MOD_MAX_SOURCE_BYTES + 8192;
// Inspection returns the registrations and names from up to 2 MiB of
// compiled modules, with space for JSON encoding.
const MAX_INSPECT_REPLY_BYTES = 4 * MOD_MAX_SOURCE_BYTES;

type ModToolResolver = (
  name: string,
) => Promise<AnyDeclarativeTool | undefined>;

/**
 * Takes a prompt a Mod submitted, to start a turn once the session is idle,
 * or returns why it was refused.
 */
export type ModPromptQueue = (prompt: ModQueuedPrompt) => string | undefined;

/** What a host that draws offers its Mods. */
export interface ModRenderHost {
  /** The render sites the host draws. */
  sites: readonly ModRenderSite[];
  /** A plugin whose `ui.render` hooks may draw asked for a redraw. */
  invalidate: (plugin: string) => void;
}

// Transitive source modules imported by `mod-worker.ts`. When running from
// TypeScript source (Vitest / `npm run dev`), reusing the already-built
// `dist/src/mods/mod-worker.js` avoids bootstrapping `tsx/esm/api` in every
// worker thread (~3x faster worker startup). Freshness is re-evaluated on every
// worker launch so a source edit or rebuild during a dev session takes effect
// on the next worker, and any missing closure file falls back to `tsx`.
export const MOD_WORKER_CLOSURE = [
  'mods/mod-worker',
  'mods/claude-events',
  'mods/dependencies',
  'mods/discovery',
  'mods/dispatch',
  'mods/guest',
  'mods/mod-root',
  'mods/module-loader',
  'mods/render-tree',
  'mods/tool-dialect',
  'mods/tool-events',
  'mods/types',
  'tools/tool-names',
  'utils/file-identity',
  'utils/no-follow-open',
] as const;

export function resolveDevModWorkerEntry(
  srcRoot: string = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
  ),
  distSrcRoot: string = path.resolve(srcRoot, '..', 'dist', 'src'),
  env: NodeJS.ProcessEnv = process.env,
): URL | undefined {
  if (env['QWEN_CI_COVERAGE'] === '1') {
    return undefined;
  }
  const distEntry = path.join(distSrcRoot, 'mods', 'mod-worker.js');
  if (!existsSync(distEntry)) {
    return undefined;
  }
  try {
    for (const rel of MOD_WORKER_CLOSURE) {
      const srcPath = path.join(srcRoot, `${rel}.ts`);
      const distPath = path.join(distSrcRoot, `${rel}.js`);
      if (!existsSync(srcPath) || !existsSync(distPath)) {
        return undefined;
      }
      if (statSync(distPath).mtimeMs < statSync(srcPath).mtimeMs) {
        return undefined;
      }
    }
    return pathToFileURL(distEntry);
  } catch {
    return undefined;
  }
}

function workerEntry(): URL | string {
  if (import.meta.url.endsWith('.ts')) {
    return (
      resolveDevModWorkerEntry() ??
      new URL(
        `data:text/javascript,${encodeURIComponent(
          `import { register } from ${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm/api')).href)}; register(); await import(${JSON.stringify(new URL('./mod-worker.ts', import.meta.url).href)});`,
        )}`,
      )
    );
  }
  const sibling = new URL('./mod-worker.js', import.meta.url);
  return existsSync(sibling)
    ? sibling
    : path.join(resolveBundleDir(import.meta.url), 'mod-worker.js');
}

// What `$.session` answers where the host gives no facts.
const startupFacts = (
  cwd: string,
  startedAt = Date.now(),
): ModSessionFacts => ({
  id: '',
  cwd,
  root: cwd,
  model: '',
  turns: 0,
  usage: { startedAt, context: { tokens: 0, window: 0 }, rateLimits: [] },
  identity: { kind: 'none', isVerified: false },
});

const BUILTIN_TOOLS: ReadonlySet<string> = new Set(Object.values(ToolNames));

const validToolsHeard = (value: unknown): value is ModToolsHeard =>
  record(value) &&
  typeof value['others'] === 'boolean' &&
  Array.isArray(value['names']) &&
  value['names'].every((name) => typeof name === 'string');

export class ModRuntime {
  private readonly worker: Worker;
  // The $.store calls the host is answering.
  private readonly storeCalls = new Map<
    number,
    { controller: AbortController; task: Promise<void> }
  >();
  private readonly storeReadSlots = new Semaphore(4);
  private failure?: Error;
  private pending?: (reply: ModReply) => void;
  private commands: Array<ModCommand & { plugin: string }> = [];
  private toolHooks = false;
  private toolsHeard: ModToolsHeard = { names: [], others: false };
  /** Why each Mod that did not load was left out, by plugin id. */
  failed: ReadonlyMap<string, string> = new Map();
  private readonly skippedByPlugin = new Map<string, readonly string[]>();
  /** The patterns of each Mod's hooks that never run, by plugin id. */
  readonly skipped: ReadonlyMap<string, readonly string[]> =
    this.skippedByPlugin;
  private turns: { start: boolean; complete: string[] } = {
    start: false,
    complete: [],
  };
  private prompts: string[] = [];
  // Per site the host draws, the plugins whose render hooks may hear it.
  private renders: Partial<Record<ModRenderSite, string[]>> = {};
  // Asked for during the load, before the host knows which plugins draw.
  private early?: Set<string> = new Set();
  // Refusal lines are said once per load and reason, adjustment lines once
  // per load, site and kind.
  private readonly noted = new Set<string>();
  private sequence = 0;
  private root?: {
    id: number;
    native?: number;
    idle?: number;
    revision: number;
    phase: number;
    refresh: () => void;
    // `$.model.complete` calls the host is running for the root.
    models: Map<number, AbortController>;
    storeAbort: AbortController;
  };
  private tool?: {
    next: ModToolNext;
    controller: AbortController;
    operations: Map<
      number,
      { controller: AbortController; task: Promise<void> }
    >;
    checks: Map<
      number,
      (reply: Extract<ModReply, { type: 'check-result' }>) => void
    >;
    tail: Promise<void>;
  };
  private readonly cancelled = new Int32Array(new SharedArrayBuffer(4));

  private constructor(
    private readonly log: (entry: ModLog, plugin: string) => void,
    private readonly facts: () => ModSessionFacts,
    private readonly resolveTool?: ModToolResolver,
    private readonly surface: ModRenderSurface | null = null,
    private readonly abortTurn?: (turnId: string) => void,
    private readonly renderHost?: ModRenderHost,
    private readonly queuePrompt?: ModPromptQueue,
    private readonly completeModel?: ModModelHost,
    private readonly store?: ModStore,
    private readonly reads?: ModHostReads,
    private readonly isDebugLogEnabled: () => boolean = () => true,
  ) {
    this.worker = new Worker(workerEntry(), {
      stdout: true,
      stderr: true,
      workerData: this.cancelled.buffer,
    });
    this.worker.stdout?.resume();
    this.worker.stderr?.resume();
    this.worker.on('message', (reply: ModWorkerReply) => {
      const root = this.root;
      if (!root || reply.root !== root.id) return;
      if (reply.type === 'host-call') this.executeHost(reply);
      else if (reply.type === 'host-cancel') {
        for (const id of reply.ids) {
          this.tool?.operations.get(id)?.controller.abort();
          root.models.get(id)?.abort();
          this.storeCalls.get(id)?.controller.abort();
        }
      } else if (reply.type === 'model-complete') this.answerModel(reply, root);
      else if (reply.type === 'check-result')
        this.tool?.checks.get(reply.id)?.(reply);
      else if (reply.type === 'turn-abort')
        this.answerTurnAbort(reply, root.id);
      else if (reply.type === 'prompt-queue')
        this.answerPromptQueue(reply, root.id);
      else if (reply.type === 'read') void this.answerRead(reply, root.id);
      else if (reply.type === 'store') {
        const remainingMs = reply.deadline - performance.now();
        if (remainingMs <= 0) return;
        const controller = new AbortController();
        const signals = [root.storeAbort.signal, controller.signal];
        if (Number.isFinite(remainingMs))
          signals.push(AbortSignal.timeout(Math.ceil(remainingMs)));
        const task = this.answerStore(reply, root.id, AbortSignal.any(signals));
        this.storeCalls.set(reply.id, { controller, task });
        void task.finally(() => this.storeCalls.delete(reply.id));
      } else if (reply.type === 'invalidate') {
        if (reply.event !== 'ui.render' || this.failure) return;
        if (this.early) this.early.add(reply.plugin);
        else if (
          Object.values(this.renders).some((names) =>
            names.includes(reply.plugin),
          )
        )
          this.renderHost?.invalidate(reply.plugin);
      } else if (reply.type === 'activity') {
        if (
          reply.phase !== root.phase ||
          reply.revision <= root.revision ||
          (reply.operation !== undefined &&
            reply.operation !== root.native &&
            !root.models.has(reply.operation))
        )
          return;
        root.revision = reply.revision;
        root.idle =
          reply.operation === root.native && this.tool?.checks.size
            ? undefined
            : reply.operation;
        root.refresh();
      } else if (reply.type === 'skipped') {
        this.skippedByPlugin.set(reply.pluginId, reply.patterns);
      } else if (reply.type === 'log') {
        if (this.failure) return;
        try {
          const { text, to, hookFailed } = reply;
          this.log(
            { text, to, ...(hookFailed && { hookFailed }) },
            reply.plugin,
          );
        } catch (error) {
          this.fail(error instanceof Error ? error : new Error(String(error)));
          void this.worker.terminate();
        }
      } else this.pending?.(reply);
    });
    this.worker.on('error', (error) => this.fail(error));
    this.worker.on('exit', (code) =>
      this.fail(new Error(`Mod worker exited (${code}).`)),
    );
  }

  static async create(
    source: ModSource,
    cwd: string,
    log: (entry: ModLog) => void,
    signal: AbortSignal,
    options: ModOptions = {},
  ): Promise<ModRuntime> {
    const runtime = await ModRuntime.createGroup(
      [{ id: 'mod', name: 'mod', source, options }],
      cwd,
      log,
      signal,
    );
    const reason = runtime.failed.get('mod');
    if (reason === undefined) return runtime;
    await runtime.dispose();
    throw new Error(`Mod mod: ${reason}`);
  }

  /** Loads one Mod without running a hook; throws where it does not load. */
  static async inspect(plugin: ModPlugin): Promise<ModInspection> {
    const runtime = new ModRuntime(
      () => {},
      () => startupFacts(''),
    );
    try {
      return (await runtime.request(
        { type: 'inspect', plugins: [plugin] },
        new AbortController().signal,
      )) as ModInspection;
    } finally {
      await runtime.dispose();
    }
  }

  static async createGroup(
    plugins: ModPlugin[],
    cwd: string,
    log: (entry: ModLog, plugin: string) => void,
    signal: AbortSignal,
    resolveTool?: ModToolResolver,
    surface: ModRenderSurface | null = null,
    version = 'unknown',
    facts?: () => ModSessionFacts,
    abortTurn?: (turnId: string) => void,
    render?: ModRenderHost,
    // Whether this host raises `prompt.submit` for the prompts submitted.
    prompts = false,
    // Where `$.prompt.submit` queues a prompt; absent, the host runs none.
    queuePrompt?: ModPromptQueue,
    // Runs `$.model.complete`; absent, the host runs no model calls.
    completeModel?: ModModelHost,
    // Where each plugin's `$.store` is kept; absent, the host keeps none.
    store?: ModStore,
    // Whether this host raises `tool.call` and `tool.check`.
    tools = true,
    // Answers `$.env.get`, `$.settings.read` and `$.session.messages`;
    // absent, Mods read none of them.
    reads?: ModHostReads,
    // Whether the host writes telemetry to its debug log.
    isDebugLogEnabled?: () => boolean,
  ): Promise<ModRuntime> {
    if (
      plugins.length > MAX_MOD_PLUGINS ||
      new Set(plugins.map((p) => p.id)).size !== plugins.length
    )
      throw new Error('Invalid Mod plugin group.');
    const startedAt = Date.now();
    const runtime = new ModRuntime(
      log,
      facts ?? (() => startupFacts(cwd, startedAt)),
      plugins.some((plugin) => plugin.toolDialect === 'claude')
        ? resolveTool
        : undefined,
      surface,
      abortTurn,
      render,
      queuePrompt,
      completeModel,
      store,
      reads,
      isDebugLogEnabled,
    );
    try {
      const result = await runtime.request(
        {
          type: 'load',
          plugins,
          cwd,
          surface,
          version,
          sites: render?.sites ?? [],
          prompts,
          tools,
          submits: queuePrompt !== undefined,
          models: completeModel !== undefined,
          stores: store !== undefined,
          reads: reads !== undefined,
        },
        signal,
        60_000,
      );
      const names = (value: unknown): value is string[] =>
        Array.isArray(value) &&
        value.every((name) => plugins.some((plugin) => plugin.name === name));
      const turnComplete = record(result) ? result['turnComplete'] : undefined;
      const renders = record(result) ? result['render'] : undefined;
      const promptSubmit = record(result) ? result['promptSubmit'] : undefined;
      if (
        !record(result) ||
        typeof result['tools'] !== 'boolean' ||
        !validToolsHeard(result['toolsHeard']) ||
        typeof result['turnStart'] !== 'boolean' ||
        !names(promptSubmit) ||
        !names(turnComplete) ||
        !record(renders) ||
        Object.entries(renders).some(
          ([site, plugins]) =>
            !(render?.sites ?? []).includes(site as ModRenderSite) ||
            !names(plugins),
        )
      )
        throw new Error('Invalid Mod declarations.');
      runtime.failed = new Map(result['failed'] as Array<[string, string]>);
      const commands = result['commands'];
      if (
        !Array.isArray(commands) ||
        commands.length > 64 ||
        commands.some(
          (command) =>
            !command ||
            !plugins.some((plugin) => plugin.id === command.plugin) ||
            typeof command.name !== 'string' ||
            !/^[a-zA-Z0-9_-]{1,64}$/.test(command.name) ||
            typeof command.description !== 'string' ||
            (command.argumentHint !== undefined &&
              typeof command.argumentHint !== 'string') ||
            (command.aliases !== undefined &&
              !(
                Array.isArray(command.aliases) &&
                command.aliases.every(
                  (alias: unknown) =>
                    typeof alias === 'string' &&
                    /^[a-zA-Z0-9_-]{1,64}$/.test(alias),
                )
              )) ||
            (command.isTerminalOnly !== undefined &&
              command.isTerminalOnly !== true),
        )
      )
        throw new Error('Invalid Mod command declarations.');
      runtime.commands = commands as Array<ModCommand & { plugin: string }>;
      runtime.toolHooks = result['tools'];
      runtime.toolsHeard = result['toolsHeard'];
      runtime.turns = {
        start: result['turnStart'],
        complete: turnComplete,
      };
      runtime.prompts = promptSubmit;
      runtime.renders = renders as Partial<Record<ModRenderSite, string[]>>;
      const early = runtime.early!;
      runtime.early = undefined;
      for (const plugin of early)
        if (
          Object.values(runtime.renders).some((plugins) =>
            plugins.includes(plugin),
          )
        )
          render?.invalidate(plugin);
      return runtime;
    } catch (error) {
      await runtime.dispose();
      throw error;
    }
  }

  getCommands(plugin = 'mod'): readonly ModCommand[] {
    return this.commands
      .filter((command) => command.plugin === plugin)
      .map(({ plugin: _plugin, ...command }) => command);
  }

  get hasToolHooks(): boolean {
    return this.toolHooks;
  }

  /** Whether a hook on `tool.call` or `tool.check` may hear the tool. */
  hearsTool(name: string): boolean {
    return BUILTIN_TOOLS.has(name)
      ? this.toolsHeard.names.includes(name)
      : this.toolsHeard.others;
  }

  /** Whether `turn.start` has hooks, and the plugins `turn.complete` reaches. */
  get turnHooks(): {
    readonly start: boolean;
    readonly complete: readonly string[];
  } {
    return this.turns;
  }

  /** The plugins whose hooks hear `prompt.submit`. */
  get promptHooks(): readonly string[] {
    return this.prompts;
  }

  /** The plugins whose `ui.render` hooks may hear a site this host draws. */
  renderHooksFor(site: ModRenderSite): readonly string[] {
    return this.renders[site] ?? [];
  }

  /**
   * Raises `ui.render` for a site and judges the tree the chain settles on.
   * A tree that fails draws the engine's own, nothing at the band; `notes`
   * holds what the debug log is told, each refusal and kind of adjustment
   * once per load.
   */
  async render(
    input: ModRenderInput,
    signal: AbortSignal,
  ): Promise<{
    tree: ModRenderElement;
    notes: string[];
    /** At a row, the props the engine draws with: what last reached it. */
    props?: ModRenderInput['props'];
  }> {
    const answer = await this.request({ type: 'render', input }, signal);
    const row = MOD_ROW_SITES.has(input.component);
    let settled = answer;
    if (row) settled = record(answer) ? answer['tree'] : undefined;
    const hooks = this.renderHooksFor(input.component);
    const owner = hooks.length === 1 ? hooks[0] : 'hooks';
    const notes: string[] = [];
    const note = (line: string, key = line) => {
      if (this.noted.has(key)) return;
      this.noted.add(key);
      notes.push(`${owner}: ${line}`);
    };
    try {
      validateRenderTree(settled);
    } catch (error) {
      note(
        `ui.render (${input.component}) refused: ${error instanceof Error ? error.message : String(error)}; nothing was drawn`,
      );
      return { tree: ENGINE_NODE, notes };
    }
    if (row) {
      // A row draws the engine's own message, with the props that reached it.
      if (
        !record(settled) ||
        settled['type'] !== 'engine' ||
        settled['ref'] !== 0
      ) {
        note(
          `ui.render (${input.component}) answered a tree; this host draws only a rewrite of the row's props, so the row was left as it was`,
        );
        return { tree: ENGINE_NODE, notes, props: input.props };
      }
      const before: Record<string, unknown> = { ...input.props };
      const props = record(answer) ? answer['props'] : undefined;
      const text = record(props) ? props['text'] : undefined;
      if (
        !record(props) ||
        typeof text !== 'string' ||
        (text !== before['text'] && invalidRenderText(text) !== undefined) ||
        MOD_RENDER_PINNED_PROPS[input.component].some(
          (key) => props[key] !== before[key],
        )
      )
        return { tree: ENGINE_NODE, notes, props: input.props };
      return {
        tree: ENGINE_NODE,
        notes,
        props: { ...input.props, text },
      };
    }
    const adjusted = adjustRenderTree(
      settled as ModRenderElement,
      input.component,
    );
    for (const { key, text } of adjusted.notes)
      note(text, `${input.component}\0${key}`);
    return { tree: adjusted.tree, notes };
  }

  private async builtinTool(name: string): Promise<string | undefined> {
    if (!this.resolveTool) return undefined;
    let builtin = false;
    switch (name) {
      case ToolNames.SHELL:
        builtin =
          (await this.resolveTool(name)) instanceof
          (await import('../tools/shell.js')).ShellTool;
        break;
      case ToolNames.EDIT:
        builtin =
          (await this.resolveTool(name)) instanceof
          (await import('../tools/edit.js')).EditTool;
        break;
      case ToolNames.WRITE_FILE:
        builtin =
          (await this.resolveTool(name)) instanceof
          (await import('../tools/write-file.js')).WriteFileTool;
        break;
      default:
        return undefined;
    }
    return builtin ? name : undefined;
  }

  async runTool(
    input: ModToolCallInput,
    next: ModToolNext,
    signal: AbortSignal,
  ): Promise<ModToolResult> {
    if (this.tool || this.pending)
      throw new Error('A Mod dispatch is already running.');
    const owner: NonNullable<ModRuntime['tool']> = {
      next,
      controller: new AbortController(),
      operations: new Map(),
      checks: new Map(),
      tail: Promise.resolve(),
    };
    this.tool = owner;
    try {
      const builtinTool = await this.builtinTool(input.tool);
      const result = await this.request(
        { type: 'tool', input, builtinTool },
        AbortSignal.any([signal, owner.controller.signal]),
      );
      validateResult('tool.call', result);
      return result as ModToolResult;
    } finally {
      owner.controller.abort();
      await Promise.allSettled(
        [...owner.operations.values()].map((operation) => operation.task),
      );
      this.tool = undefined;
    }
  }

  private executeHost(reply: Extract<ModReply, { type: 'host-call' }>): void {
    const owner = this.tool;
    const root = this.root;
    if (
      !owner ||
      !root ||
      owner.operations.size >= 32 ||
      owner.operations.has(reply.id)
    ) {
      this.fail(new Error('Invalid Mod host operation.'));
      return;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([
      owner.controller.signal,
      controller.signal,
    ]);
    const task = owner.tail
      .then(async () => {
        signal.throwIfAborted();
        root.native = reply.id;
        root.phase++;
        root.idle = undefined;
        root.refresh();
        this.post({ type: 'native', id: reply.id }, root.id);
        const result = await owner.next(
          reply.input,
          signal,
          async (input, verdict, checkSignal) => {
            const active = AbortSignal.any([signal, checkSignal]);
            active.throwIfAborted();
            const id = ++this.sequence;
            let abort: () => void = () => {};
            try {
              return await new Promise<ModToolCheckResult>(
                (resolve, reject) => {
                  abort = () =>
                    reject(new Error('Mod permission check cancelled.'));
                  owner.checks.set(id, (response) => {
                    if (response.error !== undefined)
                      reject(new Error(response.error));
                    else {
                      try {
                        validateResult('tool.check', response.result);
                        resolve({
                          ...response.result!,
                          ceiling: input.ceiling,
                        });
                      } catch (error) {
                        reject(error);
                      }
                    }
                  });
                  root.idle = undefined;
                  root.phase++;
                  root.refresh();
                  active.addEventListener('abort', abort, { once: true });
                  this.post(
                    {
                      type: 'tool-check',
                      id,
                      operation: reply.id,
                      input,
                      verdict,
                    },
                    root.id,
                  );
                },
              );
            } finally {
              active.removeEventListener('abort', abort);
              owner.checks.delete(id);
              root.refresh();
            }
          },
        );
        root.native = undefined;
        root.phase++;
        root.idle = undefined;
        root.refresh();
        signal.throwIfAborted();
        this.post({ type: 'host-result', id: reply.id, result }, root.id);
      })
      .catch((error: unknown) => {
        root.native = undefined;
        root.phase++;
        root.idle = undefined;
        root.refresh();
        if (!this.failure)
          this.post(
            {
              type: 'host-result',
              id: reply.id,
              error: String(error).slice(0, 4000),
            },
            root.id,
          );
      })
      .finally(() => {
        owner.operations.delete(reply.id);
      });
    owner.operations.set(reply.id, { controller, task });
    owner.tail = task;
  }

  private post(request: ModRequest, root: number): void {
    if (this.root?.id !== root) return;
    const json = JSON.stringify(request);
    if (Buffer.byteLength(json) > MOD_MAX_BYTES + 8192)
      throw new Error('Mod host message is too large.');
    assertModDepth(json, 'Mod host message');
    this.worker.postMessage({ ...request, root, phase: this.root.phase });
  }

  async runCommand(
    command: string,
    args: string,
    signal: AbortSignal,
    presentation?: ModCommandPresentation,
  ): Promise<string> {
    if (!this.commands.some((item) => item.name === command))
      throw new Error('Unknown Mod command.');
    const result = await this.request(
      {
        type: 'command',
        command,
        args,
        ...(this.surface === 'terminal' && presentation
          ? { presentation }
          : {}),
      },
      signal,
    );
    if (
      !result ||
      typeof result !== 'object' ||
      Array.isArray(result) ||
      Object.keys(result).some((key) => key !== 'text') ||
      ('text' in result && typeof result.text !== 'string')
    ) {
      throw new Error('Invalid Mod command result.');
    }
    return 'text' in result ? (result.text as string) : '';
  }

  async startTurn(input: ModTurnStart, signal: AbortSignal): Promise<void> {
    validateResult(
      'turn.start',
      await this.request({ type: 'turn-start', input }, signal),
    );
  }

  /**
   * Raises `prompt.submit`: the prompt that arrived beneath the hooks, or why
   * it did not enter.
   */
  async submitPrompt(
    input: ModPromptSubmit,
    signal: AbortSignal,
  ): Promise<ModPromptSubmitted> {
    const result = await this.request({ type: 'prompt-submit', input }, signal);
    if (
      record(result) &&
      (typeof result['drop'] === 'string'
        ? Object.keys(result).length === 2 &&
          typeof result['byHook'] === 'boolean'
        : typeof result['text'] === 'string' &&
          Object.keys(result).every(
            (key) => key === 'text' || key === 'context',
          ) &&
          (result['context'] === undefined ||
            (Array.isArray(result['context']) &&
              result['context'].every((item) => typeof item === 'string'))))
    )
      return result as ModPromptSubmitted;
    throw new Error('Invalid Mod prompt.submit result.');
  }

  async completeTurn(
    input: ModTurnComplete,
    signal: AbortSignal,
  ): Promise<string> {
    const result = await this.request({ type: 'turn-complete', input }, signal);
    validateResult('turn.complete', result);
    return (result as { text: string }).text;
  }

  // The host owns the running turn, so it judges the id and ends the turn.
  // A model call runs while the dispatch that made it waits, so it pauses the
  // root's clock as a native tool does; the worker says when nothing else runs.
  private answerModel(
    reply: Extract<ModReply, { type: 'model-complete' }>,
    root: NonNullable<ModRuntime['root']>,
  ): void {
    if (
      Atomics.load(this.cancelled, 0) !== 0 ||
      Atomics.load(reply.cancellation, 0) !== 0
    )
      return;
    // The worker and host share the process clock. A queued request may
    // already have expired before the host gets to start it.
    const remainingMs = reply.deadline - performance.now();
    if (remainingMs <= 0) return;
    const controller = new AbortController();
    const signal = Number.isFinite(remainingMs)
      ? AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(Math.ceil(remainingMs)),
        ])
      : controller.signal;
    root.models.set(reply.id, controller);
    const answer = async (): Promise<ModRequest> => {
      try {
        if (!this.completeModel)
          throw new Error('this host runs no Mod model calls');
        const result = await this.completeModel(reply.input, signal);
        if (!validModelResult(result))
          throw new Error('the host answered with an invalid model result');
        return { type: 'model-result', id: reply.id, result };
      } catch (caught) {
        const error = (
          caught instanceof Error ? caught.message : String(caught)
        ).slice(0, 4000);
        return { type: 'model-result', id: reply.id, error };
      }
    };
    void answer().then((request) => {
      root.models.delete(reply.id);
      if (this.root !== root) return;
      // A cancelled call's caller has its answer already.
      if (!signal.aborted) {
        try {
          this.post(request, root.id);
        } catch (caught) {
          this.post(
            {
              type: 'model-result',
              id: reply.id,
              error: caught instanceof Error ? caught.message : String(caught),
            },
            root.id,
          );
        }
      }
      root.refresh();
    });
  }

  private answerTurnAbort(
    reply: Extract<ModReply, { type: 'turn-abort' }>,
    root: number,
  ): void {
    let error: string | undefined;
    try {
      if (!this.abortTurn)
        throw new Error(
          `$.turn.abort: no turn is running (asked for ${reply.turnId})`,
        );
      this.abortTurn(reply.turnId);
    } catch (caught) {
      error = (caught instanceof Error ? caught.message : String(caught)).slice(
        0,
        4000,
      );
    }
    this.post({ type: 'turn-abort-result', id: reply.id, error }, root);
  }

  // The host owns the session's turns, so it takes the prompt or refuses it.
  private answerPromptQueue(
    reply: Extract<ModReply, { type: 'prompt-queue' }>,
    root: number,
  ): void {
    let refused: string | undefined;
    try {
      refused = this.queuePrompt
        ? this.queuePrompt(reply.prompt)
        : 'this host does not run prompts a Mod submits';
    } catch (caught) {
      refused = (
        caught instanceof Error ? caught.message : String(caught)
      ).slice(0, 4000);
    }
    this.post({ type: 'prompt-queue-result', id: reply.id, refused }, root);
  }

  private async answerRead(
    reply: Extract<ModReply, { type: 'read' }>,
    root: number,
  ): Promise<void> {
    let value: unknown;
    let error: string | undefined;
    try {
      if (!this.reads)
        throw new Error(
          'This host gives Mods no environment, settings or transcript.',
        );
      if (reply.read.method === 'env.get') {
        value = this.reads.env(reply.read.name);
      } else if (reply.read.method === 'session.messages') {
        const { last, after } = reply.read;
        value = await this.reads.messages({
          ...(last !== undefined && { last }),
          ...(after !== undefined && { after }),
        });
      } else {
        const { source } = reply.read;
        const settings = this.reads.settings();
        value =
          source === undefined
            ? settings
            : {
                layers: settings.layers.filter(
                  (layer) => layer.source === source,
                ),
              };
      }
    } catch (caught) {
      error = (caught instanceof Error ? caught.message : String(caught)).slice(
        0,
        4000,
      );
    }
    try {
      this.post({ type: 'read-result', id: reply.id, value, error }, root);
    } catch (caught) {
      this.post(
        {
          type: 'read-result',
          id: reply.id,
          error: (caught instanceof Error
            ? caught.message
            : String(caught)
          ).slice(0, 4000),
        },
        root,
      );
    }
  }

  private async answerStore(
    reply: Extract<ModReply, { type: 'store' }>,
    root: number,
    signal: AbortSignal,
  ): Promise<void> {
    const { operation } = reply;
    let value: unknown;
    let error: string | undefined;
    try {
      signal.throwIfAborted();
      const store = this.store;
      if (!store) throw new Error('This host keeps no Mod store.');
      if (
        operation.method === 'store.get' ||
        operation.method === 'store.keys'
      ) {
        value = await this.storeReadSlots.runExclusive(() => {
          signal.throwIfAborted();
          return operation.method === 'store.get'
            ? store.get(operation.plugin, operation.key)
            : store.keys(operation.plugin);
        });
      } else if (operation.method === 'store.set')
        await store.set(
          operation.plugin,
          operation.key,
          operation.value,
          signal,
        );
      else await store.delete(operation.plugin, operation.key, signal);
    } catch (caught) {
      error = (caught instanceof Error ? caught.message : String(caught)).slice(
        0,
        4000,
      );
    }
    if (signal.aborted) return;
    try {
      this.post({ type: 'store-result', id: reply.id, value, error }, root);
    } catch (caught) {
      // A value too large to hand back fails the call, not the session.
      this.post(
        {
          type: 'store-result',
          id: reply.id,
          error: (caught instanceof Error
            ? caught.message
            : String(caught)
          ).slice(0, 4000),
        },
        root,
      );
    }
  }

  async end(
    sessionId: string,
    reason: 'clear' | 'resume' | 'other',
    signal: AbortSignal,
  ): Promise<void> {
    await this.request(
      { type: 'end', sessionId, reason },
      signal,
      MOD_END_TIMEOUT_MS,
    );
  }

  async dispose(): Promise<void> {
    this.fail(new Error('Mod runtime is closed.'));
    await this.worker.terminate();
    await Promise.allSettled([
      ...[...(this.tool?.operations.values() ?? [])].map(
        (operation) => operation.task,
      ),
      // Let a store update that acquired its lock finish before closing.
      ...[...this.storeCalls.values()].map(({ task }) => task),
    ]);
  }

  private fail(error: Error): void {
    this.failure ??= error;
    this.tool?.controller.abort();
    this.root?.storeAbort.abort();
    this.pending?.({ type: 'error', message: this.failure.message });
  }

  /** Why the worker stopped for good, once it has. */
  get stopped(): string | undefined {
    return this.failure?.message;
  }

  private async request(
    request: ModRequest,
    signal: AbortSignal,
    timeoutMs = 60_000,
  ): Promise<unknown> {
    signal.throwIfAborted();
    if (this.failure) throw this.failure;
    if (this.pending) throw new Error('A Mod dispatch is already running.');
    const message = {
      ...request,
      facts: this.facts(),
      debugLogEnabled: this.isDebugLogEnabled(),
    };
    // The worker gets the source strings through postMessage. Count their UTF-8
    // bytes separately so JSON escaping does not consume their budget.
    if (
      'plugins' in request &&
      request.plugins.reduce(
        (bytes, plugin) => bytes + Buffer.byteLength(plugin.source.source),
        0,
      ) > MAX_LOAD_BYTES
    )
      throw new Error('Mod request is too large.');
    const json = JSON.stringify(
      'plugins' in request
        ? {
            ...message,
            plugins: request.plugins.map((plugin) => ({
              ...plugin,
              source: { ...plugin.source, source: '' },
            })),
          }
        : message,
    );
    const maxBytes =
      'plugins' in request ? MAX_LOAD_BYTES : MOD_MAX_BYTES + 8192;
    const maxReplyBytes =
      request.type === 'inspect' ? MAX_INSPECT_REPLY_BYTES : MOD_MAX_BYTES;
    if (Buffer.byteLength(json) > maxBytes)
      throw new Error('Mod request is too large.');
    assertModDepth(json, 'Mod request');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    let aborted = false;
    const budget = new ModBudget(timeoutMs + 250);
    // A busy host can reach this timer before it reads an answer the worker
    // already sent, so let the event loop deliver that answer first.
    const stop = () =>
      setImmediate(() => {
        if (this.root !== root) return;
        this.fail(
          new Error(
            aborted ? 'Mod dispatch cancelled.' : 'Mod dispatch timed out.',
          ),
        );
        void this.worker.terminate();
      });
    const root: NonNullable<ModRuntime['root']> = {
      id: ++this.sequence,
      revision: 0,
      phase: 0,
      models: new Map(),
      storeAbort: new AbortController(),
      refresh: () => {
        if (aborted || this.root !== root) return;
        const lending =
          root.idle !== undefined &&
          ((request.type === 'tool' &&
            root.idle === root.native &&
            !this.tool?.checks.size) ||
            root.models.has(root.idle)) &&
          !budget.expired;
        if (lending !== budget.lending) {
          if (lending) budget.pause();
          else budget.resume();
        }
        if (timer) clearTimeout(timer);
        if (!budget.lending) timer = setTimeout(stop, budget.remainingMs);
      },
    };
    // Roots run sequentially, so only this root can have queued reads.
    root.storeAbort.signal.addEventListener(
      'abort',
      () => this.storeReadSlots.cancel(),
      { once: true },
    );
    this.root = root;
    const onAbort = () => {
      aborted = true;
      Atomics.store(this.cancelled, 0, 1);
      this.tool?.controller.abort();
      for (const model of root.models.values()) model.abort();
      root.storeAbort.abort();
      if (timer) clearTimeout(timer);
      cancelTimer = setTimeout(stop, 250);
    };
    Atomics.store(this.cancelled, 0, 0);
    try {
      return await new Promise<unknown>((resolve, reject) => {
        this.pending = (reply) => {
          if (this.failure) reject(this.failure);
          else if (aborted) reject(new Error('Mod dispatch cancelled.'));
          else if (reply.type === 'error') reject(new Error(reply.message));
          else if (reply.type === 'result') {
            try {
              if (Buffer.byteLength(reply.json) > maxReplyBytes)
                throw new Error('Mod reply is too large.');
              const result: unknown = JSON.parse(reply.json);
              resolve(
                request.type === 'load' && record(result)
                  ? { ...result, toolsHeard: reply.toolsHeard }
                  : result,
              );
            } catch (error) {
              reject(error);
            }
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        root.refresh();
        this.worker.postMessage({
          ...message,
          root: root.id,
          phase: root.phase,
        });
      });
    } finally {
      this.root = undefined;
      root.storeAbort.abort();
      for (const model of root.models.values()) model.abort();
      root.models.clear();
      if (timer) clearTimeout(timer);
      if (cancelTimer) clearTimeout(cancelTimer);
      signal.removeEventListener('abort', onAbort);
      this.pending = undefined;
    }
  }
}
