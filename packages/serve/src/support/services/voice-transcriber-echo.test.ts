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

    // Balanced angle-bracket scanning recognizes nested generics and unions /
    // intersections inside generic arguments without union-star backtracking.
    for (const fieldType of [
      '$1: Record<string, string | null>;',
      '$1: Promise<string | null>;',
      '$1: Map<string|number, Config>;',
      '$1: Array<Foo|Bar>;',
      '$1: Box<Foo&Bar>;',
      '$1: Record<string|number, Config>;',
      '$1: Foo<Bar<Baz>>;',
      '$1: Foo<Bar<Baz | Qux>>;',
    ]) {
      expect(isKeytermEcho(interfaceVariant(fieldType), globalKeyterms)).toBe(
        true,
      );
    }

    // Isolate the nested-generic and annotated-const-arrow code paths:
    // keep transcriptRatio < 0.55 so isDirectEcho and the ratio-only branch
    // stay false and only the target code-syntax arm can return true.
    const wrappedLowRatioPrefix =
      `${globalKeyterms.split(' ').slice(0, 16).join(' ')} ` +
      Array.from({ length: 30 }, (_, i) => `fillerword${i}`).join(' ');
    expect(isKeytermEcho(wrappedLowRatioPrefix, globalKeyterms)).toBe(false);
    expect(
      isKeytermEcho(
        `${wrappedLowRatioPrefix} { alpha: Foo<Bar<Baz>>; beta: Foo<Bar<Baz>>; }`,
        globalKeyterms,
      ),
    ).toBe(true);
    expect(
      isKeytermEcho(
        `${wrappedLowRatioPrefix} { alpha: Map<string|number, Config>; beta: Promise<string | null>; }`,
        globalKeyterms,
      ),
    ).toBe(true);
    // Uses no semicolon, object pairs, or `=> {`, so only the annotated
    // const-arrow arm can trigger `hasCodeSyntax`.
    expect(
      isKeytermEcho(
        `${wrappedLowRatioPrefix} { const mapIt: Mapper = (items) => items }`,
        globalKeyterms,
      ),
    ).toBe(true);
    // Compact (no-space) 2-pair object literals must not let pair 1 consume
    // the delimiter needed by pair 2. Quoted keys isolate `objectPairRe`
    // (skipping unquoted-key `quotedAssignRe`) for both comma and semicolon
    // delimiters; the unquoted-key semicolon form pins `quotedAssignRe`.
    expect(
      isKeytermEcho(
        `${wrappedLowRatioPrefix} {"alpha":"one","beta":"two"}`,
        globalKeyterms,
      ),
    ).toBe(true);
    expect(
      isKeytermEcho(
        `${wrappedLowRatioPrefix} {"alpha":'one';"beta":'two'}`,
        globalKeyterms,
      ),
    ).toBe(true);
    expect(
      isKeytermEcho(
        `${wrappedLowRatioPrefix} {alpha:'one';beta:'two'}`,
        globalKeyterms,
      ),
    ).toBe(true);
    // Pairs without a terminating delimiter (`,` / `;` / `}`) must not match
    // `objectPairRe`, pinning the trailing lookahead against pure deletion.
    expect(
      isKeytermEcho(
        `${wrappedLowRatioPrefix} {alpha:'one' beta:'two' end}`,
        globalKeyterms,
      ),
    ).toBe(false);
    expect(
      isKeytermEcho(
        `${wrappedLowRatioPrefix} {"alpha":'one' "beta":'two' end}`,
        globalKeyterms,
      ),
    ).toBe(false);

    // Pin the 64 KiB `MAX_ECHO_GUARD_CHARS` prefix bound: code syntax inside
    // the prefix triggers `hasCodeSyntax`, whereas identical syntax pushed
    // strictly past 65,536 characters does not.
    const syntaxTail = '{ alpha: string; beta: number; }';
    expect(
      isKeytermEcho(
        `${wrappedLowRatioPrefix}${' '.repeat(1024)}${syntaxTail}`,
        globalKeyterms,
      ),
    ).toBe(true);
    expect(
      isKeytermEcho(
        `${wrappedLowRatioPrefix}${' '.repeat(65_536)}${syntaxTail}`,
        globalKeyterms,
      ),
    ).toBe(false);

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

  // ReDoS guards: every payload below carries >= 16 unique matched keyterms
  // with transcriptRatio < 0.55 so it penetrates the wrapped-echo threshold
  // and directly exercises `hasCodeSyntax`. All scanners inside `hasCodeSyntax`
  // are linear O(N), so 50k-200k hostile transcripts finish in a few ms
  // (100 ms bound leaves ~20-100x headroom while rejecting quadratic regressions).
  const hostileKeyterms = [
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
  const wrappedGuardPrefix =
    `${hostileKeyterms.split(' ').slice(0, 16).join(' ')} ` +
    Array.from({ length: 35 }, (_, i) => `padword${i}`).join(' ') +
    ' ';

  it('bounds union-star backtracking on a generic pipe chain with no terminator', () => {
    const unionChain =
      `${wrappedGuardPrefix}{ f: ` +
      Array(400).fill('Foo<Bar>').join('|') +
      ' z';
    const t0 = performance.now();
    const result = isKeytermEcho(unionChain, hostileKeyterms);
    expect(performance.now() - t0).toBeLessThan(100);
    expect(result).toBe(false);
  });

  it('bounds const-annotation backtracking on leading, trailing, and repeated prefixes', () => {
    const payloads = [
      `${wrappedGuardPrefix}{ const x: ` + ' '.repeat(20000) + ' a b',
      `${wrappedGuardPrefix}{ const x: a` + ' '.repeat(60000) + ' b',
      `${wrappedGuardPrefix}{ ` + 'const x:a '.repeat(6000) + 'z',
      `${wrappedGuardPrefix}{ ` + 'const x=< '.repeat(6000) + 'z',
      `${wrappedGuardPrefix}{ ` + 'const x=( '.repeat(6000) + 'z',
      `${wrappedGuardPrefix}{ ` + 'const x: a '.repeat(5000) + ' = () =>',
    ];
    for (const payload of payloads) {
      const t0 = performance.now();
      isKeytermEcho(payload, hostileKeyterms);
      expect(performance.now() - t0).toBeLessThan(100);
    }
  });

  it('bounds all sibling guard arms on long identifier, delimiter, and unclosed runs', () => {
    const payloads = [
      `${wrappedGuardPrefix}{` + 'a'.repeat(60000) + ' z',
      `${wrappedGuardPrefix}{ const x: a` + 'b'.repeat(200000) + ' c',
      `${wrappedGuardPrefix}{ q` + ' '.repeat(50000) + 'z',
      `${wrappedGuardPrefix}{ ` + '('.repeat(50000) + 'x',
      `${wrappedGuardPrefix}[ ` + '/'.repeat(50000) + 'x',
      `${wrappedGuardPrefix}{ ` + 'a:A< '.repeat(12000) + 'z',
      `${wrappedGuardPrefix}{ ` + "'a':A< ".repeat(8000) + 'z',
      `${wrappedGuardPrefix}{ ` + 'return ( '.repeat(7000) + 'z',
      `${wrappedGuardPrefix}{ ` + 'export default ( '.repeat(3800) + 'z',
      `${wrappedGuardPrefix}{ ` + '=()=> '.repeat(10000) + 'z',
      `${wrappedGuardPrefix}{ ` + 'a=>\n'.repeat(12000),
      `${wrappedGuardPrefix}{ ` + ' /* '.repeat(15000) + 'z',
      `${wrappedGuardPrefix}{ ` + ' // '.repeat(15000) + 'z',
      `${wrappedGuardPrefix}{ ` + '// a\n'.repeat(12000),
      `${wrappedGuardPrefix}{ ` + 'a:Ab, '.repeat(10000) + '}',
    ];
    for (const text of payloads) {
      const t0 = performance.now();
      isKeytermEcho(text, hostileKeyterms);
      expect(performance.now() - t0).toBeLessThan(100);
    }
  });
});
