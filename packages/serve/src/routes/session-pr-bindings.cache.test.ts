/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import * as sessionPrService from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  resetBindingsScanCacheForTesting,
  SCAN_FAILURE_WARN_COOLDOWN_MS,
  scanWorkspaceBindings,
  type SessionPrBindingSummary,
} from './session-pr-bindings.js';

const watchMocks = vi.hoisted(() => ({
  collectActivePrWatches: vi.fn(),
}));

vi.mock('./session-pr-watches.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./session-pr-watches.js')>();
  return {
    ...actual,
    collectActivePrWatches: watchMocks.collectActivePrWatches,
  };
});

const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';

function makeRuntime(workspaceCwd: string): WorkspaceRuntime {
  return {
    workspaceId: workspaceCwd,
    workspaceCwd,
    primary: true,
    trusted: true,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
    },
    bridge: {
      listWorkspaceSessions: () => [],
    } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}

describe('scanWorkspaceBindings fingerprint cache, negative cache, and log throttling', () => {
  let tmpRoot: string;
  let workspaceCwd: string;
  let chatsDir: string;

  beforeEach(async () => {
    resetBindingsScanCacheForTesting();
    watchMocks.collectActivePrWatches.mockReset();
    watchMocks.collectActivePrWatches.mockResolvedValue(new Map());
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'pr-bindings-cache-'));
    process.env['QWEN_RUNTIME_DIR'] = tmpRoot;
    const rawCwd = path.join(tmpRoot, 'repo');
    await fsp.mkdir(rawCwd, { recursive: true });
    workspaceCwd = await fsp.realpath(rawCwd);
    chatsDir = path.join(new Storage(workspaceCwd).getProjectDir(), 'chats');
    await fsp.mkdir(chatsDir, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetBindingsScanCacheForTesting();
    delete process.env['QWEN_RUNTIME_DIR'];
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  async function seedSession(
    sessionId: string,
    prNumbers: number[],
  ): Promise<{ transcriptPath: string; prPath: string }> {
    const transcriptPath = path.join(chatsDir, `${sessionId}.jsonl`);
    const prPath = path.join(chatsDir, `${sessionId}.pr.json`);
    await fsp.writeFile(
      transcriptPath,
      `${JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-20T00:00:00Z',
        type: 'user',
        cwd: workspaceCwd,
        version: '0.30.9',
        message: { role: 'user', parts: [{ text: 'hello' }] },
      })}\n`,
      'utf8',
    );
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: prNumbers.map((number) => ({
          number,
          url: `https://github.com/QwenLM/qwen-code/pull/${number}`,
          createdAt: '2026-12-20T00:00:00Z',
          state: 'open',
          activity: {
            observedAt: '2026-12-20T01:00:00Z',
            headSha: 'a'.repeat(40),
            unresolvedReviewThreads: 1,
          },
        })),
      }),
      'utf8',
    );
    return { transcriptPath, prPath };
  }

  it('hits memory cache with zero transcript/sidecar reads on unchanged stamps and invalidates on edits', async () => {
    const { prPath } = await seedSession(SESSION_A, [101]);
    const runtime = makeRuntime(workspaceCwd);

    // Advance clock past the 50ms racy window so ctime/mtime are non-racy.
    let fakeNow = Date.now() + 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const belongsSpy = vi.spyOn(
      SessionService.prototype,
      'sessionPrSidecarBelongsToCurrentProject',
    );
    const listItemSpy = vi.spyOn(
      SessionService.prototype,
      'getSessionListItem',
    );
    const readPrSpy = vi.spyOn(sessionPrService, 'readSessionPrsDetailed');

    const firstOut: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, firstOut)).toBe(false);
    expect(firstOut).toHaveLength(1);
    expect(firstOut[0]!.prs.map((p) => p.number)).toEqual([101]);
    expect(belongsSpy).toHaveBeenCalledTimes(1);
    expect(listItemSpy).toHaveBeenCalledTimes(1);
    expect(readPrSpy).toHaveBeenCalledTimes(1);

    // Second scan on unchanged files performs zero file reads.
    const secondOut: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, secondOut)).toBe(false);
    expect(secondOut[0]!.prs.map((p) => p.number)).toEqual([101]);
    expect(belongsSpy).toHaveBeenCalledTimes(1);
    expect(listItemSpy).toHaveBeenCalledTimes(1);
    expect(readPrSpy).toHaveBeenCalledTimes(1);

    // Links view reuses the same cached sidecar without dropping activity.
    const linksOut: SessionPrBindingSummary[] = [];
    expect(
      await scanWorkspaceBindings(runtime, linksOut, undefined, 'links'),
    ).toBe(false);
    expect(linksOut[0]!.prs[0]?.activity?.unresolvedReviewThreads).toBe(1);
    expect(firstOut[0]!.prs[0]?.activity).toBeUndefined();
    expect(readPrSpy).toHaveBeenCalledTimes(1);

    // Modify PR sidecar -> cache invalidates and re-reads only the sidecar.
    await sessionPrService.upsertSessionPr(prPath, {
      number: 202,
      url: 'https://github.com/QwenLM/qwen-code/pull/202',
      state: 'open',
    });
    fakeNow += 10_000;
    const thirdOut: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, thirdOut)).toBe(false);
    expect(thirdOut[0]!.prs.map((p) => p.number)).toEqual([101, 202]);
    expect(belongsSpy).toHaveBeenCalledTimes(1);
    expect(listItemSpy).toHaveBeenCalledTimes(1);
    expect(readPrSpy).toHaveBeenCalledTimes(2);
  });

  it('negative-caches symlink transcripts, throttles repeated stderr warnings, re-emits on failure-set change or cooldown, and re-arms on recovery', async () => {
    const targetFile = path.join(tmpRoot, 'external-transcript.jsonl');
    await fsp.writeFile(targetFile, '{"sessionId":"x"}\n', 'utf8');

    const symlinkTranscript = path.join(chatsDir, `${SESSION_A}.jsonl`);
    await fsp.symlink(targetFile, symlinkTranscript);
    const prPathA = path.join(chatsDir, `${SESSION_A}.pr.json`);
    await sessionPrService.upsertSessionPr(prPathA, {
      number: 55,
      url: 'https://github.com/QwenLM/qwen-code/pull/55',
      state: 'open',
    });

    // Advance clock past racy window so symlink lstat ctime is non-racy.
    let fakeNow = Date.now() + 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const stderrLines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
      stderrLines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);

    const listItemSpy = vi.spyOn(
      SessionService.prototype,
      'getSessionListItem',
    );
    const runtime = makeRuntime(workspaceCwd);

    // 1st scan: fails as partial, emits 1 warning.
    expect(await scanWorkspaceBindings(runtime, [])).toBe(true);
    expect(listItemSpy).toHaveBeenCalledTimes(1);
    expect(
      stderrLines.filter((l) => l.includes('PR bindings scan:')),
    ).toHaveLength(1);

    // 2nd & 3rd scans within cooldown: negative-cached (zero getSessionListItem
    // re-reads), still returns partial=true, and suppresses duplicate warnings.
    fakeNow += 60_000;
    expect(await scanWorkspaceBindings(runtime, [])).toBe(true);
    fakeNow += 60_000;
    expect(await scanWorkspaceBindings(runtime, [])).toBe(true);
    expect(listItemSpy).toHaveBeenCalledTimes(1);
    expect(
      stderrLines.filter((l) => l.includes('PR bindings scan:')),
    ).toHaveLength(1);

    // Past cooldown window: emits 1 summary line noting suppressed repeats.
    fakeNow += SCAN_FAILURE_WARN_COOLDOWN_MS;
    expect(await scanWorkspaceBindings(runtime, [])).toBe(true);
    const afterCooldown = stderrLines.filter((l) =>
      l.includes('PR bindings scan:'),
    );
    expect(afterCooldown).toHaveLength(2);
    expect(afterCooldown[1]).toContain('(2 suppressed repeats)');

    // Failure set changes (second corrupt sidecar appears) -> warns immediately.
    await seedSession(SESSION_B, [77]);
    const prPathB = path.join(chatsDir, `${SESSION_B}.pr.json`);
    await fsp.writeFile(prPathB, '{not-json', 'utf8');
    fakeNow += 1_000;
    expect(await scanWorkspaceBindings(runtime, [])).toBe(true);
    expect(
      stderrLines.filter((l) => l.includes('PR bindings scan:')),
    ).toHaveLength(3);

    // Fix both failures -> partial clears and warning latch re-arms.
    await fsp.unlink(symlinkTranscript);
    await seedSession(SESSION_A, [55]);
    await seedSession(SESSION_B, [77]);
    fakeNow += 1_000;
    const recoveredOut: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, recoveredOut)).toBe(false);
    expect(recoveredOut).toHaveLength(2);

    // New failure after recovery warns immediately without waiting for cooldown.
    await fsp.writeFile(prPathB, '{broken-again', 'utf8');
    fakeNow += 1_000;
    expect(await scanWorkspaceBindings(runtime, [])).toBe(true);
    expect(
      stderrLines.filter((l) => l.includes('PR bindings scan:')),
    ).toHaveLength(4);
  });

  it('does not poison the cache from a scan inside the racy timestamp window', async () => {
    const { prPath } = await seedSession(SESSION_A, [101]);
    const runtime = makeRuntime(workspaceCwd);

    // 1. Scan immediately while the file is still inside the 50ms racy window.
    const firstOut: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, firstOut)).toBe(false);
    expect(firstOut[0]!.prs.map((p) => p.number)).toEqual([101]);

    // 2. Overwrite in place with an equal-length PR payload (101 -> 102)
    //    within the same coarse FS tick.
    const raw = await fsp.readFile(prPath, 'utf8');
    const updated = raw.replaceAll('101', '102');
    expect(updated.length).toBe(raw.length);
    await fsp.writeFile(prPath, updated, 'utf8');

    // 3. Advance clock past the racy window: because the racy scan did not
    //    populate the cache, the next scan must read the updated PR #102.
    const futureNow = Date.now() + 10_000;
    vi.spyOn(Date, 'now').mockReturnValue(futureNow);
    const secondOut: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, secondOut)).toBe(false);
    expect(secondOut[0]!.prs.map((p) => p.number)).toEqual([102]);
  });

  it('does not let an older concurrent scan overwrite a newer cached transcript snapshot', async () => {
    const { transcriptPath } = await seedSession(SESSION_A, [101]);
    const runtime = makeRuntime(workspaceCwd);
    const oldMtime = new Date('2026-01-02T03:04:05.000Z');
    await fsp.utimes(transcriptPath, oldMtime, oldMtime);

    const baseNow = Date.now();
    const fakeNow = baseNow + 10_000;
    vi.spyOn(Date, 'now').mockReturnValue(fakeNow);

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const original = SessionService.prototype.getSessionListItem;
    let calls = 0;
    vi.spyOn(SessionService.prototype, 'getSessionListItem').mockImplementation(
      function (
        this: SessionService,
        ...args: Parameters<SessionService['getSessionListItem']>
      ) {
        calls += 1;
        if (calls === 1) {
          const pending = original.apply(this, args);
          return pending.then(async (item) => {
            await firstGate;
            return item;
          });
        }
        return original.apply(this, args);
      },
    );

    const scanA = scanWorkspaceBindings(runtime, []);
    await vi.waitFor(() => expect(calls).toBe(1));

    const newMtime = new Date('2026-06-07T08:09:10.000Z');
    await fsp.appendFile(
      transcriptPath,
      `${JSON.stringify({
        uuid: 'u2',
        parentUuid: 'u1',
        sessionId: SESSION_A,
        timestamp: '2026-06-07T08:09:10.000Z',
        type: 'user',
        cwd: workspaceCwd,
        version: '0.30.9',
        message: { role: 'user', parts: [{ text: 'updated' }] },
      })}\n`,
      'utf8',
    );
    await fsp.utimes(transcriptPath, newMtime, newMtime);

    const outB: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, outB)).toBe(false);
    expect(outB[0]!.updatedAt).toBe(newMtime.toISOString());

    releaseFirst();
    expect(await scanA).toBe(false);

    const outC: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, outC)).toBe(false);
    expect(outC[0]!.updatedAt).toBe(newMtime.toISOString());
    // Scan C must be served from the newer cached transcript without rereading.
    expect(calls).toBe(2);
  });

  it('does not reuse cached snapshots while file timestamps are inside the racy window', async () => {
    const { transcriptPath, prPath } = await seedSession(SESSION_A, [101]);
    const runtime = makeRuntime(workspaceCwd);
    const [transcriptStat, prStat] = await Promise.all([
      fsp.stat(transcriptPath),
      fsp.stat(prPath),
    ]);
    vi.spyOn(Date, 'now').mockReturnValue(
      Math.max(
        transcriptStat.ctimeMs,
        transcriptStat.mtimeMs,
        prStat.ctimeMs,
        prStat.mtimeMs,
      ),
    );
    const listItemSpy = vi.spyOn(
      SessionService.prototype,
      'getSessionListItem',
    );
    const readPrSpy = vi.spyOn(sessionPrService, 'readSessionPrsDetailed');

    const firstOut: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, firstOut)).toBe(false);
    const secondOut: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, secondOut)).toBe(false);

    expect(firstOut[0]!.prs.map((p) => p.number)).toEqual([101]);
    expect(secondOut[0]!.prs.map((p) => p.number)).toEqual([101]);
    expect(listItemSpy).toHaveBeenCalledTimes(2);
    expect(readPrSpy).toHaveBeenCalledTimes(2);
  });

  it('revalidates ownership when the runtime-status sidecar appears or disappears', async () => {
    const { transcriptPath } = await seedSession(SESSION_A, [101]);
    // Make the transcript cwd mismatch so ownership depends on runtime status.
    const record = JSON.parse(
      (await fsp.readFile(transcriptPath, 'utf8')).trim(),
    );
    record.cwd = path.join(tmpRoot, 'other-repo');
    await fsp.writeFile(transcriptPath, `${JSON.stringify(record)}\n`, 'utf8');
    const runtimeStatusPath = path.join(chatsDir, `${SESSION_A}.runtime.json`);
    const writeStatus = () =>
      fsp.writeFile(
        runtimeStatusPath,
        JSON.stringify({
          schema_version: 1,
          pid: 4242,
          session_id: SESSION_A,
          work_dir: workspaceCwd,
          hostname: 'test-host',
          started_at: 1_800_000_000_000,
          qwen_version: '0.30.9',
        }),
        'utf8',
      );
    await writeStatus();
    const runtime = makeRuntime(workspaceCwd);
    let fakeNow = Date.now() + 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const out1: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, out1)).toBe(false);
    expect(out1[0]?.prs.map((p) => p.number)).toEqual([101]);

    await fsp.unlink(runtimeStatusPath);
    fakeNow += 10_000;
    const out2: SessionPrBindingSummary[] = [];
    await scanWorkspaceBindings(runtime, out2);
    expect(out2).toHaveLength(0);

    await writeStatus();
    fakeNow += 10_000;
    const out3: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, out3)).toBe(false);
    expect(out3[0]?.prs.map((p) => p.number)).toEqual([101]);
  });

  it('retries a transient sidecar read error instead of pinning it to the fingerprint', async () => {
    await seedSession(SESSION_A, [101]);
    const runtime = makeRuntime(workspaceCwd);
    let fakeNow = Date.now() + 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    const readSpy = vi.spyOn(sessionPrService, 'readSessionPrsDetailed');
    readSpy.mockImplementationOnce(async () => {
      throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    });

    const out1: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, out1)).toBe(true);
    expect(out1).toHaveLength(0);

    fakeNow += 7 * 24 * 60 * 60 * 1000;
    const out2: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, out2)).toBe(false);
    expect(out2[0]?.prs.map((p) => p.number)).toEqual([101]);
    expect(readSpy).toHaveBeenCalledTimes(2);
  });

  it('prevents a slow earlier scan from overwriting newer ownership after runtime status appears', async () => {
    const { transcriptPath } = await seedSession(SESSION_A, [101]);
    const record = JSON.parse(
      (await fsp.readFile(transcriptPath, 'utf8')).trim(),
    );
    record.cwd = path.join(tmpRoot, 'other-repo');
    await fsp.writeFile(transcriptPath, `${JSON.stringify(record)}\n`, 'utf8');
    const runtimeStatusPath = path.join(chatsDir, `${SESSION_A}.runtime.json`);
    const runtime = makeRuntime(workspaceCwd);
    let fakeNow = Date.now() + 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const originalBelongs =
      SessionService.prototype.sessionPrSidecarBelongsToCurrentProject;
    let enteredA!: () => void;
    let resumeA!: () => void;
    const atGate = new Promise<void>((resolve) => {
      enteredA = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      resumeA = resolve;
    });
    vi.spyOn(
      SessionService.prototype,
      'sessionPrSidecarBelongsToCurrentProject',
    ).mockImplementationOnce(async function (
      this: SessionService,
      ...args: Parameters<typeof originalBelongs>
    ) {
      const result = await originalBelongs.apply(this, args);
      enteredA();
      await gate;
      return result;
    });

    const outA: SessionPrBindingSummary[] = [];
    const scanA = scanWorkspaceBindings(runtime, outA);
    await atGate;
    await fsp.writeFile(
      runtimeStatusPath,
      JSON.stringify({
        schema_version: 1,
        pid: 4242,
        session_id: SESSION_A,
        work_dir: workspaceCwd,
        hostname: 'test-host',
        started_at: 1_800_000_000_000,
        qwen_version: '0.30.9',
      }),
      'utf8',
    );
    fakeNow += 10_000;

    const outB: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, outB)).toBe(false);
    expect(outB[0]?.prs.map((p) => p.number)).toEqual([101]);

    resumeA();
    expect(await scanA).toBe(false);
    expect(outA).toHaveLength(0);

    for (const view of ['delivery', 'links'] as const) {
      const outC: SessionPrBindingSummary[] = [];
      expect(await scanWorkspaceBindings(runtime, outC, undefined, view)).toBe(
        false,
      );
      expect(outC[0]?.prs.map((p) => p.number)).toEqual([101]);
    }
  });

  it('prevents a slow earlier scan from overwriting newer rejection after runtime status is removed', async () => {
    const { transcriptPath } = await seedSession(SESSION_A, [101]);
    const record = JSON.parse(
      (await fsp.readFile(transcriptPath, 'utf8')).trim(),
    );
    record.cwd = path.join(tmpRoot, 'other-repo');
    await fsp.writeFile(transcriptPath, `${JSON.stringify(record)}\n`, 'utf8');
    const runtimeStatusPath = path.join(chatsDir, `${SESSION_A}.runtime.json`);
    await fsp.writeFile(
      runtimeStatusPath,
      JSON.stringify({
        schema_version: 1,
        pid: 4242,
        session_id: SESSION_A,
        work_dir: workspaceCwd,
        hostname: 'test-host',
        started_at: 1_800_000_000_000,
        qwen_version: '0.30.9',
      }),
      'utf8',
    );
    const runtime = makeRuntime(workspaceCwd);
    let fakeNow = Date.now() + 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const originalBelongs =
      SessionService.prototype.sessionPrSidecarBelongsToCurrentProject;
    let enteredA!: () => void;
    let resumeA!: () => void;
    const atGate = new Promise<void>((resolve) => {
      enteredA = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      resumeA = resolve;
    });
    vi.spyOn(
      SessionService.prototype,
      'sessionPrSidecarBelongsToCurrentProject',
    ).mockImplementationOnce(async function (
      this: SessionService,
      ...args: Parameters<typeof originalBelongs>
    ) {
      const result = await originalBelongs.apply(this, args);
      enteredA();
      await gate;
      return result;
    });

    const outA: SessionPrBindingSummary[] = [];
    const scanA = scanWorkspaceBindings(runtime, outA);
    await atGate;
    await fsp.unlink(runtimeStatusPath);
    fakeNow += 10_000;

    const outB: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, outB)).toBe(false);
    expect(outB).toHaveLength(0);

    resumeA();
    await scanA;

    for (const view of ['delivery', 'links'] as const) {
      const outC: SessionPrBindingSummary[] = [];
      expect(await scanWorkspaceBindings(runtime, outC, undefined, view)).toBe(
        false,
      );
      expect(outC).toHaveLength(0);
    }
  });

  it('does not cache a negative ownership verdict when runtime status read fails transiently', async () => {
    const { transcriptPath } = await seedSession(SESSION_A, [101]);
    const record = JSON.parse(
      (await fsp.readFile(transcriptPath, 'utf8')).trim(),
    );
    record.cwd = path.join(tmpRoot, 'other-repo');
    await fsp.writeFile(transcriptPath, `${JSON.stringify(record)}\n`, 'utf8');
    const runtimeStatusPath = path.join(chatsDir, `${SESSION_A}.runtime.json`);
    await fsp.writeFile(
      runtimeStatusPath,
      JSON.stringify({
        schema_version: 1,
        pid: 4242,
        session_id: SESSION_A,
        work_dir: workspaceCwd,
        hostname: 'test-host',
        started_at: 1_800_000_000_000,
        qwen_version: '0.30.9',
      }),
      'utf8',
    );
    const runtime = makeRuntime(workspaceCwd);
    let fakeNow = Date.now() + 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    const belongsSpy = vi
      .spyOn(
        SessionService.prototype,
        'sessionPrSidecarBelongsToCurrentProject',
      )
      .mockResolvedValueOnce(false);

    const out1: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, out1)).toBe(false);
    expect(out1).toHaveLength(0);

    const out2: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, out2)).toBe(false);
    expect(out2[0]?.prs.map((p) => p.number)).toEqual([101]);

    fakeNow += 7 * 24 * 60 * 60 * 1000;
    const out3: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, out3)).toBe(false);
    expect(out3[0]?.prs.map((p) => p.number)).toEqual([101]);
    expect(belongsSpy).toHaveBeenCalledTimes(2);
  });

  it('prevents a slow earlier scan from overwriting ownership after transcript moves into workspace', async () => {
    const { transcriptPath } = await seedSession(SESSION_A, [101]);
    const record = JSON.parse(
      (await fsp.readFile(transcriptPath, 'utf8')).trim(),
    );
    record.cwd = path.join(tmpRoot, 'other-repo');
    await fsp.writeFile(transcriptPath, `${JSON.stringify(record)}\n`, 'utf8');
    const runtime = makeRuntime(workspaceCwd);
    let fakeNow = Date.now() + 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const originalBelongs =
      SessionService.prototype.sessionPrSidecarBelongsToCurrentProject;
    let enteredA!: () => void;
    let resumeA!: () => void;
    const atGate = new Promise<void>((resolve) => {
      enteredA = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      resumeA = resolve;
    });
    vi.spyOn(
      SessionService.prototype,
      'sessionPrSidecarBelongsToCurrentProject',
    ).mockImplementationOnce(async function (
      this: SessionService,
      ...args: Parameters<typeof originalBelongs>
    ) {
      const result = await originalBelongs.apply(this, args);
      enteredA();
      await gate;
      return result;
    });

    const outA: SessionPrBindingSummary[] = [];
    const scanA = scanWorkspaceBindings(runtime, outA);
    await atGate;
    await fsp.writeFile(
      transcriptPath,
      `${JSON.stringify({ ...record, cwd: workspaceCwd })}\n`,
      'utf8',
    );
    fakeNow += 10_000;

    const outB: SessionPrBindingSummary[] = [];
    expect(await scanWorkspaceBindings(runtime, outB)).toBe(false);
    expect(outB[0]?.prs.map((p) => p.number)).toEqual([101]);

    resumeA();
    expect(await scanA).toBe(false);
    expect(outA).toHaveLength(0);

    for (const view of ['delivery', 'links'] as const) {
      const outC: SessionPrBindingSummary[] = [];
      expect(await scanWorkspaceBindings(runtime, outC, undefined, view)).toBe(
        false,
      );
      expect(outC[0]?.prs.map((p) => p.number)).toEqual([101]);
    }
  });
});
