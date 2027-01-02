/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import {
  assertValidWindow,
  batchRequest,
  downloadRemoteFile,
  getBatchJob,
  listBatchJobs,
} from './batch-client.js';
import {
  cancelWorkflowCommand,
  collectWorkflowCommand,
  listWorkflowCommand,
  prepareEndpoint,
  resolveEndpoint,
  runWorkflowCommand,
} from './batch.js';

const mockLoadSettings = vi.hoisted(() => vi.fn());
const mockGetAuthTypeFromEnv = vi.hoisted(() =>
  vi.fn((): AuthType | undefined => undefined),
);
const mockResolve = vi.hoisted(() => vi.fn());
const mockResolveProxy = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
const mockIgnoreBrokenPipe = vi.hoisted(() => vi.fn());
const mockCollectProviderModels = vi.hoisted(() => vi.fn());
const mockRunPlan = vi.hoisted(() => vi.fn());
const mockCollectTask = vi.hoisted(() => vi.fn());
const mockCancelTask = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: mockLoadSettings,
}));
vi.mock('@qwen-code/serve/support/utils/modelConfigUtils.js', () => ({
  getAuthTypeFromEnv: mockGetAuthTypeFromEnv,
  resolveCliGenerationConfig: mockResolve,
  collectProviderModelsForProtocol: mockCollectProviderModels,
}));
vi.mock('./batch-workflow.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./batch-workflow.js')>();
  return {
    ...actual,
    runPlan: mockRunPlan,
    collectTask: mockCollectTask,
    cancelTask: mockCancelTask,
  };
});
vi.mock('@qwen-code/serve/support/commands/channel/proxy.js', () => ({
  resolveProxy: mockResolveProxy,
}));
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  ignoreBrokenPipe: mockIgnoreBrokenPipe,
  writeStderrLine: mockWriteStderrLine,
  writeStdoutLine: vi.fn(),
}));

const ep = { apiKey: 'k', baseUrl: 'https://x/v1', model: 'qwen-plus' };

