/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { describe, expect, it } from 'vitest';

import { StreamingToolCallParser } from './streamingToolCallParser.js';
import { TaggedThinkingParser } from './taggedThinkingParser.js';
import { TrailingThinkingTagFilter } from './trailing-thinking-tag-filter.js';

const DEFAULT_SEED = 0x5177_e11c;
const TRIALS_PER_PARSER = 240;

function resolveSeed(): number {
  const raw = process.env['QWEN_PBT_SEED'];
  if (raw === undefined || raw.trim() === '') return DEFAULT_SEED;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed)) {
    throw new Error(`Invalid QWEN_PBT_SEED: ${raw}`);
  }
  return parsed >>> 0;
}

/** Deterministic 32-bit PRNG (Mulberry32). */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Rng {
  private readonly nextFloat: () => number;

  constructor(seed: number) {
    this.nextFloat = mulberry32(seed);
  }

  int(minInclusive: number, maxInclusive: number): number {
    if (maxInclusive <= minInclusive) return minInclusive;
    return (
      minInclusive +
      Math.floor(this.nextFloat() * (maxInclusive - minInclusive + 1))
    );
  }

  bool(trueProbability = 0.5): boolean {
    return this.nextFloat() < trueProbability;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)]!;
  }
}

/**
 * Splits `input` at arbitrary UTF-16 cut offsets.
 * Duplicate offsets are preserved after sorting so empty chunks (`""`) are
 * exercised naturally, matching OpenCode's `split_at_cuts` pattern.
 */
function splitAtCuts(input: string, rawCuts: readonly number[]): string[] {
  if (input.length === 0) {
    return rawCuts.length === 0 ? [''] : Array(rawCuts.length + 1).fill('');
  }
  const mod = input.length + 1;
  const cuts = rawCuts
    .map((cut) => ((cut % mod) + mod) % mod)
    .sort((a, b) => a - b);

  const chunks: string[] = [];
  let start = 0;
  for (const end of cuts) {
    chunks.push(input.slice(start, end));
    start = end;
  }
  chunks.push(input.slice(start));
  return chunks;
}

function randomCuts(rng: Rng, length: number, maxCuts = 24): number[] {
  const count = rng.int(0, Math.min(maxCuts, Math.max(4, length + 4)));
  const cuts: number[] = [];
  for (let i = 0; i < count; i++) {
    cuts.push(rng.int(0, length));
  }
  return cuts;
}

/**
 * Splits `input` into single UTF-16 code units (deliberately tearing surrogate
 * pairs and CRLF sequences across chunk boundaries).
 */
function singleUnitCuts(input: string): number[] {
  const cuts: number[] = [];
  for (let i = 1; i < input.length; i++) {
    cuts.push(i);
  }
  return cuts;
}

/**
 * Cuts around critical delimiter positions (tags, CRLF, backslashes, quotes,
 * braces) plus duplicate cuts to inject empty chunks on boundaries.
 */
const BOUNDARY_CHARS = '<>/\r\n\\"{}[]`~';

function boundaryCuts(input: string): number[] {
  const cuts: number[] = [0, input.length];
  for (let i = 0; i < input.length; i++) {
    if (BOUNDARY_CHARS.includes(input[i]!)) {
      cuts.push(i, i + 1);
    }
  }
  return cuts;
}

/** Greedily drops cuts that are not needed to reproduce a failure. */
function shrinkCuts(
  cuts: readonly number[],
  reproduces: (candidate: readonly number[]) => boolean,
): number[] {
  let best = [...cuts].sort((a, b) => a - b);
  let improved = true;
  while (improved && best.length > 0) {
    improved = false;
    for (let i = 0; i < best.length; i++) {
      const candidate = [...best.slice(0, i), ...best.slice(i + 1)];
      if (reproduces(candidate)) {
        best = candidate;
        improved = true;
        break;
      }
    }
  }
  return best;
}

