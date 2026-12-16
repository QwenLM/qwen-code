/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildStrictVerifierEnv,
  runStrictVerifier,
} from './strict-verification-runner.js';
import type { AuditSessionRunRequest } from './autofix-post-fix-audit.js';
import { parsePrWatchAuditState } from './pr-watch-store.js';

describe('strict-verification-runner', () => {
  it('forwards only safe tooling env vars and strips secrets and loader overrides', () => {
    const env = buildStrictVerifierEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/operator',
      TMPDIR: '/tmp/custom',
      LD_LIBRARY_PATH: '/opt/chromium-libs',
      QWEN_SERVER_TOKEN: 'super-secret-daemon-token',
      OPENAI_API_KEY: 'sk-secret',
      GH_TOKEN: 'ghp_secret',
      NODE_OPTIONS: '--require /tmp/evil.js',
      LD_PRELOAD: '/tmp/evil.so',
    });

    expect(env['HOME']).toBe('/home/operator');
    expect(env['TMPDIR']).toBe('/tmp/custom');
    expect(env['LD_LIBRARY_PATH']).toBe('/opt/chromium-libs');
    expect(env['PATH']).toContain(dirname(process.execPath));
    expect(env['NO_COLOR']).toBe('1');
    expect(env['CI']).toBe('1');
    expect(env['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(env['OPENAI_API_KEY']).toBeUndefined();
    expect(env['GH_TOKEN']).toBeUndefined();
    expect(env['NODE_OPTIONS']).toBeUndefined();
    expect(env['LD_PRELOAD']).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')(
    'accepts an external verifier, forwards refs without leaking secrets, and preserves scoped proof across storage',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'strict-verify-'));
      try {
        const checkout = join(dir, 'checkout');
        await mkdir(checkout);
        await writeFile(join(checkout, 'fixture'), 'local observation');
        const runner = join(dir, 'runner');
        const source = `#!${process.execPath}
const input = JSON.parse(process.argv[2]);
const evidence = require('node:fs').readFileSync(input.checkout + '/fixture', 'utf8');
const leaked = Boolean(process.env.QWEN_SERVER_TOKEN || process.env.OPENAI_API_KEY || process.env.NODE_OPTIONS);
console.log(JSON.stringify({
  prKey: input.prKey,
  headSha: input.headSha,
  status: leaked ? 'failed' : 'passed',
  scenario: 'read actual file on ' + input.baseRefName + '..' + input.headRefName,
  evidence,
  ab: 'baseline absent vs fixture present',
  mutation: 'fixture missing caused failure',
}));`;
        await writeFile(runner, source, { mode: 0o700 });
        const request = {
          runtime: { trusted: true, workspaceCwd: checkout },
          prKey: 'github.com/o/r#42',
          headSha: 'a'.repeat(40),
          baseRefName: 'main',
          headRefName: 'feat/strict',
          worktreePath: checkout,
          stage: 'real_verification',
          signal: new AbortController().signal,
        } as AuditSessionRunRequest;

        const { realVerification } = await runStrictVerifier(runner, request, {
          HOME: dir,
          QWEN_SERVER_TOKEN: 'secret-token',
          OPENAI_API_KEY: 'secret-key',
          NODE_OPTIONS: '--inspect',
        });
        expect(realVerification).toMatchObject({
          status: 'passed',
          headSha: request.headSha,
          prKey: request.prKey,
          scenario: 'read actual file on main..feat/strict',
          evidence: 'local observation',
        });
        const state = {
          phase: 'clean',
          strict: true,
          openEndedCleanRounds: 2,
          totalRounds: 4,
          targetHeadSha: request.headSha,
          auditedHeadSha: request.headSha,
          realEnv: { status: 'passed', evidence: realVerification?.evidence },
        };
        expect(parsePrWatchAuditState(state)).toEqual(state);

        const inside = join(checkout, 'runner');
        await writeFile(inside, source, { mode: 0o700 });
        const blocked = await runStrictVerifier(inside, request);
        expect(blocked.realVerification?.status).toBe('blocked');
        expect(blocked.realVerification?.evidence).toContain('outside');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'terminates the verifier process group when aborted so grandchildren do not leak',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'strict-verify-abort-'));
      try {
        const checkout = join(dir, 'checkout');
        await mkdir(checkout);
        const pidFile = join(dir, 'grandchild.pid');
        const runner = join(dir, 'slow-runner');
        const source = `#!${process.execPath}
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setInterval(() => {}, 1000);`;
        await writeFile(runner, source, { mode: 0o700 });

        const controller = new AbortController();
        const request = {
          runtime: { trusted: true, workspaceCwd: checkout },
          prKey: 'github.com/o/r#42',
          headSha: 'a'.repeat(40),
          worktreePath: checkout,
          stage: 'real_verification',
          signal: controller.signal,
        } as AuditSessionRunRequest;

        const running = runStrictVerifier(runner, request);
        let grandchildPid = 0;
        for (let i = 0; i < 60; i++) {
          try {
            grandchildPid = Number((await readFile(pidFile, 'utf8')).trim());
            if (grandchildPid > 0) break;
          } catch {
            // Wait for runner to spawn grandchild.
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(grandchildPid).toBeGreaterThan(0);

        controller.abort(new Error('superseded'));
        const res = await running;
        expect(res.realVerification?.status).toBe('blocked');
        expect(res.realVerification?.evidence).toContain('cancelled');

        let alive = true;
        for (let i = 0; i < 40; i++) {
          try {
            process.kill(grandchildPid, 0);
            await new Promise((resolve) => setTimeout(resolve, 50));
          } catch {
            alive = false;
            break;
          }
        }
        if (alive) {
          try {
            process.kill(grandchildPid, 'SIGKILL');
          } catch {
            // ignore
          }
        }
        expect(alive).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
