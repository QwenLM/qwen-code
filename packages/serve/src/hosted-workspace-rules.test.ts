/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Script } from 'node:vm';
import type { Part } from '@google/genai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  ConditionalRulesRegistry,
  parseRuleFile,
} from '@qwen-code/qwen-code-core/config/rulesDiscovery.js';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { HostedWorkspaceRules } from './hosted-workspace-rules.js';

const LIMIT = 64 * 1024;
const NOT_SHOWN = 'Rules not shown because of the context limit: ';
const TOO_SLOW = 'Rules not used because checking them takes too long: ';
const sessionKey = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  sessionId: '550e8400-e29b-41d4-a716-446655440000',
};
let root: string;
let session: ManagedSession;
let opened = 0;

const openSession = (
  create?: Parameters<typeof openManagedSession>[0]['create'],
) =>
  openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: `worker-${++opened}`,
    activationLeaseDurationMs: 60_000,
    create,
  });

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'hosted-rules-'));
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  session = await openSession({
    definitionRef: await resources.publish(
      'managed-definition',
      Buffer.from('{}'),
    ),
    rootSnapshotRef: await resources.publish(
      'managed-root',
      Buffer.from('null'),
    ),
    createdBy: 'test',
  });
});

afterEach(async () => {
  await session.close();
  await rm(root, { recursive: true, force: true });
});

const file = (name: string, text: string) => ({
  name: `.qwen/rules/${name}.md`,
  text,
});
const scoped = (name: string, paths: string, body: string) =>
  file(name, `---\npaths: ${JSON.stringify([paths])}\n---\n${body}`);
const shown = (name: string, body: string) =>
  `--- Rule from: .qwen/rules/${name}.md ---\n${body}\n--- End of Rule from: .qwen/rules/${name}.md ---`;

const publish = (files: ReadonlyArray<{ name: string; text: string }>) =>
  session.resources.publish(
    'managed-workspace-rules',
    Buffer.from(JSON.stringify({ files })),
  );
const open = async (files: ReadonlyArray<{ name: string; text: string }>) =>
  HostedWorkspaceRules.open(await publish(files), session);

function batch(
  ...calls: Array<[name: string, args: Record<string, unknown>, error?: string]>
): [Part[], Part[]] {
  return [
    calls.map(([name, args], index) => ({
      functionCall: { id: `call-${index}`, name, args },
    })),
    calls.map(([name, , error], index) => ({
      functionResponse: {
        id: `call-${index}`,
        name,
        response: error ? { error } : { output: 'ok' },
      },
    })),
  ];
}
const read = (file_path: string) => batch(['read_file', { file_path }]);
const at = (directory: string) => vi.fn(async () => directory);
const saved = async () => {
  const state = session.authority.domainRecord('rules_state');
  return state
    ? JSON.parse((await session.resources.read(state.recordRef)).toString())
    : undefined;
};

it('shows baseline rules at once and a conditional rule after a matching call', async () => {
  const rules = await open([
    file('base', 'BASE<!-- hidden -->'),
    file('described', '---\ndescription: d\n---\nDESCRIBED'),
    file('empty', '<!-- only a comment -->'),
    scoped('sql', 'queries/**/*.sql', 'SQL'),
    scoped('web', 'web/**', 'WEB'),
  ]);
  expect(rules.baseline).toBe(
    `${shown('base', 'BASE')}\n\n${shown('described', 'DESCRIBED')}`,
  );
  expect(rules.active).toBe('');

  const directory = at('.');
  await rules.activate(...read('README.md'), directory);
  expect(rules.active).toBe('');
  expect(await saved()).toBeUndefined();

  await rules.activate(...read('queries/report.sql'), directory);
  expect(rules.active).toBe(shown('sql', 'SQL'));
  expect(await saved()).toMatchObject({
    revision: 1,
    active: ['.qwen/rules/sql.md'],
  });

  // The same call again, as after a crash, and another file save nothing new.
  await rules.activate(...read('queries/report.sql'), directory);
  await rules.activate(...read('queries/other.sql'), directory);
  expect((await saved()).revision).toBe(1);

  // Without an inactive rule left there is nothing to ask the Broker for.
  await rules.activate(...read('web/index.ts'), directory);
  expect(rules.active).toBe(`${shown('sql', 'SQL')}\n\n${shown('web', 'WEB')}`);
  directory.mockClear();
  await rules.activate(...read('web/index.ts'), directory);
  expect(directory).not.toHaveBeenCalled();
});

