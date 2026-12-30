/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';

describe('TypeScript SDK release workflow', () => {
  const workflow = readFileSync('.github/workflows/release-sdk.yml', 'utf8');

  it('only creates a release PR when the package version changed', () => {
    expect(workflow).toContain("id: 'persist_source'");
    expect(workflow).toContain(
      'echo "HAS_PERSISTED_SOURCE=false" >> "${GITHUB_OUTPUT}"',
    );
    expect(workflow).toContain(
      'echo "HAS_PERSISTED_SOURCE=true" >> "${GITHUB_OUTPUT}"',
    );
    expect(workflow).toContain(
      'echo "::notice::No version changes in sdk-typescript; skipping release branch push and PR creation."',
    );
    expect(workflow).toContain(
      "HAS_PERSISTED_SOURCE: '${{ steps.persist_source.outputs.HAS_PERSISTED_SOURCE }}'",
    );
    expect(workflow).toContain(
      'elif [[ "${HAS_PERSISTED_SOURCE}" == "true" ]]',
    );
    expect(workflow).toContain('TARGET="${RELEASE_BRANCH}"');
    expect(workflow).toContain('TARGET="${REF}"');
    for (const stepName of [
      'Create GitHub Release and Tag',
      'Create PR to merge release branch into main',
      'Enable auto-merge for release PR',
    ]) {
      const stepStart = workflow.indexOf(`name: '${stepName}'`);
      const step = workflow.slice(
        stepStart,
        workflow.indexOf('\n      - name:', stepStart + 1),
      );
      expect(step).toContain(
        "steps.persist_source.outputs.HAS_PERSISTED_SOURCE == 'true'",
      );
    }
  });

  it('creates the GitHub release with the CI bot PAT', () => {
    // `gh release create` for this workflow requires the `workflow` scope, so
    // the default GITHUB_TOKEN fails with "Failed to create release" after
    // npm publish already succeeded (issue #18493).
    const parsed = parse(workflow);
    const step = parsed.jobs.publish.steps.find(
      (s) => s.name === 'Create GitHub Release and Tag',
    );
    expect(step.env.GITHUB_TOKEN).toBe('${{ secrets.CI_BOT_PAT }}');
  });

  it('keeps sdk-typescript tags out of the release-published consumers', () => {
    // A GITHUB_TOKEN-created release emits no workflow-triggering event, so
    // the SDK release never reached `on: release: published`. With CI_BOT_PAT
    // it does, and `sdk-typescript-*` tags must stay invisible to the CLI
    // consumers: finalize exits 1 on them, and sync-release-to-oss holds its
    // single concurrency lock to download assets they do not ship. Keep the
    // workflow_dispatch arm each one needs, and key on the tag prefix like the
    // sibling workflows.
    // The DSW gate excludes the SDK family instead of allowing `v*`: it also
    // owns its own `dsw-eas-*` release-event smokes, and the `Check release
    // version` step maps those tags to `should_run=true`. Enumerating allowed
    // families there would silently delete whatever family is added next.
    // Pin each whole expression, not disjoint substrings: an operator flip
    // (`||` -> `&&`) or a negated startsWith must fail here, the mechanism
    // desktop-oss-workflow.test.js already uses.
    const norm = (s) => s.replace(/\s+/g, ' ').trim();
    const guards = [
      [
        '.github/workflows/finalize-release.yml',
        'finalize',
        "${{ github.repository == 'QwenLM/qwen-code' && (github.event_name == 'workflow_dispatch' || (github.event.release.prerelease == false && startsWith(github.event.release.tag_name, 'v'))) }}",
      ],
      [
        '.github/workflows/sync-release-to-oss.yml',
        'sync',
        "${{ github.repository == 'QwenLM/qwen-code' && (github.event_name == 'workflow_dispatch' || startsWith(github.event.release.tag_name, 'v') || startsWith(github.event.release.tag_name, 'bun-aot-preview-v')) }}",
      ],
      [
        '.github/workflows/dsw-swe-verified-release.yml',
        'release_gate',
        "${{ github.repository == 'QwenLM/qwen-code' && (github.event_name == 'workflow_dispatch' || (!startsWith(github.event.release.tag_name, 'sdk-typescript-') && !startsWith(github.event.release.tag_name, 'desktop-'))) }}",
      ],
    ];
    for (const [path, job, expected] of guards) {
      const ifClause = parse(readFileSync(path, 'utf8')).jobs[job].if;
      expect(norm(ifClause), path).toBe(expected);
    }
  });

  it('spaces PR creation out from the release to avoid secondary rate limits', () => {
    // `gh pr create` runs right after the branch push and release creation,
    // which can trip GitHub's "was submitted too quickly" GraphQL secondary
    // rate limit (issue #11402). Pin the gap in every release workflow so a
    // future removal lets the burst through again.
    for (const path of [
      '.github/workflows/release-sdk.yml',
      '.github/workflows/release-sdk-python.yml',
      '.github/workflows/finalize-release.yml',
    ]) {
      const text = readFileSync(path, 'utf8');
      const createIndex = text.indexOf('pr_url="$(gh pr create');
      // -1 when the create is gone or no `sleep 30` precedes it.
      const sleepIndex = text.lastIndexOf('sleep 30', createIndex);
      expect(sleepIndex, path).toBeGreaterThanOrEqual(0);
    }
  });

  it.skipIf(process.platform === 'win32')(
    'downloads and extracts matching @qwen-code/native-* packages during npm_latest CLI download',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'sdk-download-cli-'));
      try {
        const bin = join(root, 'bin');
        mkdirSync(bin);
        const log = join(root, 'npm.log');
        const out = join(root, 'github_output');
        writeFileSync(log, '');
        writeFileSync(out, '');
        writeFileSync(
          join(bin, 'npm'),
          `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.NPM_LOG, JSON.stringify(args) + '\\n');
if (args[0] !== 'pack') process.exit(91);
const spec = args[1];
const destIdx = args.indexOf('--pack-destination');
const dest = args[destIdx + 1];
const stage = fs.mkdtempSync(path.join(dest, '.stage-'));
const pkgDir = path.join(stage, 'package');
fs.mkdirSync(pkgDir, { recursive: true });
if (spec.startsWith('@qwen-code/qwen-code@')) {
  fs.writeFileSync(path.join(pkgDir, 'cli.js'), 'cli');
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({
      name: '@qwen-code/qwen-code',
      version: '0.29.5',
      optionalDependencies: {
        '@qwen-code/native-linux-x64': '0.29.5',
        '@qwen-code/native-darwin-arm64': '0.29.5',
        '@oven/bun-linux-x64': '1.4.4',
      },
    }),
  );
  execFileSync('tar', ['-czf', path.join(dest, 'qwen-code-qwen-code-0.29.5.tgz'), '-C', stage, 'package']);
  console.log('qwen-code-qwen-code-0.29.5.tgz');
} else {
  const [name, version] = spec.split('@').slice(1);
  const pkgName = '@' + name;
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: pkgName, version }));
  const vendorDir = pkgName.endsWith('linux-x64') ? 'x64-linux' : 'arm64-darwin';
  const rgPath = path.join(pkgDir, 'vendor', 'ripgrep', vendorDir, 'rg');
  fs.mkdirSync(path.dirname(rgPath), { recursive: true });
  fs.writeFileSync(rgPath, pkgName);
  fs.chmodSync(rgPath, 0o755);
  const tgz = pkgName.replace(/^@/, '').replace('/', '-') + '-' + version + '.tgz';
  execFileSync('tar', ['-czf', path.join(dest, tgz), '-C', stage, 'package']);
  console.log(tgz);
}
fs.rmSync(stage, { recursive: true, force: true });
`,
        );
        chmodSync(join(bin, 'npm'), 0o755);

        const parsed = parse(workflow);
        const step = parsed.jobs.build.steps.find(
          (s) => s.id === 'cli_download',
        );
        const res = spawnSync('bash', ['-euo', 'pipefail', '-c', step.run], {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            CLI_VERSION: '0.29.5',
            GITHUB_OUTPUT: out,
            NPM_LOG: log,
          },
        });
        expect(res.status, res.stderr).toBe(0);
        const packed = readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line)[1]);
        expect(packed).toEqual([
          '@qwen-code/qwen-code@0.29.5',
          '@qwen-code/native-linux-x64@0.29.5',
          '@qwen-code/native-darwin-arm64@0.29.5',
        ]);
        const cliTmpDir = readFileSync(out, 'utf8')
          .match(/^CLI_TMP_DIR=(.+)$/m)?.[1]
          ?.trim();
        expect(cliTmpDir).toBeTruthy();
        try {
          expect(
            JSON.parse(
              readFileSync(
                join(
                  cliTmpDir,
                  'native',
                  'linux-x64',
                  'package',
                  'package.json',
                ),
                'utf8',
              ),
            ).name,
          ).toBe('@qwen-code/native-linux-x64');
          expect(
            JSON.parse(
              readFileSync(
                join(
                  cliTmpDir,
                  'native',
                  'darwin-arm64',
                  'package',
                  'package.json',
                ),
                'utf8',
              ),
            ).name,
          ).toBe('@qwen-code/native-darwin-arm64');
          // Verify vendor binaries were merged directly into package/vendor/ so
          // older checked-out SDK refs (whose bundle-cli-from-npm.js only copies
          // package/vendor/) receive all native binaries too.
          expect(
            readFileSync(
              join(
                cliTmpDir,
                'package',
                'vendor',
                'ripgrep',
                'x64-linux',
                'rg',
              ),
              'utf8',
            ),
          ).toBe('@qwen-code/native-linux-x64');
          expect(
            readFileSync(
              join(
                cliTmpDir,
                'package',
                'vendor',
                'ripgrep',
                'arm64-darwin',
                'rg',
              ),
              'utf8',
            ),
          ).toBe('@qwen-code/native-darwin-arm64');
        } finally {
          if (cliTmpDir) rmSync(cliTmpDir, { recursive: true, force: true });
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

// Behavioral pins for the release-branch push retry/reconcile loop: the
// step body runs verbatim under bash with a stubbed git and sleep, so a
// collapse back to a single push, a flipped reconcile comparison, or a
// removed divergence abort turns a case red here instead of during a
// real stable SDK release.
describe.skipIf(process.platform === 'win32')(
  'SDK release branch push retry',
  () => {
    const dirs = [];
    afterEach(() =>
      dirs
        .splice(0)
        .forEach((dir) => rmSync(dir, { recursive: true, force: true })),
    );

    const HEAD_SHA = 'a'.repeat(40);
    const OTHER_SHA = 'b'.repeat(40);

    function runPushStep({ failPushes, remoteSha }) {
      const root = mkdtempSync(join(tmpdir(), 'sdk-push-retry-'));
      dirs.push(root);
      const bin = join(root, 'bin');
      mkdirSync(bin);
      const log = join(root, 'calls');
      writeFileSync(log, '');
      writeFileSync(
        join(bin, 'git'),
        `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.GIT_LOG, JSON.stringify(args) + '\\n');
const pushes = () => fs.readFileSync(process.env.GIT_LOG, 'utf8')
  .trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l))
  .filter((a) => a[0] === 'push').length;
if (args[0] === 'push') {
  if (pushes() <= Number(process.env.FAIL_PUSHES)) {
    console.error('fatal: simulated push failure');
    process.exit(1);
  }
} else if (args[0] === 'diff') {
  process.exit(1);
} else if (args[0] === 'ls-remote') {
  if (args.includes('--exit-code')) process.exit(2);
  if (process.env.REMOTE_SHA) console.log(process.env.REMOTE_SHA + '\\trefs/heads/' + process.env.BRANCH_NAME);
} else if (args[0] === 'rev-parse') {
  console.log(process.env.HEAD_SHA);
}
`,
      );
      chmodSync(join(bin, 'git'), 0o755);
      writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n');
      chmodSync(join(bin, 'sleep'), 0o755);
      const workflow = parse(
        readFileSync('.github/workflows/release-sdk.yml', 'utf8'),
      );
      const step = workflow.jobs.publish.steps.find(
        (s) => s.id === 'persist_source',
      );
      const result = spawnSync('bash', ['-c', step.run], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_OUTPUT: join(root, 'output'),
          GIT_LOG: log,
          BRANCH_NAME: 'release/sdk-typescript/v9.9.9',
          RELEASE_TAG: 'v9.9.9',
          FAIL_PUSHES: String(failPushes),
          REMOTE_SHA: remoteSha ?? '',
          HEAD_SHA,
        },
      });
      const calls = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      return {
        result,
        pushes: calls.filter((args) => args[0] === 'push'),
        output: result.stdout + result.stderr,
      };
    }

    it('runs the step under set -euo pipefail so the || true guard is load-bearing', () => {
      const workflow = parse(
        readFileSync('.github/workflows/release-sdk.yml', 'utf8'),
      );
      const step = workflow.jobs.publish.steps.find(
        (s) => s.id === 'persist_source',
      );
      expect(step.run.startsWith('set -euo pipefail')).toBe(true);
    });

    it('pushes once with no delay when the first push succeeds', () => {
      const { result, pushes, output } = runPushStep({ failPushes: 0 });
      expect(result.status, result.stderr).toBe(0);
      expect(pushes).toHaveLength(1);
      expect(output).not.toContain('Push attempt');
      expect(output).not.toContain('landed remotely');
    });

    it('accepts a push that landed remotely despite the reported failure', () => {
      const { result, pushes, output } = runPushStep({
        failPushes: 3,
        remoteSha: HEAD_SHA,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(pushes).toHaveLength(1);
      expect(output).toContain('landed remotely');
    });

    it('fails closed when the remote branch diverged and never force-pushes', () => {
      const { result, pushes, output } = runPushStep({
        failPushes: 3,
        remoteSha: OTHER_SHA,
      });
      expect(result.status).not.toBe(0);
      expect(pushes).toHaveLength(1);
      expect(output).toContain('diverged');
      for (const args of pushes) {
        expect(args).not.toContain('--force');
        expect(args).not.toContain('--force-with-lease');
      }
    });

    it('retries a push that never landed and gives up after three attempts', () => {
      const { result, pushes, output } = runPushStep({ failPushes: 3 });
      expect(result.status).not.toBe(0);
      expect(pushes).toHaveLength(3);
      expect(output).toContain('after 3 attempts');
      expect(output).toContain('Push attempt 1/3');
      expect(output).toContain('Push attempt 2/3');
    });

    it('annotates an absorbed failure and recovers on the next attempt', () => {
      const { result, pushes, output } = runPushStep({ failPushes: 1 });
      expect(result.status, result.stderr).toBe(0);
      expect(pushes).toHaveLength(2);
      expect(output).toContain('Push attempt 1/3');
    });
  },
);
