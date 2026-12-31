/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { ReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import {
  HookEventName,
  HookType,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type { PublicChildModelRoute } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import type { ManagedHookModelScope } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-activation.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { HostedContextCompression } from './hosted-context-compression.js';
import {
  HostedReasoningEffortUnsupportedError,
  runHostedHarnessTextTurn,
} from './hosted-harness-model.js';
import { runHostedHookOperation } from './hosted-hook-model.js';
import { runHostedWorkflowTurn } from './hosted-workflow-turn.js';

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

describe('Hosted Harness reasoning effort provider wire mapping', () => {
  let server: http.Server;
  let baseUrl: string;
  let captured: CapturedRequest[];
  let tempDir: string;
  let qwenHome: string;
  let workspaceDir: string;

  beforeEach(async () => {
    captured = [];
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-hosted-effort-'));
    qwenHome = path.join(tempDir, 'home');
    workspaceDir = path.join(tempDir, 'workspace');
    mkdtempSync(path.join(tempDir, 'work-'));
    const { mkdirSync } = await import('node:fs');
    mkdirSync(qwenHome, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({ telemetry: { enabled: false } }),
    );
    vi.stubEnv('QWEN_HOME', qwenHome);
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_SETTINGS_PATH',
      path.join(tempDir, 'sys.json'),
    );
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
      path.join(tempDir, 'defaults.json'),
    );
    vi.stubEnv(
      'QWEN_CODE_TRUSTED_FOLDERS_PATH',
      path.join(tempDir, 'trusted.json'),
    );

    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk as Buffer));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const url = req.url ?? '/';
        if (req.method === 'POST') {
          captured.push({ url, body });
        }

        if (url.includes('/chat/completions')) {
          const replyText = JSON.stringify(body['messages'] ?? '').includes(
            'HOOK_JSON',
          )
            ? '{"ok":true}'
            : 'ok';
          if (body['stream'] === true) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.end(
              `data: ${JSON.stringify({
                id: 'cmpl-1',
                object: 'chat.completion.chunk',
                created: 1,
                model: String(body['model'] ?? 'gpt-5.4'),
                choices: [
                  {
                    index: 0,
                    delta: { role: 'assistant', content: replyText },
                    finish_reason: 'stop',
                  },
                ],
              })}\n\ndata: [DONE]\n\n`,
            );
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'cmpl-1',
              object: 'chat.completion',
              created: 1,
              model: String(body['model'] ?? 'gpt-5.4'),
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: replyText },
                  finish_reason: 'stop',
                },
              ],
              usage: {
                prompt_tokens: 10,
                completion_tokens: 2,
                total_tokens: 12,
              },
            }),
          );
          return;
        }

        if (url.includes('/responses')) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(
            `event: response.output_text.delta\ndata: ${JSON.stringify({
              type: 'response.output_text.delta',
              delta: 'ok',
            })}\n\nevent: response.completed\ndata: ${JSON.stringify({
              type: 'response.completed',
              response: {
                id: 'resp-1',
                status: 'completed',
                output: [
                  {
                    type: 'message',
                    role: 'assistant',
                    content: [{ type: 'output_text', text: 'ok' }],
                  },
                ],
              },
            })}\n\n`,
          );
          return;
        }

        if (url.includes('/messages')) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(
            `event: message_start\ndata: ${JSON.stringify({
              type: 'message_start',
              message: {
                id: 'msg-1',
                type: 'message',
                role: 'assistant',
                model: String(body['model'] ?? 'claude-opus-4-7'),
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 1, output_tokens: 1 },
              },
            })}\n\nevent: content_block_start\ndata: ${JSON.stringify({
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' },
            })}\n\nevent: content_block_delta\ndata: ${JSON.stringify({
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'ok' },
            })}\n\nevent: content_block_stop\ndata: ${JSON.stringify({
              type: 'content_block_stop',
              index: 0,
            })}\n\nevent: message_delta\ndata: ${JSON.stringify({
              type: 'message_delta',
              delta: { stop_reason: 'end_turn', stop_sequence: null },
              usage: { output_tokens: 1 },
            })}\n\nevent: message_stop\ndata: ${JSON.stringify({
              type: 'message_stop',
            })}\n\n`,
          );
          return;
        }

        if (url.includes(':streamGenerateContent')) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(
            `data: ${JSON.stringify({
              candidates: [
                {
                  content: { role: 'model', parts: [{ text: 'ok' }] },
                  finishReason: 'STOP',
                },
              ],
            })}\n\n`,
          );
          return;
        }

        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function runExplicit(
    authType: AuthType,
    model: string,
    effort: ReasoningEffort | undefined,
    sessionId = '22222222-2222-4222-8222-222222222222',
  ) {
    const providerBaseUrl =
      authType === AuthType.USE_GEMINI
        ? baseUrl
        : authType === AuthType.USE_ANTHROPIC
          ? baseUrl
          : `${baseUrl}/v1`;
    return runHostedHarnessTextTurn({
      sessionId,
      cwd: workspaceDir,
      history: [],
      prompt: 'say ok',
      promptId: '33333333-3333-4333-8333-333333333333',
      signal: new AbortController().signal,
      modelConfig: async () => ({
        authType,
        ...(authType === AuthType.USE_GEMINI ? { vertexai: false } : {}),
        model,
        baseUrl: providerBaseUrl,
        apiKey: 'synthetic-test-key',
        ...(effort ? { reasoning: { effort } } : {}),
      }),
    });
  }

  it('maps OpenAI Chat Completions low vs high and preserves omitted effort', async () => {
    await runExplicit(AuthType.USE_OPENAI, 'gpt-5.4', 'low');
    await runExplicit(AuthType.USE_OPENAI, 'gpt-5.4', 'high');
    await runExplicit(AuthType.USE_OPENAI, 'gpt-5.4', undefined);

    expect(captured).toHaveLength(3);
    expect(captured[0]!.body['reasoning_effort']).toBe('low');
    expect(captured[1]!.body['reasoning_effort']).toBe('high');
    expect(captured[2]!.body).not.toHaveProperty('reasoning_effort');
  });

  it('maps OpenAI Responses low vs high and preserves omitted effort', async () => {
    await runExplicit(AuthType.USE_OPENAI_RESPONSES, 'gpt-5.4', 'low');
    await runExplicit(AuthType.USE_OPENAI_RESPONSES, 'gpt-5.4', 'high');
    await runExplicit(AuthType.USE_OPENAI_RESPONSES, 'gpt-5.4', undefined);

    expect(captured).toHaveLength(3);
    expect(captured[0]!.body['reasoning']).toMatchObject({ effort: 'low' });
    expect(captured[1]!.body['reasoning']).toMatchObject({ effort: 'high' });
    expect(captured[2]!.body).not.toHaveProperty('reasoning');
  });

  it('maps Anthropic low vs max and preserves omitted effort', async () => {
    await runExplicit(AuthType.USE_ANTHROPIC, 'claude-opus-4-7', 'low');
    await runExplicit(AuthType.USE_ANTHROPIC, 'claude-opus-4-7', 'max');
    await runExplicit(AuthType.USE_ANTHROPIC, 'claude-opus-4-7', undefined);

    expect(captured).toHaveLength(3);
    expect(captured[0]!.body['output_config']).toEqual({ effort: 'low' });
    expect(captured[1]!.body['output_config']).toEqual({ effort: 'max' });
    expect(captured[2]!.body).not.toHaveProperty('output_config');
  });

  it('maps Gemini low vs xhigh and preserves omitted effort', async () => {
    await runExplicit(AuthType.USE_GEMINI, 'gemini-4-neon', 'low');
    await runExplicit(AuthType.USE_GEMINI, 'gemini-4-neon', 'xhigh');
    await runExplicit(AuthType.USE_GEMINI, 'gemini-4-neon', undefined);

    expect(captured).toHaveLength(3);
    expect(
      (
        captured[0]!.body['generationConfig'] as {
          thinkingConfig?: Record<string, unknown>;
        }
      )?.thinkingConfig?.['thinkingLevel'],
    ).toBe('LOW');
    expect(
      (
        captured[1]!.body['generationConfig'] as {
          thinkingConfig?: Record<string, unknown>;
        }
      )?.thinkingConfig?.['thinkingLevel'],
    ).toBe('XHIGH');
    expect(
      (
        captured[2]!.body['generationConfig'] as {
          thinkingConfig?: Record<string, unknown>;
        }
      )?.thinkingConfig?.['thinkingLevel'],
    ).toBe('HIGH');
  });

  it('applies catalog modelSelection.reasoningEffort and isolates concurrent Sessions on the same model', async () => {
    vi.stubEnv('TEST_CATALOG_API_KEY', 'synthetic-catalog-key');
    writeFileSync(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        telemetry: { enabled: false },
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'gpt-5.4' },
        modelProviders: {
          openai: [
            {
              id: 'gpt-5.4',
              baseUrl: `${baseUrl}/v1`,
              envKey: 'TEST_CATALOG_API_KEY',
            },
            {
              id: 'gpt-5.4-no-reasoning',
              baseUrl: `${baseUrl}/v1`,
              envKey: 'TEST_CATALOG_API_KEY',
              generationConfig: { reasoning: false },
            },
          ],
        },
      }),
    );

    await Promise.all([
      runHostedHarnessTextTurn({
        sessionId: '11111111-1111-4111-8111-111111111111',
        cwd: workspaceDir,
        history: [],
        prompt: 'session-a',
        promptId: '44444444-4444-4444-8444-444444444441',
        signal: new AbortController().signal,
        modelSelection: {
          modelId: 'gpt-5.4',
          revision: 1,
          reasoningEffort: 'low',
        },
      }),
      runHostedHarnessTextTurn({
        sessionId: '11111111-1111-4111-8111-111111111112',
        cwd: workspaceDir,
        history: [],
        prompt: 'session-b',
        promptId: '44444444-4444-4444-8444-444444444442',
        signal: new AbortController().signal,
        modelSelection: {
          modelId: 'gpt-5.4',
          revision: 1,
          reasoningEffort: 'xhigh',
        },
      }),
    ]);

    expect(captured).toHaveLength(2);
    const effortsByPrompt = new Map(
      captured.map((req) => [
        JSON.stringify(req.body['messages']).includes('session-a') ? 'a' : 'b',
        req.body['reasoning_effort'],
      ]),
    );
    expect(effortsByPrompt.get('a')).toBe('low');
    expect(effortsByPrompt.get('b')).toBe('xhigh');

    await expect(
      runHostedHarnessTextTurn({
        sessionId: '11111111-1111-4111-8111-111111111113',
        cwd: workspaceDir,
        history: [],
        prompt: 'disabled',
        promptId: '44444444-4444-4444-8444-444444444443',
        signal: new AbortController().signal,
        modelSelection: {
          modelId: 'gpt-5.4-no-reasoning',
          revision: 1,
          reasoningEffort: 'low',
        },
      }),
    ).rejects.toThrow(HostedReasoningEffortUnsupportedError);
    expect(captured).toHaveLength(2);
  });

  it.each<{
    name: string;
    agent?: string;
    provider?: AuthType;
    generationConfig?: Record<string, unknown>;
    effort?: ReasoningEffort;
    window?: { contextWindowSize: number };
    sent?: Record<string, unknown>;
  }>([
    { name: 'inherits the parent model' },
    { name: 'names the parent model', agent: 'parent-model' },
    { name: 'names another model', agent: 'agent-model' },
    {
      name: 'names the parent model with a catalog window',
      agent: 'parent-model',
      window: { contextWindowSize: 64_000 },
    },
    {
      name: 'names another model with a catalog window',
      agent: 'agent-model',
      window: { contextWindowSize: 64_000 },
    },
    {
      name: 'names a model with its own effort',
      agent: 'agent-model',
      generationConfig: { reasoning: { effort: 'low' } },
    },
    {
      name: 'names a model with its own effort request field',
      agent: 'agent-model',
      generationConfig: { extra_body: { reasoning_effort: 'low' } },
    },
    {
      name: 'names a model with thinking turned off',
      agent: 'agent-model',
      generationConfig: { reasoning: false },
      sent: {},
    },
    {
      name: 'names a model with a nested effort request field',
      agent: 'agent-model',
      generationConfig: { extra_body: { reasoning: { effort: 'low' } } },
      sent: { reasoning: { effort: 'low' } },
    },
    {
      name: 'names a model of another provider',
      agent: 'agent-model',
      provider: AuthType.USE_OPENAI_RESPONSES,
      sent: { reasoning: { effort: 'high', summary: 'auto' } },
    },
    {
      name: 'names a model that only supports weaker efforts',
      agent: 'claude-opus-4-5',
      provider: AuthType.USE_ANTHROPIC,
      effort: 'xhigh',
      sent: { output_config: { effort: 'high' } },
    },
    {
      name: 'names a model that supports no effort',
      agent: 'qwen3-coder-plus',
      sent: {},
    },
  ])(
    'runs a public child that $name after a parent Turn with an effort',
    async ({
      agent,
      provider = AuthType.USE_OPENAI,
      generationConfig,
      effort = 'high',
      window,
      sent = { reasoning: { effort } },
    }) => {
      vi.stubEnv('TEST_CATALOG_API_KEY', 'synthetic-catalog-key');
      const parentEntry = {
        id: 'parent-model',
        baseUrl: `${baseUrl}/v1`,
        envKey: 'TEST_CATALOG_API_KEY',
        generationConfig: { extra_body: { reasoning_effort: 'low' } },
      };
      const agentEntry = {
        id: agent,
        baseUrl:
          provider === AuthType.USE_ANTHROPIC ? baseUrl : `${baseUrl}/v1`,
        envKey: 'TEST_CATALOG_API_KEY',
        ...(generationConfig && { generationConfig }),
      };
      const inherits = !agent || agent === parentEntry.id;
      writeFileSync(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({
          telemetry: { enabled: false },
          security: { auth: { selectedType: 'openai' } },
          model: { name: 'parent-model' },
          modelProviders: {
            openai: [
              parentEntry,
              ...(!inherits && provider === AuthType.USE_OPENAI
                ? [agentEntry]
                : []),
            ],
            ...(provider !== AuthType.USE_OPENAI && {
              [provider]: [agentEntry],
            }),
          },
        }),
      );
      const run = (
        input: Pick<
          Parameters<typeof runHostedHarnessTextTurn>[0],
          'modelSelection' | 'publicChildModelRoute' | 'toolTurn'
        >,
      ) =>
        runHostedHarnessTextTurn({
          sessionId: randomUUID(),
          cwd: workspaceDir,
          history: [],
          prompt: 'say ok',
          promptId: randomUUID(),
          signal: new AbortController().signal,
          ...input,
        });
      let child:
        | { modelId: string; route: PublicChildModelRoute }
        | Promise<{ modelId: string; route: PublicChildModelRoute }>
        | undefined;
      let turnConfig: Config | undefined;
      await run({
        modelSelection: {
          modelId: 'parent-model',
          revision: 1,
          reasoningEffort: effort,
          ...window,
        },
        toolTurn: {
          declarations: async () => [{ name: 'agent' }],
          consumeResults: async () => undefined,
          execute: vi.fn(),
          capturesChildModelRoute: () => true,
          setChildModelRoute: (modelId, route) => {
            if (!agent) child = { modelId, route };
          },
          setTelemetryConfig: (config) => {
            turnConfig = config;
          },
          setChildModelResolver: (resolve) => {
            if (!agent) return;
            const selector = `${provider}:${agent}`;
            const ownSettings = async () => {
              const { reasoning, extra_body } = (
                await turnConfig!.getBaseLlmClient().resolveForModel(selector)
              ).contentGeneratorConfig;
              return structuredClone({ reasoning, extra_body });
            };
            child = (async () => {
              const before = await ownSettings();
              const resolved = await resolve(selector);
              // The Turn's own requests to this model use the same config.
              expect(await ownSettings()).toEqual(before);
              return resolved;
            })();
          },
        },
      });
      const { modelId, route } = (await child)!;
      expect(modelId).toBe(agent ?? 'parent-model');
      expect(Boolean(route.origin)).toBe(!inherits);

      await run({
        modelSelection: {
          modelId,
          revision: 1,
          // The server copies the Turn's effort whatever the child's model is.
          reasoningEffort: effort,
          // It copies the window only to a child on the same model.
          ...(route.origin ? {} : window),
        },
        publicChildModelRoute: route,
      });
      expect(
        captured.map(({ body }) => ({
          model: body['model'],
          ...Object.fromEntries(
            ['reasoning', 'reasoning_effort', 'output_config']
              .filter((key) => key in body)
              .map((key) => [key, body[key]]),
          ),
        })),
      ).toEqual([
        { model: 'parent-model', reasoning: { effort } },
        { model: modelId, ...sent },
      ]);
    },
  );

  it.each([
    [AuthType.USE_OPENAI, 'qwen3.5-plus', 'high' as const],
    [AuthType.USE_OPENAI, 'qwen3-coder-plus', 'medium' as const],
    [AuthType.USE_OPENAI, 'gpt-5.4', 'max' as const],
    [AuthType.USE_OPENAI_RESPONSES, 'custom-responses-model', 'max' as const],
    [AuthType.USE_ANTHROPIC, 'claude-opus-4-5', 'max' as const],
    [AuthType.USE_GEMINI, 'gemini-4-neon', 'max' as const],
  ])(
    'fails closed without contacting the provider for unsupported %s model=%s effort=%s',
    async (authType, model, effort) => {
      await expect(runExplicit(authType, model, effort)).rejects.toThrow(
        HostedReasoningEffortUnsupportedError,
      );
      expect(captured).toHaveLength(0);
    },
  );

  it('validates catalog modelSelection.reasoningEffort on context compression and preserves Core cold-compaction opt-out', async () => {
    vi.stubEnv('TEST_CATALOG_API_KEY', 'synthetic-catalog-key');
    writeFileSync(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        telemetry: { enabled: false },
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'gpt-5.4' },
        modelProviders: {
          openai: [
            {
              id: 'gpt-5.4',
              baseUrl: `${baseUrl}/v1`,
              envKey: 'TEST_CATALOG_API_KEY',
            },
            {
              id: 'gpt-5.4-no-reasoning',
              baseUrl: `${baseUrl}/v1`,
              envKey: 'TEST_CATALOG_API_KEY',
              generationConfig: { reasoning: false },
            },
          ],
        },
      }),
    );

    const sessionId = randomUUID();
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId,
    };
    const runtimeDir = path.join(tempDir, 'compression-runtime');
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: runtimeDir,
      sessionKey,
    });
    const ref = await resources.publish('definition', Buffer.from('{}'));
    const session = await openManagedSession({
      runtimeBaseDir: runtimeDir,
      cwd: workspaceDir,
      transcriptPath: path.join(runtimeDir, 'transcript.jsonl'),
      sessionId,
      sessionKey,
      version: 'test',
      workerId: 'worker',
      activationLeaseDurationMs: 60_000,
      create: { definitionRef: ref, rootSnapshotRef: ref, createdBy: 'test' },
    });
    try {
      const longBody = 'detailed conversation history '.repeat(40);
      for (let i = 0; i < 3; i++) {
        const promptId = randomUUID();
        for (const type of ['user', 'assistant'] as const) {
          await session.sink.write({
            uuid: randomUUID(),
            parentUuid: null,
            sessionId,
            timestamp: new Date().toISOString(),
            cwd: workspaceDir,
            version: 'test',
            type,
            daemonPromptId: promptId,
            message: {
              role: type === 'user' ? 'user' : 'model',
              parts: [{ text: `${type}-${i}: ${longBody}` }],
            },
          });
        }
        await session.sink.write({
          uuid: randomUUID(),
          parentUuid: null,
          sessionId,
          timestamp: new Date().toISOString(),
          cwd: workspaceDir,
          version: 'test',
          type: 'system',
          subtype: 'turn_result',
          systemPayload: {
            promptId,
            state: 'completed',
            stopReason: 'end_turn',
            endedAt: Date.now(),
          },
        });
      }

      const compression = new HostedContextCompression({
        session,
        cwd: workspaceDir,
        instructions: async () => 'keep it concise',
        busy: () => false,
        hasPendingHooks: () => false,
      });

      await expect(
        compression.admit({
          operationId: randomUUID(),
          expectedCompactionRevision: 0,
          modelSelection: {
            modelId: 'gpt-5.4-no-reasoning',
            revision: 1,
            reasoningEffort: 'low',
          },
        }),
      ).rejects.toThrow('context_compression_configuration_unavailable');
      expect(captured).toHaveLength(0);

      const opId = randomUUID();
      await compression.admit({
        operationId: opId,
        expectedCompactionRevision: 0,
        modelSelection: {
          modelId: 'gpt-5.4',
          revision: 1,
          reasoningEffort: 'high',
        },
      });
      await compression.wait();

      expect(compression.status(opId)?.status).toBe('completed');
      expect(captured.length).toBeGreaterThanOrEqual(1);
      // Cold compaction intentionally opts out of thinking per request
      // (`thinkingConfig.includeThoughts = false`) after config validation passes.
      expect(captured[0]!.body['reasoning_effort']).toBe('none');

      captured.length = 0;
      const declared = {
        modelId: 'gpt-5.4-no-reasoning',
        revision: 1,
        hostCatalog: true,
        reasoning: { profile: 'dashscope-thinking' as const },
      };
      const { compactionRevision } = compression.status(opId)!;
      const declaredOpId = randomUUID();
      await compression.admit({
        operationId: declaredOpId,
        expectedCompactionRevision: compactionRevision,
        modelSelection: { ...declared, reasoningEffort: 'none' },
      });
      await compression.wait();
      expect(compression.status(declaredOpId)?.status).toBe('completed');
      expect(captured[0]!.body['enable_thinking']).toBe(false);
      expect(captured[0]!.body).not.toHaveProperty('reasoning_effort');
    } finally {
      await session.close();
    }
  });

  it('applies explicit modelConfig reasoning effort on workflow turns, omits when absent, and rejects unsupported tiers', async () => {
    vi.stubEnv('TEST_CATALOG_API_KEY', 'synthetic-catalog-key');
    writeFileSync(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        telemetry: { enabled: false },
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'gpt-5.4' },
        modelProviders: {
          openai: [
            {
              id: 'gpt-5.4',
              baseUrl: `${baseUrl}/v1`,
              envKey: 'TEST_CATALOG_API_KEY',
            },
          ],
        },
      }),
    );

    const script =
      'export const meta = { name: "effort", description: "d" };\nreturn await agent("say ok");';
    const launch = {
      definition: {
        definitionId: 'workflow/effort',
        definitionRevision: 1,
        definitionDigest: createHash('sha256')
          .update(script, 'utf8')
          .digest('hex'),
      },
      script,
      args: null,
    };

    await runHostedWorkflowTurn({
      sessionId: randomUUID(),
      cwd: workspaceDir,
      launch,
      signal: AbortSignal.timeout(30_000),
      modelConfig: async () => ({
        authType: AuthType.USE_OPENAI,
        model: 'gpt-5.4',
        baseUrl: `${baseUrl}/v1`,
        apiKey: 'synthetic-test-key',
        reasoning: { effort: 'high' },
      }),
    });

    await runHostedWorkflowTurn({
      sessionId: randomUUID(),
      cwd: workspaceDir,
      launch,
      signal: AbortSignal.timeout(30_000),
    });

    await expect(
      runHostedWorkflowTurn({
        sessionId: randomUUID(),
        cwd: workspaceDir,
        launch,
        signal: AbortSignal.timeout(30_000),
        modelConfig: async () => ({
          authType: AuthType.USE_OPENAI,
          model: 'gpt-5.4',
          baseUrl: `${baseUrl}/v1`,
          apiKey: 'synthetic-test-key',
          reasoning: { effort: 'max' },
        }),
      }),
    ).rejects.toThrow(HostedReasoningEffortUnsupportedError);

    expect(captured).toHaveLength(2);
    expect(captured[0]!.body['reasoning_effort']).toBe('high');
    expect(captured[1]!.body).not.toHaveProperty('reasoning_effort');
  });

  it('validates explicit modelConfig reasoning effort on prompt hooks and preserves PromptHookRunner opt-out', async () => {
    vi.stubEnv('TEST_CATALOG_API_KEY', 'synthetic-catalog-key');
    writeFileSync(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        telemetry: { enabled: false },
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'gpt-5.4' },
        modelProviders: {
          openai: [
            {
              id: 'gpt-5.4',
              baseUrl: `${baseUrl}/v1`,
              envKey: 'TEST_CATALOG_API_KEY',
            },
          ],
        },
      }),
    );

    const scope: ManagedHookModelScope = {
      evaluate: async (_op, run) => run(vi.fn()),
      bindBudget: vi.fn(),
      diagnosticsEnabled: false,
      beginMainAttempt: vi.fn(),
    };
    const hook = {
      type: HookType.Prompt as const,
      prompt: 'HOOK_JSON $ARGUMENTS',
    };
    const makeInput = (sessionId: string) => ({
      session_id: sessionId,
      transcript_path: '',
      cwd: workspaceDir,
      hook_event_name: HookEventName.SessionEnd,
      timestamp: '2026-12-22T00:00:00.000Z',
      managed_hook_execution_id: randomUUID(),
      managed_hook_occurrence_id: randomUUID(),
      managed_hook_origin_turn_id: null,
    });

    await expect(
      runHostedHookOperation(
        {
          sessionId: randomUUID(),
          cwd: workspaceDir,
          signal: AbortSignal.timeout(30_000),
          scope,
          modelConfig: async () => ({
            authType: AuthType.USE_OPENAI,
            model: 'gpt-5.4',
            baseUrl: `${baseUrl}/v1`,
            apiKey: 'synthetic-test-key',
            reasoning: { effort: 'max' },
          }),
        },
        (runner) =>
          runner(
            hook,
            HookEventName.SessionEnd,
            makeInput(randomUUID()),
            AbortSignal.timeout(30_000),
          ),
      ),
    ).rejects.toThrow(HostedReasoningEffortUnsupportedError);
    expect(captured).toHaveLength(0);

    const explicitSessionId = randomUUID();
    const explicitResult = await runHostedHookOperation(
      {
        sessionId: explicitSessionId,
        cwd: workspaceDir,
        signal: AbortSignal.timeout(30_000),
        scope,
        modelConfig: async () => ({
          authType: AuthType.USE_OPENAI,
          model: 'gpt-5.4',
          baseUrl: `${baseUrl}/v1`,
          apiKey: 'synthetic-test-key',
          reasoning: { effort: 'high' },
        }),
      },
      (runner) =>
        runner(
          hook,
          HookEventName.SessionEnd,
          makeInput(explicitSessionId),
          AbortSignal.timeout(30_000),
        ),
    );
    expect(explicitResult).toMatchObject({
      success: true,
      outcome: 'success',
    });

    expect(captured).toHaveLength(1);
    // PromptHookRunner intentionally opts out of thinking per request
    // (`reasoning: false`, `thinkingConfig.includeThoughts = false`) so
    // bounded JSON hook evaluations do not spend output tokens on hidden thoughts.
    expect(captured[0]!.body['reasoning_effort']).toBe('none');
  });
});
