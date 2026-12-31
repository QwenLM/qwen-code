/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Content } from '@google/genai';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const probeControl = vi.hoisted(() => ({
  handler: null as
    | ((
        cwd: string,
        options?: { bypassCache?: boolean },
      ) => Promise<string | null>)
    | null,
}));

vi.mock('../utils/gitUtils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/gitUtils.js')>();
  return {
    ...actual,
    getRecentGitStatus: vi.fn().mockReturnValue('Sync fallback snapshot'),
  };
});

vi.mock('../utils/git-status-cache.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/git-status-cache.js')>();
  class ControlledClientGitStatusState extends actual.ClientGitStatusState {
    constructor() {
      super((cwd, options) => {
        if (probeControl.handler) {
          return probeControl.handler(cwd, options);
        }
        return Promise.resolve(null);
      });
    }
  }
  return {
    ...actual,
    ClientGitStatusState: ControlledClientGitStatusState,
  };
});

import { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { AuthType } from './contentGenerator.js';
import { LlmClient, SendMessageType } from './client.js';
import { getRecentGitStatus } from '../utils/gitUtils.js';
import { wrapSystemReminder } from './environmentContext.js';
import { SessionStartSource } from '../hooks/types.js';

describe('LlmClient non-blocking startup git status', () => {
  const tempDirs: string[] = [];
  const activeConfigs: Config[] = [];
  const prevRuntimeBaseDir = Storage.getRuntimeBaseDir();

  beforeEach(() => {
    probeControl.handler = null;
    vi.mocked(getRecentGitStatus).mockClear();
  });

  afterEach(async () => {
    for (const cfg of activeConfigs.splice(0)) {
      await cfg.shutdown({ shutdownTelemetry: false }).catch(() => {});
    }
    Storage.setRuntimeBaseDir(prevRuntimeBaseDir);
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function createRealConfig(options?: {
    skipStartupContext?: boolean;
  }): Promise<{ config: Config; root: string }> {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'client-deferred-git-status-'),
    );
    tempDirs.push(root);
    Storage.setRuntimeBaseDir(path.join(root, '.qwen'));

    const config = new Config({
      sessionId: `deferred-git-${tempDirs.length}`,
      targetDir: root,
      cwd: root,
      debugMode: false,
      model: 'qwen3-coder-plus',
      authType: AuthType.USE_OPENAI,
      bareMode: true,
      chatRecording: false,
      skipStartupContext: options?.skipStartupContext ?? false,
      generationConfig: {
        apiKey: 'dummy',
        baseUrl: 'http://127.0.0.1:1/v1',
      },
    });
    await config.initialize({
      skipLlmInitialization: true,
      skipFileWatching: true,
      skipMcpDiscovery: true,
      disableBundledGeneratedUi: true,
    });
    activeConfigs.push(config);
    return { config, root };
  }

  function installStubContentGenerator(
    config: Config,
    observedHistories: Content[][],
  ) {
    const generateContentStream = vi.fn(async (req: { contents?: unknown }) => {
      observedHistories.push(
        structuredClone((req.contents as Content[]) ?? []),
      );
      return (async function* () {
        yield {
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'ok' }] },
              finishReason: 'STOP',
            },
          ],
        };
      })();
    });
    const fakeGenerator = {
      generateContentStream,
      generateContent: vi.fn(),
      countTokens: vi.fn().mockResolvedValue({ totalTokens: 0 }),
    } as unknown as ReturnType<Config['getContentGenerator']>;
    vi.spyOn(config, 'getContentGenerator').mockReturnValue(fakeGenerator);
    vi.spyOn(config, 'getContentGeneratorConfig').mockReturnValue({
      model: 'qwen3-coder-plus',
      authType: AuthType.USE_OPENAI,
      apiKey: 'dummy',
      baseUrl: 'http://127.0.0.1:1/v1',
    });
    return { generateContentStream };
  }

  // Resolves once the next turn has actually reached the startup git-probe
  // wait, instead of sleeping a fixed time and hoping it got there.
  function waitForEnsureApplied(client: LlmClient): Promise<void> {
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const coordinator = client['startupGitStatus'];
    const ensureApplied = coordinator.ensureApplied.bind(coordinator);
    vi.spyOn(coordinator, 'ensureApplied').mockImplementation((...args) => {
      const pending = ensureApplied(...args);
      resolveStarted();
      return pending;
    });
    return started;
  }

  it('does not block startChat() or Turn 1 on a slow git probe and splices snapshot on Turn 2 before hitting the model', async () => {
    const gate = createDeferred<string | null>();
    const probeCalls: string[] = [];
    probeControl.handler = (cwd) => {
      probeCalls.push(cwd);
      return gate.promise;
    };

    const { config, root } = await createRealConfig();
    const observedHistories: Content[][] = [];
    const { generateContentStream } = installStubContentGenerator(
      config,
      observedHistories,
    );
    const client = new LlmClient(config);

    // startChat() must resolve while the slow git probe is still pending.
    let startChatSettled = false;
    await client
      .startChat(undefined, SessionStartSource.Resume)
      .then((chat) => {
        startChatSettled = true;
        return chat;
      });
    expect(startChatSettled).toBe(true);
    expect(probeCalls).toEqual([root]);

    const historyBefore = client.getChat().getHistory();
    expect(historyBefore).toHaveLength(1);
    expect(
      historyBefore[0]?.parts?.some((p) =>
        p.text?.includes('Git snapshot at conversation start'),
      ),
    ).toBe(false);

    const setHistorySpy = vi.spyOn(client.getChat(), 'setHistory');

    // Turn 1 uses FIRST_TURN_GIT_STATUS_MAX_WAIT_MS (0) so a slow git probe
    // does not delay the first model request while leaving the pending probe
    // intact for Turn 2+.
    const ac = new AbortController();
    const turn1 = client.sendMessageStream('hello', ac.signal, 'prompt-1');
    let step1 = await turn1.next();
    while (!step1.done) {
      step1 = await turn1.next();
    }
    expect(generateContentStream).toHaveBeenCalledOnce();
    expect(
      observedHistories[0]?.[0]?.parts?.some((p) =>
        p.text?.includes('Git snapshot at conversation start'),
      ),
    ).toBe(false);

    // Turn 2 awaits the still-in-flight probe and splices the snapshot into
    // history[0] via updateStartupPrelude (never setHistory, which would wipe
    // loaded-skill tracking restored during resume).
    const snapshot =
      'Git snapshot at conversation start.\n```text\ngit: Current branch: feat/fast\n```';
    const turn2AtProbe = waitForEnsureApplied(client);
    const turn2 = client.sendMessageStream('follow-up', ac.signal, 'prompt-2');
    const firstNext = turn2.next();
    await turn2AtProbe;
    expect(generateContentStream).toHaveBeenCalledOnce();

    gate.resolve(snapshot);
    let step2 = await firstNext;
    while (!step2.done) {
      step2 = await turn2.next();
    }

    expect(setHistorySpy).not.toHaveBeenCalled();
    expect(generateContentStream).toHaveBeenCalledTimes(2);
    expect(
      observedHistories[1]?.[0]?.parts?.some(
        (p) => p.text === wrapSystemReminder(snapshot),
      ),
    ).toBe(true);
    expect(
      client
        .getChat()
        .getHistory()[0]
        ?.parts?.some((p) => p.text === wrapSystemReminder(snapshot)),
    ).toBe(true);
  });

  it('unblocks Turn 2 sendMessageStream cleanly on abort without dropping pending snapshot for the next prompt', async () => {
    const gate = createDeferred<string | null>();
    probeControl.handler = () => gate.promise;

    const { config } = await createRealConfig();
    const observedHistories: Content[][] = [];
    const { generateContentStream } = installStubContentGenerator(
      config,
      observedHistories,
    );
    const client = new LlmClient(config);
    await client.startChat(undefined, SessionStartSource.Resume);

    // Turn 1 proceeds without waiting on the pending probe and keeps it intact.
    const ac0 = new AbortController();
    const turn1 = client.sendMessageStream('warm turn', ac0.signal, 'p-1');
    let res0 = await turn1.next();
    while (!res0.done) {
      res0 = await turn1.next();
    }
    expect(generateContentStream).toHaveBeenCalledOnce();

    // Turn 2 awaits the pending probe and unblocks cleanly when aborted.
    const turn2AtProbe = waitForEnsureApplied(client);
    const ac1 = new AbortController();
    const stream1 = client.sendMessageStream('cancel me', ac1.signal, 'p-2');
    const first = stream1.next();
    await turn2AtProbe;
    ac1.abort();
    const events1: Array<{ type: string }> = [];
    let res1 = await first;
    while (!res1.done) {
      events1.push(res1.value as { type: string });
      res1 = await stream1.next();
    }
    expect(generateContentStream).toHaveBeenCalledOnce();
    expect(events1.some((e) => e.type === 'user_cancelled')).toBe(true);

    // Pending probe survived abort and applies cleanly on the next turn.
    const snapshot = 'Git snapshot delivered on turn 3';
    gate.resolve(snapshot);
    const ac2 = new AbortController();
    const stream2 = client.sendMessageStream('try again', ac2.signal, 'p-3');
    let res2 = await stream2.next();
    while (!res2.done) {
      res2 = await stream2.next();
    }
    expect(generateContentStream).toHaveBeenCalledTimes(2);
    expect(
      observedHistories[1]?.[0]?.parts?.some(
        (p) => p.text === wrapSystemReminder(snapshot),
      ),
    ).toBe(true);
  });

  it('does not block or consume pending startup git status during a concurrent side query', async () => {
    const gate = createDeferred<string | null>();
    probeControl.handler = () => gate.promise;

    const { config } = await createRealConfig();
    const observedHistories: Content[][] = [];
    const { generateContentStream } = installStubContentGenerator(
      config,
      observedHistories,
    );
    const client = new LlmClient(config);
    await client.startChat(undefined, SessionStartSource.Resume);

    const ac = new AbortController();
    const sideStream = client.sendMessageStream('btw', ac.signal, 'side-1', {
      type: SendMessageType.UserQuery,
      isConcurrentSideQuery: true,
    });
    let sideStep = await sideStream.next();
    while (!sideStep.done) {
      sideStep = await sideStream.next();
    }
    expect(generateContentStream).toHaveBeenCalledOnce();

    // Resolving after the side query still lands on the main turn.
    const snapshot = 'Git snapshot preserved past side query';
    gate.resolve(snapshot);
    const mainStream = client.sendMessageStream('main', ac.signal, 'main-1');
    let mainStep = await mainStream.next();
    while (!mainStep.done) {
      mainStep = await mainStream.next();
    }
    expect(generateContentStream).toHaveBeenCalledTimes(2);
    expect(
      observedHistories[1]?.[0]?.parts?.some(
        (p) => p.text === wrapSystemReminder(snapshot),
      ),
    ).toBe(true);
  });

  it('commits git snapshot before startChat() returns when probe settles during session_start_hook', async () => {
    const gate = createDeferred<string | null>();
    probeControl.handler = () => gate.promise;

    const { config } = await createRealConfig();
    const snapshot = 'Git snapshot settled during hook';
    vi.spyOn(config, 'getDisableAllHooks').mockReturnValue(false);
    vi.spyOn(config, 'hasHooksForEvent').mockReturnValue(true);
    vi.spyOn(config, 'getHookSystem').mockReturnValue({
      fireSessionStartEvent: vi.fn(async () => {
        gate.resolve(snapshot);
        await gate.promise;
        return undefined;
      }),
    } as unknown as ReturnType<Config['getHookSystem']>);

    const client = new LlmClient(config);
    await client.startChat(undefined, SessionStartSource.Resume);

    expect(
      client
        .getChat()
        .getHistory()[0]
        ?.parts?.some((p) => p.text === wrapSystemReminder(snapshot)),
    ).toBe(true);
  });

  it('awaits in-flight probe in refreshStartupContextReminder without calling sync getRecentGitStatus', async () => {
    const gate = createDeferred<string | null>();
    probeControl.handler = () => gate.promise;

    const { config } = await createRealConfig();
    const client = new LlmClient(config);
    await client.startChat(undefined, SessionStartSource.Resume);

    const refreshPromise = client.refreshStartupContextReminder();
    gate.resolve('Git snapshot from async probe');
    await refreshPromise;

    expect(getRecentGitStatus).not.toHaveBeenCalled();
    expect(
      client
        .getChat()
        .getHistory()[0]
        ?.parts?.some(
          (p) => p.text === wrapSystemReminder('Git snapshot from async probe'),
        ),
    ).toBe(true);
  });

  it('discards pending old-cwd probe when addWorkingDirectoryChangedContext runs before first prompt', async () => {
    const oldGate = createDeferred<string | null>();
    let callIndex = 0;
    probeControl.handler = (_cwd, options) => {
      callIndex += 1;
      if (callIndex === 1) {
        return oldGate.promise;
      }
      expect(options?.bypassCache).toBe(true);
      return Promise.resolve('New worktree git snapshot');
    };

    const { config } = await createRealConfig();
    const observedHistories: Content[][] = [];
    installStubContentGenerator(config, observedHistories);
    const client = new LlmClient(config);
    await client.startChat(undefined, SessionStartSource.Resume);

    await client.addWorkingDirectoryChangedContext('/old', '/new-worktree');
    oldGate.resolve('Stale main repo snapshot');
    await oldGate.promise;

    const ac = new AbortController();
    const stream = client.sendMessageStream('hi', ac.signal, 'p-cd');
    let step = await stream.next();
    while (!step.done) {
      step = await stream.next();
    }

    const history = client.getChat().getHistory();
    expect(
      history[0]?.parts?.some((p) =>
        p.text?.includes('Stale main repo snapshot'),
      ),
    ).toBe(false);
    expect(
      history.some((entry) =>
        entry.parts?.some((p) => p.text?.includes('New worktree git snapshot')),
      ),
    ).toBe(true);
  });
});
