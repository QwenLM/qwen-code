/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BUILDER_TARBALL_COPY_LINE,
  RUNTIME_STAGE_MARKER,
} from '../build_sandbox_markers.js';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const scriptPath = path.join(repoRoot, 'scripts', 'build_sandbox.js');

// The marker stands in for whatever the Dockerfile prints before it fails —
// the packaging size guard, an apt error, a killed process. BuildKit puts the
// actionable failure on stderr, so the fixture does too.
const FAILURE_MARKER = 'FAKE-DOCKER-BUILD-FAILURE-MARKER';

let fakeBinDir;

/**
 * Installs a `docker` on PATH that echoes a marker and exits non-zero for
 * `build`, and succeeds for everything else (`image prune`, version probes).
 */
function installFakeDocker() {
  const fakeDocker = path.join(fakeBinDir, 'docker');
  writeFileSync(
    fakeDocker,
    [
      '#!/bin/sh',
      'if [ "$1" = "build" ]; then',
      `  awk 'BEGIN{for(i=0;i<40000;i++) print "PAD-LINE-" i}'`,
      `  echo "${FAILURE_MARKER}" >&2`,
      '  [ "$FAKE_DOCKER_PAUSE" = "true" ] && sleep 1',
      '  exit 1',
      'fi',
      'exit 0',
      '',
    ].join('\n'),
  );
  chmodSync(fakeDocker, 0o755);
}

