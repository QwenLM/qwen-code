/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAllow, runCli } from '../session-scan-split-audit.mjs';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

describe('session-scan split audit CLI', () => {
  // --json and the printed report exist only in main(), so they are exercised
  // through the real entry point. The monolith is a real crate file at HEAD,
  // which keeps the fixture independent of the split's own history.
  const MONOLITH_PATH = 'packages/core/vendor/session-scan/src/json.rs';
  const cliCrate = (lines) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'split-audit-cli-'));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'json.rs'), lines.join('\n'));
    return dir;
  };
  const spawnCli = (dir, extra = []) =>
    spawnSync(
      process.execPath,
      [
        path.join(repoRoot, 'scripts/session-scan-split-audit.mjs'),
        '--monolith',
        'HEAD',
        '--monolith-path',
        MONOLITH_PATH,
        '--crate-dir',
        dir,
        ...extra,
      ],
      { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
  const forwardAllow = JSON.parse(
    fs.readFileSync(
      path.join(repoRoot, 'scripts/session-scan-split-audit.allow.json'),
      'utf8',
    ),
  );
  const isForward = (e) =>
    forwardAllow.some((f) => JSON.stringify(f) === JSON.stringify(e));
  const headJson = () =>
    spawnSync('git', ['show', `HEAD:${MONOLITH_PATH}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }).stdout.split('\n');

  it('emits line-free records and an exit status from the CLI in --json mode', () => {
    const lines = headJson();
    const dirs = [];
    try {
      const clean = cliCrate(lines);
      dirs.push(clean);
      // Pin the loader against the file on disk: comparing it with itself
      // would stay green if the default root broke and both sides returned [].
      const shipped = JSON.parse(
        fs.readFileSync(
          path.join(repoRoot, 'scripts/session-scan-split-audit.allow.json'),
          'utf8',
        ),
      );
      expect(shipped.length).toBeGreaterThan(0);
      expect(loadAllow()).toEqual(shipped);

      const ok = spawnCli(clean, ['--json']);
      expect(ok.status).toBe(0);
      expect(JSON.parse(ok.stdout)).toEqual({
        findings: [],
        used: [],
        unused: shipped,
      });

      const i = lines.findIndex((l) => l.trim().startsWith('///'));
      expect(i).toBeGreaterThan(-1);
      const drifted = cliCrate(lines.filter((_, k) => k !== i));
      dirs.push(drifted);
      const bad = spawnCli(drifted, ['--json']);
      expect(bad.status).toBe(1);
      const report = JSON.parse(bad.stdout);
      // One lost doc line: the multiset deficit and the item's stack drift.
      expect(report.findings).toHaveLength(2);
      const payload = {
        'line-multiset': ['missing'],
        'attribute-stack': ['stack'],
        'fn-body': ['body'],
        'import-name': [],
        order: [],
      };
      for (const r of report.findings)
        expect(Object.keys(r).sort()).toEqual(
          ['file', 'key', 'kind', ...payload[r.kind]].sort(),
        );
      expect(report.findings).toContainEqual({
        kind: 'line-multiset',
        key: lines[i].trim(),
        file: null,
        missing: 1,
      });
      // `file` is the only module discriminator the two-checkout comparison
      // has, so it must survive as the bare basename, not become null.
      expect(
        report.findings.some(
          (r) => r.kind === 'attribute-stack' && r.file === 'json.rs',
        ),
      ).toBe(true);
    } finally {
      for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('reports which exemptions applied and warns about the ones that did not', () => {
    // Exercise runCli against a real one-commit git repo with its own allow
    // file so --monolith loads exemptions, applies exactly one, and warns on
    // the rest without depending on outer-repo git history depth.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'split-audit-repo-'));
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_CONFIG_GLOBAL: '/dev/null',
    };
    const git = (args) => {
      const r = spawnSync('git', args, {
        cwd: root,
        env: gitEnv,
        encoding: 'utf8',
      });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    };
    try {
      const applied = {
        kind: 'line',
        key: '// Stale section note.',
        reason: 'deliberate rewrite',
      };
      const unused = {
        kind: 'line',
        key: '// Never matched.',
        reason: 'unused control',
      };
      fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
      fs.mkdirSync(path.join(root, 'crate/src'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'scripts/session-scan-split-audit.allow.json'),
        JSON.stringify([applied, unused]),
      );
      fs.writeFileSync(
        path.join(root, 'mono.rs'),
        ['// Stale section note.', 'fn ok() -> usize {', '    1', '}'].join(
          '\n',
        ),
      );
      fs.writeFileSync(
        path.join(root, 'crate/src/json.rs'),
        ['pub(crate) fn ok() -> usize {', '    1', '}'].join('\n'),
      );
      git(['init', '-q']);
      git(['add', 'mono.rs']);
      git([
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-q',
        '-m',
        'monolith',
      ]);

      const args = [
        '--monolith',
        'HEAD',
        '--monolith-path',
        'mono.rs',
        '--crate-dir',
        path.join(root, 'crate'),
      ];
      const jsonOut = [];
      const jsonErr = [];
      const jsonCode = runCli([...args, '--json'], {
        root,
        stdout: (s) => jsonOut.push(s),
        stderr: (s) => jsonErr.push(s),
      });
      expect(jsonCode).toBe(0);
      expect(JSON.parse(jsonOut.join('\n'))).toEqual({
        findings: [],
        used: [applied],
        unused: [unused],
      });

      const humanOut = [];
      const humanErr = [];
      const humanCode = runCli(args, {
        root,
        stdout: (s) => humanOut.push(s),
        stderr: (s) => humanErr.push(s),
      });
      expect(humanCode).toBe(0);
      expect(humanOut.join('\n')).toContain('1 reasoned exemption(s) applied');
      expect(humanErr.join('\n')).toContain('unused allow entry');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not apply monolith exemptions during a --monolith-dir reverse run', () => {
    // The shipped allow file excuses post-split rewrites against the pre-split
    // monolith (including fn parse_key). A reverse crate-to-crate run must NOT
    // load it, otherwise an upstream attribute added to fn parse_key that a
    // merge drops would be silently waived.
    const lines = headJson();
    const keyIdx = lines.findIndex((l) =>
      l.includes('pub(crate) fn parse_key(&mut self)'),
    );
    expect(keyIdx).toBeGreaterThan(-1);
    const baseline = fs.mkdtempSync(
      path.join(os.tmpdir(), 'split-audit-rev-base-'),
    );
    const crate = cliCrate([
      ...lines,
      '#[inline]',
      'fn unrelated_branch_helper() {}',
    ]);
    const cleanCrate = cliCrate(lines);
    try {
      const upstreamWithInline = [
        ...lines.slice(0, keyIdx),
        '    #[inline]',
        ...lines.slice(keyIdx),
      ];
      fs.writeFileSync(
        path.join(baseline, 'json.rs'),
        upstreamWithInline.join('\n'),
      );
      // Pin the invariant directly: a root that carries ONLY the forward
      // allow file must still report the dropped upstream attribute. Going
      // through the repo root would instead exercise the reverse list, which
      // legitimately names parse_key's own deliberate rewrite.
      const forwardOnlyRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), 'split-audit-fwd-root-'),
      );
      fs.mkdirSync(path.join(forwardOnlyRoot, 'scripts'), { recursive: true });
      fs.copyFileSync(
        path.join(repoRoot, 'scripts/session-scan-split-audit.allow.json'),
        path.join(
          forwardOnlyRoot,
          'scripts/session-scan-split-audit.allow.json',
        ),
      );
      let badOut = '';
      const badCode = runCli(
        ['--monolith-dir', baseline, '--crate-dir', crate, '--json'],
        {
          root: forwardOnlyRoot,
          stdout: (l) => {
            badOut += l;
          },
          stderr: () => {},
        },
      );
      fs.rmSync(forwardOnlyRoot, { recursive: true, force: true });
      expect(badCode).toBe(1);
      const report = JSON.parse(badOut);
      expect(report.used).toEqual([]);
      expect(
        report.findings.some(
          (r) =>
            r.kind === 'attribute-stack' &&
            r.key === 'fn parse_key' &&
            r.file === 'json.rs',
        ),
      ).toBe(true);

      // Identical crate-to-crate reverse run is clean with zero unused noise.
      // An empty root keeps the repo's own reverse list out of the ledger.
      fs.writeFileSync(path.join(baseline, 'json.rs'), lines.join('\n'));
      const emptyRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), 'split-audit-empty-root-'),
      );
      const okErr = [];
      const okCode = runCli(
        ['--monolith-dir', baseline, '--crate-dir', cleanCrate],
        {
          root: emptyRoot,
          stdout: () => {},
          stderr: (l) => okErr.push(l),
        },
      );
      fs.rmSync(emptyRoot, { recursive: true, force: true });
      expect(okCode).toBe(0);
      expect(okErr.join('\n')).not.toContain('unused allow entry');
    } finally {
      fs.rmSync(baseline, { recursive: true, force: true });
      fs.rmSync(crate, { recursive: true, force: true });
      fs.rmSync(cleanCrate, { recursive: true, force: true });
    }
  });

  it('binds declaration attributes to their source module, not to a crate-wide namesake', () => {
    const baseline = fs.mkdtempSync(
      path.join(os.tmpdir(), 'split-audit-module-base-'),
    );
    const crate = fs.mkdtempSync(
      path.join(os.tmpdir(), 'split-audit-module-crate-'),
    );
    const emptyRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'split-audit-module-root-'),
    );
    fs.mkdirSync(path.join(crate, 'src'));
    const a = [
      'use std::thread;',
      '#[cfg(unix)]',
      'struct S { value: u8 }',
      '',
    ].join('\n');
    const b = '#[cfg(windows)]\nstruct S { value: u8 }\n';
    const aSwapped = ['#[cfg(windows)]', 'struct S { value: u8 }', ''].join(
      '\n',
    );
    const bSwapped = [
      'use std::thread;',
      '#[cfg(unix)]',
      'struct S { value: u8 }',
      '',
    ].join('\n');
    const run = () => {
      const output = [];
      const code = runCli(
        ['--monolith-dir', baseline, '--crate-dir', crate, '--json'],
        {
          root: emptyRoot,
          stdout: (line) => output.push(line),
          stderr: () => {},
        },
      );
      return { code, report: JSON.parse(output.join('\n')) };
    };
    try {
      fs.writeFileSync(path.join(baseline, 'a.rs'), a);
      fs.writeFileSync(path.join(baseline, 'b.rs'), b);
      fs.writeFileSync(path.join(crate, 'src', 'a.rs'), a);
      fs.writeFileSync(path.join(crate, 'src', 'b.rs'), b);
      const clean = run();
      expect(clean.code).toBe(0);
      expect(clean.report.findings).toEqual([]);

      fs.writeFileSync(path.join(crate, 'src', 'a.rs'), aSwapped);
      fs.writeFileSync(path.join(crate, 'src', 'b.rs'), bSwapped);
      const moved = run();
      expect(moved.code).toBe(1);
      expect(moved.report.findings).toEqual([
        {
          kind: 'attribute-stack',
          key: 'struct S',
          file: 'a.rs',
          stack: '#[cfg(unix)]',
          position: '["a.rs","",0]',
        },
        {
          kind: 'attribute-stack',
          key: 'struct S',
          file: 'b.rs',
          stack: '#[cfg(windows)]',
          position: '["b.rs","",0]',
        },
      ]);
    } finally {
      fs.rmSync(baseline, { recursive: true, force: true });
      fs.rmSync(crate, { recursive: true, force: true });
      fs.rmSync(emptyRoot, { recursive: true, force: true });
    }
  });

  it('distinguishes same-named declarations within one module and enclosing scope', () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'split-audit-same-module-'),
    );
    const baseline = path.join(root, 'baseline');
    const crate = path.join(root, 'crate');
    const emptyRoot = path.join(root, 'empty');
    const cases = [
      ['const', 'const N: u32 = 7;'],
      ['static', 'static N: u32 = 7;'],
      ['trait', 'trait T { fn f(&self); }'],
      ['module', 'mod inner {}'],
      ['impl', 'impl Row { fn a(&self) {} }'],
      ['struct', 'struct Row { a: u32 }'],
      ['enum', 'enum E { A }'],
      ['union', 'union U { a: u32 }'],
      ['fn', 'fn file_stamp() -> u32 { 1 }'],
    ];
    const run = () => {
      const output = [];
      const code = runCli(
        ['--monolith-dir', baseline, '--crate-dir', crate, '--json'],
        {
          root: emptyRoot,
          stdout: (line) => output.push(line),
          stderr: () => {},
        },
      );
      return { code, report: JSON.parse(output.join('\n')) };
    };
    try {
      fs.mkdirSync(baseline, { recursive: true });
      fs.mkdirSync(path.join(crate, 'src'), { recursive: true });
      fs.mkdirSync(emptyRoot, { recursive: true });
      for (const [label, item] of cases) {
        const make = (left, right) =>
          [
            'mod a {',
            `  #[cfg(unix)]`,
            `  ${left}`,
            '}',
            'mod b {',
            '  #[cfg(windows)]',
            `  ${right}`,
            '}',
          ].join('\n');
        fs.writeFileSync(path.join(baseline, 'lib.rs'), make(item, item));
        fs.writeFileSync(path.join(crate, 'src', 'lib.rs'), make(item, item));
        expect(run().report.findings, label).toEqual([]);
        fs.writeFileSync(
          path.join(crate, 'src', 'lib.rs'),
          make(item, item)
            .replace('#[cfg(unix)]', '#[cfg(windows)]')
            .replace('mod b {\n  #[cfg(windows)]', 'mod b {\n  #[cfg(unix)]'),
        );
        const swapped = run();
        expect(swapped.code, label).toBe(1);
        expect(
          swapped.report.findings.filter(
            (finding) => finding.kind === 'attribute-stack',
          ).length,
          label,
        ).toBeGreaterThanOrEqual(2);
      }
      const pair = (
        first,
        second,
        firstGate = 'unix',
        secondGate = 'windows',
      ) =>
        [
          'mod a {',
          `  #[cfg(${firstGate})] ${first}`,
          `  #[cfg(${secondGate})] ${second}`,
          '}',
        ].join('\n');
      fs.writeFileSync(
        path.join(baseline, 'lib.rs'),
        pair('struct S { a: u32 }', 'struct S { a: u64 }'),
      );
      fs.writeFileSync(
        path.join(crate, 'src', 'lib.rs'),
        pair('struct S { a: u32 }', 'struct S { a: u64 }', 'windows', 'unix'),
      );
      const sameScope = run();
      expect(sameScope.code).toBe(1);
      expect(
        sameScope.report.findings.filter(
          (finding) =>
            finding.kind === 'attribute-stack' && finding.key === 'struct S',
        ),
      ).toHaveLength(2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps enclosing-module identity for order-preserving declaration moves', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'split-audit-move-'));
    const baseline = path.join(root, 'baseline');
    const crate = path.join(root, 'crate');
    const emptyRoot = path.join(root, 'empty');
    fs.mkdirSync(baseline, { recursive: true });
    fs.mkdirSync(path.join(crate, 'src'), { recursive: true });
    fs.mkdirSync(emptyRoot, { recursive: true });
    const declarations = [
      ['const', 'const N: u32 = 7;'],
      ['static', 'static N: u32 = 7;'],
      ['type', 'type N = u8;'],
      ['trait', 'trait T { fn f(&self); }'],
      ['module', 'mod inner {}'],
      ['impl', 'impl Row { fn a(&self) {} }'],
      ['struct', 'struct Row { a: u32 }'],
      ['enum', 'enum E { A }'],
      ['union', 'union U { a: u32 }'],
      ['fn', 'fn file_stamp() -> u32 { 1 }'],
    ];
    const run = () => {
      const output = [];
      const code = runCli(
        ['--monolith-dir', baseline, '--crate-dir', crate, '--json'],
        {
          root: emptyRoot,
          stdout: (line) => output.push(line),
          stderr: () => {},
        },
      );
      return { code, report: JSON.parse(output.join('\n')) };
    };
    try {
      for (const [label, declaration] of declarations) {
        const inside = [
          'mod a {',
          '  fn member() {}',
          '  #[cfg(unix)]',
          `  ${declaration}`,
          '}',
        ].join('\n');
        const outside = [
          'mod a {',
          '  fn member() {}',
          '}',
          '#[cfg(unix)]',
          declaration,
        ].join('\n');
        fs.writeFileSync(path.join(baseline, 'lib.rs'), inside);
        fs.writeFileSync(path.join(crate, 'src', 'lib.rs'), inside);
        expect(run().report.findings, label).toEqual([]);
        fs.writeFileSync(path.join(crate, 'src', 'lib.rs'), outside);
        const moved = run();
        expect(moved.code, label).toBe(1);
        expect(
          moved.report.findings.some(
            (finding) => finding.kind === 'attribute-stack',
          ),
          label,
        ).toBe(true);
      }
      fs.rmSync(path.join(baseline, 'lib.rs'));
      fs.rmSync(path.join(crate, 'src', 'lib.rs'));
      fs.writeFileSync(
        path.join(baseline, 'a.rs'),
        'mod outer {\n#[cfg(unix)]\nimpl Row {}\n}\n',
      );
      fs.writeFileSync(path.join(crate, 'src', 'a.rs'), '');
      fs.writeFileSync(
        path.join(crate, 'src', 'b.rs'),
        'mod other {\n#[cfg(unix)]\nimpl Row {}\n}\n',
      );
      fs.writeFileSync(
        path.join(crate, 'src', 'c.rs'),
        'mod outer {\n#[cfg(unix)]\nimpl Row {}\n}\n',
      );
      const resettled = run();
      expect(resettled.code).toBe(1);
      expect(
        resettled.report.findings.find(
          (finding) =>
            finding.kind === 'attribute-stack' && finding.key === 'impl Row',
        ),
      ).toMatchObject({
        file: 'c.rs',
        position: '["c.rs","mod outer",0]',
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('indexes import tails from the real directory CLI', () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'split-audit-use-tail-'),
    );
    const baseline = path.join(root, 'baseline');
    const crate = path.join(root, 'crate');
    fs.mkdirSync(baseline, { recursive: true });
    fs.mkdirSync(path.join(crate, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(baseline, 'lib.rs'),
      'pub use std::{\nfs,\n}; pub use std::io; pub fn helper() -> u32 { 7 }\n',
    );
    fs.writeFileSync(
      path.join(crate, 'src', 'lib.rs'),
      'pub use std::{\nfs,\n};\n',
    );
    const output = [];
    const errors = [];
    try {
      expect(
        runCli(['--monolith-dir', baseline, '--crate-dir', crate, '--json'], {
          root,
          stdout: (line) => output.push(line),
          stderr: () => {},
        }),
      ).toBe(1);
      const report = JSON.parse(output.join('\n'));
      expect(report.findings).toContainEqual({
        kind: 'attribute-stack',
        key: 'use pub std::io',
        file: null,
        stack: null,
      });
      expect(report.findings).toContainEqual({
        kind: 'fn-body',
        key: 'helper',
        file: null,
        body: null,
      });
      fs.copyFileSync(
        path.join(baseline, 'lib.rs'),
        path.join(crate, 'src', 'lib.rs'),
      );
      const cleanCode = runCli(
        ['--monolith-dir', baseline, '--crate-dir', crate],
        { root: crate, stdout: () => {}, stderr: (line) => errors.push(line) },
      );
      expect({ cleanCode, errors }).toEqual({ cleanCode: 0, errors: [] });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('consumes allocated mismatches and reports the relocation target', () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'split-audit-relocate-'),
    );
    const baseline = path.join(root, 'baseline');
    const crate = path.join(root, 'crate');
    const empty = path.join(root, 'empty');
    fs.mkdirSync(baseline, { recursive: true });
    fs.mkdirSync(path.join(crate, 'src'), { recursive: true });
    fs.mkdirSync(path.join(empty, 'scripts'), { recursive: true });
    const allowed = {
      kind: 'item',
      key: 'struct S',
      file: 'c.rs',
      stack: '#[cfg(unix)]',
      reason: 'the declaration moves to a new module',
    };
    fs.writeFileSync(
      path.join(
        empty,
        'scripts',
        'session-scan-split-audit.reverse-allow.json',
      ),
      `[${JSON.stringify(allowed)}]`,
    );
    fs.writeFileSync(
      path.join(baseline, 'a.rs'),
      '#[cfg(unix)]\nstruct S { value: u8 }\n',
    );
    fs.writeFileSync(
      path.join(baseline, 'b.rs'),
      '#[cfg(unix)]\nstruct S { value: u8 }\n',
    );
    fs.writeFileSync(
      path.join(crate, 'src', 'a.rs'),
      '#[cfg(windows)]\nstruct S { value: u8 }\n',
    );
    fs.writeFileSync(
      path.join(crate, 'src', 'c.rs'),
      '#[cfg(unix)]\nstruct S { value: u8 }\n',
    );
    const evaluate = (useExemption) => {
      const output = [];
      const code = runCli(
        ['--monolith-dir', baseline, '--crate-dir', crate, '--json'],
        {
          root: useExemption ? empty : root,
          stdout: (line) => output.push(line),
          stderr: () => {},
        },
      );
      return { code, report: JSON.parse(output.join('\n')) };
    };
    try {
      const withoutExemption = evaluate(false);
      expect(withoutExemption.code).toBe(1);
      expect(withoutExemption.report.used).toEqual([]);
      expect(withoutExemption.report.findings).toContainEqual({
        kind: 'attribute-stack',
        key: 'struct S',
        file: 'c.rs',
        stack: '#[cfg(unix)]',
        position: '["c.rs","",0]',
      });

      const granted = evaluate(true);
      expect(granted.code).toBe(1);
      const bindings = granted.report.findings.filter(
        (finding) =>
          finding.kind === 'attribute-stack' && finding.key === 'struct S',
      );
      expect(bindings).toEqual([
        {
          kind: 'attribute-stack',
          key: 'struct S',
          file: 'a.rs',
          stack: '#[cfg(windows)]',
        },
      ]);
      expect(granted.report.used).toEqual([allowed]);
      expect(granted.report.unused).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed when --monolith-dir or --crate-dir/src has no .rs files', () => {
    const script = path.join(repoRoot, 'scripts/session-scan-split-audit.mjs');
    const opts = { cwd: repoRoot, encoding: 'utf8' };
    const emptyBase = fs.mkdtempSync(
      path.join(os.tmpdir(), 'split-audit-empty-base-'),
    );
    const emptyCrate = fs.mkdtempSync(
      path.join(os.tmpdir(), 'split-audit-empty-crate-'),
    );
    fs.mkdirSync(path.join(emptyCrate, 'src'));
    const fCrate = cliCrate(headJson());
    try {
      // Empty baseline against a foundation-only crate would exit 0 without
      // a fail-closed check because `order` skips foundation modules.
      const r1 = spawnSync(
        process.execPath,
        [script, '--monolith-dir', emptyBase, '--crate-dir', fCrate, '--json'],
        opts,
      );
      expect(r1.status).not.toBe(0);
      expect(r1.stderr).toContain('no .rs files found');

      // A directory with no .rs at any depth fails closed with the src hint.
      // The baseline is a separate empty directory: pointing at the crate root
      // is a tautology and is refused by that guard first (pinned below).
      const r2 = spawnSync(
        process.execPath,
        [script, '--monolith-dir', emptyBase, '--crate-dir', emptyCrate],
        opts,
      );
      expect(r2.status).not.toBe(0);
      expect(r2.stderr).toContain("pass the crate's src/ directory");

      const r3 = spawnSync(
        process.execPath,
        [
          script,
          '--monolith',
          'HEAD',
          '--monolith-path',
          MONOLITH_PATH,
          '--crate-dir',
          emptyCrate,
        ],
        opts,
      );
      expect(r3.status).not.toBe(0);
      expect(r3.stderr).toContain('no .rs files found');
    } finally {
      fs.rmSync(emptyBase, { recursive: true, force: true });
      fs.rmSync(emptyCrate, { recursive: true, force: true });
      fs.rmSync(fCrate, { recursive: true, force: true });
    }
  });

  it('reads .rs files recursively, so a nested baseline item cannot disappear', () => {
    // R5-1: a baseline src/sub/extra.rs declaring an item the crate lacks must
    // be compared, not silently skipped. Top-level keys stay bare filenames so
    // the shipped allow file keeps matching `"file": "json.rs"`.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'split-audit-nested-'));
    const base = path.join(root, 'baseline');
    const crate = path.join(root, 'crate');
    fs.mkdirSync(path.join(base, 'sub'), { recursive: true });
    fs.mkdirSync(path.join(crate, 'src'), { recursive: true });
    const shared = ['fn baseline_only() -> usize {', '    1', '}'];
    const extra = [
      '/// Upstream only.',
      'fn upstream_only() -> usize {',
      '    2',
      '}',
    ];
    fs.writeFileSync(path.join(base, 'a.rs'), shared.join('\n'));
    fs.writeFileSync(path.join(base, 'sub', 'extra.rs'), extra.join('\n'));
    fs.writeFileSync(path.join(crate, 'src', 'a.rs'), shared.join('\n'));
    try {
      const res = spawnSync(
        process.execPath,
        [
          path.join(repoRoot, 'scripts/session-scan-split-audit.mjs'),
          '--monolith-dir',
          base,
          '--crate-dir',
          crate,
          '--json',
        ],
        { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      );
      expect(res.status).toBe(1);
      const report = JSON.parse(res.stdout);
      expect(report.findings.length).toBeGreaterThan(0);
      expect(report.findings.some((r) => r.key === 'upstream_only')).toBe(true);
      expect(
        report.findings.some(
          (r) => r.kind === 'attribute-stack' && r.key === 'fn upstream_only',
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a tautological --monolith-dir pointing at the crate under test', () => {
    const script = path.join(repoRoot, 'scripts/session-scan-split-audit.mjs');
    const opts = { cwd: repoRoot, encoding: 'utf8' };
    const lines = headJson();
    const crate = cliCrate(lines);
    const otherCopy = cliCrate(lines);
    const symParent = fs.mkdtempSync(
      path.join(os.tmpdir(), 'split-audit-sym-'),
    );
    const sym = path.join(symParent, 'src-link');
    fs.symlinkSync(path.join(crate, 'src'), sym);
    // An ancestor holding no other .rs files is the shape that actually
    // certifies a self-comparison as clean. os.tmpdir() holds unrelated
    // entries, so it is not a deterministic witness for that.
    const ancParent = fs.mkdtempSync(
      path.join(os.tmpdir(), 'split-audit-anc-'),
    );
    const ancCrate = path.join(ancParent, 'crate');
    fs.mkdirSync(path.join(ancCrate, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ancCrate, 'src', 'json.rs'), lines.join('\n'));
    try {
      const direct = spawnSync(
        process.execPath,
        [
          script,
          '--monolith-dir',
          path.join(crate, 'src'),
          '--crate-dir',
          crate,
          '--json',
        ],
        opts,
      );
      expect(direct.status).not.toBe(0);
      expect(direct.stderr).toContain('resolves to the crate under test');

      const viaSymlink = spawnSync(
        process.execPath,
        [script, '--monolith-dir', sym, '--crate-dir', crate, '--json'],
        opts,
      );
      expect(viaSymlink.status).not.toBe(0);
      expect(viaSymlink.stderr).toContain('resolves to the crate under test');

      // R9-1: readSourceFiles recurses, so the crate root, `src/..` and a
      // symlink to the crate read the same file set as `src` and must be
      // refused too — otherwise the reverse gate certifies a self-comparison.
      // The mirror direction is an ancestor of the crate, which recurses into
      // the same files.
      const crateLink = path.join(symParent, 'crate-link');
      fs.symlinkSync(crate, crateLink, 'dir');
      for (const tautology of [
        crate,
        path.join(crate, 'src', '..'),
        crateLink,
        path.join(crate, '..'),
      ]) {
        const via = spawnSync(
          process.execPath,
          [script, '--monolith-dir', tautology, '--crate-dir', crate, '--json'],
          opts,
        );
        expect(via.status).not.toBe(0);
        expect(via.stderr).toContain('resolves to the crate under test');
      }

      // An ancestor holding only the crate under test reads exactly its file
      // set, so it used to print clean and exit 0.
      const viaAncestor = spawnSync(
        process.execPath,
        [
          script,
          '--monolith-dir',
          ancParent,
          '--crate-dir',
          ancCrate,
          '--json',
        ],
        opts,
      );
      expect(viaAncestor.status).not.toBe(0);
      expect(viaAncestor.stderr).toContain('resolves to the crate under test');

      // The comparison walks crate/src, not just the crate root. Resolving that
      // actual root must refuse a link which dereferences to the baseline.
      fs.renameSync(path.join(crate, 'src'), path.join(crate, 'actual-src'));
      fs.symlinkSync(
        path.join(otherCopy, 'src'),
        path.join(crate, 'src'),
        'dir',
      );
      const viaCrateSrc = spawnSync(
        process.execPath,
        [
          script,
          '--monolith-dir',
          path.join(otherCopy, 'src'),
          '--crate-dir',
          crate,
          '--json',
        ],
        opts,
      );
      expect(viaCrateSrc.status).not.toBe(0);
      expect(viaCrateSrc.stderr).toContain('resolves to the crate under test');
      fs.unlinkSync(path.join(crate, 'src'));
      fs.renameSync(path.join(crate, 'actual-src'), path.join(crate, 'src'));

      // An independent directory with byte-identical contents is a genuine
      // clean reverse run and must still exit 0.
      const genuine = spawnSync(
        process.execPath,
        [
          script,
          '--monolith-dir',
          path.join(otherCopy, 'src'),
          '--crate-dir',
          crate,
          '--json',
        ],
        opts,
      );
      expect(genuine.status).toBe(0);
      const genuineReport = JSON.parse(genuine.stdout);
      expect(genuineReport.findings).toEqual([]);
      // The reverse arm has its own exclusion list; what must never appear
      // here is an entry from the forward (pre-split monolith) allow file.
      expect(genuineReport.used.filter(isForward)).toEqual([]);
    } finally {
      fs.rmSync(crate, { recursive: true, force: true });
      fs.rmSync(otherCopy, { recursive: true, force: true });
      fs.rmSync(symParent, { recursive: true, force: true });
      fs.rmSync(ancParent, { recursive: true, force: true });
    }
  });

  it('rejects baseline files hard-linked into the compared crate', () => {
    const lines = ['fn upstream_only() -> u32 {', '    1', '}'];
    const crate = cliCrate(lines);
    const baseline = fs.mkdtempSync(
      path.join(os.tmpdir(), 'split-audit-hardlink-baseline-'),
    );
    const independent = fs.mkdtempSync(
      path.join(os.tmpdir(), 'split-audit-independent-baseline-'),
    );
    try {
      fs.linkSync(
        path.join(crate, 'src', 'json.rs'),
        path.join(baseline, 'json.rs'),
      );
      fs.copyFileSync(
        path.join(crate, 'src', 'json.rs'),
        path.join(independent, 'json.rs'),
      );
      const script = path.join(
        repoRoot,
        'scripts/session-scan-split-audit.mjs',
      );
      const opts = { cwd: repoRoot, encoding: 'utf8' };
      const linked = spawnSync(
        process.execPath,
        [script, '--monolith-dir', baseline, '--crate-dir', crate, '--json'],
        opts,
      );
      expect(linked.status).not.toBe(0);
      expect(linked.stderr).toContain(
        'pass independent source snapshots, not hard links',
      );
      const original = spawnSync(
        process.execPath,
        [script, '--monolith-dir', independent, '--crate-dir', crate, '--json'],
        opts,
      );
      expect(original.status).toBe(0);
      expect(JSON.parse(original.stdout).findings).toEqual([]);
      fs.writeFileSync(
        path.join(crate, 'src', 'json.rs'),
        'const UNRELATED: u32 = 1;\n',
      );
      const changed = spawnSync(
        process.execPath,
        [script, '--monolith-dir', independent, '--crate-dir', crate, '--json'],
        opts,
      );
      expect(changed.status).toBe(1);
      expect(JSON.parse(changed.stdout).findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'attribute-stack',
            key: 'fn upstream_only',
          }),
        ]),
      );
    } finally {
      fs.rmSync(crate, { recursive: true, force: true });
      fs.rmSync(baseline, { recursive: true, force: true });
      fs.rmSync(independent, { recursive: true, force: true });
    }
  });

  it('requires exactly one baseline and rejects missing or flag-shaped values', () => {
    const script = path.join(repoRoot, 'scripts/session-scan-split-audit.mjs');
    const opts = { cwd: repoRoot, encoding: 'utf8' };
    const none = spawnSync(process.execPath, [script], opts);
    expect(none.status).not.toBe(0);
    expect(none.stderr).toContain('--monolith <git-rev> or --monolith-dir');
    const both = spawnSync(
      process.execPath,
      [script, '--monolith', 'HEAD', '--monolith-dir', os.tmpdir()],
      opts,
    );
    expect(both.status).not.toBe(0);
    expect(both.stderr).toContain('mutually exclusive');
    for (const [argv, flag] of [
      [['--monolith', '--json'], '--monolith'],
      [['--monolith', '-p'], '--monolith'],
      [['--monolith-dir'], '--monolith-dir'],
      [['--monolith-dir', '--json'], '--monolith-dir'],
      [['--crate-dir', '--json'], '--crate-dir'],
      [['--monolith-path', '--json'], '--monolith-path'],
    ]) {
      const res = spawnSync(process.execPath, [script, ...argv], opts);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain(`${flag} requires a value`);
    }
  });

  it('prints every finding, not a truncated prefix', () => {
    const lines = headJson();
    expect(lines.length).toBeGreaterThan(400);
    const dir = cliCrate(lines.filter((_, k) => k < 100 || k >= 300));
    try {
      const res = spawnCli(dir);
      expect(res.status).toBe(1);
      const err = res.stderr.split('\n');
      const total = Number(
        err[0].match(/^session-scan split audit: (\d+) difference\(s\)$/)?.[1],
      );
      expect(total).toBeGreaterThan(40);
      const printed = err.filter(
        (l) => l.startsWith('  ') && !l.includes('unused allow entry'),
      );
      expect(printed).toHaveLength(total);
      // The same fixture through --json: a cap before serialization would
      // otherwise be invisible, since the text path is a separate branch.
      const json = spawnCli(dir, ['--json']);
      expect(json.status).toBe(1);
      expect(JSON.parse(json.stdout).findings).toHaveLength(total);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets a listed item exemption cover a deliberate de-duplication', () => {
    // The surviving copy still matches the baseline stack, so no drift record
    // exists to carry the exemption; only the lost multiplicity is reported.
    const baseline = [
      'const DUP: usize = 1;',
      'fn a() -> u32 {',
      '    1',
      '}',
      'const DUP: usize = 1;',
    ];
    const port = baseline.slice(0, 4);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'split-audit-dedup-'));
    const baseDir = path.join(root, 'baseline');
    fs.mkdirSync(path.join(baseDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(baseDir, 'src', 'json.rs'), baseline.join('\n'));
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'scripts/session-scan-split-audit.reverse-allow.json'),
      JSON.stringify([
        {
          kind: 'line',
          key: 'const DUP: usize = 1;',
          reason: 'Declared once instead of twice.',
        },
        {
          kind: 'item',
          key: 'const DUP',
          file: 'json.rs',
          stack: '',
          reason: 'The surviving declaration keeps the baseline stack.',
        },
      ]),
    );
    const crate = cliCrate(port);
    const err = [];
    try {
      const code = runCli(
        ['--monolith-dir', path.join(baseDir, 'src'), '--crate-dir', crate],
        { root, stdout: () => {}, stderr: (l) => err.push(l) },
      );
      expect(err.join('\n')).not.toContain('missing 1x stack');
      expect(code).toBe(0);
    } finally {
      fs.rmSync(crate, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // R7-2: "every record is attributable to this branch's diff" excused the
  // dropped port itself, because a dropped port IS a removed line in that diff.
  // The reverse arm is now empty-modulo-exclusions, and an unlisted deficit is
  // a port slip.
  it('treats an unlisted reverse deficit as a port slip, not as an attributable diff line', () => {
    const baseline = [
      'fn upstream_only() -> u32 {',
      '    7',
      '}',
      '// deliberate local note',
      'fn kept() -> u32 {',
      '    1',
      '}',
    ];
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'split-audit-rev-'));
    const baseDir = path.join(root, 'baseline');
    fs.mkdirSync(path.join(baseDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(baseDir, 'src', 'json.rs'), baseline.join('\n'));
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'scripts/session-scan-split-audit.reverse-allow.json'),
      JSON.stringify([
        {
          kind: 'line',
          key: '// deliberate local note',
          reason: 'This branch drops the note on purpose.',
        },
      ]),
    );
    const run = (portLines) => {
      const crate = cliCrate(portLines);
      const err = [];
      try {
        const code = runCli(
          ['--monolith-dir', path.join(baseDir, 'src'), '--crate-dir', crate],
          { root, stdout: () => {}, stderr: (l) => err.push(l) },
        );
        return { code, err };
      } finally {
        fs.rmSync(crate, { recursive: true, force: true });
      }
    };
    try {
      // Only the listed deficit: the reverse contract holds.
      const listedOnly = run(
        baseline.filter((l) => l !== '// deliberate local note'),
      );
      expect(listedOnly.code).toBe(0);

      // The same listed deficit plus a dropped upstream function: the drop is
      // unlisted, so it must be reported even though every one of its lines is
      // a removed line in the branch's own diff.
      const dropped = run(
        baseline.filter(
          (l) =>
            l !== '// deliberate local note' &&
            !l.includes('upstream_only') &&
            l !== '    7',
        ),
      );
      expect(dropped.code).toBe(1);
      expect(dropped.err.some((l) => l.includes('fn upstream_only'))).toBe(
        true,
      );
      expect(
        dropped.err.some((l) => l.includes('fn-body: upstream_only absent')),
      ).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed rather than omitting a linked or non-regular Rust source', () => {
    const crate = cliCrate(['const X: usize = 1;']);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'split-audit-link-'));
    const external = path.join(root, 'external.rs');
    fs.writeFileSync(external, 'const X: usize = 1;\n');
    fs.symlinkSync(external, path.join(crate, 'src', 'linked.rs'), 'file');
    try {
      const result = spawnSync(
        process.execPath,
        [
          path.join(repoRoot, 'scripts/session-scan-split-audit.mjs'),
          '--monolith-dir',
          path.join(crate, 'src'),
          '--crate-dir',
          path.join(root, 'candidate'),
          '--json',
        ],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(
        'symbolic link in source tree is unsupported',
      );
      if (process.platform !== 'win32') {
        fs.rmSync(path.join(crate, 'src', 'linked.rs'));
        const fifo = spawnSync('mkfifo', [
          path.join(crate, 'src', 'special.rs'),
        ]);
        expect(fifo.status).toBe(0);
        const nonRegular = spawnSync(
          process.execPath,
          [
            path.join(repoRoot, 'scripts/session-scan-split-audit.mjs'),
            '--monolith-dir',
            path.join(crate, 'src'),
            '--crate-dir',
            path.join(root, 'candidate'),
            '--json',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        );
        expect(nonRegular.status).not.toBe(0);
        expect(nonRegular.stderr).toContain(
          'non-regular source entry is unsupported',
        );
      }
    } finally {
      fs.rmSync(crate, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
