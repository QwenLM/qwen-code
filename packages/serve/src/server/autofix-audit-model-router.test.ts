/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { SessionStartupConfigError } from '@qwen-code/acp-bridge/sessionStartupConfig';
import { WorkspaceGenerationClosedError } from '../workspace-registry.js';
import {
  classifyAuditModelFailure,
  executeWithAuditModelRouter,
  extractBaseModelId,
  listRuntimeAuditModels,
  matchAuditModelCandidate,
  resolveEffectiveReasoningEffort,
  stepDownReasoningEffort,
  type AuditAvailableModel,
  type AuditModelRouterEvent,
} from './autofix-audit-model-router.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';

const AVAILABLE_MODELS: readonly AuditAvailableModel[] = [
  {
    modelServiceId: 'deepseek-v4.1-flash-1217(openai)',
    reasoningSupported: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    modelServiceId: 'gpt-5.4(openai)',
    reasoningSupported: true,
    reasoningEfforts: ['low', 'medium', 'high'],
  },
  {
    modelServiceId: 'qwen-plus(qwen-oauth)',
    reasoningSupported: false,
  },
];

describe('autofix-audit-model-router', () => {
  describe('matchAuditModelCandidate', () => {
    it('matches exact modelServiceId with provider qualifier', () => {
      const result = matchAuditModelCandidate(
        'deepseek-v4.1-flash-1217(openai)',
        AVAILABLE_MODELS,
      );
      expect(result).toEqual({
        matched: true,
        modelServiceId: 'deepseek-v4.1-flash-1217(openai)',
        matchKind: 'exact',
        model: AVAILABLE_MODELS[0],
      });
    });

    it('matches bare model ID uniquely to provider-qualified route', () => {
      const result = matchAuditModelCandidate(
        'deepseek-v4.1-flash-1217',
        AVAILABLE_MODELS,
      );
      expect(result).toEqual({
        matched: true,
        modelServiceId: 'deepseek-v4.1-flash-1217(openai)',
        matchKind: 'bare_unique',
        model: AVAILABLE_MODELS[0],
      });
      expect(extractBaseModelId('deepseek-v4.1-flash-1217(openai)')).toBe(
        'deepseek-v4.1-flash-1217',
      );
    });

    it('picks first match and reports ambiguity when bare ID exists under multiple providers', () => {
      const models: readonly AuditAvailableModel[] = [
        { modelServiceId: 'deepseek-v4.1-flash-1217(openai)' },
        { modelServiceId: 'deepseek-v4.1-flash-1217(idealab)' },
      ];
      const result = matchAuditModelCandidate(
        'deepseek-v4.1-flash-1217',
        models,
      );
      expect(result).toEqual({
        matched: true,
        modelServiceId: 'deepseek-v4.1-flash-1217(openai)',
        matchKind: 'bare_first',
        model: models[0],
        ambiguousCandidates: [
          'deepseek-v4.1-flash-1217(openai)',
          'deepseek-v4.1-flash-1217(idealab)',
        ],
      });
    });

    it('rejects provider-qualified mismatch instead of silently switching providers', () => {
      const result = matchAuditModelCandidate(
        'deepseek-v4.1-flash-1217(anthropic)',
        AVAILABLE_MODELS,
      );
      expect(result).toEqual({
        matched: false,
        requestedModelServiceId: 'deepseek-v4.1-flash-1217(anthropic)',
        reason: 'model_not_registered',
      });
    });

    it('passes through when available models snapshot is unavailable', () => {
      expect(
        matchAuditModelCandidate('deepseek-v4.1-flash-1217(openai)', undefined),
      ).toEqual({
        matched: true,
        modelServiceId: 'deepseek-v4.1-flash-1217(openai)',
        matchKind: 'passthrough',
      });
    });
  });

  describe('reasoningEffort resolution & step-down', () => {
    it('keeps requested effort when model supports it', () => {
      expect(
        resolveEffectiveReasoningEffort('max', AVAILABLE_MODELS[0]),
      ).toEqual({ effort: 'max' });
    });

    it('clamps max effort down to highest supported tier when model caps at high', () => {
      const res = resolveEffectiveReasoningEffort('max', AVAILABLE_MODELS[1]);
      expect(res.effort).toBe('high');
      expect(res.adjustedReason).toContain(
        'clamping requested "max" to "high"',
      );
    });

    it('omits reasoningEffort when model does not support reasoning', () => {
      const res = resolveEffectiveReasoningEffort('max', AVAILABLE_MODELS[2]);
      expect(res.effort).toBeUndefined();
      expect(res.adjustedReason).toContain('does not support reasoning_effort');
    });

    it('steps down reasoning effort monotonically and terminates', () => {
      expect(stepDownReasoningEffort('max')).toEqual({
        done: false,
        next: 'xhigh',
      });
      expect(stepDownReasoningEffort('high')).toEqual({
        done: false,
        next: 'medium',
      });
      expect(stepDownReasoningEffort('default')).toEqual({
        done: false,
        next: undefined,
      });
      expect(stepDownReasoningEffort(undefined)).toEqual({ done: true });
    });
  });

  describe('classifyAuditModelFailure', () => {
    it('classifies HTTP 403 quota, HTTP 429 rate-limit, unregistered model, reasoning rejection, and aborts', () => {
      expect(
        classifyAuditModelFailure(
          Object.assign(new Error('Forbidden'), { status: 403 }),
        ),
      ).toBe('quota_exhausted');
      expect(
        classifyAuditModelFailure(new Error('HTTP 403: quota exceeded')),
      ).toBe('quota_exhausted');
      expect(classifyAuditModelFailure(new Error('渠道额度已用尽'))).toBe(
        'quota_exhausted',
      );

      expect(
        classifyAuditModelFailure(
          Object.assign(new Error('Too Many Requests'), { statusCode: 429 }),
        ),
      ).toBe('rate_limited');
      expect(
        classifyAuditModelFailure(new Error('Rate limit reached for TPM')),
      ).toBe('rate_limited');

      expect(
        classifyAuditModelFailure(
          new SessionStartupConfigError(
            'startup_config_rejected',
            'Unknown model: foo(openai)',
          ),
        ),
      ).toBe('model_not_registered');
      expect(
        classifyAuditModelFailure(new Error('Model foo is not registered')),
      ).toBe('model_not_registered');

      expect(
        classifyAuditModelFailure(
          new SessionStartupConfigError(
            'startup_config_rejected',
            'Unknown reasoning effort: max. Choose one of: low, medium, high',
          ),
        ),
      ).toBe('reasoning_effort_unsupported');

      expect(
        classifyAuditModelFailure(new WorkspaceGenerationClosedError()),
      ).toBe('aborted');
      expect(
        classifyAuditModelFailure(
          Object.assign(new Error('timed out'), {
            name: 'AbortError',
            code: 'audit_timeout',
          }),
        ),
      ).toBe('aborted');

      expect(
        classifyAuditModelFailure(new Error('SyntaxError in local fixture')),
      ).toBe('non_retryable');
      // Avoid false positives on incidental "429" line numbers or cyclic causes.
      expect(
        classifyAuditModelFailure(new Error('Assertion failed at line 429')),
      ).toBe('non_retryable');
      const cyclic: { message: string; cause?: unknown } = {
        message: 'cyclic error',
      };
      cyclic.cause = cyclic;
      expect(classifyAuditModelFailure(cyclic)).toBe('non_retryable');
      expect(
        classifyAuditModelFailure(
          new SessionStartupConfigError(
            'startup_config_rejected',
            'Agent did not confirm its model and reasoning selection',
          ),
        ),
      ).toBe('reasoning_effort_unsupported');
    });
  });

  describe('executeWithAuditModelRouter', () => {
    it('uses exact primary model + explicit reasoningEffort=max on first attempt', async () => {
      const invoke = vi.fn().mockResolvedValue('CLEAN');
      const result = await executeWithAuditModelRouter(
        {
          config: {
            modelServiceId: 'deepseek-v4.1-flash-1217(openai)',
            fallbackModelServiceIds: ['gpt-5.4(openai)'],
            reasoningEffort: 'max',
          },
          availableModelsSnapshot: {
            currentModelServiceId: 'gpt-5.4(openai)',
            models: AVAILABLE_MODELS,
          },
        },
        invoke,
      );
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.modelServiceId).toBe('deepseek-v4.1-flash-1217(openai)');
        expect(result.reasoningEffort).toBe('max');
        expect(result.usedFallback).toBe(false);
        expect(result.attempts).toHaveLength(1);
      }
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledWith({
        modelServiceId: 'deepseek-v4.1-flash-1217(openai)',
        reasoningEffort: 'max',
        attemptIndex: 0,
        isFallback: false,
      });
    });

    it('falls back across 403 quota exhaustion, 429 rate limiting, and unregistered model with warnings', async () => {
      const warnings: string[] = [];
      const events: AuditModelRouterEvent[] = [];
      const calls: Array<{ model?: string; effort?: string }> = [];

      const result = await executeWithAuditModelRouter(
        {
          config: {
            modelServiceId: 'missing-primary(openai)',
            fallbackModelServiceIds: [
              'deepseek-v4.1-flash-1217(openai)',
              'gpt-5.4(openai)',
              'qwen-plus(qwen-oauth)',
            ],
            reasoningEffort: 'max',
          },
          availableModelsSnapshot: {
            models: AVAILABLE_MODELS,
          },
          log: (m) => warnings.push(m),
          onEvent: (e) => events.push(e),
        },
        async (req) => {
          calls.push({
            model: req.modelServiceId,
            effort: req.reasoningEffort,
          });
          if (req.modelServiceId === 'deepseek-v4.1-flash-1217(openai)') {
            throw Object.assign(new Error('403 Forbidden: quota exhausted'), {
              status: 403,
            });
          }
          if (req.modelServiceId === 'gpt-5.4(openai)') {
            throw Object.assign(new Error('429 Too Many Requests'), {
              status: 429,
            });
          }
          return 'VERDICT_OK';
        },
      );

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value).toBe('VERDICT_OK');
        expect(result.modelServiceId).toBe('qwen-plus(qwen-oauth)');
        expect(result.reasoningEffort).toBeUndefined();
        expect(result.usedFallback).toBe(true);
      }
      expect(calls).toEqual([
        { model: 'deepseek-v4.1-flash-1217(openai)', effort: 'max' },
        { model: 'gpt-5.4(openai)', effort: 'high' },
        { model: 'qwen-plus(qwen-oauth)', effort: undefined },
      ]);
      expect(
        events
          .filter((e) => e.type === 'model_fallback')
          .map((e) => e.failureKind),
      ).toEqual(['model_not_registered', 'quota_exhausted', 'rate_limited']);
      expect(warnings.some((w) => w.includes('not registered'))).toBe(true);
      expect(warnings.some((w) => w.includes('quota_exhausted'))).toBe(true);
      expect(warnings.some((w) => w.includes('rate_limited'))).toBe(true);
    });

    it('steps down reasoningEffort on the same model without marking usedFallback', async () => {
      const effortsTried: Array<string | undefined> = [];
      const result = await executeWithAuditModelRouter(
        {
          config: {
            modelServiceId: 'deepseek-v4.1-flash-1217(openai)',
            fallbackModelServiceIds: ['gpt-5.4(openai)'],
            reasoningEffort: 'max',
          },
        },
        async (req) => {
          effortsTried.push(req.reasoningEffort);
          if (
            req.reasoningEffort === 'max' ||
            req.reasoningEffort === 'xhigh'
          ) {
            throw new SessionStartupConfigError(
              'startup_config_rejected',
              `Unknown reasoning effort: ${req.reasoningEffort}. Choose one of: low, medium, high`,
            );
          }
          return 'OK';
        },
      );

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.modelServiceId).toBe('deepseek-v4.1-flash-1217(openai)');
        expect(result.reasoningEffort).toBe('high');
        expect(result.usedFallback).toBe(false);
      }
      expect(effortsTried).toEqual(['max', 'xhigh', 'high']);
    });

    it('terminates finitely and emits model_exhausted when all candidates fail', async () => {
      const events: AuditModelRouterEvent[] = [];
      const invoke = vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('429 Too Many Requests'), { status: 429 }),
        );
      const result = await executeWithAuditModelRouter(
        {
          config: {
            modelServiceId: 'deepseek-v4.1-flash-1217(openai)',
            fallbackModelServiceIds: ['gpt-5.4(openai)'],
            reasoningEffort: 'max',
          },
          onEvent: (e) => events.push(e),
        },
        invoke,
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.failureKind).toBe('rate_limited');
        expect(result.attempts).toHaveLength(2);
      }
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(events.some((e) => e.type === 'model_exhausted')).toBe(true);
    });

    it('caps direct router fallback traversal at 8 fallback candidates even if config supplies more', async () => {
      const fallbackModelServiceIds = Array.from(
        { length: 10 },
        (_, index) => `backup-${index + 1}(openai)`,
      );
      const invoke = vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('429 Too Many Requests'), { status: 429 }),
        );
      const result = await executeWithAuditModelRouter(
        {
          config: {
            modelServiceId: 'primary(openai)',
            fallbackModelServiceIds,
            reasoningEffort: 'max',
          },
        },
        invoke,
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.failureKind).toBe('rate_limited');
        expect(result.attempts).toHaveLength(9);
      }
      expect(invoke).toHaveBeenCalledTimes(9);
    });

    it('stops immediately without fallback on WorkspaceGenerationClosedError or abort', async () => {
      const invoke = vi
        .fn()
        .mockRejectedValue(new WorkspaceGenerationClosedError());
      const result = await executeWithAuditModelRouter(
        {
          config: {
            modelServiceId: 'deepseek-v4.1-flash-1217(openai)',
            fallbackModelServiceIds: ['gpt-5.4(openai)'],
            reasoningEffort: 'max',
          },
        },
        invoke,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.failureKind).toBe('aborted');
      }
      expect(invoke).toHaveBeenCalledTimes(1);
    });

    it('deduplicates bare primary and qualified fallback resolving to the same route', async () => {
      const tried: Array<string | undefined> = [];
      const result = await executeWithAuditModelRouter(
        {
          config: {
            modelServiceId: 'deepseek-v4.1-flash-1217',
            fallbackModelServiceIds: [
              'deepseek-v4.1-flash-1217(openai)',
              'gpt-5.4(openai)',
            ],
            reasoningEffort: 'max',
          },
          availableModelsSnapshot: { models: AVAILABLE_MODELS },
        },
        async (req) => {
          tried.push(req.modelServiceId);
          if (req.modelServiceId === 'deepseek-v4.1-flash-1217(openai)') {
            throw Object.assign(new Error('403 quota'), { status: 403 });
          }
          return 'FALLBACK_OK';
        },
      );
      expect(result.ok).toBe(true);
      expect(tried).toEqual([
        'deepseek-v4.1-flash-1217(openai)',
        'gpt-5.4(openai)',
      ]);
    });

    it('inherits workspace currentModelServiceId when configured modelServiceId is empty', async () => {
      const invoke = vi.fn().mockResolvedValue('DEFAULT_OK');
      const result = await executeWithAuditModelRouter(
        {
          config: {
            modelServiceId: '',
            fallbackModelServiceIds: [],
            reasoningEffort: 'max',
          },
          availableModelsSnapshot: {
            currentModelServiceId: 'deepseek-v4.1-flash-1217(openai)',
            models: AVAILABLE_MODELS,
          },
        },
        invoke,
      );
      expect(result.ok).toBe(true);
      expect(invoke).toHaveBeenCalledWith({
        modelServiceId: 'deepseek-v4.1-flash-1217(openai)',
        reasoningEffort: 'max',
        attemptIndex: 0,
        isFallback: false,
      });
    });

    it('discovers available models and reasoning efforts via listRuntimeAuditModels', async () => {
      const runtime = {
        workspaceCwd: '/workspace/repo',
        workspaceService: {
          getWorkspaceProvidersStatus: vi.fn().mockResolvedValue({
            current: { modelId: 'deepseek-v4.1-flash-1217(openai)' },
            providers: [
              {
                models: [
                  {
                    modelId: 'deepseek-v4.1-flash-1217(openai)',
                    configOptions: [
                      {
                        id: 'reasoning_effort',
                        options: [
                          { value: 'low' },
                          { value: 'high' },
                          { value: 'max' },
                        ],
                      },
                    ],
                  },
                  {
                    modelId: 'plain-model(openai)',
                    configOptions: [{ id: 'model', options: [] }],
                  },
                  {
                    modelId: 'no-options-model(openai)',
                  },
                ],
              },
            ],
          }),
        },
      } as unknown as WorkspaceRuntime;

      expect(await listRuntimeAuditModels(runtime)).toEqual({
        currentModelServiceId: 'deepseek-v4.1-flash-1217(openai)',
        models: [
          {
            modelServiceId: 'deepseek-v4.1-flash-1217(openai)',
            reasoningSupported: true,
            reasoningEfforts: ['low', 'high', 'max'],
          },
          {
            modelServiceId: 'plain-model(openai)',
            reasoningSupported: false,
          },
          {
            modelServiceId: 'no-options-model(openai)',
            reasoningSupported: false,
          },
        ],
      });
    });
  });
});