it.each<[string, string, ReturnType<typeof batch>]>([
  ['read_file', '.', batch(['read_file', { file_path: 'queries/a.sql' }])],
  ['write_file', '.', batch(['write_file', { file_path: './queries/a.sql' }])],
  ['edit', '.', batch(['edit', { file_path: 'docs/../queries/a.sql' }])],
  ['a glob pattern', '.', batch(['glob', { pattern: 'queries/*.sql' }])],
  [
    'a glob root with its pattern',
    '.',
    batch(['glob', { path: 'queries/', pattern: '**/*.sql' }]),
  ],
  [
    'a Session directory',
    'queries',
    batch(['read_file', { file_path: 'a.sql' }]),
  ],
  [
    'a path above the Session directory',
    'docs/guide',
    batch(['read_file', { file_path: '../../queries/a.sql' }]),
  ],
  [
    'one successful call of a batch',
    '.',
    batch(
      ['read_file', { file_path: 'missing.md' }, 'not found'],
      ['read_file', { file_path: 'queries/a.sql' }],
    ),
  ],
])('activates a rule from %s', async (_name, directory, [calls, results]) => {
  const rules = await open([scoped('sql', 'queries/**/*.sql', 'SQL')]);
  await rules.activate(calls, results, at(directory));
  expect(rules.active).toBe(shown('sql', 'SQL'));
});

it.each<[string, ReturnType<typeof batch>, boolean?]>([
  [
    'a failed call',
    batch(['read_file', { file_path: 'queries/a.sql' }, 'not found']),
  ],
  [
    'a call without a result',
    [batch(['read_file', { file_path: 'queries/a.sql' }])[0], []],
  ],
  [
    'a Shell command',
    batch(['run_shell_command', { command: 'cat queries/a.sql' }]),
  ],
  ['an MCP tool', batch(['mcp__db__read', { file_path: 'queries/a.sql' }])],
  [
    'a truncated result',
    batch(['read_file', { file_path: 'tool-result://queries/a.sql' }]),
  ],
  [
    'an extension file',
    batch([
      'read_file',
      { file_path: 'queries/a.sql', extension_source: { extensionId: 'e' } },
    ]),
  ],
  ['an absolute path', batch(['read_file', { file_path: '/queries/a.sql' }])],
  [
    'a path outside the project',
    batch(['read_file', { file_path: '../queries/a.sql' }]),
    true,
  ],
  ['the project root', batch(['glob', { path: '.' }]), true],
])('does not count %s', async (_name, [calls, results], asks = false) => {
  const rules = await open([scoped('all', '**', 'ALL')]);
  const directory = at('.');
  await rules.activate(calls, results, directory);
  expect(rules.active).toBe('');
  expect(await saved()).toBeUndefined();
  expect(directory).toHaveBeenCalledTimes(asks ? 1 : 0);
});

it('keeps the active rules and their order when another Harness opens the Session', async () => {
  const files = [
    scoped('a', 'a/**', 'A'),
    scoped('b', 'b/**', 'B'),
    scoped('c', 'c/**', 'C'),
  ];
  const ref = await publish(files);
  const first = await HostedWorkspaceRules.open(ref, session);
  await first.activate(...read('b/x'), at('.'));
  // Two rules that match in one batch are one record, in the order of names.
  await first.activate(
    ...batch(['read_file', { file_path: 'c/x' }], ['glob', { path: 'a/x' }]),
    at('.'),
  );
  const order = ['b', 'a', 'c'].map((name) => `.qwen/rules/${name}.md`);
  expect(await saved()).toMatchObject({ revision: 2, active: order });

  await session.close();
  session = await openSession();
  const second = await HostedWorkspaceRules.open(ref, session);
  expect(second.active).toBe(first.active);
  await second.activate(...read('c/x'), at('.'));
  expect((await saved()).revision).toBe(2);
});

