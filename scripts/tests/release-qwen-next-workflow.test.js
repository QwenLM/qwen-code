/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const read = (name) =>
  parse(readFileSync(path.join('.github/workflows', name), 'utf8'));
const workflow = read('release-qwen-next.yml');
const { prepare, build, release } = workflow.jobs;
const step = (job, name) => job.steps.find((entry) => entry.name === name);

let root;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'release-qwen-next-test-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Runs a script with commands on the PATH replaced by shell stubs. */
function bash(args, { stubs = {}, env = {}, cwd } = {}) {
  const bin = path.join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, {
      mode: 0o755,
    });
  }
  const result = spawnSync('bash', args, {
    encoding: 'utf8',
    cwd,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_REPOSITORY: 'QwenLM/qwen-code',
      RUNNER_TEMP: root,
      ...env,
    },
  });
  return { ...result, output: result.stdout + result.stderr };
}

describe('release-qwen-next.yml', () => {
  it('only runs by hand, on main of this repository, as a dry run by default', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    const { inputs } = workflow.on.workflow_dispatch;
    expect(Object.keys(inputs)).toEqual(['version', 'dry_run']);
    expect(inputs.version.required).toBe(true);
    expect(inputs.dry_run.default).toBe(true);
    expect(prepare.if).toBe(
      "github.repository == 'QwenLM/qwen-code' && github.ref == 'refs/heads/main'",
    );
    // A skipped `prepare` skips both, unless a condition overrides that.
    expect(build.needs).toBe('prepare');
    expect(build.if).toBeUndefined();
    expect(workflow.concurrency['cancel-in-progress']).toBe(false);
  });

  it('gives write access to the job that creates the release only', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(prepare.permissions).toEqual({ contents: 'read' });
    expect(build.permissions).toEqual({ contents: 'read' });
    expect(release.permissions).toEqual({ contents: 'write' });
  });

  it.runIf(process.platform !== 'win32').each([
    ['1.0.0-beta.1', true],
    ['1.0.0-beta.10', true],
    ['1.0.0-beta.01', false],
    ['1.0.0-beta', false],
    ['1.0.0', false],
    ['1.0.1-beta.1', false],
    ['v1.0.0-beta.1', false],
    ['1.0.0-beta.1\nx=y', false],
    ['', false],
  ])('version %j is accepted: %s', (VERSION, accepted) => {
    const output = path.join(root, 'output');
    writeFileSync(output, '');
    const result = bash(['-c', step(prepare, 'Check the version').run], {
      env: { VERSION, GITHUB_OUTPUT: output },
    });
    expect(result.status === 0).toBe(accepted);
    expect(readFileSync(output, 'utf8')).toBe(
      accepted ? `version=${VERSION}\n` : '',
    );
  });

  it('builds every platform on the runner the AOT preview uses', () => {
    const preview = read('bun-aot-preview-release.yml').jobs;
    expect(build.strategy.matrix.include).toEqual([
      { target: 'linux-x64', runner: preview.build_and_qualify['runs-on'] },
      {
        target: 'linux-arm64',
        runner: preview.build_and_qualify_arm64['runs-on'],
      },
      {
        target: 'darwin-arm64',
        runner: preview.build_and_qualify_darwin_arm64['runs-on'],
      },
    ]);
  });

  it('tests and packages what was signed, and uploads it after an install', () => {
    const names = build.steps.map((entry) => entry.name ?? entry.uses);
    const order = [
      'Compile',
      'Sign (ad hoc)',
      'Sign and notarize',
      'Test the executable',
      'Package',
      'Install and start it without Node or Bun',
    ].map((name) => names.indexOf(name));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(names.at(-1)).toMatch(/^actions\/upload-artifact@/);
    expect(build.steps.some((entry) => entry['continue-on-error'])).toBe(false);
  });

  it('gives signing keys to one step, and not in a dry run', () => {
    const sign = step(build, 'Sign and notarize');
    expect(sign.if).toBe("runner.os == 'macOS' && !inputs.dry_run");
    expect(sign.run).toContain('--mode release');
    expect(step(build, 'Sign (ad hoc)').if).toBe(
      "runner.os == 'macOS' && inputs.dry_run",
    );
    const text = JSON.stringify(workflow);
    expect(text.match(/secrets\./g)).toHaveLength(
      JSON.stringify(sign.env).match(/secrets\./g).length,
    );
  });

  describe.skipIf(process.platform === 'win32')('creating the release', () => {
    const NOT_FOUND = 'echo "gh: Not Found (HTTP 404)" >&2; exit 1';
    /** A `gh` that finds no tag and no release, unless told otherwise. */
    const gh = ({ tag = NOT_FOUND, releases = 'echo v0.31.1' } = {}) => `
case "$*" in
  *git/ref/tags*) ${tag} ;;
  *releases?per_page*) ${releases} ;;
  "release create "*) printf '%s\\n' "$@" > "$RUNNER_TEMP/created" ;;
  *) echo "unexpected: gh $*" >&2; exit 9 ;;
esac`;
    const archives = [
      'qwen-darwin-arm64.tar.gz',
      'qwen-linux-arm64.tar.gz',
      'qwen-linux-x64.tar.gz',
    ];
    function create(files, stub = gh()) {
      const assets = path.join(root, 'assets');
      mkdirSync(assets);
      for (const file of files) writeFileSync(path.join(assets, file), file);
      const result = bash(
        ['-c', step(release, 'Create the draft prerelease').run],
        {
          stubs: {
            gh: stub,
            sha256sum: 'exec shasum -a 256 "$@"',
          },
          env: { VERSION: '1.0.0-beta.1', GITHUB_SHA: 'c0ffee' },
        },
      );
      const created = readdirSync(root).includes('created')
        ? readFileSync(path.join(root, 'created'), 'utf8').split('\n')
        : undefined;
      return { ...result, created, assets };
    }

    it('needs every build and no dry run', () => {
      expect(release.needs).toEqual(['prepare', 'build']);
      expect(release.if).toBe('${{ !inputs.dry_run }}');
    });

    it('makes a draft prerelease of the built commit, with checksums', () => {
      const { status, output, created, assets } = create(archives);
      expect(output).not.toContain('::error::');
      expect(status).toBe(0);
      expect(created.slice(0, 7)).toEqual([
        'release',
        'create',
        'qwen-next-v1.0.0-beta.1',
        ...archives,
        'SHA256SUMS',
      ]);
      expect(created).toEqual(
        expect.arrayContaining(['--draft', '--prerelease', '--latest=false']),
      );
      expect(created[created.indexOf('--target') + 1]).toBe('c0ffee');
      const sums = readFileSync(path.join(assets, 'SHA256SUMS'), 'utf8');
      expect(sums.trim().split('\n')).toEqual(
        archives.map((name) =>
          expect.stringMatching(new RegExp(`^[0-9a-f]{64}  ${name}$`)),
        ),
      );
      const notes = readFileSync(path.join(root, 'notes.md'), 'utf8');
      expect(notes).toContain(
        'sh install-qwen-next.sh --tag qwen-next-v1.0.0-beta.1\n',
      );
    });

    it.each([
      ['a platform is missing', archives.slice(1)],
      ['there is an unknown file', [...archives, 'qwen-win32-x64.tar.gz']],
    ])('creates nothing when %s', (_, files) => {
      const { status, created } = create(files);
      expect(status).toBe(1);
      expect(created).toBeUndefined();
    });

    it.each([
      ['the tag exists', { tag: 'echo {}' }, 'already exists'],
      [
        'a release or draft exists',
        { releases: 'printf "v0.31.1\\nqwen-next-v1.0.0-beta.1\\n"' },
        'already exists',
      ],
      [
        'the tag cannot be looked up',
        { tag: 'echo "HTTP 502" >&2; exit 1' },
        'Could not look up',
      ],
      [
        'the releases cannot be listed',
        { releases: 'echo "HTTP 502" >&2; exit 1' },
        'HTTP 502',
      ],
    ])('creates nothing when %s', (_, options, message) => {
      const { status, output, created } = create(archives, gh(options));
      expect(output).toContain(message);
      expect(status).not.toBe(0);
      expect(created).toBeUndefined();
    });

    it('takes the release of a longer version for another one', () => {
      const { status } = create(
        archives,
        gh({ releases: 'echo qwen-next-v1.0.0-beta.10' }),
      );
      expect(status).toBe(0);
    });
  });
});