function buildSandboxEnv(env) {
  return {
    ...process.env,
    PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}`,
    QWEN_SANDBOX: 'docker',
    VERBOSE: '',
    CI: '',
    ...env,
  };
}

/** Runs build_sandbox.js with the fake docker, never throwing on failure. */
function runBuildSandbox(env) {
  try {
    const stdout = execFileSync(
      process.execPath,
      [scriptPath, '-s', '--no-prune'],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        env: buildSandboxEnv(env),
      },
    );
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: err.stdout?.toString() ?? '',
      stderr: err.stderr?.toString() ?? '',
    };
  }
}

describe.skipIf(os.platform() === 'win32')(
  'build_sandbox.js image build output',
  () => {
    beforeEach(() => {
      fakeBinDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-fake-docker-'));
      installFakeDocker();
    });

    afterEach(() => {
      rmSync(fakeBinDir, { recursive: true, force: true });
    });

    it('prints the captured build output when a quiet build fails', () => {
      const { status, stdout, stderr } = runBuildSandbox({});
      const combined = `${stdout}${stderr}`;
      const blockStart = combined.indexOf('--- last 200 lines of');
      const blockEnd = combined.indexOf('--- end of build output');
      const block = combined.slice(blockStart, blockEnd);

      expect(status).not.toBe(0);
      expect(blockStart).not.toBe(-1);
      expect(blockEnd).toBeGreaterThan(blockStart);
      expect(block).toContain(FAILURE_MARKER);
      expect(block).not.toContain('PAD-LINE-0\n');
      expect(combined.split(FAILURE_MARKER)).toHaveLength(2);
    });

    it('streams the build output under CI without waiting for a failure', async () => {
      const child = spawn(process.execPath, [scriptPath, '-s', '--no-prune'], {
        cwd: repoRoot,
        env: buildSandboxEnv({ CI: 'true', FAKE_DOCKER_PAUSE: 'true' }),
      });
      let combined = '';
      let markOutputSeen;
      const outputSeen = new Promise((resolve) => {
        markOutputSeen = resolve;
      });
      for (const stream of [child.stdout, child.stderr]) {
        stream.on('data', (chunk) => {
          combined += chunk.toString();
          if (combined.includes(FAILURE_MARKER)) markOutputSeen();
        });
      }
      const closed = new Promise((resolve) => {
        child.once('close', (status) => resolve(status ?? 1));
      });

      expect(await Promise.race([outputSeen, closed])).toBeUndefined();
      const status = await closed;
      expect(status).not.toBe(0);
      expect(combined).toContain(FAILURE_MARKER);
      // Streamed output is not re-printed from a capture buffer.
      expect(combined).not.toContain('end of build output');
    });

    it('streams the build output under VERBOSE', () => {
      const { status, stdout, stderr } = runBuildSandbox({ VERBOSE: 'true' });
      const combined = `${stdout}${stderr}`;

      expect(status).not.toBe(0);
      expect(combined).toContain(FAILURE_MARKER);
      expect(combined).not.toContain('end of build output');
    });

    it('forwards BUILD_SANDBOX_FLAGS (including quoted IPv6 build args) to docker build', () => {
      const argvLog = path.join(fakeBinDir, 'docker-argv.log');
      const fakeDocker = path.join(fakeBinDir, 'docker');
      writeFileSync(
        fakeDocker,
        [
          '#!/bin/sh',
          'if [ "$1" = "build" ]; then',
          `  printf '%s\\n' "$@" > "${argvLog}"`,
          'fi',
          'exit 0',
          '',
        ].join('\n'),
      );
      chmodSync(fakeDocker, 0o755);

      const { status, stderr } = runBuildSandbox({
        BUILD_SANDBOX_FLAGS:
          "--label org.qwen-code.ci.sandbox=true --build-arg NPM_CONFIG_REGISTRY=https://registry.npmmirror.com --build-arg 'HTTPS_PROXY=http://[fd00::10]:3128' --build-arg 'NO_PROXY=localhost,127.0.0.1,[::1],[fd00::1]'",
      });
      expect(status, stderr).toBe(0);
      const argv = readFileSync(argvLog, 'utf8').trim().split('\n');
      expect(argv).toContain('org.qwen-code.ci.sandbox=true');
      expect(argv).toContain(
        'NPM_CONFIG_REGISTRY=https://registry.npmmirror.com',
      );
      expect(argv).toContain('HTTPS_PROXY=http://[fd00::10]:3128');
      expect(argv).toContain('NO_PROXY=localhost,127.0.0.1,[::1],[fd00::1]');
    });

    it('fails closed when --prebuilt is requested without matching host support or bundle', () => {
      const emptyWorkspace = mkdtempSync(
        path.join(os.tmpdir(), 'qwen-prebuilt-empty-'),
      );
      try {
        symlinkSync(
          path.join(repoRoot, 'scripts'),
          path.join(emptyWorkspace, 'scripts'),
        );
        writeFileSync(
          path.join(emptyWorkspace, 'package.json'),
          JSON.stringify({ version: '0.0.0-test' }),
        );
        try {
          execFileSync(
            process.execPath,
            [scriptPath, '-s', '--prebuilt', '--no-prune'],
            {
              cwd: emptyWorkspace,
              encoding: 'utf8',
              env: buildSandboxEnv({}),
            },
          );
          expect.unreachable('expected build_sandbox --prebuilt to fail');
        } catch (err) {
          const combined = `${err.stdout?.toString() ?? ''}${err.stderr?.toString() ?? ''}`;
          if (os.platform() !== 'linux') {
            expect(combined).toContain('--prebuilt is only supported on Linux');
          } else {
            expect(combined).toContain('--prebuilt requires an already-built');
          }
        }
      } finally {
        rmSync(emptyWorkspace, { recursive: true, force: true });
      }
    });

    it('pins the Dockerfile markers the --prebuilt path slices on', () => {
      const dockerfile = readFileSync(
        path.join(repoRoot, 'Dockerfile'),
        'utf8',
      );
      expect(dockerfile.split(RUNTIME_STAGE_MARKER)).toHaveLength(2);
      const runtimeStage = dockerfile.slice(
        dockerfile.indexOf(RUNTIME_STAGE_MARKER),
      );
      // The --prebuilt build context holds only the staged Dockerfile and the
      // two tarballs, so the runtime stage's COPY/ADD inventory must be exactly
      // this one builder-sourced tarball copy: a second COPY --from=builder
      // would reference the absent builder stage and fail the release build.
      expect(
        runtimeStage
          .split('\n')
          .filter((line) => /^\s*(COPY|ADD)\s/i.test(line)),
      ).toEqual([BUILDER_TARBALL_COPY_LINE]);
      // The staged slice must also carry the ARG/ENV declarations the runtime
      // stage depends on: hoisting a default above the marker (e.g. keeping a
      // bare `ARG SANDBOX_NAME` in the stage) would ship an image with SANDBOX
      // unset while this COPY/ADD pin stays green.
      for (const decl of [
        'ARG SANDBOX_NAME="qwen-code-sandbox"',
        'ARG CLI_VERSION_ARG',
        'ARG APT_MIRROR=',
        'ARG NPM_CONFIG_REGISTRY=',
        'ENV SANDBOX="$SANDBOX_NAME"',
        'ENV CLI_VERSION=$CLI_VERSION_ARG',
        'ENV NPM_CONFIG_PREFIX=/usr/local/share/npm-global',
        'ENV PATH=$PATH:/usr/local/share/npm-global/bin',
      ]) {
        expect(runtimeStage).toContain(decl);
      }
    });
  },
);
