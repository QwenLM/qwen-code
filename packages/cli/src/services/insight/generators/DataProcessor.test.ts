/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DataProcessor } from './DataProcessor.js';
import { dayKey } from '../dates.js';
import type { Config, ChatRecord } from '@qwen-code/qwen-code-core';
import { slimToolResultDisplay } from '@qwen-code/qwen-code-core/utils/tool-result-display-envelope.js';
import type {
  InsightData,
  SessionFacets,
} from '../types/StaticInsightTypes.js';

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
}));
const mockRunSideQuery = vi.hoisted(() => vi.fn());

// Mock dependencies
vi.mock('@qwen-code/qwen-code-core/utils/jsonl-utils.js', () => ({
  read: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/utils/debugLogger.js', () => ({
  createDebugLogger: vi.fn(() => mockLogger),
}));
vi.mock('@qwen-code/qwen-code-core/utils/sideQuery.js', () => ({
  runSideQuery: mockRunSideQuery,
}));

vi.mock('fs/promises', () => ({
  default: {
    readdir: vi.fn(),
    stat: vi.fn(),
    readFile: vi.fn(),
    writeFile: vi.fn(),
  },
}));

import fs from 'fs/promises';
import { read as readJsonlFile } from '@qwen-code/qwen-code-core/utils/jsonl-utils.js';

const mockedFs = vi.mocked(fs);
const mockedReadJsonlFile = vi.mocked(readJsonlFile);