describe('qwen-next-v* tags and other workflows', () => {
  const TAG = 'qwen-next-v1.0.0-beta.1';
  const workflows = readdirSync('.github/workflows')
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => [name, read(name)]);

  it('match no tag filter', () => {
    const filters = workflows.flatMap(([, { on }]) => on?.push?.tags ?? []);
    expect(filters.length).toBeGreaterThan(0);
    for (const filter of filters) {
      expect(path.matchesGlob(TAG, filter), filter).toBe(false);
    }
    // Without a filter, a push event includes tags.
    for (const [name, { on }] of workflows) {
      if (!on || typeof on !== 'object' || !('push' in on)) continue;
      expect(on.push?.branches ?? on.push?.tags, name).toBeDefined();
    }
  });

  // Each was checked by hand; a new listener needs the same check.
  it('reach only release listeners that skip them', () => {
    const listeners = workflows
      .filter(([, { on }]) => on && typeof on === 'object' && 'release' in on)
      .map(([name]) => name);
    expect(listeners).toEqual([
      'desktop-release.yml',
      'dsw-swe-verified-release.yml',
      'finalize-release.yml',
      'release-chrome-extension.yml',
      'release-sdk.yml',
      'release-vscode-companion.yml',
      'sync-release-to-oss.yml',
    ]);
    for (const [name, { jobs }] of workflows) {
      if (!listeners.includes(name)) continue;
      const first = Object.values(jobs)[0];
      if (name === 'dsw-swe-verified-release.yml') {
        // It runs, and starts no benchmark for a tag of this form.
        expect(JSON.stringify(first.steps)).not.toContain('qwen-next');
        expect(jobs.benchmark.if).toContain("should_run == 'true'");
      } else {
        expect(first.if, name).toMatch(
          /startsWith\(\s*github\.event\.release\.tag_name,\s*'v'\)/,
        );
      }
    }
  });
});

