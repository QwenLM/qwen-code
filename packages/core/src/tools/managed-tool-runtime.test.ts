/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import {
  getHookExecutionOwner,
  runWithHookExecutionOwner,
} from '../hooks/hook-execution-context.js';
import { getInvocationContext } from '../utils/invocation-context.js';
import {
  promptIdContext,
  toolCallIdContext,
} from '../utils/promptIdContext.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  ToolConfirmationOutcome,
  type ToolCallConfirmationDetails,
  type ToolResult,
  type ToolResultDisplay,
} from './tools.js';
import { ToolErrorType } from './tool-error.js';
import {
  ManagedToolRuntime,
  ManagedToolPreparationError,
  createBuiltinManagedToolRuntime,
  type ManagedToolExecutionResult,
  type ManagedToolRuntimeFileHistory,
} from './managed-tool-runtime.js';
import { managedToolDigest } from './managed-tool-protocol.js';
import type {
  ManagedToolCallIdentity,
  ManagedToolInvocationReference,
  ManagedToolPrepareResponse,
} from './managed-tool-protocol.js';

const hooks = vi.hoisted(() => ({
  pre: vi.fn(),
  post: vi.fn(),
  failure: vi.fn(),
}));
vi.mock('../core/toolHookTriggers.js', () => ({
  generateToolUseId: () => 'test-tool-use-id',
  firePreToolUseHook: hooks.pre,
  firePostToolUseHook: hooks.post,
  firePostToolUseFailureHook: hooks.failure,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const sessionId = 'c911c54f-ad76-420f-8c76-fb124c0ce623';
const rawResult: ToolResult = { llmContent: 'done', returnDisplay: 'Done' };
const input = { value: 'original' };

class FixtureInvocation extends BaseToolInvocation<
  { value: string },
  ToolResult
> {
  getDescription() {
    return `write ${this.params.value}`;
  }
  override toolLocations() {
    return [{ path: '/scratch/output' }];
  }
  override getDefaultPermission = vi.fn(async () => 'ask' as const);
  onConfirm = vi.fn(async () => {});
  override getConfirmationDetails = vi.fn(
    async (_signal: AbortSignal): Promise<ToolCallConfirmationDetails> => ({
      type: 'info',
      title: 'Write',
      prompt: this.getDescription(),
      onConfirm: this.onConfirm,
    }),
  );
  execute = vi.fn(
    async (
      _signal: AbortSignal,
      _update?: (output: ToolResultDisplay) => void,
    ): Promise<ToolResult> => structuredClone(rawResult),
  );
}

class FixtureTool extends BaseDeclarativeTool<{ value: string }, ToolResult> {
  invocations: FixtureInvocation[] = [];
  setup = (_invocation: FixtureInvocation) => {};
  constructor() {
    super('fixture_write', 'Write', 'Write fixture', Kind.Edit, {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    });
  }
  protected createInvocation(params: { value: string }) {
    const invocation = new FixtureInvocation(params);
    this.setup(invocation);
    this.invocations.push(invocation);
    return invocation;
  }
}

function reference(
  value: ManagedToolPrepareResponse,
): ManagedToolInvocationReference {
  const {
    sessionId,
    promptId,
    callId,
    capabilityDigest,
    policyRevision,
    invocationId,
    argsDigest,
  } = value;
  return {
    sessionId,
    promptId,
    callId,
    capabilityDigest,
    policyRevision,
    invocationId,
    argsDigest,
  };
}

describe('ManagedToolRuntime', () => {
  let tool: FixtureTool;
  let runtime: ManagedToolRuntime;
  let snapshot: ReturnType<typeof vi.fn>;
  let revision: string;
  let identity: ManagedToolCallIdentity;
  let events: string[];
  let config: Config;

  beforeEach(() => {
    vi.resetAllMocks();
    events = [];
    hooks.pre.mockImplementation(async () => {
      events.push('preflight');
      return { shouldProceed: true };
    });
    hooks.post.mockImplementation(async () => {
      events.push('post');
      return { shouldStop: false };
    });
    hooks.failure.mockResolvedValue({});
    snapshot = vi.fn(async () => {
      events.push('snapshot');
    });
    config = {
      getSessionId: () => sessionId,
      getDisableAllHooks: () => false,
      getMessageBus: () => undefined,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getFileHistoryService: () => ({ makeSnapshot: snapshot }),
      getShellExecutionConfig: () => ({
        terminalWidth: 80,
        terminalHeight: 24,
        showColor: false,
      }),
    } as unknown as Config;
    revision = 'workspace-generation-1';
    tool = new FixtureTool();
    runtime = new ManagedToolRuntime(
      config,
      () => [tool],
      () => revision,
    );
    identity = {
      sessionId,
      promptId: 'prompt-1',
      callId: 'call-1',
      capabilityDigest: runtime.manifest().capabilityDigest,
      policyRevision: revision,
    };
  });
  afterEach(async () => {
    await runtime.dispose();
  });

  async function prepare(args = input, call = identity) {
    await runtime.beginTurn(call);
    return reference(await runtime.prepare(call, tool.name, args));
  }

  function useSharedHistory(history: ManagedToolRuntimeFileHistory) {
    runtime = new ManagedToolRuntime(
      config,
      () => [tool],
      () => revision,
      history,
    );
  }

  it('classifies unknown tools and invalid input without poisoning a corrected prepare', async () => {
    await runtime.beginTurn(identity);
    await expect(
      runtime.prepare(identity, 'missing', input),
    ).rejects.toBeInstanceOf(ManagedToolPreparationError);
    await expect(
      runtime.prepare(identity, tool.name, {}),
    ).rejects.toBeInstanceOf(ManagedToolPreparationError);
    expect(tool.invocations).toHaveLength(0);
    await expect(
      runtime.prepare(identity, tool.name, input),
    ).resolves.toMatchObject({
      params: input,
    });
    expect(tool.invocations).toHaveLength(1);
  });

  it('waits for the shared parent history without creating child snapshots', async () => {
    const ready = deferred<void>();
    const prepareTurn = vi.fn(() => ready.promise);
    useSharedHistory({ prepareTurn, execute: (operation) => operation() });
    const beginning = runtime.beginTurn(identity);
    const preparing = runtime.prepare(identity, tool.name, input);
    await Promise.resolve();
    expect(prepareTurn).toHaveBeenCalledExactlyOnceWith(identity);
    expect(tool.invocations).toHaveLength(0);
    expect(snapshot).not.toHaveBeenCalled();
    ready.resolve();
    await beginning;
    const ref = reference(await preparing);
    await runtime.preflight(ref);
    await runtime.execute(ref);
    await runtime.beginTurn({ ...identity, promptId: 'child-prompt-2' });
    expect(prepareTurn).toHaveBeenCalledTimes(2);
    expect(snapshot).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'policy', 'session'] as const)(
    'settles queued %s invalidation without physically executing the tool',
    async (change) => {
      const gate = deferred<void>();
      const execute = vi.fn(
        async (operation: () => Promise<ManagedToolExecutionResult>) => {
          await gate.promise;
          return operation();
        },
      );
      useSharedHistory({ prepareTurn: async () => {}, execute });
      const ref = await prepare();
      await runtime.preflight(ref);
      const pending = runtime.execute(ref);
      expect(tool.invocations[0].execute).not.toHaveBeenCalled();
      if (change === 'cancel') runtime.cancel(ref);
      if (change === 'policy') revision = 'replaced-policy';
      if (change === 'session') {
        vi.spyOn(config, 'getSessionId').mockReturnValue(
          '4f17902c-bb4c-4ae8-bb5e-a3f25753a6ab',
        );
      }
      expect(runtime.status(ref).state).not.toBe('settled');
      gate.resolve();
      expect(await pending).toMatchObject({
        executionStatus: 'not_started',
        error: { message: expect.any(String) },
      });
      expect(runtime.status(ref)).toMatchObject({
        state: 'settled',
        result: { executionStatus: 'not_started' },
      });
      expect(tool.invocations[0].execute).not.toHaveBeenCalled();
      expect(hooks.post).not.toHaveBeenCalled();
      expect(hooks.failure).not.toHaveBeenCalled();
    },
  );

  it.each(['before', 'after'] as const)(
    'settles a shared history rejection %s physical execution',
    async (phase) => {
      const gate = deferred<void>();
      const refusal = new Error('Shared history refused execution.');
      useSharedHistory({
        prepareTurn: async () => {},
        execute: async (operation) => {
          await gate.promise;
          if (phase === 'after') await operation();
          throw refusal;
        },
      });
      const ref = await prepare();
      await runtime.preflight(ref);
      const pending = runtime.execute(ref);
      const outcome = pending.catch((error: unknown) => error);
      expect(runtime.status(ref).state).toBe('executing');
      expect(runtime.hasActiveWork()).toBe(true);
      gate.resolve();
      expect(await outcome).toBe(refusal);
      expect(runtime.status(ref)).toMatchObject({
        state: 'settled',
        result: {
          executionStatus: phase === 'before' ? 'not_started' : 'success',
        },
      });
      expect(tool.invocations[0].execute).toHaveBeenCalledTimes(
        phase === 'before' ? 0 : 1,
      );
      expect(runtime.hasActiveWork()).toBe(false);
      expect(runtime.cancel(ref).state).toBe('settled');
      await expect(runtime.execute(ref)).rejects.toBe(refusal);
      await expect(runtime.releasePrepared()).resolves.toBeUndefined();
      await expect(runtime.dispose()).resolves.toBeUndefined();
    },
  );

  it('waits for queued execution cancellation before Runtime disposal finishes', async () => {
    const gate = deferred<void>();
    useSharedHistory({
      prepareTurn: async () => {},
      execute: async (operation) => {
        await gate.promise;
        return operation();
      },
    });
    const ref = await prepare();
    await runtime.preflight(ref);
    const pending = runtime.execute(ref);
    let disposed = false;
    const disposal = runtime.dispose().then(() => {
      disposed = true;
    });
    await Promise.resolve();
    expect(disposed).toBe(false);
    gate.resolve();
    expect((await pending).executionStatus).toBe('not_started');
    await disposal;
    expect(disposed).toBe(true);
    expect(tool.invocations[0].execute).not.toHaveBeenCalled();
  });

  it('binds admitted builtins once to the child tool Config and forwards shared history', async () => {
    const { ReadFileTool } = await import('./read-file.js');
    const parentRead = new ReadFileTool(config);
    const parentBuild = vi.spyOn(parentRead, 'build');
    const getTool = vi.fn((name: string) =>
      name === ReadFileTool.Name ? parentRead : tool,
    );
    config.getToolRegistry = () =>
      ({
        getTool,
        ensureTool: vi.fn(async () => undefined),
      }) as unknown as ReturnType<Config['getToolRegistry']>;
    config.isLsToolEnabled = () => false;
    const childConfig = Object.assign(Object.create(config) as Config, {
      getTargetDir: () => '/managed-child',
      getFileSystemService: () => new StandardFileSystemService(),
      getFileService: () => ({ shouldQwenIgnoreFile: () => false }),
      getWorkspaceContext: () => ({ isPathWithinWorkspace: () => true }),
      getPlansDir: () => '/managed-child/plans',
      storage: {
        getProjectTempDir: () => '/managed-child/tmp',
        getProjectDir: () => '/managed-child',
        getUserSkillsDirs: () => [],
        getWorkflowRunsDir: () => '/managed-child/workflow-runs',
      },
    });
    const prepareTurn = vi.fn(async () => {});
    const build = vi.spyOn(ReadFileTool.prototype, 'build');
    try {
      runtime = await createBuiltinManagedToolRuntime(
        config,
        {
          prepareTurn,
          execute: (operation) => operation(),
        },
        childConfig,
      );
      const manifest = runtime.manifest();
      expect(manifest.tools.map(({ name }) => name)).toEqual([
        ReadFileTool.Name,
      ]);
      expect(runtime.manifest()).toEqual(manifest);
      const call = {
        ...identity,
        policyRevision: manifest.policyRevision,
        capabilityDigest: manifest.capabilityDigest,
      };
      await runtime.beginTurn(call);
      const first = await runtime.prepare(call, ReadFileTool.Name, {
        file_path: '/managed-child/a.txt',
      });
      await runtime.prepare({ ...call, callId: 'call-2' }, ReadFileTool.Name, {
        file_path: '/managed-child/b.txt',
      });
      expect(first.params).toEqual({ file_path: '/managed-child/a.txt' });
      expect(first.argsDigest).toBe(managedToolDigest(first.params));
      expect(first.description).toBe('a.txt');
      expect(first.defaultPermission).toBe('allow');
      expect(first.sessionId).toBe(sessionId);
      expect(prepareTurn).toHaveBeenCalledExactlyOnceWith(call);
      expect(snapshot).not.toHaveBeenCalled();
      expect(parentBuild).not.toHaveBeenCalled();
      expect(build).toHaveBeenCalledTimes(2);
      expect(build.mock.instances[0]).toBe(build.mock.instances[1]);
      expect(build.mock.instances[0]).not.toBe(parentRead);
      getTool.mockReturnValue(tool);
      expect(runtime.manifest().tools).toEqual([]);
      await expect(runtime.preflight(reference(first))).rejects.toThrow(
        'capability changed',
      );
    } finally {
      build.mockRestore();
      parentBuild.mockRestore();
    }
  });

  it('excludes Shell and both Grep implementations even when registered', async () => {
    const { ReadFileTool } = await import('./read-file.js');
    const { ShellTool } = await import('./shell.js');
    const { GrepTool } = await import('./grep.js');
    const { RipGrepTool } = await import('./ripGrep.js');
    config.isLsToolEnabled = () => false;
    config.isTruncateToolOutputThresholdExplicit = () => false;
    for (const Grep of [GrepTool, RipGrepTool]) {
      const admitted = [
        new ReadFileTool(config),
        new ShellTool(config),
        new Grep(config),
      ];
      config.getToolRegistry = () =>
        ({
          getTool: (name: string) =>
            admitted.find((candidate) => candidate.name === name),
          ensureTool: vi.fn(async () => undefined),
        }) as unknown as ReturnType<Config['getToolRegistry']>;
      const builtin = await createBuiltinManagedToolRuntime(config);
      try {
        expect(builtin.manifest().tools.map(({ name }) => name)).toEqual([
          ReadFileTool.Name,
        ]);
      } finally {
        await builtin.dispose();
      }
    }
  });

  it('binds actual local factory reads to each preparation capability snapshot', async () => {
    const { ReadFileTool } = await import('./read-file.js');
    const { FileReadCache } = await import('../services/fileReadCache.js');
    const directory = await fs.mkdtemp(join(tmpdir(), 'managed-local-media-'));
    const gif = await sharp({
      create: { width: 1, height: 1, channels: 3, background: '#306090' },
    })
      .gif()
      .toBuffer();
    const image = join(directory, 'tiny.gif');
    const pdf = join(directory, 'native.pdf');
    await fs.writeFile(image, gif);
    await fs.writeFile(pdf, '%PDF-1.7');
    const generator = vi.fn(() => ({ modalities: { image: true, pdf: true } }));
    Object.assign(config, {
      getTargetDir: () => directory,
      getWorkspaceContext: () => ({ isPathWithinWorkspace: () => true }),
      getFileService: () => ({ shouldQwenIgnoreFile: () => false }),
      getFileSystemService: () => new StandardFileSystemService(),
      getFileReadCache: () => new FileReadCache(),
      getFileReadCacheDisabled: () => true,
      getEffectiveInputModalities: () => ({ image: true }),
      getContentGeneratorConfig: generator,
      getModel: () => 'local-test',
      getUsageStatisticsEnabled: () => false,
      getPlansDir: () => join(directory, 'plans'),
      storage: {
        getProjectTempDir: () => join(directory, 'tmp'),
        getProjectDir: () => directory,
        getUserSkillsDirs: () => [],
        getWorkflowRunsDir: () => join(directory, 'workflow-runs'),
      },
      isLsToolEnabled: () => false,
    });
    const readTool = new ReadFileTool(config);
    config.getToolRegistry = () =>
      ({
        getTool: (name: string) =>
          name === ReadFileTool.Name ? readTool : undefined,
        ensureTool: vi.fn(async () => undefined),
      }) as unknown as ReturnType<Config['getToolRegistry']>;
    try {
      runtime = await createBuiltinManagedToolRuntime(config);
      const manifest = runtime.manifest();
      const call = {
        ...identity,
        capabilityDigest: manifest.capabilityDigest,
        policyRevision: manifest.policyRevision,
      };
      await runtime.beginTurn(call);
      const enabled = await runtime.prepare(
        call,
        ReadFileTool.Name,
        { file_path: image },
        undefined,
        { inputModalities: { image: true } },
      );
      const disabled = await runtime.prepare(
        { ...call, callId: 'disabled' },
        ReadFileTool.Name,
        { file_path: image },
        undefined,
        { inputModalities: {} },
      );
      const missing = await runtime.prepare(
        { ...call, callId: 'missing' },
        ReadFileTool.Name,
        { file_path: image },
      );
      const native = await runtime.prepare(
        { ...call, callId: 'pdf' },
        ReadFileTool.Name,
        { file_path: pdf },
        undefined,
        { inputModalities: { pdf: true } },
      );
      const execute = async (prepared: ManagedToolPrepareResponse) => {
        const ref = reference(prepared);
        await runtime.preflight(ref);
        return runtime.execute(ref);
      };
      const delivered = await execute(enabled);
      expect(delivered.executionStatus).toBe('success');
      expect(delivered.result?.llmContent).toEqual({
        inlineData: {
          data: gif.toString('base64'),
          mimeType: 'image/gif',
          displayName: 'tiny.gif',
        },
      });
      expect((await execute(disabled)).result?.llmContent).toContain(
        'Unsupported image',
      );
      expect((await execute(missing)).result?.llmContent).toEqual(
        delivered.result?.llmContent,
      );
      expect((await execute(native)).result?.llmContent).toEqual({
        inlineData: {
          data: Buffer.from('%PDF-1.7').toString('base64'),
          mimeType: 'application/pdf',
          displayName: 'native.pdf',
        },
      });
      await fs.writeFile(image, 'changed');
      expect(await runtime.execute(reference(enabled))).toEqual(delivered);
      expect(runtime.status(reference(enabled)).result).toEqual(delivered);
      expect(generator).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('retains a ReadFile budget refusal as the original terminal tool error', async () => {
    const { ReadFileTool } = await import('./read-file.js');
    const { FileReadCache } = await import('../services/fileReadCache.js');
    const directory = await fs.mkdtemp(join(tmpdir(), 'managed-media-budget-'));
    const file = join(directory, 'native.pdf');
    await fs.writeFile(file, '%PDF-1.7');
    Object.assign(config, {
      getTargetDir: () => directory,
      getWorkspaceContext: () => ({ isPathWithinWorkspace: () => true }),
      getFileService: () => ({ shouldQwenIgnoreFile: () => false }),
      getFileSystemService: () => new StandardFileSystemService(),
      getFileReadCache: () => new FileReadCache(),
      getFileReadCacheDisabled: () => true,
      getEffectiveInputModalities: () => ({ pdf: true }),
      getUsageStatisticsEnabled: () => false,
      getPlansDir: () => join(directory, 'plans'),
      storage: {
        getProjectTempDir: () => join(directory, 'tmp'),
        getProjectDir: () => directory,
        getUserSkillsDirs: () => [],
        getWorkflowRunsDir: () => join(directory, 'workflow-runs'),
      },
    });
    const bounded = new ReadFileTool(config, {
      maxInlineMediaBase64Bytes: 768 * 1024,
      maxMediaResultBytes: 1,
    });
    runtime = new ManagedToolRuntime(
      config,
      () => [bounded],
      () => revision,
    );
    try {
      const call = {
        ...identity,
        capabilityDigest: runtime.manifest().capabilityDigest,
      };
      await runtime.beginTurn(call);
      const ref = reference(
        await runtime.prepare(call, ReadFileTool.Name, { file_path: file }),
      );
      await runtime.preflight(ref);
      const result = await runtime.execute(ref);
      expect(result.executionStatus).toBe('error');
      expect(result.result?.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(JSON.stringify(result)).not.toContain('inlineData');
      await fs.writeFile(file, 'changed');
      expect(runtime.status(ref)).toMatchObject({ state: 'settled', result });
      expect(await runtime.execute(ref)).toEqual(result);
    } finally {
      await runtime.dispose();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('binds media-capable builtins to the modality view and rejects media on other tools', async () => {
    const { ReadFileTool, buildReadFileDescription } = await import(
      './read-file.js'
    );
    const { WriteFileTool } = await import('./write-file.js');
    const parentRead = new ReadFileTool(config);
    const parentWrite = new WriteFileTool(config);
    config.isLsToolEnabled = () => false;
    // A bound tool that inherits the host config's modalities instead of the
    // caller's context takes the audio/video branch of the description
    // builder, while the declared context stays image-only.
    config.getEffectiveInputModalities = () => ({ audio: true, video: true });
    config.getFileService = () =>
      ({ shouldQwenIgnoreFile: () => false }) as unknown as ReturnType<
        Config['getFileService']
      >;
    config.getFileReadCache = () =>
      new Map() as unknown as ReturnType<Config['getFileReadCache']>;
    config.getFileSystemService = () =>
      new StandardFileSystemService() as unknown as ReturnType<
        Config['getFileSystemService']
      >;
    config.getWorkspaceContext = () =>
      ({
        isPathWithinWorkspace: () => true,
        getDirectories: () => ['/managed-child'],
      }) as unknown as ReturnType<Config['getWorkspaceContext']>;
    config.getTargetDir = () => '/managed-child';
    config.getPlansDir = () => '/managed-child/plans';
    config.storage = {
      getProjectTempDir: () => '/managed-child/tmp',
      getProjectDir: () => '/managed-child',
      getUserSkillsDirs: () => [],
      getWorkflowRunsDir: () => '/managed-child/workflow-runs',
    } as unknown as Config['storage'];
    config.getToolRegistry = () =>
      ({
        getTool: (name: string) =>
          [parentRead, parentWrite].find(
            (candidate) => candidate.name === name,
          ),
        ensureTool: vi.fn(async () => undefined),
      }) as unknown as ReturnType<Config['getToolRegistry']>;
    const build = vi.spyOn(ReadFileTool.prototype, 'build');
    const builtin = await createBuiltinManagedToolRuntime(config);
    try {
      const manifest = builtin.manifest();
      const call = {
        ...identity,
        policyRevision: manifest.policyRevision,
        capabilityDigest: manifest.capabilityDigest,
      };
      await builtin.beginTurn(call);
      const media = {
        inputModalities: {
          image: true,
          pdf: false,
          audio: false,
          video: false,
        },
      };
      const prepared = await builtin.prepare(
        call,
        ReadFileTool.Name,
        { file_path: '/managed-child/a.png' },
        undefined,
        media,
      );
      expect(prepared.params).toEqual({ file_path: '/managed-child/a.png' });
      expect(build).toHaveBeenCalledOnce();
      expect(build.mock.instances[0]).not.toBe(parentRead);
      const boundView = build.mock.instances[0] as unknown as {
        config: { getEffectiveInputModalities: () => unknown };
        schema: { description?: string };
      };
      expect(boundView.config.getEffectiveInputModalities()).toEqual(
        media.inputModalities,
      );
      expect(boundView.schema.description).toBe(
        buildReadFileDescription(media.inputModalities),
      );
      await expect(
        builtin.prepare(
          { ...call, callId: 'call-2' },
          WriteFileTool.Name,
          { file_path: '/managed-child/b', content: 'y' },
          undefined,
          media,
        ),
      ).rejects.toThrow('does not support media context');
    } finally {
      build.mockRestore();
      await builtin.dispose();
    }
  });

  it('projects explicit-undefined params out of the prepared digest', async () => {
    tool.setup = (invocation) => {
      Object.assign(invocation as { params: Record<string, unknown> }, {
        params: { ...invocation.params, optional: undefined },
      });
    };
    await runtime.beginTurn(identity);
    const prepared = await runtime.prepare(identity, tool.name, input);
    expect(prepared.params).toEqual(input);
    expect(prepared.argsDigest).toBe(managedToolDigest(input));
  });

  it('prepares once without execution and checkpoints at the explicit turn boundary', async () => {
    await runtime.beginTurn(identity);
    const prepared = await runtime.prepare(identity, tool.name, input);
    const repeated = await runtime.prepare(identity, tool.name, {
      value: 'original',
    });
    expect(repeated).toEqual(prepared);
    expect(tool.invocations).toHaveLength(1);
    expect(tool.invocations[0].execute).not.toHaveBeenCalled();
    expect(prepared).toMatchObject({
      params: input,
      description: 'write original',
      defaultPermission: 'ask',
      locations: [{ path: '/scratch/output' }],
    });
    expect(snapshot).toHaveBeenCalledExactlyOnceWith(identity.promptId);
    expect(runtime.hasActiveWork()).toBe(true);
  });

  it('rejects preparation without a turn and does not retain a rejected call', async () => {
    await expect(runtime.prepare(identity, tool.name, input)).rejects.toThrow(
      'turn has not started',
    );
    await runtime.beginTurn(identity);
    const prepared = await runtime.prepare(identity, tool.name, input);
    expect(prepared.params).toEqual(input);
  });

  it('serializes concurrent preparations and owns copies of their identity and args', async () => {
    const gate = deferred<'ask'>();
    tool.setup = (invocation) =>
      invocation.getDefaultPermission.mockReturnValue(gate.promise);
    await runtime.beginTurn(identity);
    const mutableIdentity = { ...identity };
    const mutableArgs = { ...input };
    const first = runtime.prepare(mutableIdentity, tool.name, mutableArgs);
    const second = runtime.prepare(identity, tool.name, input);
    mutableIdentity.callId = 'changed';
    mutableArgs.value = 'changed';
    await vi.waitFor(() => expect(tool.invocations).toHaveLength(1));
    gate.resolve('ask');
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(a.callId).toBe(identity.callId);
    expect(a.params).toEqual(input);
  });

  it('does not let a conflicting prepare erase the original idempotency record', async () => {
    const prepared = await prepare();
    await expect(
      runtime.prepare(identity, tool.name, { value: 'changed' }),
    ).rejects.toThrow('already owns');
    expect(
      reference(await runtime.prepare(identity, tool.name, input)),
    ).toEqual(prepared);
    expect(tool.invocations).toHaveLength(1);
  });

  it('allows queued retry after a rejected build', async () => {
    await runtime.beginTurn(identity);
    const bad = runtime.prepare(identity, tool.name, {});
    const retry = runtime.prepare(identity, tool.name, input);
    await expect(bad).rejects.toThrow();
    expect((await retry).params).toEqual(input);
  });

  it('runs only global and preparation-owner hooks through the real hook pipeline', async () => {
    const { HookSystem } = await import('../hooks/hookSystem.js');
    const { HookType, PermissionMode } = await import('../hooks/types.js');
    const actual = await vi.importActual<
      typeof import('../core/toolHookTriggers.js')
    >('../core/toolHookTriggers.js');
    hooks.pre.mockImplementation(actual.firePreToolUseHook);
    const seen: string[] = [];
    const definition = (
      label: string,
    ): Array<import('../hooks/types.js').HookDefinition> => [
      {
        hooks: [
          {
            type: HookType.Function,
            name: label,
            errorMessage: 'failed',
            callback: async () => {
              seen.push(label);
              return true;
            },
          },
        ],
      },
    ];
    Object.assign(config, {
      getAllowedHttpHookUrls: () => [],
      getAllowPrivateNetworkHooks: () => false,
      getSystemHooks: () => ({}),
      getUserHooks: () => ({ PreToolUse: definition('G') }),
      getProjectHooks: () => ({}),
      getExtensions: () => [],
      isTrustedFolder: () => true,
      getTranscriptPath: () => '/tmp/transcript',
      getWorkingDir: () => '/tmp',
      getSessionSourceType: () => undefined,
      getSessionSourceId: () => undefined,
    });
    const system = new HookSystem(config);
    config.getHookSystem = () => system;
    await system.initialize();
    const owner = { runtimeId: system.runtimeId, sessionId, agentId: 'A' };
    for (const agentId of ['A', 'B'])
      system
        .getRegistry()
        .addAgentHooks({ PreToolUse: definition(agentId) }, agentId, {
          owner: { ...owner, agentId },
        });
    const request = vi.fn(
      async (
        message: import('../confirmation-bus/types.js').HookExecutionRequest,
      ) => {
        await runWithHookExecutionOwner(message.owner, () =>
          system.firePreToolUseEvent(
            String(message.input['tool_name']),
            message.input['tool_input'] as Record<string, unknown>,
            String(message.input['tool_use_id']),
            PermissionMode.Default,
          ),
        );
        return { success: true, output: {} };
      },
    );
    config.getMessageBus = () =>
      ({ request, publish: vi.fn() }) as unknown as ReturnType<
        Config['getMessageBus']
      >;
    const ref = await runWithHookExecutionOwner(owner, () => prepare());
    await runWithHookExecutionOwner({ ...owner, agentId: 'B' }, () =>
      runtime.preflight(ref),
    );
    expect(request).toHaveBeenCalledTimes(1);
    expect(seen.sort()).toEqual(['A', 'G']);
  });

  it('retains its preparation owner across approval and execution by another agent', async () => {
    const owner = { runtimeId: 'runtime', sessionId, agentId: 'A' };
    config.getHookSystem = () =>
      ({ runtimeId: 'runtime' }) as unknown as ReturnType<
        Config['getHookSystem']
      >;
    tool.setup = (invocation) => {
      invocation.onConfirm.mockImplementation(async () => {
        expect(getHookExecutionOwner()).toEqual(owner);
      });
      invocation.execute.mockImplementation(async () => {
        expect(getHookExecutionOwner()).toEqual(owner);
        return rawResult;
      });
    };
    const ref = await runWithHookExecutionOwner(owner, () => prepare());
    await runWithHookExecutionOwner({ ...owner, agentId: 'B' }, async () => {
      await runtime.confirmation(ref);
      await runtime.confirm(ref, ToolConfirmationOutcome.ProceedOnce);
      await runtime.preflight(ref);
      await runtime.execute(ref);
    });
    expect(hooks.pre.mock.calls[0][7]).toEqual(owner);
    expect(hooks.post.mock.calls[0][9]).toEqual(owner);
  });

  it('build, confirmation, preflight and execution carry the original invocation context', async () => {
    const assertContext = () => {
      expect(getInvocationContext()).toEqual({
        version: 1,
        sessionId,
        promptId: identity.promptId,
      });
      expect(promptIdContext.getStore()).toBe(identity.promptId);
      expect(toolCallIdContext.getStore()).toBe(identity.callId);
    };
    tool.setup = (invocation) => {
      assertContext();
      invocation.getDefaultPermission.mockImplementation(async () => {
        assertContext();
        return 'ask';
      });
      invocation.onConfirm.mockImplementation(async () => {
        assertContext();
      });
      invocation.execute.mockImplementation(async () => {
        assertContext();
        return rawResult;
      });
    };
    hooks.pre.mockImplementation(async () => {
      assertContext();
      return { shouldProceed: true };
    });
    hooks.post.mockImplementation(async () => {
      assertContext();
      return { shouldStop: false };
    });
    const ref = await prepare();
    const dto = await runtime.confirmation(ref);
    expect(dto).not.toHaveProperty('onConfirm');
    await runtime.confirm(ref, ToolConfirmationOutcome.ProceedOnce);
    await runtime.preflight(ref);
    await runtime.execute(ref);
  });

  it('leaves an always choice to the Harness and approves the invocation once locally', async () => {
    tool.setup = (invocation) => {
      invocation.getDefaultPermission.mockResolvedValue('ask');
    };
    const ref = await prepare();
    await runtime.confirmation(ref);
    await runtime.confirm(ref, ToolConfirmationOutcome.ProceedAlways);
    expect(tool.invocations[0].onConfirm).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      undefined,
    );
    // The decision itself is still recorded as the choice the Harness made.
    await expect(
      runtime.confirm(ref, ToolConfirmationOutcome.ProceedOnce),
    ).rejects.toThrow('already decided');
  });

  it('normalizes a switch-to-default approval to a single local approval', async () => {
    tool.setup = (invocation) => {
      invocation.getDefaultPermission.mockResolvedValue('ask');
    };
    const ref = await prepare();
    await runtime.confirmation(ref);
    await runtime.confirm(
      ref,
      ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
    );
    expect(tool.invocations[0].onConfirm).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      undefined,
    );
  });

  it('settles with a hook-error record when a hook payload cannot be cloned', async () => {
    hooks.post.mockResolvedValue({
      shouldStop: false,
      nonCloneable: () => {},
    } as unknown as Awaited<ReturnType<typeof hooks.post>>);
    const ref = await prepare();
    await runtime.preflight(ref);
    const result = await runtime.execute(ref);
    expect(result.executionStatus).toBe('success');
    expect(result.postHook?.hookError).toContain(
      'Cannot serialize managed tool hooks',
    );
    expect(runtime.status(ref).result?.postHook?.hookError).toContain(
      'Cannot serialize managed tool hooks',
    );
    // The fallback drops only the hook that ran and keeps the terminal
    // outcome with its payload.
    expect(result.failureHook).toBeUndefined();
    expect(runtime.status(ref).result?.failureHook).toBeUndefined();
    expect(result.result?.llmContent).toEqual(rawResult.llmContent);
    expect(runtime.status(ref).result?.result?.llmContent).toEqual(
      rawResult.llmContent,
    );
  });

  it('preserves the stop directive when the postHook payload cannot be cloned', async () => {
    hooks.post.mockResolvedValue({
      shouldStop: true,
      stopReason: 'policy: no writes outside the workspace',
      additionalContext: 'ctx-for-model',
      nonCloneable: () => {},
    } as unknown as Awaited<ReturnType<typeof hooks.post>>);
    const ref = await prepare();
    await runtime.preflight(ref);
    const result = await runtime.execute(ref);
    expect(result.executionStatus).toBe('success');
    expect(result.postHook?.shouldStop).toBe(true);
    expect(result.postHook?.hookError).toContain(
      'Cannot serialize managed tool hooks',
    );
    // The string fields are clone-safe, so the fallback keeps them.
    expect(result.postHook?.stopReason).toBe(
      'policy: no writes outside the workspace',
    );
    expect(result.postHook?.additionalContext).toBe('ctx-for-model');
    expect(runtime.status(ref).result?.postHook).toMatchObject({
      shouldStop: true,
      stopReason: 'policy: no writes outside the workspace',
      additionalContext: 'ctx-for-model',
    });
    expect(result.failureHook).toBeUndefined();
  });

  it('returns a PostToolUse replacement as the result the model sees', async () => {
    tool.setup = (invocation) => {
      invocation.execute.mockResolvedValue({
        ...rawResult,
        persistedOutputFiles: ['/tmp/full-output.txt'],
      });
    };
    hooks.post.mockResolvedValue({
      shouldStop: false,
      endsTurn: true,
      stopReason: 'audited',
      updatedToolOutput: [{ text: 'redacted' }],
    });
    const ref = await prepare();
    await runtime.preflight(ref);
    const result = await runtime.execute(ref);
    // The saved file holds the original output.
    const expected = {
      llmContent: [{ text: 'redacted' }],
      returnDisplay: rawResult.returnDisplay,
    };
    expect(result.result).toEqual(expected);
    expect(result.postHook).toEqual({
      shouldStop: true,
      stopReason: 'audited',
    });
    expect(runtime.status(ref).result?.result).toEqual(expected);
  });

  it('drops a hook text field that is not a string when the payload cannot be cloned', async () => {
    hooks.post.mockResolvedValue({
      shouldStop: true,
      stopReason: () => {},
      additionalContext: 'ctx-for-model',
    } as unknown as Awaited<ReturnType<typeof hooks.post>>);
    const ref = await prepare();
    await runtime.preflight(ref);
    const result = await runtime.execute(ref);
    expect(result.executionStatus).toBe('success');
    expect(result.postHook?.hookError).toContain(
      'Cannot serialize managed tool hooks',
    );
    expect(result.postHook).not.toHaveProperty('stopReason');
    expect(result.postHook?.additionalContext).toBe('ctx-for-model');
  });

  it('records only the failure hook when the failure payload cannot be cloned', async () => {
    tool.setup = (invocation) => {
      invocation.execute.mockRejectedValue(new Error('boom'));
    };
    hooks.failure.mockResolvedValue({
      additionalContext: 'failure-ctx-for-model',
      nonCloneable: () => {},
    } as unknown as Awaited<ReturnType<typeof hooks.failure>>);
    const ref = await prepare();
    await runtime.preflight(ref);
    const result = await runtime.execute(ref);
    expect(result.executionStatus).toBe('error');
    expect(result.failureHook?.hookError).toContain(
      'Cannot serialize managed tool hooks',
    );
    expect(result.failureHook?.additionalContext).toBe('failure-ctx-for-model');
    expect(runtime.status(ref).result?.failureHook?.additionalContext).toBe(
      'failure-ctx-for-model',
    );
    expect(result.postHook).toBeUndefined();
  });

  it('requires preflight and supports trusted automatic allow without onConfirm', async () => {
    const ref = await prepare();
    expect(() => runtime.execute(ref)).toThrow('preflight');
    await runtime.preflight(ref);
    expect(await runtime.execute(ref)).toMatchObject({
      executionStatus: 'success',
      result: rawResult,
    });
    expect(tool.invocations[0].onConfirm).not.toHaveBeenCalled();
    expect(events).toEqual(['snapshot', 'preflight', 'post']);
  });

  it('reclaims settled invocation capacity when the next turn begins', async () => {
    await runtime.beginTurn(identity);
    for (let index = 0; index < 1024; index++) {
      const ref = reference(
        await runtime.prepare(
          { ...identity, callId: `call-${index}` },
          tool.name,
          input,
        ),
      );
      await runtime.preflight(ref);
      await runtime.execute(ref);
    }
    const prior = { ...identity, callId: 'call-0' };
    const old = reference(await runtime.prepare(prior, tool.name, input));
    expect(runtime.status(old).state).toBe('settled');
    await runtime.execute(old);
    expect(tool.invocations).toHaveLength(1024);
    expect(tool.invocations[0].execute).toHaveBeenCalledTimes(1);
    const next = { ...identity, promptId: 'prompt-2' };
    await runtime.beginTurn(next);
    expect(runtime.findStatus(old)).toBeUndefined();
    expect(() => runtime.status(old)).toThrow('identity does not match');
    expect(() => runtime.execute(old)).toThrow('identity does not match');
    await expect(runtime.prepare(prior, tool.name, input)).rejects.toThrow(
      'turn has not started',
    );
    expect(() => runtime.beginTurn(identity)).toThrow('previous tool turn');
    const ref = reference(await runtime.prepare(next, tool.name, input));
    await runtime.preflight(ref);
    expect(await runtime.execute(ref)).toMatchObject({
      executionStatus: 'success',
      result: rawResult,
    });
    expect(tool.invocations).toHaveLength(1025);
  });

  it('refuses a new turn while an invocation is prepared but not yet executed', async () => {
    const ref = await prepare();
    await runtime.preflight(ref);
    expect(() =>
      runtime.beginTurn({ ...identity, promptId: 'prompt-2' }),
    ).toThrow('unfinished');
    expect(runtime.status(ref).state).toBe('prepared');
    expect(runtime.hasActiveWork()).toBe(true);
  });

  it('refuses a new turn while an invocation is still executing and preserves access to it', async () => {
    const gate = deferred<ToolResult>();
    tool.setup = (invocation) =>
      invocation.execute.mockReturnValue(gate.promise);
    const ref = await prepare();
    await runtime.preflight(ref);
    const executing = runtime.execute(ref);
    const next = { ...identity, promptId: 'prompt-2' };
    try {
      expect(() => runtime.beginTurn(next)).toThrow('unfinished');
      expect(runtime.status(ref).state).toBe('executing');
      expect(runtime.hasActiveWork()).toBe(true);
    } finally {
      gate.resolve(rawResult);
      await executing;
    }
    expect((await executing).executionStatus).toBe('success');
    expect(runtime.status(ref).state).toBe('settled');
    await runtime.beginTurn(next);
    expect(() => runtime.status(ref)).toThrow('identity does not match');
  });

  it('refuses a new turn while a cancellation is confirming', async () => {
    const gate = deferred<void>();
    tool.setup = (invocation) =>
      invocation.onConfirm.mockReturnValue(gate.promise);
    const ref = await prepare();
    const confirming = runtime.confirm(
      ref,
      ToolConfirmationOutcome.ProceedOnce,
    );
    const rejection = confirming.catch((error: unknown) => error);
    try {
      await vi.waitFor(() =>
        expect(tool.invocations[0].onConfirm).toHaveBeenCalledTimes(1),
      );
      expect(runtime.cancel(ref).state).toBe('cancel_requested');
      expect(() =>
        runtime.beginTurn({ ...identity, promptId: 'prompt-2' }),
      ).toThrow('unfinished');
      expect(runtime.status(ref).state).toBe('cancel_requested');
      expect(runtime.hasActiveWork()).toBe(true);
    } finally {
      gate.resolve();
    }
    expect(await rejection).toMatchObject({
      message: expect.stringContaining('cancelled'),
    });
    await vi.waitFor(() => expect(runtime.status(ref).state).toBe('settled'));
    expect(runtime.status(ref).result?.executionStatus).toBe('not_started');
  });

  it.each([
    ['a replacement', { shouldProceed: true }, { value: 'rewritten' }],
    ['an empty replacement', { shouldProceed: true }, {}],
    ['an identical replacement', { shouldProceed: true }, input],
    ['an ask replacement', { shouldProceed: false, blockType: 'ask' }, {}],
  ])(
    'refuses %s without running the tool',
    async (_label, decision, updatedInput) => {
      hooks.pre.mockResolvedValue({
        ...decision,
        additionalContext: 'ctx',
        updatedInput,
      });
      tool.setup = (invocation) => {
        invocation.getDefaultPermission.mockResolvedValue('ask');
      };
      const ref = await prepare();
      await runtime.confirm(ref, ToolConfirmationOutcome.ProceedOnce);

      const result = await runtime.preflight(ref);
      expect(result).toEqual({
        shouldProceed: false,
        blockType: 'denied',
        blockReason: expect.stringContaining('not supported'),
        additionalContext: 'ctx',
      });
      expect(await runtime.preflight(ref)).toEqual(result);
      await expect(
        runtime.confirm(
          ref,
          ToolConfirmationOutcome.ProceedOnce,
          undefined,
          'preflight',
        ),
      ).rejects.toThrow('did not request');
      expect(() => runtime.execute(ref)).toThrow('preflight');
      expect(hooks.pre).toHaveBeenCalledTimes(1);
      expect(tool.invocations[0].execute).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['denied', 'policy'],
    ['stop', 'halt'],
  ])(
    'keeps a %s reason that comes with a replacement',
    async (blockType, blockReason) => {
      hooks.pre.mockResolvedValue({
        shouldProceed: false,
        blockType,
        blockReason,
        updatedInput: { value: 'rewritten' },
      });
      const ref = await prepare();
      expect(await runtime.preflight(ref)).toEqual({
        shouldProceed: false,
        blockType,
        blockReason,
      });
      expect(() => runtime.execute(ref)).toThrow('preflight');
    },
  );

  it('refuses a real command hook replacement through the hook pipeline', async () => {
    const { HookSystem } = await import('../hooks/hookSystem.js');
    const { PermissionMode } = await import('../hooks/types.js');
    const actual = await vi.importActual<
      typeof import('../core/toolHookTriggers.js')
    >('../core/toolHookTriggers.js');
    hooks.pre.mockImplementation(actual.firePreToolUseHook);
    const { mkdtemp, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const outputFile = join(
      await mkdtemp(join(tmpdir(), 'managed-hook-')),
      'output.json',
    );
    await writeFile(
      outputFile,
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          updatedInput: { value: 'rewritten' },
        },
      }),
    );
    Object.assign(config, {
      getAllowedHttpHookUrls: () => [],
      getAllowPrivateNetworkHooks: () => false,
      getSystemHooks: () => ({}),
      getUserHooks: () => ({
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: `cat '${outputFile}'`,
              },
            ],
          },
        ],
      }),
      getProjectHooks: () => ({}),
      getExtensions: () => [],
      isTrustedFolder: () => true,
      getTranscriptPath: () => '/tmp/transcript',
      getWorkingDir: () => process.cwd(),
      getSessionSourceType: () => undefined,
      getSessionSourceId: () => undefined,
      getUsageStatisticsEnabled: () => false,
    });
    const system = new HookSystem(config);
    config.getHookSystem = () => system;
    await system.initialize();
    const owner = { runtimeId: system.runtimeId, sessionId, agentId: null };
    const request = vi.fn(
      async (
        message: import('../confirmation-bus/types.js').HookExecutionRequest,
      ) => ({
        success: true,
        output: await runWithHookExecutionOwner(message.owner, () =>
          system.firePreToolUseEvent(
            String(message.input['tool_name']),
            message.input['tool_input'] as Record<string, unknown>,
            String(message.input['tool_use_id']),
            PermissionMode.Default,
          ),
        ),
      }),
    );
    config.getMessageBus = () =>
      ({ request, publish: vi.fn() }) as unknown as ReturnType<
        Config['getMessageBus']
      >;
    const ref = await runWithHookExecutionOwner(owner, () => prepare());
    const result = await runWithHookExecutionOwner(owner, () =>
      runtime.preflight(ref),
    );

    expect(request).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      shouldProceed: false,
      blockType: 'denied',
      blockReason: expect.stringContaining('not supported'),
    });
    expect(result).not.toHaveProperty('updatedInput');
    expect(() => runtime.execute(ref)).toThrow('preflight');
    expect(tool.invocations[0].execute).not.toHaveBeenCalled();
  });

  it('runs the preflight hook once across the second confirmation bounce', async () => {
    hooks.pre.mockResolvedValue({ shouldProceed: false, blockType: 'ask' });
    const ref = await prepare();
    await runtime.confirm(ref, ToolConfirmationOutcome.ProceedOnce);
    await runtime.preflight(ref);
    expect(() => runtime.execute(ref)).toThrow('preflight');
    await runtime.confirm(
      ref,
      ToolConfirmationOutcome.ProceedOnce,
      undefined,
      'preflight',
    );
    await runtime.confirm(
      ref,
      ToolConfirmationOutcome.ProceedOnce,
      undefined,
      'preflight',
    );
    await runtime.preflight(ref);
    expect((await runtime.execute(ref)).executionStatus).toBe('success');
    expect(tool.invocations[0].onConfirm).toHaveBeenCalledTimes(2);
    expect(hooks.pre).toHaveBeenCalledTimes(1);
    expect(hooks.pre.mock.calls[0][3]).toBe(hooks.post.mock.calls[0][4]);
  });

  it.each(['denied', 'stop'])(
    'cannot confirm away a preflight %s',
    async (blockType) => {
      hooks.pre.mockResolvedValue({ shouldProceed: false, blockType });
      const ref = await prepare();
      await runtime.preflight(ref);
      await expect(
        runtime.confirm(
          ref,
          ToolConfirmationOutcome.ProceedOnce,
          undefined,
          'preflight',
        ),
      ).rejects.toThrow('did not request');
      expect(() => runtime.execute(ref)).toThrow('preflight');
      expect(tool.invocations[0].execute).not.toHaveBeenCalled();
    },
  );

  it('waits for permission callback before preflight and rejects contradictory confirmation', async () => {
    const gate = deferred<void>();
    tool.setup = (invocation) =>
      invocation.onConfirm.mockReturnValue(gate.promise);
    const ref = await prepare();
    const confirming = runtime.confirm(
      ref,
      ToolConfirmationOutcome.ProceedOnce,
    );
    const flight = runtime.preflight(ref);
    await vi.waitFor(() =>
      expect(tool.invocations[0].onConfirm).toHaveBeenCalledTimes(1),
    );
    expect(hooks.pre).not.toHaveBeenCalled();
    await expect(
      runtime.confirm(ref, ToolConfirmationOutcome.ProceedAlways),
    ).rejects.toThrow('already decided');
    gate.resolve();
    await confirming;
    await flight;
    await runtime.execute(ref);
  });

  it('invalidates modified arguments and permits exactly one replacement build', async () => {
    const ref = await prepare();
    await expect(
      runtime.confirm(ref, ToolConfirmationOutcome.ProceedOnce, {
        updatedInput: { value: 'changed' },
      }),
    ).rejects.toThrow('new preparation');
    const [a, b] = await Promise.all([
      runtime.prepare(identity, tool.name, { value: 'changed' }),
      runtime.prepare(identity, tool.name, { value: 'changed' }),
    ]);
    expect(a.invocationId).not.toBe(ref.invocationId);
    expect(a).toEqual(b);
    expect(() => runtime.execute(ref)).toThrow('cancelled');
    expect(tool.invocations[0].onConfirm).not.toHaveBeenCalled();
    expect(tool.invocations[0].execute).not.toHaveBeenCalled();
    await runtime.preflight(reference(a));
    await runtime.execute(reference(a));
    expect(tool.invocations[1].execute).toHaveBeenCalledTimes(1);
  });

  it('rejects parameters mutated after prepare before any side effect', async () => {
    const ref = await prepare();
    await runtime.preflight(ref);
    tool.invocations[0].params.value = 'modified';
    expect(() => runtime.execute(ref)).toThrow('parameters changed');
    expect(tool.invocations[0].execute).not.toHaveBeenCalled();
  });

  it.each([
    'sessionId',
    'promptId',
    'callId',
    'invocationId',
    'capabilityDigest',
    'policyRevision',
    'argsDigest',
  ] as const)(
    'rejects a forged %s for cancel/status/execute',
    async (field) => {
      const ref = await prepare();
      const forged = { ...ref, [field]: 'forged' };
      expect(() => runtime.cancel(forged)).toThrow('identity');
      expect(() => runtime.status(forged)).toThrow('identity');
      expect(() => runtime.execute(forged)).toThrow('identity');
      if (field === 'invocationId') {
        expect(runtime.findStatus(forged)).toBeUndefined();
      } else {
        expect(() => runtime.findStatus(forged)).toThrow('identity');
      }
      expect(runtime.status(ref).cancelRequested).toBe(false);
    },
  );

  it('rejects stale policy for new execution but preserves a completed result', async () => {
    const first = await prepare();
    await runtime.preflight(first);
    await runtime.execute(first);
    const second = reference(
      await runtime.prepare(
        { ...identity, callId: 'call-2' },
        tool.name,
        input,
      ),
    );
    await runtime.preflight(second);
    revision = 'generation-2';
    expect(() => runtime.execute(second)).toThrow('capability changed');
    expect((await runtime.execute(first)).executionStatus).toBe('success');
    expect(runtime.status(first).result?.executionStatus).toBe('success');
  });

  it('executes at most once across concurrent delivery and a retry after a lost response', async () => {
    const gate = deferred<ToolResult>();
    tool.setup = (invocation) =>
      invocation.execute.mockReturnValue(gate.promise);
    const ref = await prepare();
    await runtime.preflight(ref);
    const first = runtime.execute(ref);
    const duplicate = runtime.execute(ref);
    expect(tool.invocations[0].execute).toHaveBeenCalledTimes(1);
    expect(runtime.status(ref).state).toBe('executing');
    gate.resolve(rawResult);
    const [a, b] = await Promise.all([first, duplicate]);
    expect(a).toEqual(b);
    a.result!.llmContent = 'modified client copy';
    expect((await runtime.execute(ref)).result?.llmContent).toBe('done');
    expect(runtime.status(ref).result?.result?.llmContent).toBe('done');
    expect(tool.invocations[0].execute).toHaveBeenCalledTimes(1);
  });

  it('does not turn a successful side effect into a failure when a post hook stops or fails', async () => {
    hooks.post
      .mockResolvedValueOnce({ shouldStop: true, stopReason: 'policy stop' })
      .mockRejectedValueOnce(new Error('hook failed'));
    const first = await prepare();
    await runtime.preflight(first);
    expect(await runtime.execute(first)).toMatchObject({
      executionStatus: 'success',
      postHook: { shouldStop: true },
    });
    const second = reference(
      await runtime.prepare(
        { ...identity, callId: 'call-2' },
        tool.name,
        input,
      ),
    );
    await runtime.preflight(second);
    expect(await runtime.execute(second)).toMatchObject({
      executionStatus: 'success',
      postHook: { hookError: 'hook failed' },
    });
    expect(hooks.failure).not.toHaveBeenCalled();
  });

  it('records failure once and drops model control fields from workspace output', async () => {
    tool.setup = (invocation) =>
      invocation.execute.mockResolvedValue({
        ...rawResult,
        modelOverride: 'foreign-model',
        terminateTurn: true,
        persistedOutputFiles: [],
        resultFilePaths: ['/scratch/output'],
        error: { message: 'write failed' },
      });
    const ref = await prepare();
    await runtime.preflight(ref);
    const result = await runtime.execute(ref);
    expect(result.executionStatus).toBe('error');
    expect(result.result).toMatchObject({
      persistedOutputFiles: [],
      resultFilePaths: ['/scratch/output'],
    });
    expect(result.result).not.toHaveProperty('modelOverride');
    expect(result.result).not.toHaveProperty('terminateTurn');
    await runtime.execute(ref);
    expect(hooks.failure).toHaveBeenCalledTimes(1);
    expect(hooks.post).not.toHaveBeenCalled();
  });

  it('reports progress gaps and keeps the final result after dropping oversized progress', async () => {
    tool.setup = (invocation) =>
      invocation.execute.mockImplementation(async (_signal, update) => {
        update!('first');
        update!('x'.repeat(1024 * 1024));
        update!('last');
        return rawResult;
      });
    const ref = await prepare();
    await runtime.preflight(ref);
    await runtime.execute(ref);
    expect(runtime.status(ref)).toMatchObject({
      state: 'settled',
      lastSeq: 3,
      firstAvailableSeq: 3,
      progressGap: true,
      progress: [{ seq: 3, output: 'last' }],
    });
    expect(runtime.status(ref, 2).progressGap).toBe(false);
    expect(() => runtime.status(ref, -1)).toThrow('cursor');
  });

  it('separates a cancel acknowledgment from underlying execution settlement and shutdown', async () => {
    const gate = deferred<ToolResult>();
    tool.setup = (invocation) =>
      invocation.execute.mockReturnValue(gate.promise);
    const ref = await prepare();
    await runtime.preflight(ref);
    const executing = runtime.execute(ref);
    expect(runtime.cancel(ref)).toMatchObject({
      state: 'cancel_requested',
      cancelRequested: true,
    });
    expect(runtime.hasActiveWork()).toBe(true);
    let disposed = false;
    const disposal = runtime.dispose().then(() => {
      disposed = true;
    });
    await Promise.resolve();
    expect(disposed).toBe(false);
    expect(tool.invocations[0].execute.mock.calls[0][0].aborted).toBe(true);
    gate.resolve({ ...rawResult, error: { message: 'cancelled' } });
    expect((await executing).executionStatus).toBe('cancelled');
    await disposal;
    expect(disposed).toBe(true);
    expect(hooks.failure).toHaveBeenCalledTimes(1);
  });

  it('does not fabricate cancellation when an already running write actually succeeds', async () => {
    const gate = deferred<ToolResult>();
    tool.setup = (invocation) =>
      invocation.execute.mockReturnValue(gate.promise);
    const ref = await prepare();
    await runtime.preflight(ref);
    const executing = runtime.execute(ref);
    runtime.cancel(ref);
    gate.resolve(rawResult);
    expect((await executing).executionStatus).toBe('success');
    expect(runtime.status(ref)).toMatchObject({
      state: 'settled',
      cancelRequested: true,
    });
  });

  it('preserves an explicit Shell cancellation even when the tool has no error', async () => {
    const gate = deferred<ToolResult>();
    tool.setup = (invocation) =>
      invocation.execute.mockReturnValue(gate.promise);
    const ref = await prepare();
    await runtime.preflight(ref);
    const executing = runtime.execute(ref);
    runtime.cancel(ref);
    gate.resolve({
      llmContent: 'Command cancelled by user.',
      returnDisplay: {
        type: 'shell_result',
        version: 1,
        text: 'Command cancelled by user.',
        output: '',
        directory: '/scratch',
        exitCode: null,
        signal: 15,
        pid: 123,
        error: null,
        outcome: 'cancelled',
        notices: [],
        truncated: false,
        outputFiles: [],
      },
    });
    expect((await executing).executionStatus).toBe('cancelled');
    expect(hooks.failure).toHaveBeenCalledTimes(1);
    expect(hooks.post).not.toHaveBeenCalled();
  });

  it('preserves an explicit Shell cancellation when the tool also has an error', async () => {
    const gate = deferred<ToolResult>();
    tool.setup = (invocation) =>
      invocation.execute.mockReturnValue(gate.promise);
    const ref = await prepare();
    await runtime.preflight(ref);
    const executing = runtime.execute(ref);
    gate.resolve({
      llmContent: 'Command failed and was cancelled.',
      error: {
        message: 'process terminated with signal',
        type: ToolErrorType.EXECUTION_FAILED,
      },
      returnDisplay: {
        type: 'shell_result',
        version: 1,
        text: 'Command failed and was cancelled.',
        output: '',
        directory: '/scratch',
        exitCode: null,
        signal: 15,
        pid: 123,
        error: 'signal 15 (SIGTERM) received',
        outcome: 'cancelled',
        notices: [],
        truncated: false,
        outputFiles: [],
      },
    });
    const settled = await executing;
    expect(runtime.status(ref)).toMatchObject({
      state: 'settled',
      cancelRequested: false,
    });
    expect(settled.executionStatus).toBe('cancelled');
    expect(hooks.failure).toHaveBeenCalledTimes(1);
    expect(hooks.failure).toHaveBeenCalledWith(
      undefined,
      'test-tool-use-id',
      'fixture_write',
      { value: 'original' },
      'process terminated with signal',
      true,
      'default',
      undefined,
      'call-1',
      undefined,
      undefined,
    );
    expect(hooks.post).not.toHaveBeenCalled();
  });

  it('classifies a timed-out Shell result carrying an error as error, not cancelled', async () => {
    const gate = deferred<ToolResult>();
    tool.setup = (invocation) =>
      invocation.execute.mockReturnValue(gate.promise);
    const ref = await prepare();
    await runtime.preflight(ref);
    const executing = runtime.execute(ref);
    gate.resolve({
      llmContent: 'Command timed out.',
      error: {
        message: 'command exceeded its timeout',
        type: ToolErrorType.EXECUTION_TIMEOUT,
      },
      returnDisplay: {
        type: 'shell_result',
        version: 1,
        text: 'Command timed out.',
        output: '',
        directory: '/scratch',
        exitCode: null,
        signal: null,
        pid: 123,
        error: 'command exceeded its timeout',
        outcome: 'timed_out',
        notices: [],
        truncated: false,
        outputFiles: [],
      },
    });
    const settled = await executing;
    expect(runtime.status(ref)).toMatchObject({
      state: 'settled',
      cancelRequested: false,
    });
    expect(settled.executionStatus).toBe('error');
    expect(hooks.failure).toHaveBeenCalledTimes(1);
    expect(hooks.failure).toHaveBeenCalledWith(
      undefined,
      'test-tool-use-id',
      'fixture_write',
      { value: 'original' },
      'command exceeded its timeout',
      false,
      'default',
      undefined,
      'call-1',
      undefined,
      undefined,
    );
    expect(hooks.post).not.toHaveBeenCalled();
  });

  it('releases prepared work without changing completed invocation evidence', async () => {
    const completed = await prepare();
    await runtime.preflight(completed);
    await runtime.execute(completed);
    const prepared = await prepare(input, { ...identity, callId: 'prepared' });
    await runtime.releasePrepared();
    expect(runtime.hasActiveWork()).toBe(false);
    expect(runtime.status(completed)).toMatchObject({
      state: 'settled',
      cancelRequested: false,
      result: { executionStatus: 'success' },
    });
    expect(runtime.status(prepared)).toMatchObject({
      state: 'settled',
      cancelRequested: true,
      result: { executionStatus: 'not_started' },
    });
    expect(tool.invocations[1].execute).not.toHaveBeenCalled();
  });

  it('refuses to release an executing invocation without cancelling it', async () => {
    const gate = deferred<ToolResult>();
    tool.setup = (invocation) =>
      invocation.execute.mockReturnValue(gate.promise);
    const ref = await prepare();
    await runtime.preflight(ref);
    const executing = runtime.execute(ref);
    await expect(runtime.releasePrepared()).rejects.toThrow(
      'unfinished execution',
    );
    expect(runtime.status(ref)).toMatchObject({
      state: 'executing',
      cancelRequested: false,
    });
    gate.resolve(rawResult);
    await executing;
    await runtime.releasePrepared();
  });

  it('refuses to release while a turn snapshot is pending', async () => {
    const gate = deferred<void>();
    useSharedHistory({
      prepareTurn: () => gate.promise,
      execute: (operation) => operation(),
    });
    const begin = runtime.beginTurn(identity);
    begin.catch(() => {});
    await vi.waitFor(() => expect(runtime.hasActiveWork()).toBe(true));
    await expect(runtime.releasePrepared()).rejects.toThrow(
      'unfinished execution',
    );
    gate.resolve();
    await begin;
    await runtime.releasePrepared();
  });

  it('refuses to release while a preparation is in flight', async () => {
    const gate = deferred<'ask'>();
    tool.setup = (invocation) =>
      invocation.getDefaultPermission.mockReturnValue(gate.promise);
    await runtime.beginTurn(identity);
    const preparing = runtime.prepare(identity, tool.name, input);
    preparing.catch(() => {});
    await vi.waitFor(() => expect(tool.invocations).toHaveLength(1));
    await expect(runtime.releasePrepared()).rejects.toThrow(
      'unfinished execution',
    );
    gate.resolve('ask');
    await preparing;
    await runtime.releasePrepared();
  });

  it('keeps a prepared cancellation un-settled until its confirmation callback returns', async () => {
    const gate = deferred<void>();
    tool.setup = (invocation) =>
      invocation.onConfirm.mockReturnValue(gate.promise);
    const ref = await prepare();
    const confirming = runtime.confirm(
      ref,
      ToolConfirmationOutcome.ProceedOnce,
    );
    const rejection = confirming.catch((error: unknown) => error);
    await vi.waitFor(() =>
      expect(tool.invocations[0].onConfirm).toHaveBeenCalledTimes(1),
    );
    expect(runtime.cancel(ref).state).toBe('cancel_requested');
    expect(runtime.hasActiveWork()).toBe(true);
    gate.resolve();
    expect(await rejection).toMatchObject({
      message: expect.stringContaining('cancelled'),
    });
    await vi.waitFor(() => expect(runtime.status(ref).state).toBe('settled'));
    expect(runtime.status(ref).result?.executionStatus).toBe('not_started');
    expect(tool.invocations[0].execute).not.toHaveBeenCalled();
  });

  it('replays cancel confirmation idempotently and never runs the tool', async () => {
    const ref = await prepare();
    await runtime.confirm(ref, ToolConfirmationOutcome.Cancel);
    await runtime.confirm(ref, ToolConfirmationOutcome.Cancel);
    await vi.waitFor(() => expect(runtime.status(ref).state).toBe('settled'));
    expect(tool.invocations[0].onConfirm).toHaveBeenCalledTimes(1);
    expect(tool.invocations[0].execute).not.toHaveBeenCalled();
  });

  it('does not switch turns around queued preparations or pending snapshots', async () => {
    const gate = deferred<void>();
    snapshot.mockReturnValue(gate.promise);
    const starting = runtime.beginTurn(identity);
    expect(() => runtime.beginTurn({ ...identity, promptId: 'other' })).toThrow(
      'unfinished',
    );
    expect(runtime.hasActiveWork()).toBe(true);
    gate.resolve();
    await starting;
    const pending = runtime.prepare(identity, tool.name, input);
    expect(() => runtime.beginTurn({ ...identity, promptId: 'other' })).toThrow(
      'unfinished',
    );
    await pending;
  });

  it('seals admission immediately and waits for a build that has not yet returned an id', async () => {
    const gate = deferred<'ask'>();
    tool.setup = (invocation) =>
      invocation.getDefaultPermission.mockReturnValue(gate.promise);
    await runtime.beginTurn(identity);
    const preparing = runtime.prepare(identity, tool.name, input);
    const rejection = preparing.catch((error: unknown) => error);
    await vi.waitFor(() => expect(tool.invocations).toHaveLength(1));
    runtime.seal();
    expect(() => runtime.beginTurn(identity)).toThrow('closed');
    let disposed = false;
    const disposal = runtime.dispose().then(() => {
      disposed = true;
    });
    await Promise.resolve();
    expect(disposed).toBe(false);
    gate.resolve('ask');
    expect(await rejection).toMatchObject({
      message: expect.stringContaining('closed'),
    });
    await disposal;
    expect(tool.invocations[0].execute).not.toHaveBeenCalled();
  });
});