describe('DataProcessor', () => {
  let mockConfig: Config;
  let dataProcessor: DataProcessor;
  let mockGenerateJson: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();

    mockGenerateJson = vi.fn();
    mockRunSideQuery.mockImplementation((_config, request) =>
      mockGenerateJson(request),
    );
    mockConfig = {
      getBaseLlmClient: vi.fn(() => ({
        generateJson: mockGenerateJson,
      })),
      getModel: vi.fn(() => 'test-model'),
    } as unknown as Config;

    dataProcessor = new DataProcessor(mockConfig);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('formatRecordsForAnalysis', () => {
    it('should format empty records array', () => {
      const records: ChatRecord[] = [];
      const result = (
        dataProcessor as unknown as {
          formatRecordsForAnalysis(records: ChatRecord[]): string;
        }
      ).formatRecordsForAnalysis(records);
      expect(result).toContain('Session: unknown');
      expect(result).toContain('Duration: 0 turns');
    });

    it('should format user messages correctly', () => {
      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'user',
          message: {
            role: 'user',
            parts: [{ text: 'Hello, world!' }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          formatRecordsForAnalysis(records: ChatRecord[]): string;
        }
      ).formatRecordsForAnalysis(records);
      expect(result).toContain('Session: test-session');
      expect(result).toContain('[User]: Hello, world!');
    });

    it('should analyze clean user display text instead of hook context', () => {
      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'user',
          message: {
            role: 'user',
            parts: [
              { text: 'expanded model prompt' },
              {
                text: [
                  '<qwen:user-prompt-submit-context>',
                  'hook-only context',
                  '</qwen:user-prompt-submit-context>',
                ].join('\n'),
              },
            ],
          },
          systemPayload: {
            displayText: 'raw @file prompt',
            hookContext: 'hook-only context',
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          formatRecordsForAnalysis(records: ChatRecord[]): string;
        }
      ).formatRecordsForAnalysis(records);

      expect(result).toContain('[User]: raw @file prompt');
      expect(result).not.toContain('hook-only context');
    });

    it('should keep notification model text instead of its display label', () => {
      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'user',
          subtype: 'notification',
          message: {
            role: 'user',
            parts: [{ text: 'notification model text' }],
          },
          systemPayload: { displayText: 'Background agent completed' },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          formatRecordsForAnalysis(records: ChatRecord[]): string;
        }
      ).formatRecordsForAnalysis(records);

      expect(result).toContain('[User]: notification model text');
      expect(result).not.toContain('Background agent completed');
    });

    it('should strip a complete final tag-only context part without metadata', () => {
      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'user',
          message: {
            role: 'user',
            parts: [
              { text: 'user prompt' },
              {
                text: [
                  '<qwen:user-prompt-submit-context>',
                  'hook-only context',
                  '</qwen:user-prompt-submit-context>',
                ].join('\n'),
              },
            ],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          formatRecordsForAnalysis(records: ChatRecord[]): string;
        }
      ).formatRecordsForAnalysis(records);

      expect(result).toContain('[User]: user prompt');
      expect(result).not.toContain('hook-only context');
    });

    it('should format assistant text messages correctly', () => {
      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'assistant',
          message: {
            role: 'assistant',
            parts: [{ text: 'I can help you with that.' }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          formatRecordsForAnalysis(records: ChatRecord[]): string;
        }
      ).formatRecordsForAnalysis(records);
      expect(result).toContain('[Assistant]: I can help you with that.');
    });

    it('should format function calls correctly', () => {
      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'assistant',
          message: {
            role: 'assistant',
            parts: [{ functionCall: { name: 'read_file', args: {} } }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          formatRecordsForAnalysis(records: ChatRecord[]): string;
        }
      ).formatRecordsForAnalysis(records);
      expect(result).toContain('[Tool: read_file]');
    });

    it('should handle multiple message parts', () => {
      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'assistant',
          message: {
            role: 'assistant',
            parts: [
              { text: 'Let me check that.' },
              { functionCall: { name: 'search', args: {} } },
            ],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          formatRecordsForAnalysis(records: ChatRecord[]): string;
        }
      ).formatRecordsForAnalysis(records);
      expect(result).toContain('[Assistant]: Let me check that.');
      expect(result).toContain('[Tool: search]');
    });

    it('should handle messages without parts', () => {
      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'assistant',
          message: {
            role: 'assistant',
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          formatRecordsForAnalysis(records: ChatRecord[]): string;
        }
      ).formatRecordsForAnalysis(records);
      expect(result).not.toContain('[Assistant]:');
    });
  });

  describe('calculateStreaks', () => {
    it('should return zero streaks for empty dates array', () => {
      const result = (
        dataProcessor as unknown as {
          calculateStreaks(dates: string[]): {
            currentStreak: number;
            longestStreak: number;
            dates: string[];
          };
        }
      ).calculateStreaks([]);
      expect(result.currentStreak).toBe(0);
      expect(result.longestStreak).toBe(0);
      expect(result.dates).toEqual([]);
    });

    it('reports a historical single date as longest 1 with no current streak', () => {
      const result = (
        dataProcessor as unknown as {
          calculateStreaks(dates: string[]): {
            currentStreak: number;
            longestStreak: number;
            dates: string[];
          };
        }
      ).calculateStreaks(['2025-01-15']);
      // #6835: `currentStreak` means "the streak ending today or
      // yesterday" — a months-old date is not a current streak.
      expect(result.currentStreak).toBe(0);
      expect(result.longestStreak).toBe(1);
    });

    it('keeps longestStreak for a historical run but zeroes currentStreak', () => {
      const dates = ['2025-01-15', '2025-01-16', '2025-01-17'];
      const result = (
        dataProcessor as unknown as {
          calculateStreaks(dates: string[]): {
            currentStreak: number;
            longestStreak: number;
            dates: string[];
          };
        }
      ).calculateStreaks(dates);
      expect(result.currentStreak).toBe(0);
      expect(result.longestStreak).toBe(3);
    });

    it('reports the trailing run as current when it ends today', () => {
      const relKey = (daysAgo: number) => {
        const d = new Date();
        d.setDate(d.getDate() - daysAgo);
        return dayKey(d);
      };
      const result = (
        dataProcessor as unknown as {
          calculateStreaks(dates: string[]): {
            currentStreak: number;
            longestStreak: number;
          };
        }
      ).calculateStreaks([relKey(2), relKey(1), relKey(0)]);
      expect(result.currentStreak).toBe(3);
      expect(result.longestStreak).toBe(3);
    });

    it('still counts a streak ending yesterday as current', () => {
      const relKey = (daysAgo: number) => {
        const d = new Date();
        d.setDate(d.getDate() - daysAgo);
        return dayKey(d);
      };
      const result = (
        dataProcessor as unknown as {
          calculateStreaks(dates: string[]): {
            currentStreak: number;
            longestStreak: number;
          };
        }
      ).calculateStreaks([relKey(3), relKey(2), relKey(1)]);
      expect(result.currentStreak).toBe(3);
    });

    it('zeroes currentStreak once the trailing run ended two days ago', () => {
      const relKey = (daysAgo: number) => {
        const d = new Date();
        d.setDate(d.getDate() - daysAgo);
        return dayKey(d);
      };
      const result = (
        dataProcessor as unknown as {
          calculateStreaks(dates: string[]): {
            currentStreak: number;
            longestStreak: number;
          };
        }
      ).calculateStreaks([relKey(4), relKey(3), relKey(2)]);
      expect(result.currentStreak).toBe(0);
      expect(result.longestStreak).toBe(3);
    });

    it('should handle non-consecutive dates', () => {
      const dates = ['2025-01-15', '2025-01-17', '2025-01-18'];
      const result = (
        dataProcessor as unknown as {
          calculateStreaks(dates: string[]): {
            currentStreak: number;
            longestStreak: number;
            dates: string[];
          };
        }
      ).calculateStreaks(dates);
      expect(result.longestStreak).toBe(2); // Jan 17-18
    });

    it('should sort dates before calculating streaks', () => {
      const dates = ['2025-01-18', '2025-01-15', '2025-01-16', '2025-01-17'];
      const result = (
        dataProcessor as unknown as {
          calculateStreaks(dates: string[]): {
            currentStreak: number;
            longestStreak: number;
            dates: string[];
          };
        }
      ).calculateStreaks(dates);
      expect(result.longestStreak).toBe(4);
    });

    it('should handle duplicate dates', () => {
      const dates = ['2025-01-15', '2025-01-15', '2025-01-16'];
      const result = (
        dataProcessor as unknown as {
          calculateStreaks(dates: string[]): {
            currentStreak: number;
            longestStreak: number;
            dates: string[];
          };
        }
      ).calculateStreaks(dates);
      expect(result.longestStreak).toBeGreaterThanOrEqual(1);
    });
  });

  describe('aggregateFacetsData', () => {
    it('should return empty aggregates for empty facets array', () => {
      const result = (
        dataProcessor as unknown as {
          aggregateFacetsData(facets: SessionFacets[]): {
            satisfactionAgg: Record<string, number>;
            frictionAgg: Record<string, number>;
            primarySuccessAgg: Record<string, number>;
            outcomesAgg: Record<string, number>;
            goalsAgg: Record<string, number>;
          };
        }
      ).aggregateFacetsData([]);
      expect(result.satisfactionAgg).toEqual({});
      expect(result.frictionAgg).toEqual({});
      expect(result.primarySuccessAgg).toEqual({});
      expect(result.outcomesAgg).toEqual({});
      expect(result.goalsAgg).toEqual({});
    });

    it('should aggregate satisfaction counts', () => {
      const facets: SessionFacets[] = [
        {
          session_id: 's1',
          underlying_goal: 'test',
          goal_categories: {},
          outcome: 'fully_achieved',
          user_satisfaction_counts: { satisfied: 2, neutral: 1 },
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Test summary',
        },
        {
          session_id: 's2',
          underlying_goal: 'test2',
          goal_categories: {},
          outcome: 'mostly_achieved',
          user_satisfaction_counts: { satisfied: 1, frustrated: 2 },
          Qwen_helpfulness: 'moderately_helpful',
          session_type: 'multi_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Test summary 2',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          aggregateFacetsData(facets: SessionFacets[]): {
            satisfactionAgg: Record<string, number>;
          };
        }
      ).aggregateFacetsData(facets);
      expect(result.satisfactionAgg).toEqual({
        satisfied: 3,
        neutral: 1,
        frustrated: 2,
      });
    });

    it('should ignore zero and non-finite count values', () => {
      const facets = [
        {
          session_id: 's1',
          underlying_goal: 'test',
          goal_categories: { coding: 0, debugging: Number.NaN, testing: 2 },
          outcome: 'fully_achieved',
          user_satisfaction_counts: { satisfied: 0, happy: 1 },
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: { slow_response: Number.POSITIVE_INFINITY },
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Test summary',
        },
      ] as unknown as SessionFacets[];

      const result = (
        dataProcessor as unknown as {
          aggregateFacetsData(facets: SessionFacets[]): {
            satisfactionAgg: Record<string, number>;
            frictionAgg: Record<string, number>;
            goalsAgg: Record<string, number>;
          };
        }
      ).aggregateFacetsData(facets);

      expect(result.satisfactionAgg).toEqual({ happy: 1 });
      expect(result.frictionAgg).toEqual({});
      expect(result.goalsAgg).toEqual({ testing: 2 });
    });

    it('should ignore malformed count objects when aggregating facets', () => {
      const facets = [
        {
          session_id: 's1',
          underlying_goal: 'test',
          goal_categories: null,
          outcome: null,
          user_satisfaction_counts: null,
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: null,
          friction_detail: '',
          primary_success: null,
          brief_summary: 'Test summary',
        },
      ] as unknown as SessionFacets[];

      const result = (
        dataProcessor as unknown as {
          aggregateFacetsData(facets: SessionFacets[]): {
            satisfactionAgg: Record<string, number>;
            frictionAgg: Record<string, number>;
            primarySuccessAgg: Record<string, number>;
            outcomesAgg: Record<string, number>;
            goalsAgg: Record<string, number>;
          };
        }
      ).aggregateFacetsData(facets);

      expect(result.satisfactionAgg).toEqual({});
      expect(result.frictionAgg).toEqual({});
      expect(result.primarySuccessAgg).toEqual({});
      expect(result.goalsAgg).toEqual({});
      expect(result.outcomesAgg).toEqual({
        unclear_from_transcript: 1,
      });
    });

    it('should aggregate friction counts', () => {
      const facets: SessionFacets[] = [
        {
          session_id: 's1',
          underlying_goal: 'test',
          goal_categories: {},
          outcome: 'fully_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: { slow_response: 1, unclear_answer: 2 },
          friction_detail: 'Some friction',
          primary_success: 'none',
          brief_summary: 'Test summary',
        },
        {
          session_id: 's2',
          underlying_goal: 'test2',
          goal_categories: {},
          outcome: 'mostly_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'moderately_helpful',
          session_type: 'multi_task',
          friction_counts: { slow_response: 2 },
          friction_detail: 'More friction',
          primary_success: 'none',
          brief_summary: 'Test summary 2',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          aggregateFacetsData(facets: SessionFacets[]): {
            frictionAgg: Record<string, number>;
          };
        }
      ).aggregateFacetsData(facets);
      expect(result.frictionAgg).toEqual({
        slow_response: 3,
        unclear_answer: 2,
      });
    });

    it('should aggregate primary success excluding none', () => {
      const facets: SessionFacets[] = [
        {
          session_id: 's1',
          underlying_goal: 'test',
          goal_categories: {},
          outcome: 'fully_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'correct_code_edits',
          brief_summary: 'Test summary',
        },
        {
          session_id: 's2',
          underlying_goal: 'test2',
          goal_categories: {},
          outcome: 'mostly_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'moderately_helpful',
          session_type: 'multi_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Test summary 2',
        },
        {
          session_id: 's3',
          underlying_goal: 'test3',
          goal_categories: {},
          outcome: 'partially_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'slightly_helpful',
          session_type: 'exploration',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'good_explanations',
          brief_summary: 'Test summary 3',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          aggregateFacetsData(facets: SessionFacets[]): {
            primarySuccessAgg: Record<string, number>;
          };
        }
      ).aggregateFacetsData(facets);
      expect(result.primarySuccessAgg).toEqual({
        correct_code_edits: 1,
        good_explanations: 1,
      });
      expect(result.primarySuccessAgg['none']).toBeUndefined();
    });

    it('should aggregate outcomes', () => {
      const facets: SessionFacets[] = [
        {
          session_id: 's1',
          underlying_goal: 'test',
          goal_categories: {},
          outcome: 'fully_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Test summary',
        },
        {
          session_id: 's2',
          underlying_goal: 'test2',
          goal_categories: {},
          outcome: 'fully_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'moderately_helpful',
          session_type: 'multi_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Test summary 2',
        },
        {
          session_id: 's3',
          underlying_goal: 'test3',
          goal_categories: {},
          outcome: 'partially_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'slightly_helpful',
          session_type: 'exploration',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Test summary 3',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          aggregateFacetsData(facets: SessionFacets[]): {
            outcomesAgg: Record<string, number>;
          };
        }
      ).aggregateFacetsData(facets);
      expect(result.outcomesAgg).toEqual({
        fully_achieved: 2,
        partially_achieved: 1,
      });
    });

    it('should aggregate goal categories', () => {
      const facets: SessionFacets[] = [
        {
          session_id: 's1',
          underlying_goal: 'test',
          goal_categories: { coding: 2, debugging: 1 },
          outcome: 'fully_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Test summary',
        },
        {
          session_id: 's2',
          underlying_goal: 'test2',
          goal_categories: { coding: 1, refactoring: 3 },
          outcome: 'mostly_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'moderately_helpful',
          session_type: 'multi_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Test summary 2',
        },
      ];
      const result = (
        dataProcessor as unknown as {
          aggregateFacetsData(facets: SessionFacets[]): {
            goalsAgg: Record<string, number>;
          };
        }
      ).aggregateFacetsData(facets);
      expect(result.goalsAgg).toEqual({
        coding: 3,
        debugging: 1,
        refactoring: 3,
      });
    });
  });

  describe('analyzeSession', () => {
    it('should return null for empty records', async () => {
      const result = await (
        dataProcessor as unknown as {
          analyzeSession(records: ChatRecord[]): Promise<SessionFacets | null>;
        }
      ).analyzeSession([]);
      expect(result).toBeNull();
    });

    it('should analyze session and return facets', async () => {
      const mockFacet = {
        underlying_goal: 'Test goal',
        goal_categories: { coding: 1 },
        outcome: 'fully_achieved',
        user_satisfaction_counts: { satisfied: 1 },
        Qwen_helpfulness: 'very_helpful',
        session_type: 'single_task',
        friction_counts: {},
        friction_detail: '',
        primary_success: 'correct_code_edits',
        brief_summary: 'Test summary',
      };

      mockGenerateJson.mockResolvedValue(mockFacet);

      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'user',
          message: {
            role: 'user',
            parts: [{ text: 'Help me with code' }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      const result = await (
        dataProcessor as unknown as {
          analyzeSession(records: ChatRecord[]): Promise<SessionFacets | null>;
        }
      ).analyzeSession(records);

      expect(result).not.toBeNull();
      expect(result?.session_id).toBe('test-session');
      expect(result?.underlying_goal).toBe('Test goal');
      expect(mockGenerateJson).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'test-model',
          schema: expect.any(Object),
        }),
      );
    });

    it('should normalize malformed LLM facet fields', async () => {
      mockGenerateJson.mockResolvedValue({
        underlying_goal: ' Test goal ',
        goal_categories: { coding: 1 },
        outcome: null,
        user_satisfaction_counts: null,
        Qwen_helpfulness: 'invalid',
        session_type: null,
        friction_counts: null,
        friction_detail: null,
        primary_success: null,
        brief_summary: ' Test summary ',
      });

      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'user',
          message: {
            role: 'user',
            parts: [{ text: 'Help me with code' }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      const result = await (
        dataProcessor as unknown as {
          analyzeSession(records: ChatRecord[]): Promise<SessionFacets | null>;
        }
      ).analyzeSession(records);

      expect(result).toEqual({
        session_id: 'test-session',
        underlying_goal: 'Test goal',
        goal_categories: { coding: 1 },
        outcome: 'unclear_from_transcript',
        user_satisfaction_counts: {},
        Qwen_helpfulness: 'moderately_helpful',
        session_type: 'single_task',
        friction_counts: {},
        friction_detail: '',
        primary_success: 'none',
        brief_summary: 'Test summary',
      });
      expect(mockLogger.debug).toHaveBeenCalledWith(
        'Normalized unknown insight enum value "invalid" to fallback "moderately_helpful"',
      );
    });

    it('should normalize case-variant LLM facet fields to canonical values', async () => {
      mockGenerateJson.mockResolvedValue({
        underlying_goal: 'Test goal',
        goal_categories: { coding: 1 },
        outcome: 'FULLY_ACHIEVED',
        user_satisfaction_counts: null,
        Qwen_helpfulness: 'Very_Helpful',
        session_type: 'Multi_Task',
        friction_counts: null,
        friction_detail: null,
        primary_success: null,
        brief_summary: 'Test summary',
      });

      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'user',
          message: {
            role: 'user',
            parts: [{ text: 'Help me with code' }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      const result = await (
        dataProcessor as unknown as {
          analyzeSession(records: ChatRecord[]): Promise<SessionFacets | null>;
        }
      ).analyzeSession(records);

      expect(result).toEqual({
        session_id: 'test-session',
        underlying_goal: 'Test goal',
        goal_categories: { coding: 1 },
        outcome: 'fully_achieved',
        user_satisfaction_counts: {},
        Qwen_helpfulness: 'very_helpful',
        session_type: 'multi_task',
        friction_counts: {},
        friction_detail: '',
        primary_success: 'none',
        brief_summary: 'Test summary',
      });
    });

    it('should return null when LLM returns empty result', async () => {
      mockGenerateJson.mockResolvedValue({});

      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'user',
          message: {
            role: 'user',
            parts: [{ text: 'Help' }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      const result = await (
        dataProcessor as unknown as {
          analyzeSession(records: ChatRecord[]): Promise<SessionFacets | null>;
        }
      ).analyzeSession(records);

      expect(result).toBeNull();
    });

    it('should handle LLM errors gracefully', async () => {
      mockGenerateJson.mockRejectedValue(new Error('LLM Error'));

      const records: ChatRecord[] = [
        {
          sessionId: 'test-session',
          timestamp: new Date().toISOString(),
          type: 'user',
          message: {
            role: 'user',
            parts: [{ text: 'Help' }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      const result = await (
        dataProcessor as unknown as {
          analyzeSession(records: ChatRecord[]): Promise<SessionFacets | null>;
        }
      ).analyzeSession(records);

      expect(result).toBeNull();
    });
  });

  describe('scanChatFiles', () => {
    it('should return empty array when base directory does not exist', async () => {
      const error = new Error('Directory not found') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      mockedFs.readdir.mockRejectedValue(error);

      const result = await (
        dataProcessor as unknown as {
          scanChatFiles(
            baseDir: string,
          ): Promise<Array<{ path: string; mtime: number }>>;
        }
      ).scanChatFiles('/nonexistent');

      expect(result).toEqual([]);
    });

    it('should scan project directories and find chat files', async () => {
      mockedFs.readdir.mockResolvedValueOnce([
        'project1',
        'project2',
      ] as unknown as Awaited<ReturnType<typeof fs.readdir>>);

      mockedFs.stat.mockImplementation((path) => {
        const pathStr = String(path);
        if (pathStr.includes('project1') || pathStr.includes('project2')) {
          return Promise.resolve({
            isDirectory: () => true,
            mtimeMs: 1234567890,
          } as Awaited<ReturnType<typeof fs.stat>>);
        }
        if (pathStr.endsWith('.jsonl')) {
          return Promise.resolve({
            isDirectory: () => false,
            mtimeMs: 1234567890,
          } as Awaited<ReturnType<typeof fs.stat>>);
        }
        throw new Error('Unexpected path');
      });

      mockedFs.readdir.mockImplementation((path) => {
        const pathStr = String(path);
        if (pathStr.endsWith('chats')) {
          if (pathStr.includes('project1')) {
            return Promise.resolve([
              'chat1.jsonl',
              'chat2.jsonl',
            ] as unknown as Awaited<ReturnType<typeof fs.readdir>>);
          }
          if (pathStr.includes('project2')) {
            return Promise.resolve(['chat3.jsonl'] as unknown as Awaited<
              ReturnType<typeof fs.readdir>
            >);
          }
        }
        return Promise.resolve(
          [] as unknown as Awaited<ReturnType<typeof fs.readdir>>,
        );
      });

      const result = await (
        dataProcessor as unknown as {
          scanChatFiles(
            baseDir: string,
          ): Promise<Array<{ path: string; mtime: number }>>;
        }
      ).scanChatFiles('/base');

      expect(result).toHaveLength(3);
      const paths = result.map((r) => r.path);
      expect(paths.some((p) => p.includes('chat1.jsonl'))).toBe(true);
      expect(paths.some((p) => p.includes('chat2.jsonl'))).toBe(true);
      expect(paths.some((p) => p.includes('chat3.jsonl'))).toBe(true);
    });

    it('should skip prompt terminal ledger sidecars when scanning chat files', async () => {
      mockedFs.readdir.mockResolvedValueOnce(['project1'] as unknown as Awaited<
        ReturnType<typeof fs.readdir>
      >);

      mockedFs.stat.mockImplementation((path) => {
        const pathStr = String(path);
        if (pathStr.includes('project1') && !pathStr.includes('chats')) {
          return Promise.resolve({
            isDirectory: () => true,
            mtimeMs: 1234567890,
          } as Awaited<ReturnType<typeof fs.stat>>);
        }
        if (pathStr.endsWith('.jsonl')) {
          return Promise.resolve({
            isDirectory: () => false,
            mtimeMs: 1234567890,
          } as Awaited<ReturnType<typeof fs.stat>>);
        }
        throw new Error('Unexpected path: ' + pathStr);
      });

      const sessionId = '550e8400-e29b-41d4-a716-446655440000';
      mockedFs.readdir.mockImplementation((path) => {
        const pathStr = String(path);
        if (pathStr.endsWith('chats')) {
          return Promise.resolve([
            `${sessionId}.jsonl`,
            `${sessionId}.ledger.jsonl`,
          ] as unknown as Awaited<ReturnType<typeof fs.readdir>>);
        }
        return Promise.resolve(
          [] as unknown as Awaited<ReturnType<typeof fs.readdir>>,
        );
      });

      const result = await (
        dataProcessor as unknown as {
          scanChatFiles(
            baseDir: string,
          ): Promise<Array<{ path: string; mtime: number }>>;
        }
      ).scanChatFiles('/base');

      // The ledger sidecar is not a transcript: only the real session
      // JSONL may be selected.
      expect(result).toHaveLength(1);
      expect(result[0].path).toContain(`${sessionId}.jsonl`);
      expect(result[0].path).not.toContain('.ledger.jsonl');
    });

    it('should skip projects without chats directory', async () => {
      mockedFs.readdir.mockResolvedValueOnce([
        'project1',
        'project2',
      ] as unknown as Awaited<ReturnType<typeof fs.readdir>>);

      mockedFs.stat.mockImplementation((path) => {
        const pathStr = String(path);
        if (pathStr.includes('project1') || pathStr.includes('project2')) {
          return Promise.resolve({ isDirectory: () => true } as Awaited<
            ReturnType<typeof fs.stat>
          >);
        }
        if (pathStr.endsWith('.jsonl')) {
          return Promise.resolve({
            isDirectory: () => false,
            mtimeMs: 1234567890,
          } as Awaited<ReturnType<typeof fs.stat>>);
        }
        throw new Error('Unexpected path');
      });

      const error = new Error('No chats dir') as NodeJS.ErrnoException;
      error.code = 'ENOENT';

      mockedFs.readdir.mockImplementation((path) => {
        const pathStr = String(path);
        if (pathStr.endsWith('chats')) {
          if (pathStr.includes('project1')) {
            return Promise.resolve(['chat1.jsonl'] as unknown as Awaited<
              ReturnType<typeof fs.readdir>
            >);
          }
          if (pathStr.includes('project2')) {
            return Promise.reject(error);
          }
        }
        return Promise.resolve(
          [] as unknown as Awaited<ReturnType<typeof fs.readdir>>,
        );
      });

      const result = await (
        dataProcessor as unknown as {
          scanChatFiles(
            baseDir: string,
          ): Promise<Array<{ path: string; mtime: number }>>;
        }
      ).scanChatFiles('/base');

      expect(result).toHaveLength(1);
      expect(result[0].path).toContain('chat1.jsonl');
    });

    it('should handle file stat errors gracefully', async () => {
      mockedFs.readdir.mockResolvedValueOnce(['project1'] as unknown as Awaited<
        ReturnType<typeof fs.readdir>
      >);

      mockedFs.stat.mockImplementation((path) => {
        const pathStr = String(path);
        if (pathStr.includes('project1') && !pathStr.includes('chats')) {
          return Promise.resolve({ isDirectory: () => true } as Awaited<
            ReturnType<typeof fs.stat>
          >);
        }
        if (pathStr.endsWith('chat1.jsonl')) {
          return Promise.reject(new Error('Stat failed'));
        }
        throw new Error('Unexpected path: ' + pathStr);
      });

      mockedFs.readdir.mockImplementation((path) => {
        const pathStr = String(path);
        if (pathStr.endsWith('chats')) {
          return Promise.resolve(['chat1.jsonl'] as unknown as Awaited<
            ReturnType<typeof fs.readdir>
          >);
        }
        return Promise.resolve(
          [] as unknown as Awaited<ReturnType<typeof fs.readdir>>,
        );
      });

      const result = await (
        dataProcessor as unknown as {
          scanChatFiles(
            baseDir: string,
          ): Promise<Array<{ path: string; mtime: number }>>;
        }
      ).scanChatFiles('/base');

      // When stat fails for a file, it should be skipped but not crash
      expect(result).toEqual([]);
    });
  });

  describe('generateMetrics', () => {
    it('counts a recorded ACP Goal input and its linked result once', async () => {
      const input: ChatRecord = {
        type: 'user',
        uuid: 'goal-input',
        parentUuid: null,
        sessionId: 'session1',
        timestamp: '2025-01-15T10:00:00Z',
        cwd: '',
        version: '',
        promptId: 'goal-prompt',
        message: { role: 'user', parts: [{ text: '/goal' }] },
      };
      const result: ChatRecord = {
        ...input,
        type: 'system',
        uuid: 'goal-result',
        parentUuid: input.uuid,
        subtype: 'slash_command',
        message: undefined,
        systemPayload: {
          phase: 'result',
          rawCommand: '/goal',
          sentToModel: false,
        },
      };
      mockedReadJsonlFile.mockResolvedValue([input, result]);

      const metrics = await (
        dataProcessor as unknown as {
          generateMetrics(
            files: Array<{ path: string; mtime: number }>,
          ): Promise<unknown>;
        }
      ).generateMetrics([{ path: '/test/chat.jsonl', mtime: 1234567890 }]);

      const timestamp = new Date(input.timestamp);
      expect(metrics).toMatchObject({
        totalMessages: 1,
        heatmap: { [dayKey(timestamp)]: 1 },
        activeHours: { [timestamp.getHours()]: 1 },
      });
    });

    it('should generate metrics from chat files', async () => {
      const mockRecords: ChatRecord[] = [
        {
          sessionId: 'session1',
          timestamp: '2025-01-15T10:00:00Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'Hello' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
        {
          sessionId: 'session1',
          timestamp: '2025-01-15T10:01:00Z',
          type: 'system',
          subtype: 'slash_command',
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
        {
          sessionId: 'session1',
          timestamp: '2025-01-15T10:05:00Z',
          type: 'assistant',
          message: { role: 'assistant', parts: [{ text: 'Hi' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
        {
          sessionId: 'session1',
          timestamp: '2025-01-15T10:06:00Z',
          type: 'assistant',
          message: {
            role: 'assistant',
            parts: [{ functionCall: { name: 'read_file', args: {} } }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      mockedReadJsonlFile.mockResolvedValue(mockRecords);

      const files = [{ path: '/test/chat.jsonl', mtime: 1234567890 }];
      const result = await (
        dataProcessor as unknown as {
          generateMetrics(
            files: Array<{ path: string; mtime: number }>,
          ): Promise<unknown>;
        }
      ).generateMetrics(files);

      expect(result).toMatchObject({
        totalMessages: 2,
        totalSessions: 1,
        heatmap: expect.any(Object),
        activeHours: expect.any(Object),
        topTools: expect.any(Array),
      });
    });

    it('keeps nested Code Mode writes out of file and line totals', async () => {
      const base = {
        sessionId: 'session1',
        uuid: '',
        parentUuid: null,
        cwd: '',
        version: '',
      };
      const mockRecords: ChatRecord[] = [
        {
          ...base,
          timestamp: '2025-01-15T10:00:00Z',
          type: 'tool_result',
          toolCallResult: {
            callId: 'outer',
            resultDisplay: {
              fileName: '/workspace/direct.txt',
              fileDiff: '',
              originalContent: '',
              newContent: '',
              diffStat: {
                model_added_lines: 2,
                model_removed_lines: 0,
                model_added_chars: 0,
                model_removed_chars: 0,
                user_added_lines: 0,
                user_removed_lines: 0,
                user_added_chars: 0,
                user_removed_chars: 0,
              },
            },
          },
        },
        {
          ...base,
          timestamp: '2025-01-15T10:01:00Z',
          type: 'tool_result',
          subtype: 'code_mode_tool_result',
          toolCallResult: {
            callId: 'outer:code:1',
            resultDisplay: {
              fileName: '/workspace/nested.txt',
              fileDiff: '',
              originalContent: '',
              newContent: '',
              diffStat: {
                model_added_lines: 12,
                model_removed_lines: 2,
                model_added_chars: 0,
                model_removed_chars: 0,
                user_added_lines: 0,
                user_removed_lines: 0,
                user_added_chars: 0,
                user_removed_chars: 0,
              },
            },
          },
        },
      ];

      mockedReadJsonlFile.mockResolvedValue(mockRecords);

      const files = [{ path: '/test/chat.jsonl', mtime: 1234567890 }];
      const result = await (
        dataProcessor as unknown as {
          generateMetrics(
            files: Array<{ path: string; mtime: number }>,
          ): Promise<unknown>;
        }
      ).generateMetrics(files);

      expect(result).toMatchObject({
        totalFiles: 1,
        totalLinesAdded: 2,
        totalLinesRemoved: 0,
      });
    });

    it('counts file metrics from an enveloped tool_result display', async () => {
      const enveloped = slimToolResultDisplay({
        callId: 'enveloped',
        status: 'success' as const,
        resultDisplay: {
          fileName: '/workspace/enveloped.txt',
          fileDiff: '--- a\n+++ b\n',
          originalContent: 'a'.repeat(6_000),
          newContent: 'b'.repeat(6_000),
          diffStat: {
            model_added_lines: 7,
            model_removed_lines: 3,
            model_added_chars: 0,
            model_removed_chars: 0,
            user_added_lines: 0,
            user_removed_lines: 0,
            user_added_chars: 0,
            user_removed_chars: 0,
          },
        },
      });
      expect(
        (enveloped.resultDisplay as Record<string, unknown>)[
          '$qwenDisplayEnvelope'
        ],
      ).toBe(1);
      const mockRecords: ChatRecord[] = [
        {
          sessionId: 'session1',
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
          timestamp: '2025-01-15T10:00:00Z',
          type: 'tool_result',
          toolCallResult: enveloped,
        },
      ];
      mockedReadJsonlFile.mockResolvedValue(mockRecords);

      const result = await (
        dataProcessor as unknown as {
          generateMetrics(
            files: Array<{ path: string; mtime: number }>,
          ): Promise<unknown>;
        }
      ).generateMetrics([{ path: '/test/chat.jsonl', mtime: 1234567890 }]);

      expect(result).toMatchObject({
        totalFiles: 1,
        totalLinesAdded: 7,
        totalLinesRemoved: 3,
      });
    });

    it('reports the wall-clock time of the most recent user interaction', async () => {
      const early = '2025-01-15T09:12:00Z';
      const late = '2025-01-16T14:37:00Z';
      const mockRecords: ChatRecord[] = [
        {
          sessionId: 'session1',
          timestamp: late,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'later' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
        {
          sessionId: 'session1',
          timestamp: early,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'earlier' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      mockedReadJsonlFile.mockResolvedValue(mockRecords);

      const files = [{ path: '/test/chat.jsonl', mtime: 1234567890 }];
      const result = (await (
        dataProcessor as unknown as {
          generateMetrics(
            files: Array<{ path: string; mtime: number }>,
          ): Promise<{ latestActiveTime: string | null }>;
        }
      ).generateMetrics(files)) as { latestActiveTime: string | null };

      // Reflects the real latest timestamp's wall-clock time (in local tz),
      // regardless of input order.
      const expected = new Date(late).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
      expect(result.latestActiveTime).toBe(expected);

      // Regression: the old code derived the time from date-only heatmap keys,
      // so `new Date(key)` was UTC midnight and the time was a constant — never
      // the real activity time.
      const buggyConstant = new Date('2025-01-16').toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
      expect(result.latestActiveTime).not.toBe(buggyConstant);
    });

    it('should track tool usage correctly', async () => {
      const mockRecords: ChatRecord[] = [
        {
          sessionId: 'session1',
          timestamp: '2025-01-15T10:00:00Z',
          type: 'assistant',
          message: {
            role: 'assistant',
            parts: [{ functionCall: { name: 'read_file', args: {} } }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
        {
          sessionId: 'session1',
          timestamp: '2025-01-15T10:01:00Z',
          type: 'assistant',
          message: {
            role: 'assistant',
            parts: [{ functionCall: { name: 'read_file', args: {} } }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
        {
          sessionId: 'session1',
          timestamp: '2025-01-15T10:02:00Z',
          type: 'assistant',
          message: {
            role: 'assistant',
            parts: [{ functionCall: { name: 'write_file', args: {} } }],
          },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      mockedReadJsonlFile.mockResolvedValue(mockRecords);

      const files = [{ path: '/test/chat.jsonl', mtime: 1234567890 }];
      const result = await (
        dataProcessor as unknown as {
          generateMetrics(
            files: Array<{ path: string; mtime: number }>,
          ): Promise<{ topTools: Array<[string, number]> }>;
        }
      ).generateMetrics(files);

      expect(result.topTools).toContainEqual(['read_file', 2]);
      expect(result.topTools).toContainEqual(['write_file', 1]);
    });

    it('should handle file read errors gracefully', async () => {
      mockedReadJsonlFile.mockRejectedValue(new Error('Read failed'));

      const files = [{ path: '/test/chat.jsonl', mtime: 1234567890 }];
      const result = await (
        dataProcessor as unknown as {
          generateMetrics(
            files: Array<{ path: string; mtime: number }>,
          ): Promise<{ totalMessages: number }>;
        }
      ).generateMetrics(files);

      expect(result.totalMessages).toBe(0);
    });

    it('should call progress callback during processing', async () => {
      const mockRecords: ChatRecord[] = [
        {
          sessionId: 'session1',
          timestamp: '2025-01-15T10:00:00Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'Hello' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      mockedReadJsonlFile.mockResolvedValue(mockRecords);

      const files = [
        { path: '/test/chat1.jsonl', mtime: 1234567890 },
        { path: '/test/chat2.jsonl', mtime: 1234567891 },
      ];
      const onProgress = vi.fn();

      await (
        dataProcessor as unknown as {
          generateMetrics(
            files: Array<{ path: string; mtime: number }>,
            onProgress?: (stage: string, progress: number) => void,
          ): Promise<unknown>;
        }
      ).generateMetrics(files, onProgress);

      expect(onProgress).toHaveBeenCalled();
    });
  });

  describe('prepareCommonPromptData', () => {
    it('should prepare prompt data with all required sections', () => {
      const metrics = {
        heatmap: { '2025-01-15': 5, '2025-01-16': 3 },
        totalSessions: 10,
        totalMessages: 100,
        totalHours: 5,
        topTools: [
          ['read_file', 20],
          ['write_file', 10],
        ],
      } as unknown as Omit<InsightData, 'facets' | 'qualitative'>;

      const facets: SessionFacets[] = [
        {
          session_id: 's1',
          underlying_goal: 'Goal 1',
          goal_categories: { coding: 2, debugging: 1 },
          outcome: 'fully_achieved',
          user_satisfaction_counts: { satisfied: 2 },
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: { slow: 1 },
          friction_detail: 'Some friction detail',
          primary_success: 'correct_code_edits',
          brief_summary: 'Summary 1',
        },
      ];

      const result = (
        dataProcessor as unknown as {
          prepareCommonPromptData(
            metrics: Omit<InsightData, 'facets' | 'qualitative'>,
            facets: SessionFacets[],
          ): string;
        }
      ).prepareCommonPromptData(metrics, facets);

      expect(result).toContain('DATA:');
      expect(result).toContain('SESSION SUMMARIES:');
      expect(result).toContain('FRICTION DETAILS:');
      expect(result).toContain('Summary 1');
      expect(result).toContain('Some friction detail');
    });

    it('should filter out empty friction details', () => {
      const metrics = {
        heatmap: {},
        totalSessions: 1,
        totalMessages: 10,
        totalHours: 1,
        topTools: [],
      } as unknown as Omit<InsightData, 'facets' | 'qualitative'>;

      const facets: SessionFacets[] = [
        {
          session_id: 's1',
          underlying_goal: 'Goal 1',
          goal_categories: {},
          outcome: 'fully_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Summary 1',
        },
        {
          session_id: 's2',
          underlying_goal: 'Goal 2',
          goal_categories: {},
          outcome: 'mostly_achieved',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'moderately_helpful',
          session_type: 'multi_task',
          friction_counts: {},
          friction_detail: '   ',
          primary_success: 'none',
          brief_summary: 'Summary 2',
        },
      ];

      const result = (
        dataProcessor as unknown as {
          prepareCommonPromptData(
            metrics: Omit<InsightData, 'facets' | 'qualitative'>,
            facets: SessionFacets[],
          ): string;
        }
      ).prepareCommonPromptData(metrics, facets);

      // Check that FRICTION DETAILS section is empty or only contains whitespace
      const frictionSection =
        result.split('FRICTION DETAILS:')[1]?.split('USER INSTRUCTIONS')[0] ||
        '';
      const hasNonEmptyFrictionDetail =
        frictionSection.trim().length > 0 && frictionSection.includes('-');
      expect(hasNonEmptyFrictionDetail).toBe(false);
    });
  });

  describe('generateQualitativeInsights', () => {
    const mockMetrics = {
      totalSessions: 5,
      totalMessages: 50,
      totalHours: 2,
      heatmap: { '2025-01-15': 3 },
      topTools: [['read_file', 10]] as Array<[string, number]>,
      activeDays: 1,
      activeHours: { '10': 5 },
      totalLinesAdded: 100,
      totalLinesRemoved: 50,
      totalFiles: 10,
      streak: { currentStreak: 1, longestStreak: 1, dates: [] },
    } as unknown as Omit<InsightData, 'facets' | 'qualitative'>;

    const mockFacets: SessionFacets[] = [
      {
        session_id: 'test-1',
        underlying_goal: 'Fix bug',
        goal_categories: { debugging: 1 },
        outcome: 'fully_achieved',
        user_satisfaction_counts: { satisfied: 1 },
        Qwen_helpfulness: 'very_helpful',
        session_type: 'single_task',
        friction_counts: {},
        friction_detail: '',
        primary_success: 'correct_code_edits',
        brief_summary: 'Fixed a bug',
      },
    ];

    it('should return partial qualitative data when some LLM calls fail', async () => {
      // Schema validation rejects partial objects, so build a fully-populated
      // response — only the explicitly-rejected calls should land as undefined.
      let callIndex = 0;
      mockGenerateJson.mockImplementation(() => {
        callIndex++;
        if (callIndex % 2 === 0) {
          return Promise.reject(new Error('LLM timeout'));
        }
        return Promise.resolve({
          intro: 'test',
          impressive_workflows: [],
          areas: [],
          opportunities: [],
          friction_points: [],
          memorable_moments: [],
          improvements: [],
          interaction_style: {
            archetype: 'collaborative',
            description: 'test',
            traits: [],
          },
          at_a_glance: {
            top_strengths: [],
            common_pitfalls: [],
          },
        });
      });

      const result = await (
        dataProcessor as unknown as {
          generateQualitativeInsights(
            metrics: Omit<InsightData, 'facets' | 'qualitative'>,
            facets: SessionFacets[],
          ): Promise<
            | import('../types/QualitativeInsightTypes.js').QualitativeInsights
            | undefined
          >;
        }
      ).generateQualitativeInsights(mockMetrics, mockFacets);

      expect(result).toBeDefined();
      expect(result!.impressiveWorkflows).toBeDefined();
      expect(result!.projectAreas).toBeUndefined();
      expect(result!.futureOpportunities).toBeDefined();
      expect(result!.frictionPoints).toBeUndefined();
    });

    it('should return undefined when facets are empty', async () => {
      const result = await (
        dataProcessor as unknown as {
          generateQualitativeInsights(
            metrics: Omit<InsightData, 'facets' | 'qualitative'>,
            facets: SessionFacets[],
          ): Promise<
            | import('../types/QualitativeInsightTypes.js').QualitativeInsights
            | undefined
          >;
        }
      ).generateQualitativeInsights(mockMetrics, []);

      expect(result).toBeUndefined();
    });

    it('should return undefined when all qualitative sections are empty', async () => {
      mockGenerateJson.mockResolvedValue({});

      const result = await (
        dataProcessor as unknown as {
          generateQualitativeInsights(
            metrics: Omit<InsightData, 'facets' | 'qualitative'>,
            facets: SessionFacets[],
          ): Promise<
            | import('../types/QualitativeInsightTypes.js').QualitativeInsights
            | undefined
          >;
        }
      ).generateQualitativeInsights(mockMetrics, mockFacets);

      expect(result).toBeUndefined();
      expect(mockGenerateJson).toHaveBeenCalledTimes(8);
    });

    it('should return full qualitative data when all LLM calls succeed', async () => {
      mockGenerateJson.mockResolvedValue({ intro: 'test', areas: [] });

      const result = await (
        dataProcessor as unknown as {
          generateQualitativeInsights(
            metrics: Omit<InsightData, 'facets' | 'qualitative'>,
            facets: SessionFacets[],
          ): Promise<
            | import('../types/QualitativeInsightTypes.js').QualitativeInsights
            | undefined
          >;
        }
      ).generateQualitativeInsights(mockMetrics, mockFacets);

      expect(result).toBeDefined();
      expect(mockGenerateJson).toHaveBeenCalledTimes(8);
    });
  });

  describe('generateFacets', () => {
    it('should skip non-conversational sessions', async () => {
      const userOnlyRecords: ChatRecord[] = [
        {
          sessionId: 'user-only',
          timestamp: '2025-01-15T10:00:00Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'Hello' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      const conversationalRecords: ChatRecord[] = [
        {
          sessionId: 'conversational',
          timestamp: '2025-01-15T10:00:00Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'Hello' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
        {
          sessionId: 'conversational',
          timestamp: '2025-01-15T10:01:00Z',
          type: 'assistant',
          message: { role: 'assistant', parts: [{ text: 'Hi' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      // First file is user-only, second is conversational
      mockedReadJsonlFile
        .mockResolvedValueOnce(userOnlyRecords)
        .mockResolvedValueOnce(conversationalRecords);

      const mockFacet = {
        underlying_goal: 'Test',
        goal_categories: {},
        outcome: 'fully_achieved',
        user_satisfaction_counts: {},
        Qwen_helpfulness: 'very_helpful',
        session_type: 'single_task',
        friction_counts: {},
        friction_detail: '',
        primary_success: 'none',
        brief_summary: 'Test',
      };
      mockGenerateJson.mockResolvedValue(mockFacet);

      const files = [
        { path: '/test/user-only.jsonl', mtime: 2000 },
        { path: '/test/conversational.jsonl', mtime: 1000 },
      ];

      const result = await (
        dataProcessor as unknown as {
          generateFacets(
            files: Array<{ path: string; mtime: number }>,
            facetsOutputDir?: string,
          ): Promise<SessionFacets[]>;
        }
      ).generateFacets(files);

      // Only the conversational session should be analyzed
      expect(mockGenerateJson).toHaveBeenCalledTimes(1);
      expect(result).toHaveLength(1);
      expect(result[0].session_id).toBe('conversational');
    });

    it('should normalize cached facets before reusing them', async () => {
      const conversationalRecords: ChatRecord[] = [
        {
          sessionId: 'cached-session',
          timestamp: '2025-01-15T10:00:00Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'Hello' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
        {
          sessionId: 'cached-session',
          timestamp: '2025-01-15T10:01:00Z',
          type: 'assistant',
          message: { role: 'assistant', parts: [{ text: 'Hi' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];

      mockedReadJsonlFile.mockResolvedValue(conversationalRecords);
      mockedFs.readFile.mockResolvedValue(
        JSON.stringify({
          underlying_goal: ' Cached goal ',
          goal_categories: null,
          outcome: null,
          user_satisfaction_counts: null,
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: null,
          friction_detail: null,
          primary_success: null,
          brief_summary: ' Cached summary ',
        }),
      );

      const files = [{ path: '/test/cached-session.jsonl', mtime: 1000 }];

      const result = await (
        dataProcessor as unknown as {
          generateFacets(
            files: Array<{ path: string; mtime: number }>,
            facetsOutputDir?: string,
          ): Promise<SessionFacets[]>;
        }
      ).generateFacets(files, '/facets');

      expect(mockGenerateJson).not.toHaveBeenCalled();
      expect(result).toEqual([
        {
          session_id: 'cached-session',
          underlying_goal: 'Cached goal',
          goal_categories: {},
          outcome: 'unclear_from_transcript',
          user_satisfaction_counts: {},
          Qwen_helpfulness: 'very_helpful',
          session_type: 'single_task',
          friction_counts: {},
          friction_detail: '',
          primary_success: 'none',
          brief_summary: 'Cached summary',
        },
      ]);
      expect(mockedFs.writeFile).toHaveBeenCalledWith(
        expect.stringMatching(/[\\/]facets[\\/]cached-session\.json$/),
        JSON.stringify(result[0], null, 2),
        'utf-8',
      );
    });

    it('should reuse normalized cached facets when writeback fails', async () => {
      const conversationalRecords: ChatRecord[] = [
        {
          sessionId: 'cached-session',
          timestamp: '2025-01-15T10:00:00Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'Hello' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
        {
          sessionId: 'cached-session',
          timestamp: '2025-01-15T10:01:00Z',
          type: 'assistant',
          message: { role: 'assistant', parts: [{ text: 'Hi' }] },
          uuid: '',
          parentUuid: null,
          cwd: '',
          version: '',
        },
      ];
      const writeError = new Error('disk full');

      mockedReadJsonlFile.mockResolvedValue(conversationalRecords);
      mockedFs.readFile.mockResolvedValue(
        JSON.stringify({
          underlying_goal: 'Cached goal',
          brief_summary: 'Cached summary',
        }),
      );
      mockedFs.writeFile.mockRejectedValueOnce(writeError);

      const files = [{ path: '/test/cached-session.jsonl', mtime: 1000 }];

      const result = await (
        dataProcessor as unknown as {
          generateFacets(
            files: Array<{ path: string; mtime: number }>,
            facetsOutputDir?: string,
          ): Promise<SessionFacets[]>;
        }
      ).generateFacets(files, '/facets');

      expect(mockGenerateJson).not.toHaveBeenCalled();
      expect(result).toEqual([
        expect.objectContaining({
          session_id: 'cached-session',
          underlying_goal: 'Cached goal',
          brief_summary: 'Cached summary',
        }),
      ]);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Failed to write back normalized facet for cached-session:',
        writeError,
      );
    });
  });
});