describe('resolveEndpoint', () => {
  it('rejects non-openai auth types', () => {
    mockLoadSettings.mockReturnValue({
      merged: { security: { auth: { selectedType: AuthType.QWEN_OAUTH } } },
    });
    expect(() => resolveEndpoint({})).toThrow(/auth type "openai"/);
  });

  it('falls back to the DashScope base URL and strips trailing slashes', () => {
    mockLoadSettings.mockReturnValue({
      merged: { security: { auth: { selectedType: AuthType.USE_OPENAI } } },
    });
    mockResolve.mockReturnValue({
      apiKey: 'k',
      baseUrl: '',
      model: 'm',
      authType: AuthType.USE_OPENAI,
    });
    expect(resolveEndpoint({}).baseUrl).toBe(
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
    );
    mockResolve.mockReturnValue({
      apiKey: 'k',
      baseUrl: 'https://h/v1/',
      model: 'm',
      authType: AuthType.USE_OPENAI,
    });
    expect(resolveEndpoint({}).baseUrl).toBe('https://h/v1');
  });

  it('rejects a model that resolves onto the Responses wire', () => {
    // The resolver can flip the protocol: a model pinned to
    // `wireApi: "responses"` turns an `openai` startup into
    // `openai-responses`, which has no Batch API. Refusing the selected type
    // alone would upload a body the provider rejects per line, hours later.
    mockLoadSettings.mockReturnValue({
      merged: { security: { auth: { selectedType: AuthType.USE_OPENAI } } },
    });
    mockResolve.mockReturnValue({
      apiKey: 'k',
      baseUrl: '',
      model: 'qwen-plus',
      authType: AuthType.USE_OPENAI_RESPONSES,
    });
    expect(() => resolveEndpoint({})).toThrow(
      /"qwen-plus" resolves to auth type "openai-responses"/,
    );
  });

  it('reports the wire-protocol refusal when env infers USE_OPENAI_RESPONSES', () => {
    mockLoadSettings.mockReturnValue({ merged: {} });
    mockGetAuthTypeFromEnv.mockReturnValueOnce(AuthType.USE_OPENAI_RESPONSES);
    mockResolve.mockReturnValue({
      apiKey: 'k',
      baseUrl: '',
      model: 'qwen3.8-omni-flash',
      authType: AuthType.USE_OPENAI_RESPONSES,
    });
    expect(() =>
      resolveEndpoint({
        OPENAI_API_KEY: 'k',
        OPENAI_MODEL: 'qwen3.8-omni-flash',
        OPENAI_WIRE_API: 'responses',
      }),
    ).toThrow(
      /chat-completions wire; "qwen3\.8-omni-flash" resolves to auth type "openai-responses"/,
    );
  });

  it('surfaces resolver warnings on stderr, not stdout', () => {
    mockLoadSettings.mockReturnValue({
      merged: { security: { auth: { selectedType: AuthType.USE_OPENAI } } },
    });
    mockResolve.mockReturnValue({
      apiKey: 'k',
      baseUrl: '',
      model: 'm',
      authType: AuthType.USE_OPENAI,
      warnings: ['model m is not served by the resolved provider'],
    });
    resolveEndpoint({});
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('model m is not served'),
    );
  });

  it('gates the narrowed batch endpoint on the operator allowlist (R2-1)', () => {
    // The batch.model narrowing replaces the whole model object; the gate
    // must still run on the policy captured before it, or the batch
    // endpoint is dialed off-list (issue #12805).
    const provider = {
      id: 'batch-model',
      baseUrl: 'https://off-list.example/v1',
      envKey: 'BATCH_KEY',
    };
    mockLoadSettings.mockReturnValue({
      merged: {
        model: { allowedBaseUrls: ['https://corp-llm.example/v1'] },
        modelProviders: { openai: [provider] },
        batch: { model: 'batch-model' },
        security: { auth: { selectedType: AuthType.USE_OPENAI } },
      },
    });
    mockCollectProviderModels.mockReturnValue([provider]);
    mockResolve.mockReturnValue({
      apiKey: 'k',
      baseUrl: 'https://off-list.example/v1',
      model: 'batch-model',
      authType: AuthType.USE_OPENAI,
    });

    expect(() => resolveEndpoint({ BATCH_KEY: 'key' })).toThrow(
      /Batch endpoint 'https:\/\/off-list\.example\/v1' is not in the managed allowlist 'model\.allowedBaseUrls'/,
    );
  });

  // No baseUrl in any layer: batch dials its DashScope fallback, so the gate
  // must judge DashScope — not the resolver's OpenAI protocol default.
  const noBaseUrl = (allowedBaseUrls: unknown) => {
    mockLoadSettings.mockReturnValue({
      merged: {
        model: { allowedBaseUrls },
        security: { auth: { selectedType: AuthType.USE_OPENAI } },
      },
    });
    mockResolve.mockReturnValue({
      apiKey: 'k',
      baseUrl: '',
      model: 'm',
      authType: AuthType.USE_OPENAI,
    });
  };

  it('refuses the DashScope fallback when only the OpenAI default is allowed (R2-1)', () => {
    noBaseUrl(['https://api.openai.com/v1']);
    expect(() => resolveEndpoint({})).toThrow(
      /Batch endpoint 'https:\/\/dashscope\.aliyuncs\.com\/compatible-mode\/v1' is not in the managed allowlist/,
    );
  });

  it('dials the DashScope fallback when exactly it is allowed (R2-1)', () => {
    noBaseUrl(['https://dashscope.aliyuncs.com/compatible-mode/v1']);
    expect(resolveEndpoint({}).baseUrl).toBe(
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
    );
    // The resolver no longer judges an endpoint batch does not dial.
    expect(mockResolve).toHaveBeenCalledWith(
      expect.not.objectContaining({ allowedBaseUrls: expect.anything() }),
    );
  });

  it('rejects a non-array model.allowedBaseUrls with the startup shape error (R5-9)', () => {
    noBaseUrl('https://dashscope.aliyuncs.com/compatible-mode/v1');
    expect(() => resolveEndpoint({})).toThrow(/must be an array/);
  });

  it('keeps no-policy batch runs ungated', () => {
    noBaseUrl(undefined);
    expect(resolveEndpoint({}).baseUrl).toBe(
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
    );
  });
});

