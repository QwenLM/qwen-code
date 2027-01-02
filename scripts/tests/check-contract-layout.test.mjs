/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  checkContractLayout,
  formatCompactOpenApiJson,
  formatContractDocument,
  formatContractLayoutError,
} from '../check-contract-layout.js';
import { CONTRACT_DOCUMENT } from '../contract-version-utils.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const LAYOUT_SCRIPT = join(REPO_ROOT, 'scripts', 'check-contract-layout.js');
const LINT_SCRIPT = join(REPO_ROOT, 'scripts', 'lint.js');
const REAL_CONTRACT = join(REPO_ROOT, CONTRACT_DOCUMENT);

function findPrettierBinDir() {
  const binName = process.platform === 'win32' ? 'prettier.cmd' : 'prettier';
  for (let dir = REPO_ROOT; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', '.bin');
    if (existsSync(join(candidate, binName))) return candidate;
    if (dirname(dir) === dir) break;
  }
  throw new Error(`Could not locate ${binName} in ancestor node_modules/.bin`);
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'contract-layout-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'contract-layout-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('formatCompactOpenApiJson folds <=80-column objects/arrays and keeps >80-column nodes expanded', () => {
  const doc = {
    scalarFits: { type: 'string', minLength: 1 },
    nestedFits: { schema: { type: 'string' } },
    shortEnum: { type: 'string', enum: ['a', 'b'] },
    exact80WithComma: { value: 'x'.repeat(42) },
    over80WithComma: { value: 'x'.repeat(44) },
    lastFits80WithoutComma: { value: 'x'.repeat(37) },
  };
  const rendered = formatCompactOpenApiJson(doc, {
    printWidth: 80,
    tabWidth: 2,
  });
  const lines = rendered.trimEnd().split('\n');
  assert.ok(
    lines.includes('  "scalarFits": { "type": "string", "minLength": 1 },'),
  );
  assert.ok(
    lines.includes('  "nestedFits": { "schema": { "type": "string" } },'),
  );
  assert.ok(
    lines.includes('  "shortEnum": { "type": "string", "enum": ["a", "b"] },'),
  );

  const exact80Line = lines.find((line) => line.includes('"exact80WithComma"'));
  assert.equal(exact80Line.length, 80);

  assert.ok(lines.includes('  "over80WithComma": {'));

  const last80Line = lines.find((line) =>
    line.includes('"lastFits80WithoutComma"'),
  );
  assert.equal(last80Line.length, 80);
});

test('array containers obey the same inlining budget as objects', () => {
  const items = (n) => Array.from({ length: n }, () => 'x');
  const inline = (n) =>
    `[${items(n)
      .map((v) => `"${v}"`)
      .join(', ')}]`;
  const lineWidth = (n) => 2 + '"items": '.length + inline(n).length + 1;

  // 5n + 12: thirteen one-character items are exactly 77 columns wide with the
  // comma, so a `<` instead of `<=` in the budget check expands this line.
  const exact = 13;
  assert.equal(lineWidth(exact), 77);

  const rendered = formatCompactOpenApiJson(
    { items: items(exact), overflows: items(exact + 1) },
    { printWidth: 77, tabWidth: 2 },
  );
  const lines = rendered.trimEnd().split('\n');

  const fitsLine = lines.find((line) => line.includes('"items":'));
  assert.equal(
    fitsLine.length,
    77,
    'a container exactly at the budget inlines',
  );
  assert.ok(lines.includes('  "overflows": ['), 'one item more expands');

  for (const line of lines) {
    assert.ok(line.length <= 77, `line exceeds 77 columns: ${line}`);
  }

  const at80 = formatCompactOpenApiJson(
    { items: items(30), overflows: items(40) },
    { printWidth: 80, tabWidth: 2 },
  );
  assert.ok(at80.includes('  "overflows": ['));
  for (const line of at80.trimEnd().split('\n')) {
    assert.ok(line.length <= 80, `line exceeds 80 columns: ${line}`);
  }
});

test('canonical form renumbers integer-like keys, not only layout', () => {
  // "90" precedes "10000" numerically but follows it lexicographically, so a
  // lexicographic sort does not produce this output.
  const rendered = formatCompactOpenApiJson(
    JSON.parse('{"r":{"10000":1,"90":2}}'),
    { printWidth: 80, tabWidth: 2 },
  );
  assert.match(rendered, /"90": 2, "10000": 1/);
});

test('repository OpenAPI contract passes 80-column layout guard with 0-byte diff', () => {
  const cli = spawnSync(process.execPath, [LAYOUT_SCRIPT], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /0-byte diff/);
});

test('rejects expanded short objects even when Prettier itself accepts them (gate liveness)', async () => {
  await withTempDirAsync(async (dir) => {
    const file = join(dir, 'contract.openapi.json');
    const expanded = `${JSON.stringify(
      {
        openapi: '3.1.0',
        info: { title: 'Test', version: '1.0.0' },
        components: {
          schemas: {
            Example: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                nested: { schema: { type: 'string' } },
              },
            },
          },
        },
      },
      null,
      2,
    )}\n`;
    writeFileSync(file, expanded, 'utf8');

    const prettier = await import('prettier');
    const prettierOutput = await prettier.format(expanded, {
      printWidth: 80,
      tabWidth: 2,
      filepath: file,
      parser: 'json',
    });
    // Prettier preserves already-expanded objects as-is; this is the regression
    // gap that check-contract-layout closes.
    assert.equal(prettierOutput, expanded);

    const check = await checkContractLayout(file, {
      prettierConfig: { printWidth: 80, tabWidth: 2 },
    });
    assert.equal(check.ok, false);
    assert.ok(check.deltaBytes > 0);
    assert.ok(check.diff && check.diff.line >= 1);

    const cli = spawnSync(process.execPath, [LAYOUT_SCRIPT, file], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(cli.status, 1, cli.stdout + cli.stderr);
    assert.match(cli.stderr, /OpenAPI 80-column layout drift detected/);

    // Compacting the same document brings it back to a 0-byte fixed point.
    const canonical = await formatContractDocument(expanded, {
      filePath: file,
      prettierConfig: { printWidth: 80, tabWidth: 2 },
    });
    writeFileSync(file, canonical, 'utf8');
    const after = await checkContractLayout(file, {
      prettierConfig: { printWidth: 80, tabWidth: 2 },
    });
    assert.equal(after.ok, true, formatContractLayoutError(after));
    assert.equal(after.deltaBytes, 0);
  });
});

test('rejects an uncompacted copy of the real OpenAPI contract', async () => {
  await withTempDirAsync(async (dir) => {
    const raw = readFileSync(REAL_CONTRACT, 'utf8');
    const target =
      '          "requestId": { "type": "string", "pattern": "^[!-~]{1,128}$" },';
    const expanded = [
      '          "requestId": {',
      '            "type": "string",',
      '            "pattern": "^[!-~]{1,128}$"',
      '          },',
    ].join('\n');
    assert.ok(
      raw.includes(target),
      'expected compact requestId line in contract',
    );
    const mutated = raw.replace(target, expanded);
    const copy = join(dir, 'managed-agent-public-api.openapi.json');
    writeFileSync(copy, mutated, 'utf8');

    const result = await checkContractLayout(copy, {
      prettierConfig: { printWidth: 80, tabWidth: 2 },
    });
    assert.equal(result.ok, false);
    assert.ok(result.deltaBytes > 0);
    assert.match(formatContractLayoutError(result), /delta: \+\d+ bytes/);
  });
});

test('a Prettier config cannot shrink the pinned column budget', async () => {
  await withTempDirAsync(async (dir) => {
    const target = join(dir, 'openapi.json');
    const doc = {
      components: {
        schemas: {
          Example: { type: 'object', properties: { id: { type: 'string' } } },
        },
      },
    };
    writeFileSync(
      target,
      formatCompactOpenApiJson(doc, { printWidth: 80, tabWidth: 2 }),
      'utf8',
    );

    const clean = await checkContractLayout(target);
    assert.equal(clean.ok, true, formatContractLayoutError(clean));

    // A config dropped next to the document must not hand back headroom.
    writeFileSync(
      join(dir, '.prettierrc.json'),
      '{ "printWidth": 78, "tabWidth": 2 }\n',
      'utf8',
    );
    const shrunk = await checkContractLayout(target);
    assert.equal(shrunk.ok, false);
    assert.match(shrunk.error, /pinned to 80 columns/);
  });
});

test('rejects invalid JSON, duplicate keys, and missing files', async () => {
  await withTempDirAsync(async (dir) => {
    const missing = join(dir, 'missing.json');
    const missingResult = await checkContractLayout(missing, {
      prettierConfig: { printWidth: 80, tabWidth: 2 },
    });
    assert.equal(missingResult.ok, false);
    assert.match(missingResult.error, /ENOENT/);

    const badJson = join(dir, 'bad.json');
    writeFileSync(badJson, '{ "broken": ', 'utf8');
    const badResult = await checkContractLayout(badJson, {
      prettierConfig: { printWidth: 80, tabWidth: 2 },
    });
    assert.equal(badResult.ok, false);
    assert.ok(badResult.error);

    const dupKeys = join(dir, 'dup.json');
    writeFileSync(dupKeys, '{ "a": 1, "a": 2 }\n', 'utf8');
    const dupResult = await checkContractLayout(dupKeys, {
      prettierConfig: { printWidth: 80, tabWidth: 2 },
    });
    assert.equal(dupResult.ok, false);
    assert.ok(dupResult.deltaBytes > 0);
  });
});

test('module import is side-effect free (import purity)', () => {
  for (const scriptPath of [LAYOUT_SCRIPT, LINT_SCRIPT]) {
    const url = pathToFileURL(scriptPath).href;
    const r = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `await import(${JSON.stringify(url)}); console.log('IMPORT-PURE');`,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /IMPORT-PURE/);
  }
});

const UNCOMPACTED_FIXTURE = [
  '{',
  '  "openapi": "3.1.0",',
  '  "info": {',
  '    "title": "Fixture Contract",',
  '    "version": "1.0.0"',
  '  },',
  '  "paths": {',
  '    "/v1/health": {',
  '      "get": {',
  '        "summary": "Health check endpoint keeping the root object wider than eighty columns"',
  '      }',
  '    }',
  '  }',
  '}',
  '',
].join('\n');

const COMPACTED_FIXTURE = [
  '{',
  '  "openapi": "3.1.0",',
  '  "info": { "title": "Fixture Contract", "version": "1.0.0" },',
  '  "paths": {',
  '    "/v1/health": {',
  '      "get": {',
  '        "summary": "Health check endpoint keeping the root object wider than eighty columns"',
  '      }',
  '    }',
  '  }',
  '}',
  '',
].join('\n');

function initFixtureRepo(dir) {
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const git = (...args) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const put = (relPath, content) => {
    const full = join(repo, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  };
  const commit = () => {
    git('add', '-A');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };

  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  put('.prettierrc.json', '{ "printWidth": 80, "tabWidth": 2 }\n');
  put('README.md', '# fixture\n');
  const baseSha = commit();
  const env = {
    ...process.env,
    PATH: `${findPrettierBinDir()}${delimiter}${process.env.PATH ?? ''}`,
  };
  return { repo, put, commit, baseSha, env };
}

test('scripts/lint.js --prettier enforces the layout guard in incremental mode', () => {
  withTempDir((dir) => {
    const { repo, put, commit, baseSha, env } = initFixtureRepo(dir);

    // Uncompacted contract passes Prettier itself, but scripts/lint.js --prettier
    // must reject it in incremental mode.
    put(CONTRACT_DOCUMENT, UNCOMPACTED_FIXTURE);
    commit();
    const incFail = spawnSync(process.execPath, [LINT_SCRIPT, '--prettier'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...env, LINT_BASE_SHA: baseSha },
      timeout: 30_000,
    });
    assert.equal(incFail.status, 1, incFail.stdout + incFail.stderr);
    assert.match(incFail.stderr, /OpenAPI 80-column layout drift detected/);

    // Compacted contract passes scripts/lint.js --prettier in incremental mode.
    put(CONTRACT_DOCUMENT, COMPACTED_FIXTURE);
    commit();
    const incPass = spawnSync(process.execPath, [LINT_SCRIPT, '--prettier'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...env, LINT_BASE_SHA: baseSha },
      timeout: 30_000,
    });
    assert.equal(incPass.status, 0, incPass.stdout + incPass.stderr);
    assert.match(incPass.stdout, /Checking OpenAPI 80-column layout/);
  });
});

