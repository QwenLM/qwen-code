/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { LlmAutoJudge } from './auto-judge.js';

/**
 * `AutoClassifier` is process-wide; everything it caches is keyed by session id
 * and everything per agent lives on that agent's view. These tests are about
 * that ownership, not about the classifier's judgement — `classifier.test.ts`
 * covers the prompt and `resolver.test.ts` the decision procedure.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  AutoClassifier,
  type AutoClassifierSession,
} from './auto-classifier.js';
import { buildClassifierSystemPrompt } from './classifier.js';
import type { AutoModeDenial } from './denials.js';
import type { PermissionRules } from '../../manager/decision/index.js';
import { JevAutoJudge } from './auto-judge.js';
import {
  ClassifierAbortedError,
  type ClassifierStageObservation,
} from './classifier-observation.js';
import type { AutoJudgmentSettings } from './jev-settings.js';

vi.mock('../../../utils/zodToolJsonSchema.js', () => ({
  zodToToolJsonSchema: vi.fn(() => ({ type: 'object' })),
}));
vi.mock('./classifier-llm.js', () => ({
  createClassifierInvoke: vi.fn(() => {
    throw new Error('Live model invocation is forbidden in cancellation tests');
  }),
}));
vi.mock('../../../provider/custom/request.js', () => ({
  customProviderRequest: vi.fn(() => {
    throw new Error('Network transport is forbidden in cancellation tests');
  }),
}));

function denial(display: string): AutoModeDenial {
  return { toolName: 'Bash', display, reason: 'blocked', timestamp: 1 };
}

function rules(...allow: string[]): PermissionRules {
  return { allow: { userSettings: allow }, deny: {}, ask: {} };
}

function session(
  id: string,
  overrides: Partial<AutoClassifierSession> = {},
): AutoClassifierSession {
  return {
    getSessionId: () => id,
    getMessages: () => [],
    getToolLookup: () => ({ get: () => undefined }),
    ...overrides,
  };
}

class TestClassifier extends AutoClassifier {
  protected override readJevSettings() {
    return { classifier: 'llm' as const };
  }
}

describe('AutoClassifier — views', () => {
  it('creates one view per (session, agent) pair', () => {
    const classifier = new TestClassifier();
    expect(classifier.getView('s1', 'agent')).toBe(
      classifier.getView('s1', 'agent'),
    );
    expect(classifier.getView('s1', 'agent')).not.toBe(
      classifier.getView('s2', 'agent'),
    );
    expect(classifier.getView('s1', 'agent')).not.toBe(
      classifier.getView('s1', 'other'),
    );
  });

  it('releases a view without touching its siblings', () => {
    const classifier = new TestClassifier();
    const view = classifier.getView('s1', 'agent');
    classifier.releaseView('s1', 'agent');
    expect(classifier.getView('s1', 'agent')).not.toBe(view);
    expect(classifier.getView('s1', 'other')).toBe(
      classifier.getView('s1', 'other'),
    );
  });

  it('drops every view and every session slot on disposeSession', () => {
    const classifier = new TestClassifier();
    const view = classifier.getView('s1', 'agent');
    classifier.recordDenial('s1', denial('rm -rf /'));
    classifier.setNeedsExitAttachment('s1', true);
    classifier.disposeSession('s1');
    expect(classifier.getView('s1', 'agent')).not.toBe(view);
    expect(classifier.getDenials('s1')).toEqual([]);
    expect(classifier.consumeNeedsExitAttachment('s1')).toBe(false);
  });
});

describe('AutoClassifier — availability', () => {
  it('is available when the session supplies an LLM judge', () => {
    const classifier = new TestClassifier();
    expect(classifier.isAvailable(undefined)).toBe(false);
    expect(classifier.isAvailable(session('s1'))).toBe(false);
    expect(
      classifier.isAvailable(
        session('s1', {
          judges: {
            llm: new LlmAutoJudge(async () => ({
              shouldBlock: false,
              reason: '',
            })),
          },
        }),
      ),
    ).toBe(true);
  });

  it('folds user rules into the system prompt', () => {
    const classifier = new TestClassifier();
    expect(classifier.buildSystemPrompt({ allow: ['Rule one'] })).toContain(
      'Rule one',
    );
    expect(classifier.buildSystemPrompt()).toBe(
      buildClassifierSystemPrompt(undefined),
    );
  });
});

describe('AutoClassifier — cancellation route', () => {
  class CancellationClassifier extends AutoClassifier {
    constructor(private readonly llmOnly: boolean) {
      super();
    }
    protected override readJevSettings(): AutoJudgmentSettings {
      return this.llmOnly
        ? { classifier: 'llm' }
        : {
            classifier: 'jev',
            judgment: {
              backend: 'typesafe',
              model: 'jev-test',
              baseUrl: 'https://unused.test',
              apiKey: 'synthetic-key',
            },
          };
    }
  }

  function stage(
    name: ClassifierStageObservation['stage'],
    outcome: ClassifierStageObservation['outcome'],
  ): ClassifierStageObservation {
    return {
      stage: name,
      outcome,
      request_count: 1,
      request_ids: [`${name}-request`],
      duration_ms: 1,
      usage_by_model: [],
      usage_state: 'missing',
    };
  }

  it.each([
    'llm',
    'hybrid',
    'hybrid_fallback',
    'legacy',
    'legacy_fallback',
  ] as const)(
    'preserves the determined %s route and completed stages on cancellation',
    async (scenario) => {
      const controller = new AbortController();
      const cause = new Error('synthetic cancellation');
      const fallback = scenario.endsWith('fallback');
      const hybrid = scenario.startsWith('hybrid');
      const jevStage = stage('jev', fallback ? 'block' : 'aborted');
      const llmStage = stage(hybrid ? 'thinking' : 'fast', 'aborted');
      const llm = {
        judge: vi.fn(async () => {
          controller.abort(cause);
          return {
            shouldBlock: true,
            unavailable: true,
            aborted: true,
            reason: 'cancelled',
            model: 'test',
            modelStages: [llmStage],
          };
        }),
      };
      const jev = new JevAutoJudge({
        createJudge: async () => undefined,
        getSessionId: () => 'cancel-test',
        getWorkspace: () => '/repo',
      });
      const jevVerdict = async () => {
        if (!fallback) controller.abort(cause);
        return {
          shouldBlock: true,
          unavailable: !hybrid || !fallback,
          aborted: !fallback,
          reason: 'synthetic JEV',
          outcome: fallback ? ('block' as const) : ('unavailable' as const),
          model: 'jev-test',
          modelStages: [jevStage],
        };
      };
      vi.spyOn(jev, 'judgeHybrid').mockImplementation(jevVerdict);
      vi.spyOn(jev, 'judge').mockImplementation(jevVerdict);
      const auto = new CancellationClassifier(scenario === 'llm');
      const s = session('cancel-test', { judges: { llm, jev } });
      const error = await auto
        .classify(
          s,
          [],
          hybrid || scenario === 'llm' ? 'Bash' : 'PowerShell',
          { command: 'chmod +x script.sh' },
          s.getToolLookup(),
          controller.signal,
        )
        .catch((error: unknown) => error);
      expect(error).toBeInstanceOf(ClassifierAbortedError);
      expect(error).toMatchObject({
        cause,
        route:
          scenario === 'llm'
            ? 'llm'
            : hybrid
              ? fallback
                ? 'jev_hybrid_llm'
                : 'jev_hybrid'
              : fallback
                ? 'jev_fallback_llm'
                : 'jev',
        observation: {
          outcome: 'aborted',
          stages:
            scenario === 'llm'
              ? [llmStage]
              : fallback
                ? [jevStage, llmStage]
                : [jevStage],
        },
      });
      expect((error as ClassifierAbortedError).fallbackReason).toBe(
        fallback ? (hybrid ? 'jev_block' : 'jev-unavailable') : undefined,
      );
      expect(llm.judge).toHaveBeenCalledTimes(
        scenario === 'llm' || fallback ? 1 : 0,
      );
    },
  );

  it('does not fabricate an observation or route before classification starts', async () => {
    const controller = new AbortController();
    const cause = new Error('cancel before entry');
    controller.abort(cause);
    const auto = new CancellationClassifier(false);
    const s = session('cancel-test');
    await expect(
      auto.classify(s, [], 'Bash', {}, s.getToolLookup(), controller.signal),
    ).rejects.toBe(cause);
    expect(cause).not.toHaveProperty('observation');
    expect(cause).not.toHaveProperty('route');
  });

  it('does not fabricate a JEV stage for a cancellation verdict without stage data', async () => {
    const controller = new AbortController();
    const jev = new JevAutoJudge({
      createJudge: async () => undefined,
      getSessionId: () => 'cancel-test',
      getWorkspace: () => '/repo',
    });
    vi.spyOn(jev, 'judgeHybrid').mockResolvedValue({
      shouldBlock: true,
      unavailable: true,
      aborted: true,
      outcome: 'unavailable',
      reason: 'cancel before stage entry',
      model: 'jev-test',
    });
    const llm = { judge: vi.fn() };
    const auto = new CancellationClassifier(false);
    const s = session('cancel-test', { judges: { llm, jev } });
    await expect(
      auto.classify(s, [], 'Bash', {}, s.getToolLookup(), controller.signal),
    ).rejects.toMatchObject({
      route: 'jev_hybrid',
      observation: { outcome: 'aborted', stages: [] },
    });
    expect(llm.judge).not.toHaveBeenCalled();
  });

  it('retains a known route but no invented stage when the judge throws before entry', async () => {
    const controller = new AbortController();
    const cause = new DOMException(
      'judge cancelled before entry',
      'AbortError',
    );
    const llm = {
      judge: vi.fn(async () => {
        throw cause;
      }),
    };
    const auto = new CancellationClassifier(true);
    const s = session('cancel-test', { judges: { llm } });
    await expect(
      auto.classify(s, [], 'Bash', {}, s.getToolLookup(), controller.signal),
    ).rejects.toMatchObject({
      cause,
      route: 'llm',
      observation: { outcome: 'aborted', stages: [] },
    });
  });
});

describe('AutoClassifier — per-session state', () => {
  it('keeps refusal lists separate', () => {
    const classifier = new TestClassifier();
    classifier.recordDenial('first', denial('first session command'));
    expect(classifier.getDenials('first')).toHaveLength(1);
    expect(classifier.getDenials('second')).toEqual([]);

    classifier.clearDenials('second');
    expect(classifier.getDenials('first')).toHaveLength(1);
  });

  it('truncates the display field and evicts past the cap', () => {
    const classifier = new TestClassifier();
    classifier.recordDenial('s1', denial('x'.repeat(500)));
    expect(classifier.getDenials('s1')[0].display).toHaveLength(200);
    for (let i = 0; i < 25; i++) {
      classifier.recordDenial('s1', denial(`command ${i}`));
    }
    const denials = classifier.getDenials('s1');
    expect(denials).toHaveLength(20);
    expect(denials[19].display).toBe('command 24');
  });

  it('keeps the exit flag per session and one-shot', () => {
    const classifier = new TestClassifier();
    expect(classifier.consumeNeedsExitAttachment('first')).toBe(false);
    classifier.setNeedsExitAttachment('first', true);
    expect(classifier.consumeNeedsExitAttachment('second')).toBe(false);
    expect(classifier.consumeNeedsExitAttachment('first')).toBe(true);
    expect(classifier.consumeNeedsExitAttachment('first')).toBe(false);
  });

  it('keeps the dangerous-rule stash per session', () => {
    const classifier = new TestClassifier();
    const original = rules('Bash(python:*)');
    const stripped = classifier.stripDangerousAllowRules('first', original);
    expect(stripped.allow.userSettings).toEqual([]);

    // A different session never sees the first session's stash.
    expect(
      classifier.restoreDangerousAllowRules('second', stripped).allow
        .userSettings,
    ).toEqual([]);
    expect(
      classifier.restoreDangerousAllowRules('first', stripped).allow
        .userSettings,
    ).toEqual(['Bash(python:*)']);
  });
});