describe('prepareEndpoint', () => {
  it('installs the proxy dispatcher from settings before resolving', async () => {
    // This command path never builds a Config, so without this the global
    // fetch ignores HTTPS_PROXY/settings.proxy and dials out directly.
    mockLoadSettings.mockReturnValue({
      merged: {
        security: { auth: { selectedType: AuthType.USE_OPENAI } },
        proxy: 'http://proxy.internal:8080',
      },
    });
    mockResolve.mockReturnValue({
      apiKey: 'k',
      baseUrl: '',
      model: 'm',
      authType: AuthType.USE_OPENAI,
    });
    const resolved = await prepareEndpoint({});
    expect(mockResolveProxy).toHaveBeenCalledWith(
      undefined,
      'http://proxy.internal:8080',
    );
    expect(resolved.apiKey).toBe('k');
  });

  it('ranks the --proxy flag above settings, as the rest of the CLI does', async () => {
    // `--proxy` is a top-level global option and the highest-priority proxy
    // source everywhere else; dropping it here would send every upload,
    // create, poll and download of a paid job around the proxy the operator
    // explicitly named.
    mockLoadSettings.mockReturnValue({
      merged: {
        security: { auth: { selectedType: AuthType.USE_OPENAI } },
        proxy: 'http://proxy.internal:8080',
      },
    });
    mockResolve.mockReturnValue({
      apiKey: 'k',
      baseUrl: '',
      model: 'm',
      authType: AuthType.USE_OPENAI,
    });
    await prepareEndpoint({}, { proxy: 'http://jump-host:1080' });
    expect(mockResolveProxy).toHaveBeenCalledWith(
      'http://jump-host:1080',
      'http://proxy.internal:8080',
    );
  });

  it('stays fail-closed for callers that do not opt the gate off (R7-2)', async () => {
    // settings allow only corp-llm, the resolved endpoint is off-list.
    mockLoadSettings.mockReturnValue({
      merged: {
        model: { allowedBaseUrls: ['https://corp-llm.example/v1'] },
        security: { auth: { selectedType: AuthType.USE_OPENAI } },
      },
    });
    mockResolve.mockReturnValue({
      apiKey: 'k',
      baseUrl: 'https://off-list.example/v1',
      model: 'm',
      authType: AuthType.USE_OPENAI,
    });
    await expect(prepareEndpoint({})).rejects.toThrow(
      /Batch endpoint 'https:\/\/off-list\.example\/v1' is not in the managed allowlist/,
    );
  });
});

describe('recovery subcommands reach the task behind an off-list policy (R7-2)', () => {
  // collect/cancel retrieve an already-paid task: a policy change after
  // submit must not strand the result, while submit commands (run, retry)
  // keep the fail-closed gate (issue #12805).
  const handlerOf = (command: typeof runWorkflowCommand) =>
    command.handler as (argv: Record<string, unknown>) => Promise<void>;

  beforeEach(() => {
    mockLoadSettings.mockReturnValue({
      merged: {
        model: { allowedBaseUrls: ['https://corp-llm.example/v1'] },
        security: { auth: { selectedType: AuthType.USE_OPENAI } },
      },
    });
    mockResolve.mockReturnValue({
      apiKey: 'k',
      baseUrl: 'https://off-list.example/v1',
      model: 'm',
      authType: AuthType.USE_OPENAI,
    });
    mockRunPlan.mockReset().mockResolvedValue(undefined);
    mockCollectTask.mockReset().mockResolvedValue(undefined);
    mockCancelTask.mockReset().mockResolvedValue(undefined);
    mockWriteStderrLine.mockClear();
  });

  it('collects the task and issues the API call despite the off-list endpoint', async () => {
    // wait: false mirrors the yargs default the handler forwards.
    await handlerOf(collectWorkflowCommand)({ 'task-id': 't-1', wait: false });
    expect(mockCollectTask).toHaveBeenCalledWith(
      expect.objectContaining({
        ep: expect.objectContaining({
          baseUrl: 'https://off-list.example/v1',
        }),
      }),
      't-1',
      expect.objectContaining({ wait: false }),
    );
    expect(mockWriteStderrLine).not.toHaveBeenCalledWith(
      expect.stringContaining('managed allowlist'),
    );
  });

  it('cancels the active batch the same way', async () => {
    await handlerOf(cancelWorkflowCommand)({ 'task-id': 't-1' });
    expect(mockCancelTask).toHaveBeenCalledWith(
      expect.objectContaining({
        ep: expect.objectContaining({
          baseUrl: 'https://off-list.example/v1',
        }),
      }),
      't-1',
    );
  });

  it('still refuses a new submission while the endpoint is off-list', async () => {
    await handlerOf(runWorkflowCommand)({ plan: 'plan.json' });
    expect(mockRunPlan).not.toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining(
        "Batch endpoint 'https://off-list.example/v1' is not in the managed allowlist",
      ),
    );
  });
});