test('scripts/lint.js --prettier enforces the layout guard in full mode', () => {
  withTempDir((dir) => {
    const { repo, put, commit, env } = initFixtureRepo(dir);
    const fullEnv = { ...env };
    delete fullEnv.LINT_BASE_SHA;

    // Full mode in a repo without CONTRACT_DOCUMENT passes without error.
    const fullNoContract = spawnSync(
      process.execPath,
      [LINT_SCRIPT, '--prettier'],
      { cwd: repo, encoding: 'utf8', env: fullEnv, timeout: 30_000 },
    );
    assert.equal(
      fullNoContract.status,
      0,
      fullNoContract.stdout + fullNoContract.stderr,
    );

    // Full mode passes when CONTRACT_DOCUMENT is compacted and fails when it drifts.
    put(CONTRACT_DOCUMENT, COMPACTED_FIXTURE);
    commit();
    const fullPass = spawnSync(process.execPath, [LINT_SCRIPT, '--prettier'], {
      cwd: repo,
      encoding: 'utf8',
      env: fullEnv,
      timeout: 30_000,
    });
    assert.equal(fullPass.status, 0, fullPass.stdout + fullPass.stderr);
    assert.match(fullPass.stdout, /Checking OpenAPI 80-column layout/);

    put(CONTRACT_DOCUMENT, UNCOMPACTED_FIXTURE);
    commit();
    const fullFail = spawnSync(process.execPath, [LINT_SCRIPT, '--prettier'], {
      cwd: repo,
      encoding: 'utf8',
      env: fullEnv,
      timeout: 30_000,
    });
    assert.equal(fullFail.status, 1, fullFail.stdout + fullFail.stderr);
    assert.match(fullFail.stderr, /OpenAPI 80-column layout drift detected/);
  });
});