describe.skipIf(process.platform === 'win32')('sign-bun-aot-macos.sh', () => {
  const script = path.resolve('.github/scripts/sign-bun-aot-macos.sh');
  // Records what is signed and answers the checks that follow.
  const codesign = `
case "$1" in
  --force) printf '%s\\n' "$*" >> "$RUNNER_TEMP/signed" ;;
  -dv) echo 'CodeDirectory v=20500 flags=0x10002(adhoc,runtime)' >&2 ;;
  -d) echo 'com.apple.security.cs.allow-jit com.apple.security.cs.allow-unsigned-executable-memory com.apple.security.cs.disable-library-validation' ;;
esac`;
  const sign = (args, stub = codesign) =>
    bash([script, ...args], { stubs: { codesign: stub, file: 'echo Mach-O' } });
  const signed = () =>
    readFileSync(path.join(root, 'signed'), 'utf8').trim().split('\n');

  it('signs a single executable in place with the entitlements', () => {
    const qwen = path.join(root, 'qwen');
    writeFileSync(qwen, 'x');
    const result = sign(['--executable', qwen, '--mode', 'adhoc']);
    expect(result.output).toContain(`Signed ${qwen}`);
    expect(result.status).toBe(0);
    expect(signed()).toEqual([
      expect.stringMatching(
        /^--force --sign - --options runtime --entitlements .*\.plist .*\/qwen$/,
      ),
    ]);
  });

  it('fails when the executable has no entitlements after signing', () => {
    const qwen = path.join(root, 'qwen');
    writeFileSync(qwen, 'x');
    const stub = codesign.replace(/-d\) echo .*;;/, '-d) echo none ;;');
    const result = sign(['--executable', qwen, '--mode', 'adhoc'], stub);
    expect(result.output).toContain('missing required Bun Hardened Runtime');
    expect(result.status).toBe(1);
  });

  it('still signs every binary of an archive and packs it again', () => {
    const pkg = path.join(root, 'qwen-code');
    for (const file of ['lib/qwen-aot', 'bun/bin/bun', 'lib/addon.node']) {
      mkdirSync(path.dirname(path.join(pkg, file)), { recursive: true });
      writeFileSync(path.join(pkg, file), 'x');
    }
    const archive = path.join(root, 'preview.tar.gz');
    spawnSync('tar', ['-czf', archive, '-C', root, 'qwen-code']);
    const out = path.join(root, 'out');
    const result = sign([
      ...['--archive', archive, '--out-dir', out, '--mode', 'adhoc'],
    ]);
    expect(result.output).toContain('Signed 3 Mach-O binaries');
    expect(result.status).toBe(0);
    expect(
      signed()
        .filter((line) => line.includes('--entitlements'))
        .map((line) => path.basename(line))
        .sort(),
    ).toEqual(['bun', 'qwen-aot']);
    expect(signed()).toHaveLength(3);
    expect(readdirSync(out).sort()).toEqual(['SHA256SUMS', 'preview.tar.gz']);
  });

  it.each([
    [['--mode', 'adhoc'], 'Usage'],
    [
      ['--executable', 'a', '--archive', 'b', '--mode', 'adhoc'],
      'cannot be combined',
    ],
    [['--executable', '/nonexistent', '--mode', 'adhoc'], 'not found'],
    [['--executable', script, '--mode', 'release'], 'MAC_CSC_LINK is required'],
  ])('refuses %j', (args, message) => {
    const result = sign(args);
    expect(result.output).toContain(message);
    expect(result.status).toBe(1);
  });
});
