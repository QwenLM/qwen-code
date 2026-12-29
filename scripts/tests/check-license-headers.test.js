/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkContent,
  checkLicenseHeaders,
  fixContent,
  needsLicenseHeader,
} from '../check-license-headers.mjs';

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const CHECK_SCRIPT = resolve(TESTS_DIR, '../check-license-headers.mjs');
const LINT_SCRIPT = resolve(TESTS_DIR, '../lint.js');

const tempDirs = [];

function createTempRepo() {
  const root = mkdtempSync(join(tmpdir(), 'license-header-check-'));
  tempDirs.push(root);
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');

  const put = (relPath, content) => {
    const abs = join(root, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  };
  const commit = (message = 'fixture') => {
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  return { root, git, put, commit };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('needsLicenseHeader', () => {
  it('targets original source and test files and honors repository exemptions', () => {
    expect(
      needsLicenseHeader('packages/web-shell/client/e2e/foo.spec.ts'),
    ).toBe(true);
    expect(needsLicenseHeader('scripts/check-license-headers.mjs')).toBe(true);
    expect(needsLicenseHeader('packages/sdk-python/src/client.py')).toBe(true);

    expect(needsLicenseHeader('packages/core/src/types.d.ts')).toBe(false);
    expect(needsLicenseHeader('packages/core/src/foo.generated.ts')).toBe(
      false,
    );
    expect(needsLicenseHeader('packages/cli/src/__snapshots__/a.ts')).toBe(
      false,
    );
    expect(needsLicenseHeader('packages/cli/test/fixtures/sample.ts')).toBe(
      false,
    );
    expect(needsLicenseHeader('packages/core/testdata/input.js')).toBe(false);
    expect(needsLicenseHeader('packages/sdk-java/src/Main.java')).toBe(false);
    expect(needsLicenseHeader('packages/sdk-java/scripts/gen.mjs')).toBe(false);
    expect(
      needsLicenseHeader('packages/managed-agent-server/tools/check.ts'),
    ).toBe(false);
    expect(
      needsLicenseHeader('packages/cua-driver/rust/crates/core/src/lib.rs'),
    ).toBe(false);
    expect(
      needsLicenseHeader('packages/cua-driver/typescript/src/index.ts'),
    ).toBe(false);
    expect(needsLicenseHeader('packages/cua-driver/python/cua/client.py')).toBe(
      false,
    );
    expect(needsLicenseHeader('third_party/lib/index.ts')).toBe(false);
    expect(needsLicenseHeader('packages/harness/src/foo.ts')).toBe(false);
    expect(needsLicenseHeader('docs/guide.md')).toBe(false);
    expect(needsLicenseHeader('package.json')).toBe(false);
  });
});

describe('checkContent', () => {
  it('accepts Qwen Team, Qwen, Qwen Code headers and legitimate third-party ports', () => {
    expect(
      checkContent(
        '/**\n * @license\n * Copyright 2026 Qwen Team\n * SPDX-License-Identifier: Apache-2.0\n */\nexport const a = 1;\n',
      ).ok,
    ).toBe(true);
    expect(
      checkContent(
        '/**\n * @license\n * Copyright 2026 Qwen\n * SPDX-License-Identifier: Apache-2.0\n */\nexport const a = 1;\n',
      ).ok,
    ).toBe(true);
    expect(
      checkContent(
        '# Copyright 2025-2026 Qwen Code\n# SPDX-License-Identifier: Apache-2.0\nprint(1)\n',
      ).ok,
    ).toBe(true);
    expect(
      checkContent(
        '/**\n * Portions Copyright 2024 Upstream Author\n * SPDX-License-Identifier: Apache-2.0\n */\nexport const a = 1;\n',
      ).ok,
    ).toBe(true);
    expect(
      checkContent(
        '/**\n * Ported from upstream v1.2\n * SPDX-License-Identifier: MIT\n */\nexport const a = 1;\n',
      ).ok,
    ).toBe(true);
    expect(
      checkContent('// Origin licence: MIT\nexport const a = 1;\n').ok,
    ).toBe(true);
  });

  it('rejects missing headers, missing SPDX, and stray Google LLC headers', () => {
    const missing = checkContent('export const a = 1;\n');
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe('missing-header');
    expect(missing.fixable).toBe(true);

    const noSpdx = checkContent(
      '// Copyright 2026 Qwen Team\nexport const a = 1;\n',
    );
    expect(noSpdx.ok).toBe(false);
    expect(noSpdx.code).toBe('missing-spdx');
    expect(noSpdx.fixable).toBe(false);

    const google = checkContent(
      '/**\n * @license\n * Copyright 2025 Google LLC\n * SPDX-License-Identifier: Apache-2.0\n */\nexport const a = 1;\n',
    );
    expect(google.ok).toBe(false);
    expect(google.code).toBe('stray-google-copyright');
    expect(google.fixable).toBe(false);

    const otherHolder = checkContent(
      '/**\n * @license\n * Copyright 2026 Alibaba Group Holding Limited\n * SPDX-License-Identifier: Apache-2.0\n */\nexport const a = 1;\n',
    );
    expect(otherHolder.ok).toBe(false);
    expect(otherHolder.code).toBe('other-holder-copyright');
    expect(otherHolder.fixable).toBe(false);
  });

  it('does not treat ordinary "Based on" prose as port attribution', () => {
    const basedOn = checkContent(
      '/**\n * Based on the ACP specification.\n */\nexport const a = 1;\n',
    );
    expect(basedOn.ok).toBe(false);
    expect(basedOn.code).toBe('missing-header');
    expect(basedOn.fixable).toBe(true);
  });

  it('treats every dated third-party notice spelling as another holder', () => {
    for (const notice of [
      'Copyright 2026 Alibaba Group Holding Limited',
      'Copyright 2019-present Acme Corp',
      'Copyright © 2026 Acme Corp',
      'Copyright (c) 2026 Acme Corp',
      'Copyright 1999 Acme Corp',
      '© 2026 Acme Corp',
      'Copyright 2020, 2026 Acme Corp',
      'Copyright Acme Corp 2026',
      'Copyright (c) Acme Corp 2026',
      'Copyright by Acme Corp 2026',
      '© Acme Corp 2026',
    ]) {
      const check = checkContent(
        `/**\n * @license\n * ${notice}\n * SPDX-License-Identifier: Apache-2.0\n */\nexport const a = 1;\n`,
      );
      expect([notice, check.code, check.fixable]).toEqual([
        notice,
        'other-holder-copyright',
        false,
      ]);
    }
  });

  it('does not mistake code text for a third-party copyright notice', () => {
    for (const body of [
      'export const re = /(c) 2024/;\nexport const a = 1;\n',
      'const copyright2020 = 1;\nexport const a = 1;\n',
      '// TODO(c) 2024: revisit this path\nexport const a = 1;\n',
    ]) {
      const check = checkContent(body);
      expect([body, check.code, check.fixable]).toEqual([
        body,
        'missing-header',
        true,
      ]);
    }
  });
});

describe('fixContent', () => {
  it('inserts the standard header while preserving shebangs and file-top pragmas', () => {
    const withShebang = fixContent(
      '#!/usr/bin/env node\nconsole.log(1);\n',
      'scripts/demo.mjs',
      2026,
    );
    expect(withShebang.changed).toBe(true);
    expect(withShebang.check.ok).toBe(true);
    expect(
      withShebang.content.startsWith(
        '#!/usr/bin/env node\n\n/**\n * @license\n * Copyright 2026 Qwen Team\n * SPDX-License-Identifier: Apache-2.0\n */\n\nconsole.log(1);\n',
      ),
    ).toBe(true);

    const withVitestPragma = fixContent(
      '// @vitest-environment jsdom\nimport { describe } from "vitest";\n',
      'packages/web-shell/client/foo.test.tsx',
      2026,
    );
    expect(withVitestPragma.changed).toBe(true);
    expect(withVitestPragma.check.ok).toBe(true);
    expect(withVitestPragma.content).toMatch(
      /^\/\/ @vitest-environment jsdom\n\n\/\*\*\n \* @license\n \* Copyright 2026 Qwen Team\n \* SPDX-License-Identifier: Apache-2\.0\n \*\/\n\nimport/,
    );

    const py = fixContent(
      'print("hi")\n',
      'packages/sdk-python/src/a.py',
      2026,
    );
    expect(py.changed).toBe(true);
    expect(py.check.ok).toBe(true);
    expect(py.content).toBe(
      '# Copyright 2026 Qwen Team\n# SPDX-License-Identifier: Apache-2.0\n\nprint("hi")\n',
    );
  });

  it('refuses to silently rewrite stray Google LLC attribution', () => {
    const original =
      '/**\n * @license\n * Copyright 2025 Google LLC\n * SPDX-License-Identifier: Apache-2.0\n */\nexport const x = 1;\n';
    const fixed = fixContent(original, 'packages/core/src/x.ts', 2026);
    expect(fixed.changed).toBe(false);
    expect(fixed.content).toBe(original);
    expect(fixed.check.ok).toBe(false);
  });

  it('refuses to prepend a Qwen header above another holder copyright', () => {
    for (const notice of [
      'Copyright 2026 Alibaba Group Holding Limited',
      'Copyright © 2019-present Acme Corp',
      'Copyright Acme Corp 2026',
    ]) {
      const original = `/**\n * @license\n * ${notice}\n * SPDX-License-Identifier: Apache-2.0\n */\nexport const x = 1;\n`;
      const fixed = fixContent(
        original,
        'packages/qwen-live/src/memory/x.ts',
        2026,
      );
      expect([notice, fixed.changed, fixed.content]).toEqual([
        notice,
        false,
        original,
      ]);
      expect(fixed.check.code).toBe('other-holder-copyright');
    }
  });
});

describe('diff-only git repository behavior', () => {
  it('ignores unmodified and modified legacy files while blocking newly added headerless files', () => {
    const { root, put, commit } = createTempRepo();
    put('packages/web-shell/client/legacy.ts', 'export const legacy = 1;\n');
    const baseSha = commit('base');

    // Modify the legacy file without adding a header (must NOT fail).
    put('packages/web-shell/client/legacy.ts', 'export const legacy = 2;\n');
    // Add a brand-new spec file without a header (MUST fail).
    put(
      'packages/web-shell/client/e2e/new-feature.spec.ts',
      "import { test } from './utils/test';\n",
    );
    commit('pr');

    const failResult = checkLicenseHeaders({ cwd: root, baseSha, ci: true });
    expect(failResult.ok).toBe(false);
    expect(failResult.checked).toEqual([
      'packages/web-shell/client/e2e/new-feature.spec.ts',
    ]);
    expect(failResult.violations.map((v) => v.file)).toEqual([
      'packages/web-shell/client/e2e/new-feature.spec.ts',
    ]);

    // Auto-fix inserts the standard header and turns the check green.
    const fixResult = checkLicenseHeaders({
      cwd: root,
      baseSha,
      fix: true,
      year: 2026,
    });
    expect(fixResult.ok).toBe(true);
    expect(fixResult.fixed).toEqual([
      'packages/web-shell/client/e2e/new-feature.spec.ts',
    ]);
    expect(
      readFileSync(
        join(root, 'packages/web-shell/client/e2e/new-feature.spec.ts'),
        'utf8',
      ),
    ).toContain('Copyright 2026 Qwen Team');

    const passResult = checkLicenseHeaders({ cwd: root, baseSha, ci: true });
    expect(passResult.ok).toBe(true);
  });

  it('checks staged added files in --staged mode and skips in CI mode without LINT_BASE_SHA', () => {
    const { root, git, put, commit } = createTempRepo();
    put('packages/core/src/base.ts', 'export const base = 1;\n');
    commit('base');

    put('packages/core/src/staged-new.ts', 'export const s = 1;\n');
    git('add', 'packages/core/src/staged-new.ts');

    const stagedRun = spawnSync(process.execPath, [CHECK_SCRIPT, '--staged'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(stagedRun.status).toBe(1);
    expect(stagedRun.stderr).toContain('packages/core/src/staged-new.ts');
    expect(stagedRun.stderr).toContain('npm run fix:license-headers');

    const noBaseCi = spawnSync(
      process.execPath,
      [LINT_SCRIPT, '--license-headers'],
      {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, LINT_BASE_SHA: '', BASE_SHA: '' },
      },
    );
    expect(noBaseCi.status).toBe(0);
    expect(noBaseCi.stdout).toContain(
      'Skipping added-file license header check',
    );
  });

  it('reports untracked files inside a brand-new directory in local default mode', () => {
    const { root, put, commit } = createTempRepo();
    put('packages/core/src/tracked/base.ts', 'export const base = 1;\n');
    commit('base');
    put('packages/core/src/newdir/new-file.ts', 'export const added = 1;\n');

    const result = checkLicenseHeaders({ cwd: root, year: 2026 });
    expect(result.violations.map((v) => v.file)).toEqual([
      'packages/core/src/newdir/new-file.ts',
    ]);
  });

  it('counts a renamed legacy headerless file as newly added', () => {
    const { root, git, put, commit } = createTempRepo();
    put('packages/core/src/legacy.ts', 'export const legacy = 1;\n');
    const baseSha = commit('base');
    git('mv', 'packages/core/src/legacy.ts', 'packages/core/src/moved.ts');
    commit('rename');

    const result = checkLicenseHeaders({ cwd: root, baseSha, ci: true });
    expect(result.violations.map((v) => v.file)).toEqual([
      'packages/core/src/moved.ts',
    ]);
  });

  it('counts a staged renamed legacy headerless file as newly added', () => {
    const { root, git, put, commit } = createTempRepo();
    put('packages/core/src/legacy.ts', 'export const legacy = 1;\n');
    commit('base');
    git('mv', 'packages/core/src/legacy.ts', 'packages/core/src/moved.ts');

    const result = checkLicenseHeaders({ cwd: root, staged: true });
    expect(result.violations.map((v) => v.file)).toEqual([
      'packages/core/src/moved.ts',
    ]);
  });
});
