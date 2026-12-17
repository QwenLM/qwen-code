/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runStrictVerifier } from './strict-verification-runner.js';
import type { AuditSessionRunRequest } from './autofix-post-fix-audit.js';
import { parsePrWatchAuditState } from './pr-watch-store.js';

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function tempCheckout(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  const checkout = join(dir, 'checkout');
  await mkdir(checkout);
  return { dir, checkout };
}

function makeRequest(
  checkout: string,
  over: Partial<AuditSessionRunRequest> = {},
): AuditSessionRunRequest {
  return {
    runtime: { trusted: true, workspaceCwd: checkout },
    prKey: 'github.com/o/r#42',
    headSha: 'a'.repeat(40),
    worktreePath: checkout,
    stage: 'real_verification',
    signal: new AbortController().signal,
    ...over,
  } as AuditSessionRunRequest;
}

describe('strict-verification-runner', () => {
  it.skipIf(process.platform === 'win32')(
    'holds the verifier to safe tooling env vars without leaking secrets',
    async () => {
      const { dir, checkout } = await tempCheckout('strict-verify-');
      await writeFile(join(checkout, 'fixture'), 'local observation');
      const runner = join(dir, 'runner');
      const source = `#!${process.execPath}
const i = JSON.parse(process.argv[2]);
const e = process.env;
const envOk = !e.HOME && !e.XDG_CONFIG_HOME && !e.XDG_DATA_HOME && !e.APPDATA && !e.LOCALAPPDATA && !e.USERPROFILE && e.TMPDIR === '/tmp/custom' && e.LD_LIBRARY_PATH === '/opt/chromium-libs' && e.PATH.split(':').includes(require('node:path').dirname(process.execPath)) && e.NO_COLOR === '1' && e.CI === '1' && !e.QWEN_SERVER_TOKEN && !e.OPENAI_API_KEY && !e.GH_TOKEN && !e.NODE_OPTIONS && !e.LD_PRELOAD;
console.log(JSON.stringify({ prKey: i.prKey, headSha: i.headSha, status: envOk ? 'passed' : 'failed', scenario: 'read actual file on ' + i.baseRefName + '..' + i.headRefName, evidence: require('node:fs').readFileSync(i.checkout + '/fixture', 'utf8'), ab: 'baseline absent vs fixture present', mutation: 'fixture missing caused failure' }));`;
      await writeFile(runner, source, { mode: 0o700 });
      const request = makeRequest(checkout, {
        baseRefName: 'main',
        headRefName: 'feat/strict',
      });

      const { realVerification } = await runStrictVerifier(runner, request, {
        HOME: dir,
        XDG_CONFIG_HOME: join(dir, 'xdg-config'),
        XDG_DATA_HOME: join(dir, 'xdg-data'),
        APPDATA: join(dir, 'appdata'),
        LOCALAPPDATA: join(dir, 'local-appdata'),
        USERPROFILE: dir,
        TMPDIR: '/tmp/custom',
        LD_LIBRARY_PATH: '/opt/chromium-libs',
        LD_PRELOAD: '/tmp/evil.so',
        QWEN_SERVER_TOKEN: 'secret-token',
        OPENAI_API_KEY: 'secret-key',
        GH_TOKEN: 'ghp_secret',
        NODE_OPTIONS: '--inspect',
      });
      expect(realVerification).toMatchObject({
        status: 'passed',
        scenario: 'read actual file on main..feat/strict',
        evidence: 'local observation',
      });
      const state = {
        phase: 'clean',
        strict: true,
        openEndedCleanRounds: 2,
        totalRounds: 4,
        auditedHeadSha: request.headSha,
        realEnv: { status: 'passed', evidence: realVerification?.evidence },
      };
      expect(parsePrWatchAuditState(state)).toEqual(state);

      const inside = join(checkout, 'runner');
      await writeFile(inside, source, { mode: 0o700 });
      const blocked = await runStrictVerifier(inside, makeRequest(checkout));
      expect(blocked.realVerification?.status).toBe('blocked');
      expect(blocked.realVerification?.evidence).toContain('outside');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'terminates the verifier process group when aborted so grandchildren do not leak',
    async () => {
      const { dir, checkout } = await tempCheckout('strict-verify-abort-');
      const pidFile = join(dir, 'grandchild.pid');
      const runner = join(dir, 'slow-runner');
      const source = `#!${process.execPath}
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setInterval(() => {}, 1000);`;
      await writeFile(runner, source, { mode: 0o700 });

      const controller = new AbortController();
      const running = runStrictVerifier(
        runner,
        makeRequest(checkout, { signal: controller.signal }),
      );
      let grandchildPid = 0;
      await expect
        .poll(async () => {
          try {
            grandchildPid = Number((await readFile(pidFile, 'utf8')).trim());
            return grandchildPid;
          } catch {
            return 0;
          }
        })
        .toBeGreaterThan(0);

      controller.abort(new Error('superseded'));
      const res = await running;
      expect(res.realVerification?.status).toBe('blocked');
      expect(res.realVerification?.evidence).toContain('cancelled');

      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      await expect
        .poll(() => alive(grandchildPid), { timeout: 4000 })
        .toBe(false);
      if (alive(grandchildPid)) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    },
  );
});