it('leaves out whole rules that do not fit and names them', async () => {
  // Each part has a separator, and both lines of names have their room.
  const rest =
    LIMIT -
    Buffer.byteLength(NOT_SHOWN + TOO_SLOW + shown('a', 'A') + shown('b', '')) -
    4 * 2;
  const fits = `${'规'.repeat(rest / 3)}${'x'.repeat(rest % 3)}`;
  expect((await open([file('a', 'A'), file('b', fits)])).baseline).toBe(
    `${shown('a', 'A')}\n\n${shown('b', fits)}`,
  );
  expect(
    (await open([file('a', 'A'), file('b', `${fits}x`), file('c', 'C')]))
      .baseline,
  ).toBe(
    `${shown('a', 'A')}\n\n${shown('c', 'C')}\n\n${NOT_SHOWN}.qwen/rules/b.md`,
  );

  // Active rules have a limit of their own, taken in the order of activation.
  const rules = await open([
    file('base', 'x'.repeat(LIMIT / 2)),
    scoped('large', 'l/**', 'x'.repeat(LIMIT - 400)),
    scoped('more', 'm/**', 'y'.repeat(400)),
    scoped('small', 's/**', 'S'),
  ]);
  await rules.activate(...read('l/x'), at('.'));
  await rules.activate(...read('m/x'), at('.'));
  await rules.activate(...read('s/x'), at('.'));
  expect(rules.active).toBe(
    `${shown('large', 'x'.repeat(LIMIT - 400))}\n\n${shown('small', 'S')}\n\n${NOT_SHOWN}.qwen/rules/more.md`,
  );
  expect(rules.baseline).not.toContain(NOT_SHOWN);
});

/** A glob that keeps its regular expression busy for hours. */
const blocking = `${'*a'.repeat(12)}*b`;

it('keeps the layers within the limit when they name many rules', async () => {
  const name = (index: number) => `${'规'.repeat(78)}${100 + index}`;
  const rules = await open(
    Array.from({ length: 128 }, (_, index) =>
      index < 64
        ? file(name(index), 'x'.repeat(4_000))
        : scoped(name(index), index < 70 ? blocking : '*', 'x'),
    ),
  );
  await rules.activate(...read('a'.repeat(100)), at('.'));
  expect(rules.baseline).toContain(NOT_SHOWN);
  expect(rules.baseline).toContain(TOO_SLOW);
  expect(Buffer.byteLength(rules.baseline)).toBeLessThanOrEqual(LIMIT);
  expect(Buffer.byteLength(rules.active)).toBeLessThanOrEqual(LIMIT);
});

it('reserves only names in the rendered layer and clamps overflowing notices to 64 KiB', async () => {
  const longName = (prefix: string, index: number) =>
    `${prefix}-${'r'.repeat(220)}-${String(index).padStart(3, '0')}`;
  const baselineFiles = Array.from({ length: 8 }, (_, index) =>
    file(longName('base', index), 'B'.repeat(5_000)),
  );
  const conditionalFiles = [
    scoped(longName('act', 0), 'target/**', 'A'.repeat(20 * 1024)),
    scoped(longName('act', 1), 'target/**', 'C'.repeat(20 * 1024)),
    ...Array.from({ length: 118 }, (_, index) =>
      scoped(longName('cond', index), `never-${index}/**`, 'N'),
    ),
  ];
  const rules = await open([...baselineFiles, ...conditionalFiles]);
  // All 8 baseline rules fit when unrelated conditional rule names are not reserved.
  expect(rules.baseline).not.toContain(NOT_SHOWN);
  expect(Buffer.byteLength(rules.baseline)).toBeLessThanOrEqual(LIMIT);
  for (let index = 0; index < 8; index++) {
    expect(rules.baseline).toContain(longName('base', index));
  }
  // Both 20 KiB active rules fit (~41 KiB) when inactive conditional names are not reserved.
  await rules.activate(...read('target/index.ts'), at('.'));
  expect(rules.active).not.toContain(NOT_SHOWN);
  expect(rules.active).toContain('A'.repeat(20 * 1024));
  expect(rules.active).toContain('C'.repeat(20 * 1024));
  expect(Buffer.byteLength(rules.active)).toBeLessThanOrEqual(LIMIT);
});

/** Runs a task and returns its time and the longest time it blocked the process. */
async function timed(task: () => Promise<unknown>) {
  let last = performance.now();
  let blocked = 0;
  const beat = () => {
    blocked = Math.max(blocked, performance.now() - last);
    last = performance.now();
  };
  const timer = setInterval(beat, 1);
  const started = last;
  await task();
  beat();
  clearInterval(timer);
  return { total: performance.now() - started, blocked };
}