describe('batch-client', () => {
  let dir: string;
  const fetchMock = vi.fn();

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-batch-'));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refuses a completion window the provider does not offer', () => {
    expect(() => assertValidWindow('12h')).toThrow('between 24h and 14d');
    expect(() => assertValidWindow('15d')).toThrow('between 24h and 14d');
    expect(() => assertValidWindow('soon')).toThrow(
      'a number followed by h or d',
    );
    expect(() => assertValidWindow('24h')).not.toThrow();
    expect(() => assertValidWindow('14d')).not.toThrow();
  });

  it('pages through the batch list with the last id as the cursor', async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [{ id: 'b1' }, { id: 'b2' }],
            has_more: true,
          }),
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ id: 'b3' }], has_more: false })),
      );
    const jobs = await listBatchJobs(ep, 2);
    expect(jobs.map((job) => job.id)).toEqual(['b1', 'b2', 'b3']);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://x/v1/batches?limit=2',
      'https://x/v1/batches?limit=2&after=b2',
    ]);
  });

  it('leaves nothing under the final name when a download is cut short', async () => {
    // A truncated body written straight to the target looks complete: its
    // last line is still valid JSON, so a short paid result reads as whole.
    fetchMock.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"custom_id":"0"}\n'));
            controller.error(new Error('terminated'));
          },
        }),
        { status: 200 },
      ),
    );

    const target = path.join(dir, 'output.jsonl');
    await expect(downloadRemoteFile(ep, 'out', target)).rejects.toThrow(
      'terminated',
    );
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.existsSync(`${target}.part`)).toBe(false);
  });

  it('refuses an id that would move a status query off /batches', async () => {
    // Ids come from a task ledger or a provider response and sit in the URL
    // next to the API key; `../../x` would otherwise reach GET /x with it.
    await expect(getBatchJob(ep, '../../escaped-namespace')).rejects.toThrow(
      /outside the Batch API paths/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never sends the API key outside the Batch API paths', async () => {
    for (const route of [
      '/batches/../../escaped/cancel',
      '/files/a/b/content',
      '/models',
      '/batches/batch-1/../../x',
    ]) {
      await expect(batchRequest(ep, route)).rejects.toThrow(
        /outside the Batch API paths/,
      );
    }
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    for (const route of [
      '/files',
      '/batches',
      '/batches?limit=100&after=batch_abc-1',
      '/batches/batch_abc/cancel',
      '/files/file-batch.1/content',
      '/files/file-1',
    ]) {
      await batchRequest(ep, route);
    }
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });
});

describe('batch list command', () => {
  let home: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-list-'));
    savedHome = process.env['QWEN_BATCH_HOME'];
    process.env['QWEN_BATCH_HOME'] = home;
    mockIgnoreBrokenPipe.mockClear();
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env['QWEN_BATCH_HOME'];
    else process.env['QWEN_BATCH_HOME'] = savedHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('installs the broken-pipe guard before the listing is written', async () => {
    // An unreadable record makes `batch list` write to stderr for the first
    // time, so `batch list 2>&1 | head -1` used to exit 1 on a listing that
    // had already succeeded: the reader leaves, EPIPE lands on a stream with
    // no error listener, and the process dies after the work is done.
    await (listWorkflowCommand.handler as () => Promise<void>)();

    expect(mockIgnoreBrokenPipe).toHaveBeenCalledTimes(1);
  });
});