function formatFailure(details: {
  parser: string;
  seed: number;
  trial: string;
  input: unknown;
  cuts: readonly number[];
  shrunkCuts?: readonly number[];
  expected: unknown;
  actual: unknown;
}): string {
  return [
    `[${details.parser}] chunk-boundary invariance violated`,
    `seed=${details.seed} (reproduce with QWEN_PBT_SEED=${details.seed})`,
    `trial=${details.trial}`,
    `input=${JSON.stringify(details.input)}`,
    `cuts=${JSON.stringify(details.cuts)}`,
    ...(details.shrunkCuts !== undefined
      ? [`shrunkCuts=${JSON.stringify(details.shrunkCuts)}`]
      : []),
    `expected=${JSON.stringify(details.expected)}`,
    `actual=${JSON.stringify(details.actual)}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 1. TaggedThinkingParser helpers & generators
// ---------------------------------------------------------------------------

interface NormalizedThinkingOutput {
  thought: string;
  text: string;
  segments: Array<{ kind: 'thought' | 'text'; text: string }>;
  unclosedThought: boolean;
}

function normalizeThinkingParts(
  parts: readonly Part[],
  unclosedThought: boolean,
): NormalizedThinkingOutput {
  let thought = '';
  let text = '';
  const segments: Array<{ kind: 'thought' | 'text'; text: string }> = [];

  for (const part of parts) {
    const chunkText = part.text ?? '';
    if (!chunkText) continue;
    const kind: 'thought' | 'text' = part.thought ? 'thought' : 'text';
    if (kind === 'thought') {
      thought += chunkText;
    } else {
      text += chunkText;
    }
    const prev = segments[segments.length - 1];
    if (prev && prev.kind === kind) {
      prev.text += chunkText;
    } else {
      segments.push({ kind, text: chunkText });
    }
  }

  return { thought, text, segments, unclosedThought };
}

function runTaggedThinking(
  chunks: readonly string[],
): NormalizedThinkingOutput {
  const parser = new TaggedThinkingParser();
  const parts: Part[] = [];
  const lastIndex = chunks.length - 1;
  for (let i = 0; i < chunks.length; i++) {
    parts.push(...parser.parse(chunks[i]!, i === lastIndex));
  }
  return normalizeThinkingParts(parts, parser.hasUnclosedThought());
}

const TAGGED_THINKING_FRAGMENTS = [
  '',
  'plain text',
  '中文思考内容',
  'emoji 🚀🎉👨‍👩‍👧‍👦',
  '\r\n',
  '\n',
  '\r',
  '<think>',
  '</think>',
  '<thinking>',
  '</thinking>',
  '<THINK>',
  '</THINK>',
  '<Think>',
  '</Thinking>',
  '<thi',
  '</thi',
  '<think',
  '</think',
  '<<think>>',
  '<think><think>',
  '</think></thinking>',
  '<notthink>',
  '</notthink>',
  '<',
  '</',
  'a < b && c > d',
  'İstanbul',
  'İ',
  '<thin\u212a>',
] as const;

const TAGGED_THINKING_CORPUS: readonly string[] = [
  '',
  'plain answer without tags',
  '<think>internal reasoning</think>visible answer',
  '<thinking>step 1\r\nstep 2</thinking>\r\nfinal answer',
  '<think>outer <think>nested</think> tail</think>after',
  '<think></think><thinking></thinking>',
  '</think>leading close<think>inside</thinking>trailing</thinking>',
  '<THINK>中文 🚀</THINK>普通文本 🎉<Think>第二段</Thinking>完成',
  'prefix <thi',
  '<think>unclosed thought with partial </thi',
  '<<think>edge<</think>done',
  'line1\r\n<think>crlf\r\ninside</think>\r\nline2',
  'surrogate pair 😀 inside <think>🧠💡</think> end 🏁',
  '<think>malformed <think><thi</think>ok',
  'İstanbul <think>düşün</think> cevap',
  'İstanbul <THINK>düşün</THINK> cevap',
  'İstanbul <thin\u212a>x</thin\u212a> <think>ok</think>',
];

function genTaggedThinkingInput(rng: Rng): string {
  const count = rng.int(0, 10);
  let out = '';
  for (let i = 0; i < count; i++) {
    out += rng.pick(TAGGED_THINKING_FRAGMENTS);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2. TrailingThinkingTagFilter helpers & generators
// ---------------------------------------------------------------------------

interface TrailingFilterOutput {
  output: string;
  sanitizedTagName: 'think' | 'thinking' | undefined;
}

function runTrailingFilter(
  chunks: readonly string[],
  completed: boolean,
): TrailingFilterOutput {
  const filter = new TrailingThinkingTagFilter();
  let output = '';
  const lastIndex = chunks.length - 1;
  for (let i = 0; i < chunks.length; i++) {
    const isFinal = i === lastIndex;
    output += filter.parse(chunks[i]!, isFinal, isFinal && completed);
  }
  return { output, sanitizedTagName: filter.sanitizedTagName };
}

const TRAILING_FILTER_BODY_PIECES = [
  'Answer.',
  '第一行中文内容',
  'Emoji 🚀🎉 line',
  'a < b',
  'Use `code`',
  '~~~\ncode\n~~~',
  '<div>html</div>',
  '<!-- comment -->',
  '<th colspan="2">',
  '<thi',
  '<think',
  '<thinking',
  '</think>',
  '</thinking>',
  '    indented',
  '\tindented',
  'line1\r\nline2',
  'trailing cr\r',
  '',
] as const;

const TRAILING_FILTER_SUFFIXES = [
  '',
  '\n</think>',
  '\r\n</think>',
  '\n</thinking>',
  '\r\n  </thinking>  \r\n',
  '\n\t</THINK>\n',
  '\n</thi',
  '\r\n</think',
  '\n\n    </thinking>',
  '\n    </thinking>',
  '\n</think>\n</thinking>',
  '\n</thinking>' + ' '.repeat(130),
  '\n' + ' '.repeat(130) + '</thinking>',
] as const;

const TRAILING_FILTER_CORPUS: readonly string[] = [
  '',
  'plain prose only',
  'Answer.\n</think>',
  'Answer.\r\n</thinking>',
  'Answer.\nMore.\r\n</thinking>',
  '中文回答 🚀\r\n  </thinking>  \r\n',
  '\n</thinking>',
  'Answer.\n</thi',
  'The closer is </thinking>.\nAgain:\n</thinking>',
  '<!-- </thinking> -->\nTail.\n</thinking>',
  'Use ```xml\n</thinking>\n```\n</thinking>',
  'Use ~~~\nbody\n~~~\n</think>',
  'Sample:\n\n    </thinking>',
  'Sample:\n    </thinking>',
  'Sample:\n\n\t</thinking>',
  '<thi\n</thinking>',
  '<think\n</thinking>',
  '<thinking\n</thinking>',
  'Answer.\n</thinking>' + ' '.repeat(140),
  'Answer.\n' + ' '.repeat(140) + '</thinking>',
  'Line one\rabc',
  'Answer~ ~~\n</thinking>',
  'Answer.< a\n</thinking>',
  '<div>\n</thinking>',
  '😀🎉\r\n</think>\r\n',
  'İstanbul cevap\r\n</thinking>',
  'İstanbul\n</THINK>',
  'Answer.\n</thİnk>',
  'Answer.\n</thin\u212a>',
  'Answer.\n</thin\u212a>\n</thinking>',
];

function genTrailingFilterInput(rng: Rng): string {
  const parts = rng.int(0, 5);
  let body = '';
  for (let i = 0; i < parts; i++) {
    if (i > 0) {
      body += rng.pick([' ', '\n', '\r\n', '\n\n', '']);
    }
    body += rng.pick(TRAILING_FILTER_BODY_PIECES);
  }
  return body + rng.pick(TRAILING_FILTER_SUFFIXES);
}

// ---------------------------------------------------------------------------
// 3. StreamingToolCallParser helpers & generators
// ---------------------------------------------------------------------------

interface ToolCallSpec {
  index: number;
  id: string;
  name: string;
  argsJson: string;
  thoughtSignature?: string;
}

interface StreamingToolCallSnapshot {
  completed: ReturnType<StreamingToolCallParser['getCompletedToolCalls']>;
  hasIncomplete: boolean;
  hasInvalidArgs: boolean;
  hasNameless: boolean;
  hasConflict: boolean;
  hasInvalidIndex: boolean;
  states: Array<{
    index: number;
    depth: number;
    inString: boolean;
    escape: boolean;
  }>;
}

function snapshotToolCalls(
  parser: StreamingToolCallParser,
  indices: readonly number[],
): StreamingToolCallSnapshot {
  const completed = [...parser.getCompletedToolCalls()].sort(
    (a, b) => a.index - b.index,
  );
  const uniqueIndices = [...new Set(indices)].sort((a, b) => a - b);
  return {
    completed,
    hasIncomplete: parser.hasIncompleteToolCalls(),
    hasInvalidArgs: parser.hasInvalidToolCallArguments(),
    hasNameless: parser.hasNamelessToolCall(),
    hasConflict: parser.hasConflictingToolCallIdentity(),
    hasInvalidIndex: parser.hasInvalidToolCallIndex(),
    states: uniqueIndices.map((index) => ({
      index,
      ...parser.getState(index),
    })),
  };
}

function runSingleToolCall(
  spec: ToolCallSpec,
  chunks: readonly string[],
  repeatIdOnContinuation: boolean,
): StreamingToolCallSnapshot {
  const parser = new StreamingToolCallParser();
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    if (i === 0) {
      parser.addChunk(
        spec.index,
        chunk,
        spec.id,
        spec.name,
        spec.thoughtSignature,
      );
    } else {
      parser.addChunk(
        spec.index,
        chunk,
        repeatIdOnContinuation ? spec.id : undefined,
      );
    }
  }
  return snapshotToolCalls(parser, [spec.index]);
}

const TOOL_CALL_JSON_CORPUS: readonly string[] = [
  '',
  '{}',
  '{"key":"value"}',
  '{"path":"C:\\\\Users\\\\dev\\\\file.ts","quote":"say \\"hi\\"\\\\"}',
  '{"code":"if (a) { return [1, \\"}\\", \\"]\\"]; }","ok":true}',
  '{"nested":{"arr":[1,2,{"deep":[null,false,true,-3.14,1e5]}]}}',
  '{"zh":"中文参数","emoji":"🚀🎉👨‍👩‍👧‍👦","crlf":"line1\\r\\nline2"}',
  '{"spaces":"a   b\\t\\nc","empty":""}',
  '{"unicodeWs":"a\u00A0\u200B\uFEFF\u2003\u2028\u0085b"}',
  '{"multiline":"first\\nsecond\\r\\nthird","slashes":"\\\\\\\\\\\\"}',
  '{"unclosed":"truncated mid string with \\"quote',
  '{"nested":{"unclosed":[1,2,"abc',
  '{"valid":"ok","broken":}',
  '   {"padded": "whitespace"}   ',
  '[]',
  'null',
];

const JSON_STRINGS = [
  '',
  'simple',
  'with spaces  and\ttabs',
  'quote "inside" string',
  'backslash \\ and double \\\\',
  'braces {} and brackets []',
  'crlf\r\nline\nbreak',
  '中文内容',
  'emoji 🚀🎉🧠',
  'mix "\\"{[]}\\" \\\\ 🚀',
] as const;

function genJsonValue(rng: Rng, depth: number): unknown {
  if (depth >= 3) {
    const kind = rng.int(0, 4);
    if (kind === 0) return rng.pick(JSON_STRINGS);
    if (kind === 1) return rng.int(-1000, 1000);
    if (kind === 2) return rng.bool();
    if (kind === 3) return null;
    return rng.int(-100, 100) / 10;
  }

  const kind = rng.int(0, 5);
  if (kind <= 2) return genJsonValue(rng, 3);
  if (kind === 3) {
    const len = rng.int(0, 4);
    const arr: unknown[] = [];
    for (let i = 0; i < len; i++) {
      arr.push(genJsonValue(rng, depth + 1));
    }
    return arr;
  }
  const obj: Record<string, unknown> = {};
  const keys = rng.int(0, 4);
  for (let i = 0; i < keys; i++) {
    obj[`k${i}`] = genJsonValue(rng, depth + 1);
  }
  return obj;
}

function genToolArgsJson(rng: Rng): string {
  const mode = rng.int(0, 9);
  if (mode === 0) return '';
  if (mode === 1) return '{}';
  if (mode === 2) {
    const full = JSON.stringify(genJsonValue(rng, 1));
    const safeFull = full.startsWith('{') ? full : JSON.stringify({ v: full });
    const cut = rng.int(1, Math.max(1, safeFull.length - 1));
    return safeFull.slice(0, cut);
  }

  const obj: Record<string, unknown> = {};
  const count = rng.int(1, 4);
  for (let i = 0; i < count; i++) {
    obj[`field_${i}`] = genJsonValue(rng, 1);
  }
  const spacing = rng.bool(0.3) ? 2 : undefined;
  return JSON.stringify(obj, null, spacing);
}

function assertCutInvariance<T>(options: {
  parser: string;
  seed: number;
  trial: string;
  input: unknown;
  cuts: readonly number[];
  baseline: T;
  runWithCuts: (cuts: readonly number[]) => T;
}): void {
  const actual = options.runWithCuts(options.cuts);
  const expectedJson = JSON.stringify(options.baseline);
  if (JSON.stringify(actual) === expectedJson) return;

  const shrunkCuts = shrinkCuts(
    options.cuts,
    (candidate) =>
      JSON.stringify(options.runWithCuts(candidate)) !== expectedJson,
  );
  expect.fail(
    formatFailure({
      parser: options.parser,
      seed: options.seed,
      trial: options.trial,
      input: options.input,
      cuts: options.cuts,
      shrunkCuts,
      expected: options.baseline,
      actual,
    }),
  );
}

function deterministicCutSets(
  input: string,
): ReadonlyArray<readonly [string, number[]]> {
  return [
    ['single-unit', singleUnitCuts(input)],
    ['boundary', boundaryCuts(input)],
    ['empty-wrapped', [0, 0, input.length, input.length]],
  ];
}

// ---------------------------------------------------------------------------
// Property-based test suites
// ---------------------------------------------------------------------------

describe('Stream chunk-boundary invariance (PBT)', () => {
  const seed = resolveSeed();

  it('splitAtCuts preserves input verbatim and exercises empty chunks on duplicate cuts', () => {
    const sample = 'abc🚀\r\n';
    const chunks = splitAtCuts(sample, [0, 0, 3, 3, sample.length]);
    expect(chunks.join('')).toBe(sample);
    expect(chunks).toContain('');
    expect(splitAtCuts('', [0, 0])).toEqual(['', '', '']);
  });

  describe('TaggedThinkingParser', () => {
    it('matches single-chunk baseline across adversarial corpus and boundary cuts', () => {
      for (const input of TAGGED_THINKING_CORPUS) {
        const baseline = runTaggedThinking([input]);
        for (const [label, cuts] of deterministicCutSets(input)) {
          assertCutInvariance({
            parser: 'TaggedThinkingParser',
            seed,
            trial: `corpus:${label}`,
            input,
            cuts,
            baseline,
            runWithCuts: (c) => runTaggedThinking(splitAtCuts(input, c)),
          });
        }
      }
    });

    it(`preserves {thought, text} equivalence across ${TRIALS_PER_PARSER} random cut trials`, () => {
      const rng = new Rng(seed ^ 0x1111_1111);

      for (let trial = 0; trial < TRIALS_PER_PARSER; trial++) {
        const input =
          trial < TAGGED_THINKING_CORPUS.length
            ? TAGGED_THINKING_CORPUS[trial]!
            : genTaggedThinkingInput(rng);
        const cuts = randomCuts(rng, input.length);
        assertCutInvariance({
          parser: 'TaggedThinkingParser',
          seed,
          trial: `random#${trial}`,
          input,
          cuts,
          baseline: runTaggedThinking([input]),
          runWithCuts: (c) => runTaggedThinking(splitAtCuts(input, c)),
        });
      }
    });
  });

  describe('TrailingThinkingTagFilter', () => {
    it('matches single-chunk baseline across adversarial corpus and boundary cuts', () => {
      for (const completed of [true, false]) {
        for (const input of TRAILING_FILTER_CORPUS) {
          const baseline = runTrailingFilter([input], completed);
          for (const [label, cuts] of deterministicCutSets(input)) {
            assertCutInvariance({
              parser: 'TrailingThinkingTagFilter',
              seed,
              trial: `corpus:${label}:completed=${completed}`,
              input,
              cuts,
              baseline,
              runWithCuts: (c) =>
                runTrailingFilter(splitAtCuts(input, c), completed),
            });
          }
        }
      }
    });

    it(`preserves output equivalence across ${TRIALS_PER_PARSER} random cut trials`, () => {
      const rng = new Rng(seed ^ 0x2222_2222);

      for (let trial = 0; trial < TRIALS_PER_PARSER; trial++) {
        const input =
          trial < TRAILING_FILTER_CORPUS.length
            ? TRAILING_FILTER_CORPUS[trial]!
            : genTrailingFilterInput(rng);
        const completed = rng.bool(0.75);
        const cuts = randomCuts(rng, input.length);
        assertCutInvariance({
          parser: 'TrailingThinkingTagFilter',
          seed,
          trial: `random#${trial}:completed=${completed}`,
          input,
          cuts,
          baseline: runTrailingFilter([input], completed),
          runWithCuts: (c) =>
            runTrailingFilter(splitAtCuts(input, c), completed),
        });
      }
    });
  });

  describe('StreamingToolCallParser', () => {
    it('matches single-chunk baseline across adversarial JSON corpus and boundary cuts', () => {
      for (const argsJson of TOOL_CALL_JSON_CORPUS) {
        const spec: ToolCallSpec = {
          index: 0,
          id: 'call_corpus',
          name: 'test_tool',
          argsJson,
        };
        const baseline = runSingleToolCall(spec, [argsJson], false);

        for (const repeatId of [false, true]) {
          for (const [label, cuts] of deterministicCutSets(argsJson)) {
            assertCutInvariance({
              parser: 'StreamingToolCallParser',
              seed,
              trial: `corpus:${label}:repeatId=${repeatId}`,
              input: argsJson,
              cuts,
              baseline,
              runWithCuts: (c) =>
                runSingleToolCall(spec, splitAtCuts(argsJson, c), repeatId),
            });
          }
        }
      }
    });

    it(`preserves parsed tool calls across ${TRIALS_PER_PARSER} random single-call cut trials`, () => {
      const rng = new Rng(seed ^ 0x3333_3333);

      for (let trial = 0; trial < TRIALS_PER_PARSER; trial++) {
        const argsJson =
          trial < TOOL_CALL_JSON_CORPUS.length
            ? TOOL_CALL_JSON_CORPUS[trial]!
            : genToolArgsJson(rng);
        const spec: ToolCallSpec = {
          index: rng.int(0, 3),
          id: `call_${trial}`,
          name: `tool_${trial % 5}`,
          argsJson,
          thoughtSignature: rng.bool(0.25) ? `sig_${trial}` : undefined,
        };
        const repeatId = rng.bool(0.35);
        const cuts = randomCuts(rng, argsJson.length);

        assertCutInvariance({
          parser: 'StreamingToolCallParser',
          seed,
          trial: `single#${trial}:repeatId=${repeatId}`,
          input: spec,
          cuts,
          baseline: runSingleToolCall(spec, [argsJson], false),
          runWithCuts: (c) =>
            runSingleToolCall(spec, splitAtCuts(argsJson, c), repeatId),
        });
      }
    });

    it(`preserves interleaved multi-index tool calls across ${TRIALS_PER_PARSER} random trials`, () => {
      const rng = new Rng(seed ^ 0x4444_4444);

      for (let trial = 0; trial < TRIALS_PER_PARSER; trial++) {
        const callCount = rng.int(2, 4);
        const specs: ToolCallSpec[] = [];
        for (let i = 0; i < callCount; i++) {
          specs.push({
            index: i,
            id: `call_${trial}_${i}`,
            name: `fn_${i}`,
            argsJson: genToolArgsJson(rng),
            thoughtSignature: rng.bool(0.2) ? `sig_${trial}_${i}` : undefined,
          });
        }

        const baselineParser = new StreamingToolCallParser();
        for (const spec of specs) {
          baselineParser.addChunk(
            spec.index,
            spec.argsJson,
            spec.id,
            spec.name,
            spec.thoughtSignature,
          );
        }
        const indices = specs.map((s) => s.index);
        const baseline = snapshotToolCalls(baselineParser, indices);

        const queues = specs.map((spec) => {
          const cuts = randomCuts(rng, spec.argsJson.length, 16);
          return {
            spec,
            cuts,
            chunks: splitAtCuts(spec.argsJson, cuts),
            cursor: 0,
            repeatId: rng.bool(0.3),
          };
        });

        const interleavedParser = new StreamingToolCallParser();
        const active = queues.map((_, i) => i);
        while (active.length > 0) {
          const pickPos = rng.int(0, active.length - 1);
          const queueIdx = active[pickPos]!;
          const queue = queues[queueIdx]!;
          const chunk = queue.chunks[queue.cursor]!;
          if (queue.cursor === 0) {
            interleavedParser.addChunk(
              queue.spec.index,
              chunk,
              queue.spec.id,
              queue.spec.name,
              queue.spec.thoughtSignature,
            );
          } else {
            interleavedParser.addChunk(
              queue.spec.index,
              chunk,
              queue.repeatId ? queue.spec.id : undefined,
            );
          }
          queue.cursor += 1;
          if (queue.cursor >= queue.chunks.length) {
            active.splice(pickPos, 1);
          }
        }

        const actual = snapshotToolCalls(interleavedParser, indices);
        if (JSON.stringify(actual) !== JSON.stringify(baseline)) {
          expect.fail(
            formatFailure({
              parser: 'StreamingToolCallParser(interleaved)',
              seed,
              trial: `interleaved#${trial}`,
              input: specs,
              cuts: queues.flatMap((q) => q.cuts),
              expected: baseline,
              actual,
            }),
          );
        }
      }
    });

    it('preserves remapped colliding tool calls across arbitrary chunk splits', () => {
      const rng = new Rng(seed ^ 0x5555_5555);
      const firstArgs = '{"first":true}';

      const runColliding = (
        secondArgs: string,
        cuts: readonly number[],
      ): StreamingToolCallSnapshot => {
        const parser = new StreamingToolCallParser();
        parser.addChunk(0, firstArgs, 'call_first', 'first_fn');
        const chunks = splitAtCuts(secondArgs, cuts);
        for (let i = 0; i < chunks.length; i++) {
          if (i === 0) {
            parser.addChunk(0, chunks[i]!, 'call_second', 'second_fn');
          } else {
            parser.addChunk(0, chunks[i]!);
          }
        }
        return snapshotToolCalls(parser, [0, 1]);
      };

      const corpus = [
        '{"text":"hello world"}',
        '{"text":"a   b\\tc"}',
        ...TOOL_CALL_JSON_CORPUS.filter((item) => item.startsWith('{')),
      ];

      for (let trial = 0; trial < 120; trial++) {
        const secondArgs =
          trial < corpus.length ? corpus[trial]! : genToolArgsJson(rng);
        const cuts =
          trial < corpus.length
            ? [0, ...singleUnitCuts(secondArgs)]
            : randomCuts(rng, secondArgs.length);
        assertCutInvariance({
          parser: 'StreamingToolCallParser(collision-remap)',
          seed,
          trial: `collision#${trial}`,
          input: secondArgs,
          cuts,
          baseline: runColliding(secondArgs, []),
          runWithCuts: (c) => runColliding(secondArgs, c),
        });
      }
    });

    it('preserves chained 3+ collisions on index 0 and full state parity after reset()', () => {
      const rng = new Rng(seed ^ 0x6666_6666);

      for (let trial = 0; trial < 60; trial++) {
        const chainLen = trial === 0 ? 4 : rng.int(3, 5);
        const deterministicChainArgs = [
          '{"first":true}',
          '',
          '{"mid":"a\u00A0\u200B b"}',
          '{"tail":"a   b"}',
        ];
        const chain = Array.from({ length: chainLen }, (_, i) => ({
          id: `chain_${trial}_${i}`,
          name: `fn_${i}`,
          args: trial === 0 ? deterministicChainArgs[i]! : genToolArgsJson(rng),
        }));
        const indices = chain.map((_, i) => i);

        const runChain = (
          parser: StreamingToolCallParser,
          cutLists: ReadonlyArray<readonly number[]>,
        ): StreamingToolCallSnapshot => {
          for (let i = 0; i < chain.length; i++) {
            const item = chain[i]!;
            const chunks = splitAtCuts(item.args, cutLists[i]!);
            for (let j = 0; j < chunks.length; j++) {
              if (j === 0) {
                parser.addChunk(0, chunks[j]!, item.id, item.name);
              } else {
                parser.addChunk(0, chunks[j]!);
              }
            }
          }
          return snapshotToolCalls(parser, indices);
        };

        const baseline = runChain(
          new StreamingToolCallParser(),
          chain.map(() => []),
        );
        const cutLists = chain.map((item) =>
          trial === 0
            ? [0, ...singleUnitCuts(item.args)]
            : [
                ...(rng.bool(0.5) ? [0] : []),
                ...randomCuts(rng, item.args.length, 12),
              ],
        );

        // Pollute every internal field before reset() to verify complete cleanup.
        const recycled = new StreamingToolCallParser();
        recycled.addChunk(-1, '{}', 'bad', 'bad');
        recycled.addChunk(0, '{"a":1}', 'dirty_1', 'dirty_fn', 'sig');
        recycled.addChunk(0, '{"b":"unclosed\\', 'dirty_2');
        recycled.reset();

        const actual = runChain(recycled, cutLists);
        if (JSON.stringify(actual) !== JSON.stringify(baseline)) {
          expect.fail(
            formatFailure({
              parser: 'StreamingToolCallParser(chained-collision+reset)',
              seed,
              trial: `chain#${trial}`,
              input: chain,
              cuts: cutLists.flat(),
              expected: baseline,
              actual,
            }),
          );
        }
      }
    });

    it('preserves completed args under multi-call post-completion non-JSON whitespace replays', () => {
      const rng = new Rng(seed ^ 0x7777_7777);
      const wsNoise = [
        ' ',
        '\f',
        '\v',
        '\u00A0',
        '\uFEFF',
        '\u2003',
        '\u2028',
        '\u200B',
        '\u0085',
      ] as const;
      const replayNoise = [...wsNoise, '\u0005'] as const;

      for (let trial = 0; trial < 120; trial++) {
        const aArgs = { cmd: `run_${trial}`, ok: true };
        const bArgs = { path: `/tmp/f_${trial}.ts`, n: trial };
        const bJson = JSON.stringify(bArgs);
        const splitAt = rng.int(1, bJson.length - 1);
        const replayWithId = rng.bool();
        const pad = rng.pick(replayWithId ? replayNoise : wsNoise);

        const parser = new StreamingToolCallParser();
        parser.addChunk(0, JSON.stringify(aArgs), `call_${trial}_a`, 'tool_a');
        parser.addChunk(
          1,
          bJson.slice(0, splitAt),
          `call_${trial}_b`,
          'tool_b',
        );
        parser.addChunk(0, pad, replayWithId ? `call_${trial}_a` : undefined);
        parser.addChunk(0, bJson.slice(splitAt));

        expect(parser.hasInvalidToolCallArguments()).toBe(false);
        expect(parser.getCompletedToolCalls()).toEqual([
          { id: `call_${trial}_a`, name: 'tool_a', args: aArgs, index: 0 },
          { id: `call_${trial}_b`, name: 'tool_b', args: bArgs, index: 1 },
        ]);
      }
    });
  });
});