it('stops globs that would block the process, names their rules and uses the others', async () => {
  const names = Array.from({ length: 100 }, (_, index) => `hostile-${index}`);
  const rules = await open([
    ...names.map((name) => scoped(name, blocking, 'HOSTILE')),
    scoped('star', '*', 'STAR'),
  ]);
  const { total, blocked } = await timed(() =>
    rules.activate(...read('a'.repeat(200)), at('.')),
  );
  // The limits are 1,000 ms and 100 ms. The rest is room for a busy machine.
  expect(total).toBeLessThan(5_000);
  expect(blocked).toBeLessThan(total / 2);
  expect(rules.active).toBe(shown('star', 'STAR'));
  expect(rules.baseline).toBe(
    TOO_SLOW + names.map((name) => `.qwen/rules/${name}.md`).join(', '),
  );
  // They are not tried again.
  const directory = at('.');
  await rules.activate(...read('a'.repeat(200)), directory);
  expect(directory).not.toHaveBeenCalled();
});

it('names a rule that cannot be read in time when the Session opens', async () => {
  const rules = await open([
    // Larger than the server allows, so that it is slow on every machine.
    file('slow', '<!--'.repeat(64_000)),
    scoped('sql', '**/*.sql', 'SQL'),
    file('base', 'BASE'),
  ]);
  expect(rules.baseline).toBe(
    `${shown('base', 'BASE')}\n\n${TOO_SLOW}.qwen/rules/slow.md`,
  );
  await rules.activate(...read('a.sql'), at('.'));
  expect(rules.active).toBe(shown('sql', 'SQL'));
});

it('gives a rule a second try after a stall of the machine', async () => {
  const rules = await open([
    scoped('all', '*', 'ALL'),
    scoped('sql', '*.sql', 'SQL'),
  ]);
  const run = vi.spyOn(Script.prototype, 'runInContext');
  run.mockImplementationOnce(() => {
    // Longer than all tries together may take.
    const end = performance.now() + 1_100;
    while (performance.now() < end);
    throw new Error('Script execution timed out after 5ms');
  });
  await rules.activate(...read('a.sql'), at('.'));
  expect(run).toHaveBeenCalledTimes(3);
  run.mockRestore();
  expect(rules.active).toBe(`${shown('all', 'ALL')}\n\n${shown('sql', 'SQL')}`);
  expect(rules.baseline).toBe('');
});

it('activates nothing when the active rules cannot be saved', async () => {
  const rules = await open([scoped('sql', '*.sql', 'SQL')]);
  const commit = vi
    .spyOn(session.authority, 'commitDomainRecord')
    .mockRejectedValueOnce(new Error('store unavailable'));
  await expect(rules.activate(...read('a.sql'), at('.'))).rejects.toThrow(
    'store unavailable',
  );
  expect(rules.active).toBe('');
  commit.mockRestore();
  await rules.activate(...read('a.sql'), at('.'));
  expect(rules.active).toBe(shown('sql', 'SQL'));
});

it('refuses a stored record that is not a set of rules', async () => {
  const ref = await session.resources.publish(
    'managed-workspace-rules',
    Buffer.from('{"files":[{"name":"a"}]}'),
  );
  await expect(HostedWorkspaceRules.open(ref, session)).rejects.toThrow(
    'Stored Workspace rules are invalid.',
  );
});

it('matches the same files as the rules of the CLI', async () => {
  const patterns = [
    '**/*.ts',
    'src/**',
    'src/*.ts',
    '*.md',
    '{src,test}/**/*.{ts,tsx}',
    '!src/**',
    '.github/**',
    '**/.*',
    'src/',
    './src/a.ts',
    '[ab]/?.ts',
    '',
  ];
  const paths = [
    'a.ts',
    'src/a.ts',
    'src/deep/b.tsx',
    'README.md',
    'docs/README.md',
    '.github/workflows/ci.yml',
    '.env',
    'a/b.ts',
    'src',
    'src/',
    './src/a.ts',
    'src/../a.ts',
    '../a.ts',
    '.',
  ];
  let matches = 0;
  for (const pattern of patterns)
    for (const target of paths) {
      const rule = scoped('rule', pattern, 'RULE');
      const local = await new ConditionalRulesRegistry(
        [parseRuleFile(rule.text, rule.name)!],
        root,
      ).matchAndConsume(path.resolve(root, target));
      const hosted = await open([rule]);
      // Every combination starts without a saved activation.
      vi.spyOn(session.authority, 'commitDomainRecord').mockResolvedValueOnce(
        undefined as never,
      );
      await hosted.activate(...read(target), at('.'));
      vi.restoreAllMocks();
      expect([pattern, target, hosted.active]).toEqual([
        pattern,
        target,
        pattern === '' ? '' : (local ?? ''),
      ]);
      if (local) matches++;
    }
  expect(matches).toBeGreaterThan(20);
});
