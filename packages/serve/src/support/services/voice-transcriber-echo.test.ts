/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { performance } from 'node:perf_hooks';
import { isKeytermEcho } from './voice-transcriber.js';

describe('voice-transcriber keyterm echo', () => {
  it('drops code-wrapped keyterm hallucinations while keeping normal technical speech', () => {
    const globalKeyterms = [
      'Qwen',
      'MCP',
      'grep',
      'regex',
      'localhost',
      'codebase',
      'TypeScript',
      'JavaScript',
      'JSON',
      'YAML',
      'OAuth',
      'webhook',
      'gRPC',
      'dotfiles',
      'subagent',
      'worktree',
      'stdout',
      'stderr',
      'async',
      'await',
      'API',
      'CLI',
      'npm',
      'pnpm',
      'commit',
      'rebase',
      'refactor',
      'endpoint',
      'middleware',
      'schema',
      'tokenizer',
    ].join(' ');

    const wrappedCodeHallucination = [
      "export const getMCPGrepRegex = () => ['localhost', 'codebase'];",
      "const dotfiles = ['TypeScript', 'JavaScript', 'JSON', 'YAML', 'OAuth'];",
      "const subagentWorktree = ['subagent', 'worktree'];",
      "const stdout = ['stdout', 'stderr'];",
      "const tools = ['async', 'await', 'API', 'CLI', 'npm', 'pnpm'];",
      "const gitFlow = ['commit', 'rebase', 'refactor', 'endpoint', 'middleware', 'schema'];",
      "const tokenizer = ['tokenizer'];",
    ].join('\n');
    expect(isKeytermEcho(wrappedCodeHallucination, globalKeyterms)).toBe(true);

    const normalSpeech =
      'Please refactor the TypeScript middleware endpoint to handle async OAuth schema validation and then commit the changes to this worktree.';
    expect(isKeytermEcho(normalSpeech, globalKeyterms)).toBe(false);

    expect(
      isKeytermEcho('async '.repeat(20) + 'please check this', globalKeyterms),
    ).toBe(false);

    const smallKeyset = Array.from({ length: 15 }, (_, i) => `term${i}`).join(
      ' ',
    );
    const twelveMatchedWithFiller =
      Array.from({ length: 12 }, (_, i) => `term${i}`).join(' ') +
      ' extra filler words here';
    expect(isKeytermEcho(twelveMatchedWithFiller, smallKeyset)).toBe(false);

    const mediumKeyset = Array.from({ length: 20 }, (_, i) => `term${i}`).join(
      ' ',
    );
    const elevenMatchedWithFiller =
      Array.from({ length: 11 }, (_, i) => `term${i}`).join(' ') +
      ' extra filler words here';
    expect(isKeytermEcho(elevenMatchedWithFiller, mediumKeyset)).toBe(false);

    const belowRatio =
      'We updated grep regex json yaml oauth webhook grpc dotfiles subagent worktree stdout stderr async in the migration guide today.';
    expect(isKeytermEcho(belowRatio, globalKeyterms)).toBe(false);

    const denseTechnicalDictation =
      'In this TypeScript codebase we use async await with JSON and YAML, npm and pnpm for dependencies, then commit and rebase before we refactor the API endpoint middleware schema and tokenizer.';
    expect(isKeytermEcho(denseTechnicalDictation, globalKeyterms)).toBe(false);
    const longTechnicalParagraph = `${denseTechnicalDictation} We spent the afternoon reviewing the deployment checklist, updating the runbook, assigning owners for each rollout step, and confirming that the customer migration window still starts on Monday morning.`;
    expect(isKeytermEcho(longTechnicalParagraph, globalKeyterms)).toBe(false);
    expect(
      isKeytermEcho(
        `${denseTechnicalDictation} Use { and } when writing objects.`,
        globalKeyterms,
      ),
    ).toBe(false);
    for (const suffix of [
      ' Use { and } when writing objects: see the schema.',
      " Use '{' and '}' when writing objects.",
      " Review the plan: [step one] and 'next' items.",
      " Use { and } for objects: 'TypeScript' is the schema.",
      " Use { and } with note: 'TypeScript' and label: 'JSON'.",
      " Use { and } and She said: 'hello' and he replied: 'world'.",
      " Use { and } where x = 'alpha' and y = 'beta'.",
      ' Use { and } and the arrow => notation.',
      " Use { and } and note: 'TypeScript';",
      " Note: 'TypeScript'; tag: 'JSON';",
      ' Use { and }\nstatus: ready;',
      ' Use { and }\nstatus: ready;\nowner: team;',
      ' Use { and } and see https://example.com; it explains the schema.',
      " Use { and } with note: 'TypeScript', label: 'JSON', end.",
      ' Use { and } and write (items) => results.',
      ' Use { and } with key: string and value: number.',
      ' Use { and } with key: string;',
      ' Use { and } with key: string, value: number, end.',
      ' Use { and } with key: TermId, value: UserId, end.',
      ' Use { and } with key: string | value: number;',
      ' Use { and } see foo//bar;',
      " Use { and } with 'note': 'TypeScript', 'label': 'JSON', end.",
      ' Use { and } const arrow => result.',
      ' Use { and }\nmemo: draft;\ntemp: note;',
      ' {\n  qwen: string;\n}',
      ' Use { and } with status: Ready, owner: Team and stuff.',
      ' Use { status: Ready, owner: Team } and stuff.',
      ' Use { and } and write (items) => results;',
    ]) {
      expect(
        isKeytermEcho(`${denseTechnicalDictation}${suffix}`, globalKeyterms),
      ).toBe(false);
    }
    expect(
      isKeytermEcho(
        `${denseTechnicalDictation} Note: 'TypeScript' and schema: 'YAML'.`,
        globalKeyterms,
      ),
    ).toBe(false);
    const arrowHallucination = [
      'const mapIt = (items) => {',
      "  return ['Qwen', 'MCP', 'grep', 'regex', 'localhost', 'codebase', 'TypeScript', 'JavaScript', 'JSON', 'YAML', 'OAuth', 'webhook', 'gRPC', 'dotfiles'];",
      '  // generated manifest metadata placeholder draft record entry value temp',
      '};',
    ].join('\n');
    expect(isKeytermEcho(arrowHallucination, globalKeyterms)).toBe(true);

    const tsInterfaceHallucination = [
      'interface KeytermConfig {',
      '  items: string[];',
      "  qwen: 'mcp'; grep: 'regex'; localhost: 'codebase';",
      "  typescript: 'javascript'; json: 'yaml'; oauth: 'webhook';",
      "  grpc: 'dotfiles'; subagent: 'worktree'; stdout: 'stderr';",
      '  // generated manifest metadata placeholder draft record entry',
      '  // value constant default note field temp copy marker sample',
      '}',
    ].join('\n');
    expect(isKeytermEcho(tsInterfaceHallucination, globalKeyterms)).toBe(true);
    const scaffoldHallucination = [
      "import { KeytermSet } from './types';",
      'export function buildKeytermManifest(): KeytermSet {',
      '  const generated = 0;',
      "  const qwen = ['qwen', 'mcp', 'grep', 'regex', 'localhost', 'codebase'];",
      "  const web = ['typescript', 'javascript', 'json', 'yaml', 'oauth', 'webhook', 'grpc'];",
      "  const repo = ['dotfiles', 'subagent', 'worktree', 'stdout', 'stderr', 'async', 'await'];",
      "  const tools = ['api', 'cli', 'npm', 'pnpm', 'commit', 'rebase', 'refactor'];",
      "  const extra = ['endpoint', 'middleware', 'schema', 'tokenizer'];",
      '  const draft = 0;',
      '  const record = 0;',
      '  const entry = 0;',
      '  const value = 0;',
      '  const temp = 0;',
      '  return { generated, qwen, web, repo, tools, extra };',
      '}',
    ].join('\n');
    expect(isKeytermEcho(scaffoldHallucination, globalKeyterms)).toBe(true);
    const unquotedInterfaceHallucination = [
      'interface KeytermRegistry {',
      ...globalKeyterms
        .split(' ')
        .slice(0, 15)
        .map((k) => `  ${k.toLowerCase()}: string;`),
      '}',
    ].join('\n');
    expect(isKeytermEcho(unquotedInterfaceHallucination, globalKeyterms)).toBe(
      true,
    );
    expect(
      isKeytermEcho(
        `{\n  qwen: string;\n  grep: string;\n} ${denseTechnicalDictation}`,
        globalKeyterms,
      ),
    ).toBe(true);
    expect(
      isKeytermEcho(
        `{ ${denseTechnicalDictation} note: 'TypeScript'; tag: 'JSON'; }`,
        globalKeyterms,
      ),
    ).toBe(true);
    const semicolonCommentHallucination = [
      '{',
      '  // generated qwen; mcp; grep; regex; localhost; codebase; typescript; javascript;',
      '  // manifest json; yaml; oauth; webhook; grpc; dotfiles; subagent; worktree;',
      '  // placeholder draft record entry value constant default note field temp copy marker sample',
      '}',
    ].join('\n');
    expect(isKeytermEcho(semicolonCommentHallucination, globalKeyterms)).toBe(
      true,
    );
    const jsonManifestHallucination = [
      '{',
      '  "generated": "manifest placeholder draft record entry value constant default note field temp copy marker sample alpha beta gamma",',
      '  "qwen": "mcp", "grep": "regex", "localhost": "codebase",',
      '  "typescript": "javascript", "json": "yaml", "oauth": "webhook",',
      '  "grpc": "dotfiles", "subagent": "worktree", "stdout": "stderr",',
      '}',
    ].join('\n');
    expect(isKeytermEcho(jsonManifestHallucination, globalKeyterms)).toBe(true);
    const interfaceVariant = (field: string) =>
      unquotedInterfaceHallucination.replace(/(\w+): string;/g, (_, k) =>
        field.replace('$1', k as string),
      );
    const constArrowExpr = arrowHallucination.replace(
      '(items) => {\n  return',
      '(items) => items.map((item) => item.trim());\n  return',
    );
    for (const transcript of [
      arrowHallucination.replace('(items) =>', 'items =>'),
      arrowHallucination.replace(
        'const mapIt = (items) => {',
        'export default items => {',
      ),
      constArrowExpr,
      constArrowExpr.replace('const ', 'let '),
      constArrowExpr.replace('const ', 'var '),
      constArrowExpr.replace('const mapIt =', 'function mapIt() { return'),
      constArrowExpr.replace(
        'const mapIt = (items) =>',
        'export default (items) =>',
      ),
      constArrowExpr.replace(
        'const mapIt = (items) =>',
        'const mapIt = async (items) =>',
      ),
      constArrowExpr.replace(
        'const mapIt = (items) =>',
        'values.filter((entry) =>',
      ),
      constArrowExpr.replace(
        'const mapIt = (items) =>',
        'const handlers = { map: (items) =>',
      ),
      constArrowExpr.replace(
        'const mapIt = (items) =>',
        'const mapIt: Mapper = (items) =>',
      ),
      constArrowExpr.replace(
        'const mapIt = (items) =>',
        'const id = <T>(items: T) =>',
      ),
      'function mapIt(qwen, mcp, grep, regex, localhost, codebase, typescript, javascript, json, yaml, oauth, webhook, grpc, dotfiles) { return items => items; }\n// generated manifest metadata placeholder draft record entry value temp',
      'function mapIt(qwen, mcp, grep, regex, localhost, codebase, typescript, javascript, json, yaml, oauth, webhook, grpc, dotfiles) { return (items) => items }\n// generated manifest metadata placeholder draft record entry value temp',
      constArrowExpr.replace('trim());', 'trim())'),
      constArrowExpr.replace(
        '(items) => items.map((item) => item.trim());',
        'items => items.trim()',
      ),
      constArrowExpr.replace(
        '(items) => items.map((item) => item.trim());',
        '(items) =>\n    items.trim();',
      ),
      constArrowExpr.replace(
        'const mapIt = (items) => items.map((item) => item.trim());',
        'export default items => items.trim();',
      ),
      constArrowExpr.replace(
        'const mapIt = (items) => items.map((item) => item.trim());',
        'export default async (items) => items.trim();',
      ),
      arrowHallucination.replace(
        'const mapIt = (items) => {',
        'values.filter(entry => {',
      ),
      'function mapIt(qwen, mcp, grep, regex, localhost, codebase, typescript, javascript, json, yaml, oauth, webhook, grpc, dotfiles) { return async (items) => items }\n// generated manifest metadata placeholder draft record entry value temp',
      unquotedInterfaceHallucination.replace(/\n/g, ' '),
      unquotedInterfaceHallucination.replace(/;$/gm, ','),
      unquotedInterfaceHallucination.replace(
        '  qwen: string;\n  mcp: string;\n',
        '  qwen: string;\n  nested: { mcp: string; }\n',
      ),
      unquotedInterfaceHallucination.replace(
        /(\w+): string;/g,
        (_, k) => `${k as string}: Config,`,
      ),
      unquotedInterfaceHallucination
        .replace(/(\w+): string;/g, (_, k) => `${k as string}: Config,`)
        .replace('worktree: Config,', 'worktree: string;'),
      unquotedInterfaceHallucination.replace(
        /(\w+): string;/g,
        (_, k) => `'${k as string}': Config,`,
      ),
      interfaceVariant('$1?: string;'),
      interfaceVariant('readonly $1: string;'),
      interfaceVariant('$1: Record<string, string>;'),
      interfaceVariant('$1: string | null;'),
      interfaceVariant('$1: Record<string, string> | null;'),
      interfaceVariant('$1: TermId | null;'),
      interfaceVariant('"$1": string;'),
      interfaceVariant('$1: readonly string[];'),
      interfaceVariant('$1: readonly Config[];'),
      interfaceVariant('$1: TermId;'),
      interfaceVariant('$1: Date;'),
      interfaceVariant('$1: Config;'),
      jsonManifestHallucination.replace(/"([a-z]+)":/g, '$1:'),
      "const payload = {}; qwen: 'mcp'; grep: 'regex'; localhost: 'codebase'; typescript: 'javascript'; json: 'yaml'; oauth: 'webhook'; grpc: 'dotfiles'; subagent: 'worktree'; const generated manifest metadata placeholder draft record entry value constant default note field temp copy marker sample = 0;",
      `${denseTechnicalDictation} const items = ['TypeScript', 'JSON'];`,
      '{/* generated qwen; mcp; grep; regex; localhost; codebase; typescript; javascript; manifest json; yaml; oauth; webhook; grpc; dotfiles; subagent; worktree; placeholder draft record entry value constant default note field temp copy marker sample; */}',
    ]) {
      expect(isKeytermEcho(transcript, globalKeyterms)).toBe(true);
    }

    // Union-in-generic recall trade-off: excluding | and & from the generic
    // body defuses the union-star exponential but means a union *inside* the
    // brackets no longer matches. Pin these as explicit negatives so the
    // trade-off is intentional rather than silent (nested generics and outer
    // unions above still match).
    for (const fieldType of [
      '$1: Map<string|number, Config>;',
      '$1: Array<Foo|Bar>;',
      '$1: Box<Foo&Bar>;',
      '$1: Record<string|number, Config>;',
    ]) {
      expect(isKeytermEcho(interfaceVariant(fieldType), globalKeyterms)).toBe(
        false,
      );
    }

    const floorKeyset = Array.from({ length: 31 }, (_, i) => `term${i}`).join(
      ' ',
    );
    const matched14 = Array.from({ length: 14 }, (_, i) => `term${i}`).join(
      ' ',
    );
    const filler = (count: number) =>
      Array.from({ length: count }, (_, i) => `fillerword${i}`).join(' ');
    expect(isKeytermEcho(`${matched14} ${filler(11)}`, floorKeyset)).toBe(true);
    expect(isKeytermEcho(`${matched14} ${filler(12)}`, floorKeyset)).toBe(
      false,
    );
  });

  // ReDoS guards: the echo regexes run on raw ASR content before any ratio
  // gate, so a code-shaped hallucination (or hostile endpoint) must not stall
  // the shared serve event loop. Pre-fix these shapes were superlinear (~x4 per
  // doubling; ~0.7-1.5 s warm at the sizes below, far worse cold). Post-fix they
  // are ~0.1-1 ms, so a 100 ms bound discriminates even on a warm runner while
  // leaving ~100x headroom for load.
  it('bounds union-star backtracking on a generic pipe chain with no terminator', () => {
    const keyterms = 'foo bar baz qux const x a b';
    const unionChain = '{ f: ' + Array(24).fill('Foo<Bar>').join('|') + ' z';
    const t0 = performance.now();
    const result = isKeytermEcho(unionChain, keyterms);
    expect(performance.now() - t0).toBeLessThan(100);
    expect(result).toBe(true);
    // Nested generics carry no union operator inside the brackets and must
    // still be recognized after the generic body excluded | and &.
    expect(
      isKeytermEcho(
        '{ a: Foo<Bar<Baz>>; b: Foo<Bar<Baz>>; }',
        'foo bar baz a b',
      ),
    ).toBe(true);
  });

  it('bounds const-annotation backtracking on leading and trailing whitespace runs', () => {
    const keyterms = 'foo bar baz qux const x a b';
    const leading = '{ const x: ' + ' '.repeat(2000) + ' a b';
    let t0 = performance.now();
    isKeytermEcho(leading, keyterms);
    expect(performance.now() - t0).toBeLessThan(100);
    // The trailing half (whitespace *inside* the annotation body) was the
    // surviving quadratic path after a leading-only anchor.
    const trailing = '{ const x: a' + ' '.repeat(20000) + ' b';
    t0 = performance.now();
    isKeytermEcho(trailing, keyterms);
    expect(performance.now() - t0).toBeLessThan(100);
    // A genuine annotated const arrow is still detected.
    expect(
      isKeytermEcho(
        "{ const mapIt: Mapper = (items) => items; qwen: 'mcp'; grep: 'regex'; }",
        'qwen mcp grep regex mapit mapper items const',
      ),
    ).toBe(true);
  });

  it('bounds the sibling guard arms on long identifier / whitespace / delimiter runs', () => {
    const keyterms = 'a b c d q x z const foo bar';
    const payloads = [
      'a b c d {' + 'a'.repeat(50000) + ' z',
      '{ const x: a' + 'b'.repeat(200000) + ' c',
      'q' + ' '.repeat(50000) + 'z a b c',
      '{ a b c d ' + '('.repeat(50000) + 'x',
      '[ a b c d ' + '/'.repeat(50000) + 'x',
    ];
    for (const text of payloads) {
      const t0 = performance.now();
      isKeytermEcho(text, keyterms);
      expect(performance.now() - t0).toBeLessThan(100);
    }
  });
});
