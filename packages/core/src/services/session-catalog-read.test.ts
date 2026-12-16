/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGoalRuntime } from '../goals/goal-runtime.js';
import { LITE_READ_BUF_SIZE } from '../utils/sessionStorageUtils.js';
import {
  CATALOG_HEAD_WINDOW_BUF_SIZE,
  readCatalogHeadWindow,
} from './session-scanner.js';
import { SessionService } from './sessionService.js';
import { openRegularTranscriptFileWithStat } from './session-transcript-prefix-hash.js';
import {
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from './session-title-sidecar.js';

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('SessionService catalog transcript reads', () => {
  let root: string;
  let transcript: string;
  let service: SessionService;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), 'qwen-session-catalog-read-'));
    service = new SessionService(root, {
      runtimeBaseDir: path.join(root, '.qwen'),
    });
    transcript = service.getSessionTranscriptPath(SESSION_ID);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { force: true, recursive: true });
  });

  function line(type: string, fields: Record<string, unknown> = {}): string {
    return JSON.stringify({
      type,
      uuid: 'message',
      parentUuid: null,
      cwd: root,
      sessionId: SESSION_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      ...fields,
    });
  }

  function title(value: string, source?: string): string {
    return line('system', {
      subtype: 'custom_title',
      systemPayload: { customTitle: value, titleSource: source },
    });
  }

  function source(value: string): string {
    return line('system', {
      subtype: 'session_source',
      systemPayload: { sourceType: value, sourceId: 'source-id' },
    });
  }

  function prompt(text = '初次提问'): string {
    return line('user', { message: { role: 'user', parts: [{ text }] } });
  }

  function mention(displayText: string, author?: string): string {
    return line('user', {
      subtype: 'agent_mention',
      systemPayload: {
        displayText,
        mentionedAgentIds: ['reviewer'],
        author: author ? { agentId: author, name: author } : undefined,
      },
      message: { role: 'user', parts: [{ text: '<agent_mention />' }] },
    });
  }

  async function expectSingleOpen(
    readCalls?: Array<[number | null | undefined, number | undefined]>,
  ) {
    const baseline = await service.listSessions();
    const realOpen = fs.promises.open.bind(fs.promises);
    const open = vi.spyOn(fs.promises, 'open');
    if (readCalls) {
      open.mockImplementation(async (...args) => {
        const handle = await realOpen(...args);
        if (args[0] === transcript) {
          const realRead = handle.read.bind(handle);
          vi.spyOn(handle, 'read').mockImplementation(((
            buf: NodeJS.ArrayBufferView,
            offset?: number | null,
            length?: number | null,
            position?: number | null,
          ) => {
            readCalls.push([position, length ?? undefined]);
            return realRead(buf, offset, length, position);
          }) as typeof handle.read);
        }
        return handle;
      });
    }
    const stream = vi.spyOn(fs, 'createReadStream');
    const openSync = vi.spyOn(fs, 'openSync');
    const actual = await service.listSessions({ forCatalog: true });
    expect(actual).toEqual({ ...baseline, catalogReadFallbacks: 0 });
    expect(
      open.mock.calls.filter(([file]) => file === transcript),
    ).toHaveLength(1);
    expect(
      stream.mock.calls.filter(([file]) => file === transcript),
    ).toHaveLength(0);
    expect(
      openSync.mock.calls.filter(([file]) => file === transcript),
    ).toHaveLength(0);
    return actual.items[0];
  }

  it('reads short CRLF transcripts once and preserves head source and winning title', async () => {
    fs.writeFileSync(
      transcript,
      [
        prompt(),
        source('channel'),
        title('自动', 'auto'),
        source('default'),
        title('手动'),
      ].join('\r\n'),
    );
    expect(await expectSingleOpen()).toMatchObject({
      prompt: '初次提问',
      sourceType: 'channel',
      sourceId: 'source-id',
      customTitle: '手动',
      titleSource: undefined,
    });
  });

  it('checks the tail when a legacy source record has an empty type', async () => {
    fs.writeFileSync(
      transcript,
      [prompt(), source(''), source('channel')].join('\n'),
    );
    expect(await expectSingleOpen()).toMatchObject({
      sourceType: 'channel',
      sourceId: 'source-id',
    });
  });

  it('uses the first human mention as a preview without overriding a manual title', async () => {
    const question = '@reviewer Which checks failed?';
    fs.writeFileSync(
      transcript,
      [
        mention('Generated by another agent', 'helper'),
        mention('   '),
        mention(question),
        mention('@reviewer Show details'),
      ].join('\n'),
    );
    expect(await expectSingleOpen()).toMatchObject({ prompt: question });
    expect(await service.getSessionDisplayName(SESSION_ID)).toBe(question);

    writeSessionTitleSidecar(
      sessionTitleSidecarPath(path.dirname(transcript), SESSION_ID),
      'Saved title',
      'manual',
    );
    expect(await service.getSessionDisplayName(SESSION_ID)).toBe('Saved title');

    fs.appendFileSync(transcript, `\n${title('Review', 'manual')}\n`);
    expect(await service.getSessionDisplayName(SESSION_ID)).toBe('Review');
    expect(await service.readCatalogSessionItem(SESSION_ID)).toMatchObject({
      prompt: question,
      customTitle: 'Review',
    });
  });

  it('does not use agent replies, agent-authored mentions or model text as a preview', async () => {
    fs.writeFileSync(
      transcript,
      [
        line('user', {
          subtype: 'agent_message',
          systemPayload: { displayText: 'Agent reply' },
        }),
        mention('Agent request', 'helper'),
        line('user', {
          subtype: 'agent_mention',
          message: { role: 'user', parts: [{ text: '<agent_mention />' }] },
        }),
      ].join('\n'),
    );
    expect(await expectSingleOpen()).toMatchObject({ prompt: '' });
  });

  it('keeps reading for a regular prompt beyond a mention in the initial window', async () => {
    fs.writeFileSync(
      transcript,
      [
        source('default'),
        mention('@reviewer Check the changes'),
        line('system', { padding: 'x'.repeat(130 * 1024) }),
        prompt('Explain the changes'),
      ].join('\n'),
    );
    expect(await expectSingleOpen()).toMatchObject({
      prompt: 'Explain the changes',
    });
  });

  it('prefers the saved regular prompt when it falls after the first ten records', async () => {
    const question = 'Explain the changes';
    const turns = Array.from({ length: 5 }, (_, index) => [
      mention(`@reviewer Question ${index + 1}`),
      line('user', { subtype: 'agent_message' }),
    ]);
    fs.writeFileSync(
      transcript,
      [...turns.flat(), prompt(question)].join('\n'),
    );
    expect(
      writeSessionTitleSidecar(
        sessionTitleSidecarPath(path.dirname(transcript), SESSION_ID),
        question,
        'prompt',
      ),
    ).toBe(true);

    expect((await service.listSessions()).items).toMatchObject([
      { prompt: question },
    ]);
    expect(await service.readCatalogSessionItem(SESSION_ID)).toMatchObject({
      prompt: question,
    });
    expect(await service.getSessionListItem(SESSION_ID)).toMatchObject({
      prompt: question,
    });
    expect(await service.getSessionDisplayName(SESSION_ID)).toBe(question);
    expect(await service.findSessionTitlesByPrefix('@reviewer')).toEqual([]);
  });

  it('keeps the Goal objective searchable when a mention supplies the preview', async () => {
    const question = '@reviewer Check the logs';
    const objective = 'Ship the requested change';
    fs.writeFileSync(transcript, `${mention(question)}\n`);
    const runtime = createGoalRuntime({
      journal: {
        getTranscriptCursor: () => ({ recordId: 'message' }),
        recordGoalState: (uuid, systemPayload) => {
          const record = line('system', {
            uuid,
            parentUuid: 'message',
            subtype: 'goal_state',
            systemPayload,
          });
          return fs.promises.appendFile(transcript, `${record}\n`);
        },
      },
    });
    try {
      await runtime.dispatch({ action: 'create', objective });
    } finally {
      runtime.dispose();
    }

    const expected = { prompt: question, goalObjective: objective };
    expect((await service.listSessions()).items).toMatchObject([expected]);
    expect(await service.getSessionListItem(SESSION_ID)).toMatchObject(
      expected,
    );
  });

  it.each(['long first record', 'glued head records'])(
    'finds references by UUID and title with %s',
    async (shape) => {
      const head =
        shape === 'long first record'
          ? prompt('x'.repeat(LITE_READ_BUF_SIZE + 1)) +
            '\n' +
            source('default')
          : prompt() + source('default');
      fs.writeFileSync(
        transcript,
        head + '\n' + title('Reference title') + '\n',
      );
      const signal = new AbortController().signal;
      await expect(
        service.readSessionReferenceSource(SESSION_ID, signal),
      ).resolves.toMatchObject({
        sourceType: 'default',
      });
      await expect(
        service.findSessionsByTitle('Reference title', { signal }),
      ).resolves.toMatchObject([{ sessionId: SESSION_ID }]);
    },
  );

  it('reads one long transcript handle with head title and boundary-aligned tail source', async () => {
    const tailSource = `${source('channel')}\n`;
    const emptyTail = `${line('assistant', { padding: '' })}\n`;
    const padding = 'x'.repeat(
      64 * 1024 - Buffer.byteLength(tailSource + emptyTail),
    );
    const tail = tailSource + line('assistant', { padding }) + '\n';
    const prefix = [
      prompt(),
      title('旧标题', 'manual'),
      ...Array(8).fill(line('assistant')),
    ];
    const middle = line('assistant', { padding: 'x'.repeat(130 * 1024) });
    fs.writeFileSync(transcript, [...prefix, middle, tail].join('\n'));
    expect(await expectSingleOpen()).toMatchObject({
      customTitle: '旧标题',
      titleSource: 'manual',
      sourceType: 'channel',
    });
    expect(
      (
        await service.listSessions({
          forCatalog: true,
          excludeSourceTypes: ['channel'],
        })
      ).items,
    ).toEqual([]);
  });

  it('retains the title sidecar when the transcript only has later records', async () => {
    fs.writeFileSync(transcript, line('assistant'));
    writeSessionTitleSidecar(
      sessionTitleSidecarPath(path.dirname(transcript), SESSION_ID),
      '此前的标题',
      'manual',
    );
    expect(await expectSingleOpen()).toMatchObject({
      customTitle: '此前的标题',
      titleSource: 'manual',
    });
  });

  it.each([
    [
      'a long first record',
      () =>
        [
          prompt('字'.repeat(30_000)),
          ...Array(10).fill(line('assistant')),
          source('channel'),
          title('long'),
        ].join('\n'),
    ],
    ['malformed joined lines', () => prompt() + title('recovered')],
    [
      'a managed header',
      () =>
        [
          line('system', { subtype: 'managed_session_header_v1' }),
          prompt(),
        ].join('\n'),
    ],
    [
      'a managed execution-engine owner',
      () =>
        [
          line('system', {
            subtype: 'session_execution_engine',
            systemPayload: { engine: 'managed' },
          }),
          prompt(),
        ].join('\n'),
    ],
  ])('uses the legacy reader for %s', async (_label, contents) => {
    fs.writeFileSync(transcript, contents());
    const baseline = await service.listSessions();
    expect(baseline.items).toHaveLength(1);
    const realOpen = fs.promises.open.bind(fs.promises);
    const stream = vi.spyOn(fs, 'createReadStream');
    const openSync = vi.spyOn(fs, 'openSync');
    const openedStreams = vi.fn();
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      if (args[0] === transcript) {
        const createStream = handle.createReadStream.bind(handle);
        vi.spyOn(handle, 'createReadStream').mockImplementation((options) => {
          openedStreams();
          return createStream(options);
        });
      }
      return handle;
    });
    expect(await service.listSessions({ forCatalog: true })).toEqual({
      ...baseline,
      catalogReadFallbacks: 1,
    });
    expect(stream.mock.calls.some(([file]) => file === transcript)).toBe(false);
    expect(
      openSync.mock.calls.some(
        ([file, flags]) => file === transcript && flags === 'r',
      ),
    ).toBe(false);
    expect(openedStreams).toHaveBeenCalledOnce();
  });

  it('skips legacy fallback if its safe open is refused with ELOOP', async () => {
    fs.writeFileSync(transcript, prompt('字'.repeat(30_000)));
    const realOpen = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open')
      .mockImplementationOnce(realOpen)
      .mockRejectedValueOnce(
        Object.assign(new Error('Too many levels of symbolic links'), {
          code: 'ELOOP',
        }),
      );
    expect(await service.listSessions({ forCatalog: true })).toMatchObject({
      items: [],
      catalogReadFallbacks: 1,
    });
  });

  it('falls back to lstat-verified open on EUNVERIFIABLE for the catalog fast path while still rejecting static symlinks', async () => {
    fs.writeFileSync(
      transcript,
      [prompt('inode-0 快路径'), source('channel')].join('\n'),
    );
    const realOpen = fs.promises.open.bind(fs.promises);
    let injectNext = true;
    let injected = 0;
    const openSpy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementation(async (targetPath, flags, mode) => {
        if (
          injectNext &&
          String(targetPath) === transcript &&
          typeof flags === 'number'
        ) {
          injectNext = false;
          injected++;
          throw Object.assign(new Error('Cannot verify file identity'), {
            code: 'EUNVERIFIABLE',
          });
        }
        return realOpen(targetPath, flags, mode);
      });
    try {
      const actual = await service.listSessions({ forCatalog: true });
      expect(injected).toBe(1);
      expect(actual.catalogReadFallbacks).toBe(0);
      expect(actual.items).toHaveLength(1);
      expect(actual.items[0]).toMatchObject({
        sessionId: SESSION_ID,
        prompt: 'inode-0 快路径',
        sourceType: 'channel',
      });

      if (process.platform !== 'win32') {
        const outsideTarget = path.join(root, 'outside-fast-eunv.jsonl');
        fs.renameSync(transcript, outsideTarget);
        fs.symlinkSync(outsideTarget, transcript);
        injectNext = true;
        const symlinkResult = await service.listSessions({ forCatalog: true });
        expect(injected).toBe(2);
        expect(symlinkResult).toMatchObject({
          items: [],
          catalogReadFallbacks: 0,
        });
      }
    } finally {
      openSpy.mockRestore();
    }
  });

  it('falls back to lstat-verified open on EUNVERIFIABLE for readCatalogTranscriptFallback while still rejecting static symlinks', async () => {
    fs.writeFileSync(
      transcript,
      [prompt('字'.repeat(30_000)), source('channel')].join('\n'),
    );
    const realOpen = fs.promises.open.bind(fs.promises);
    let openCount = 0;
    let injected = 0;
    const openSpy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementation(async (targetPath, flags, mode) => {
        if (String(targetPath) === transcript && typeof flags === 'number') {
          openCount++;
          // Let the 1st open (fast path) run so the oversized first record
          // triggers `readCatalogTranscriptFallback`, then inject one-shot
          // EUNVERIFIABLE on the fallback's first open (2nd open overall).
          if (openCount === 2) {
            injected++;
            throw Object.assign(new Error('Cannot verify file identity'), {
              code: 'EUNVERIFIABLE',
            });
          }
        }
        return realOpen(targetPath, flags, mode);
      });
    try {
      const actual = await service.listSessions({ forCatalog: true });
      expect(injected).toBe(1);
      expect(actual.catalogReadFallbacks).toBe(1);
      expect(actual.items).toHaveLength(1);
      expect(actual.items[0]).toMatchObject({
        sessionId: SESSION_ID,
        sourceType: 'channel',
      });

      // If the path is swapped to a static symlink before the fallback open
      // hits EUNVERIFIABLE, the fallback's lstat regular-file check rejects it.
      if (process.platform !== 'win32') {
        const outsideTarget = path.join(root, 'outside-fallback-eunv.jsonl');
        fs.copyFileSync(transcript, outsideTarget);
        openCount = 0;
        injected = 0;
        openSpy.mockImplementation(async (targetPath, flags, mode) => {
          if (String(targetPath) === transcript && typeof flags === 'number') {
            openCount++;
            if (openCount === 2) {
              injected++;
              fs.unlinkSync(transcript);
              fs.symlinkSync(outsideTarget, transcript);
              throw Object.assign(new Error('Cannot verify file identity'), {
                code: 'EUNVERIFIABLE',
              });
            }
          }
          return realOpen(targetPath, flags, mode);
        });
        const symlinkResult = await service.listSessions({ forCatalog: true });
        expect(injected).toBe(1);
        expect(symlinkResult).toMatchObject({
          items: [],
          catalogReadFallbacks: 1,
        });
      }
    } finally {
      openSpy.mockRestore();
    }
  });

  it('preserves caller AbortSignal reason if open or EUNVERIFIABLE fallback races with ENOENT', async () => {
    fs.writeFileSync(transcript, prompt('取消竞态'));
    const realOpen = fs.promises.open.bind(fs.promises);

    // 1. Primary open catch branch: open rejects with ENOENT after abort.
    const primaryController = new AbortController();
    const primaryReason = new Error('aborted during primary open');
    const primaryOpenSpy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementationOnce(async () => {
        primaryController.abort(primaryReason);
        throw Object.assign(new Error('vanished'), { code: 'ENOENT' });
      });
    try {
      await expect(
        openRegularTranscriptFileWithStat(transcript, {
          signal: primaryController.signal,
          allowUnverifiableIdentityFallback: true,
        }),
      ).rejects.toBe(primaryReason);
    } finally {
      primaryOpenSpy.mockRestore();
    }

    // 2. EUNVERIFIABLE fallback catch branch: fallback lstat rejects with ENOENT after abort.
    const fallbackController = new AbortController();
    const fallbackReason = new Error('aborted during fallback lstat');
    const openSpy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementation(async (targetPath, flags, mode) => {
        if (String(targetPath) === transcript && typeof flags === 'number') {
          throw Object.assign(new Error('Cannot verify file identity'), {
            code: 'EUNVERIFIABLE',
          });
        }
        return realOpen(targetPath, flags, mode);
      });
    const realLstat = fs.promises.lstat.bind(fs.promises);
    let fallbackLstatFired = false;
    const lstatSpy = vi
      .spyOn(fs.promises, 'lstat')
      .mockImplementation(async (targetPath, options) => {
        // On Windows, `openNoFollow` takes the compensating path and calls
        // `lstat(path, { bigint: true })` before `open`; pass that through so
        // the abort+ENOENT fires only on the fallback's plain `lstat`.
        if ((options as { bigint?: boolean } | undefined)?.bigint) {
          return realLstat(targetPath, options as { bigint: true });
        }
        if (!fallbackLstatFired && String(targetPath) === transcript) {
          fallbackLstatFired = true;
          fallbackController.abort(fallbackReason);
          throw Object.assign(new Error('vanished'), { code: 'ENOENT' });
        }
        return realLstat(targetPath, options);
      });
    try {
      await expect(
        openRegularTranscriptFileWithStat(transcript, {
          signal: fallbackController.signal,
          allowUnverifiableIdentityFallback: true,
        }),
      ).rejects.toBe(fallbackReason);
      expect(fallbackLstatFired).toBe(true);
    } finally {
      lstatSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it('skips a writerless FIFO on the catalog fast path without blocking or falling back', async () => {
    if (process.platform === 'win32') return;
    execFileSync('mkfifo', [transcript]);
    const actual = await service.listSessions({ forCatalog: true });
    expect(actual).toMatchObject({
      items: [],
      catalogReadFallbacks: 0,
    });
  });

  it('skips a directory at the transcript path cleanly and closes its handle without reading', async () => {
    fs.mkdirSync(transcript, { recursive: true });
    const realOpen = fs.promises.open.bind(fs.promises);
    const openedHandles: FileHandle[] = [];
    const readSpies: Array<{ mock: { calls: unknown[] } }> = [];
    const openSpy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementation(async (targetPath, flags, mode) => {
        const handle = await realOpen(targetPath, flags, mode);
        if (String(targetPath) === transcript) {
          openedHandles.push(handle);
          readSpies.push(vi.spyOn(handle, 'read'));
        }
        return handle;
      });
    try {
      const actual = await service.listSessions({ forCatalog: true });
      expect(actual).toMatchObject({
        items: [],
        catalogReadFallbacks: 0,
      });
      for (const handle of openedHandles) {
        expect(handle.fd).toBe(-1);
      }
      for (const readSpy of readSpies) {
        expect(readSpy.mock.calls).toHaveLength(0);
      }
    } finally {
      openSpy.mockRestore();
    }
  });

  it('uses the legacy reader if the file grows after the initial stat', async () => {
    fs.writeFileSync(transcript, prompt() + '\n');
    const realOpen = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args);
      const realStat = handle.stat.bind(handle);
      let appended = false;
      vi.spyOn(handle, 'stat').mockImplementation(async (options) => {
        const stats = await realStat(options);
        if (options === undefined && !appended) {
          fs.appendFileSync(transcript, title('appended', 'manual') + '\n');
          appended = true;
        }
        return stats;
      });
      return handle;
    });
    const actual = await service.listSessions({ forCatalog: true });
    expect(actual.catalogReadFallbacks).toBe(1);
    expect(actual.items[0]).toMatchObject({
      customTitle: 'appended',
      titleSource: 'manual',
    });
  });

  it('closes the file and preserves the cancellation reason', async () => {
    fs.writeFileSync(transcript, prompt() + '\n');
    const controller = new AbortController();
    const reason = new Error('catalog canceled');
    const realOpen = fs.promises.open.bind(fs.promises);
    const close = vi.fn();
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args);
      const realClose = handle.close.bind(handle);
      handle.close = async () => {
        close();
        await realClose();
      };
      controller.abort(reason);
      return handle;
    });
    await expect(
      service.listSessions({ forCatalog: true, signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(close).toHaveBeenCalledOnce();
  });

  it('closes the verified fallback stream when a catalog read is canceled', async () => {
    fs.writeFileSync(transcript, prompt('字'.repeat(30_000)));
    const controller = new AbortController();
    const reason = new Error('catalog canceled during fallback');
    const realOpen = fs.promises.open.bind(fs.promises);
    const handles: FileHandle[] = [];
    let streamDestroyedOnAbort = false;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      handles.push(handle);
      const createStream = handle.createReadStream.bind(handle);
      vi.spyOn(handle, 'createReadStream').mockImplementation((options) => {
        const stream = createStream(options);
        stream.once('data', () => {
          controller.abort(reason);
          streamDestroyedOnAbort = stream.destroyed;
        });
        return stream;
      });
      return handle;
    });

    await expect(
      service.listSessions({ forCatalog: true, signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(streamDestroyedOnAbort).toBe(true);
    await vi.waitFor(() =>
      expect(handles.map((handle) => handle.fd)).toEqual([-1, -1]),
    );
  });

  it('skips zero-byte transcripts on the fast path without counting a fallback', async () => {
    fs.writeFileSync(transcript, '');
    const actual = await service.listSessions({ forCatalog: true });
    expect(actual).toEqual({
      items: [],
      nextCursor: undefined,
      hasMore: false,
      catalogReadFallbacks: 0,
    });
  });

  it('keeps the single-open fast path when a large memory_catalog_snapshot follows prompt and source', async () => {
    fs.writeFileSync(
      transcript,
      [
        source('default'),
        line('system', { subtype: 'session_approval_mode' }),
        prompt('检查 memory_catalog_snapshot 快路径'),
        line('system', { subtype: 'file_history_snapshot' }),
        line('system', {
          subtype: 'memory_catalog_snapshot',
          padding: 'm'.repeat(55 * 1024),
        }),
        line('assistant', { padding: 'a'.repeat(20 * 1024) }),
        title('已命名会话', 'manual'),
      ].join('\n'),
    );
    expect(await expectSingleOpen()).toMatchObject({
      prompt: '检查 memory_catalog_snapshot 快路径',
      sourceType: 'default',
      sourceId: 'source-id',
      customTitle: '已命名会话',
      titleSource: 'manual',
    });
  });

  it('skips continuation reads when prompt and session_source already resolve within the initial 64 KiB', async () => {
    fs.writeFileSync(
      transcript,
      [
        source('default'),
        line('system', { subtype: 'session_approval_mode' }),
        prompt('首 64KiB 已齐备，不触发续读'),
        line('system', { subtype: 'file_history_snapshot' }),
        line('system', {
          subtype: 'attribution_snapshot',
          systemPayload: { snapshot: 'a'.repeat(110 * 1024) },
        }),
        line('assistant', { padding: 'b'.repeat(70 * 1024) }),
        title('已命名会话', 'manual'),
      ].join('\n'),
    );
    const size = fs.statSync(transcript).size;
    expect(size).toBeGreaterThan(128 * 1024);

    const readCalls: Array<[number | null | undefined, number | undefined]> =
      [];
    expect(await expectSingleOpen(readCalls)).toMatchObject({
      prompt: '首 64KiB 已齐备，不触发续读',
      sourceType: 'default',
      sourceId: 'source-id',
      customTitle: '已命名会话',
      titleSource: 'manual',
    });
    // Exactly 2 reads: initial 64 KiB head + 64 KiB+1 tail (zero continuation reads at offset 65536).
    expect(readCalls).toEqual([
      [0, 64 * 1024],
      [size - 64 * 1024 - 1, 64 * 1024 + 1],
    ]);
  });

  it('continues scanning past a large snapshot to extract post-snapshot session_source on the fast path', async () => {
    fs.writeFileSync(
      transcript,
      [
        prompt('没有前置 source 的会话'),
        line('system', {
          subtype: 'memory_catalog_snapshot',
          padding: 'm'.repeat(70 * 1024),
        }),
        source('channel'),
        line('assistant', { padding: 'a'.repeat(70 * 1024) }),
      ].join('\n'),
    );
    expect(await expectSingleOpen()).toMatchObject({
      prompt: '没有前置 source 的会话',
      sourceType: 'channel',
      sourceId: 'source-id',
    });
  });

  it('keeps ordinary sessions with large attribution and memory snapshots (no session_source) on the single-open fast path', async () => {
    fs.writeFileSync(
      transcript,
      [
        line('system', {
          subtype: 'parent_session',
          systemPayload: { parentSessionId: 'parent-19307' },
        }),
        title('首窗口标题', 'manual'),
        line('system', { subtype: 'session_approval_mode' }),
        prompt('无 session_source 的普通会话'),
        line('system', { subtype: 'file_history_snapshot' }),
        line('system', {
          subtype: 'attribution_snapshot',
          systemPayload: { snapshot: 'a'.repeat(110 * 1024) },
        }),
        title('中部标题不应覆盖首窗口', 'auto'),
        line('system', {
          subtype: 'memory_catalog_snapshot',
          padding: 'm'.repeat(55 * 1024),
        }),
        line('assistant', { padding: 'x'.repeat(70 * 1024) }),
        line('assistant', { padding: 'y'.repeat(10 * 1024) }),
      ].join('\n'),
    );
    expect(await expectSingleOpen()).toMatchObject({
      prompt: '无 session_source 的普通会话',
      parentSessionId: 'parent-19307',
      customTitle: '首窗口标题',
      titleSource: 'manual',
    });
  });

  it('keeps <=128 KiB sessions whose attribution snapshot crosses 64 KiB on the single-open fast path', async () => {
    const headTitlePrefix = [
      line('system', { subtype: 'session_approval_mode' }),
      title('fits 首 64KiB 标题', 'manual'),
    ].join('\n');
    const body = [
      headTitlePrefix,
      line('system', {
        subtype: 'attribution_snapshot',
        systemPayload: { snapshot: 'a'.repeat(72 * 1024) },
      }),
      line('system', {
        subtype: 'parent_session',
        systemPayload: { parentSessionId: 'fits-parent' },
      }),
      prompt('fits 区间快照后提示词'),
      source('channel'),
    ].join('\n');
    fs.writeFileSync(transcript, body);
    const size = fs.statSync(transcript).size;
    expect(size).toBeGreaterThan(64 * 1024);
    expect(size).toBeLessThanOrEqual(128 * 1024);
    expect(size - 64 * 1024).toBeGreaterThan(
      Buffer.byteLength(headTitlePrefix),
    );
    const readCalls: Array<[number | null | undefined, number | undefined]> =
      [];
    expect(await expectSingleOpen(readCalls)).toMatchObject({
      prompt: 'fits 区间快照后提示词',
      parentSessionId: 'fits-parent',
      customTitle: 'fits 首 64KiB 标题',
      titleSource: 'manual',
      sourceType: 'channel',
      sourceId: 'source-id',
    });
    // Combined <=128 KiB buffer satisfies the entire file in one read (no continuation or tail read).
    expect(readCalls).toEqual([[0, size]]);
  });

  it('reads an exact 128 KiB transcript in a single combined read on the fast path', async () => {
    const l0 = prompt('精确 128 KiB 边界');
    const l2 = line('system', {
      subtype: 'parent_session',
      systemPayload: { parentSessionId: 'exact-128k-parent' },
    });
    const l3 = source('channel');
    const snapTemplate = line('system', {
      subtype: 'attribution_snapshot',
      systemPayload: { snapshot: '' },
    });
    const padLen =
      128 * 1024 - Buffer.byteLength(`${l0}\n${snapTemplate}\n${l2}\n${l3}`);
    expect(padLen).toBeGreaterThan(64 * 1024);
    const l1 = line('system', {
      subtype: 'attribution_snapshot',
      systemPayload: { snapshot: 'a'.repeat(padLen) },
    });
    fs.writeFileSync(transcript, `${l0}\n${l1}\n${l2}\n${l3}`);
    const size = fs.statSync(transcript).size;
    expect(size).toBe(128 * 1024);

    const readCalls: Array<[number | null | undefined, number | undefined]> =
      [];
    expect(await expectSingleOpen(readCalls)).toMatchObject({
      prompt: '精确 128 KiB 边界',
      parentSessionId: 'exact-128k-parent',
      sourceType: 'channel',
      sourceId: 'source-id',
    });
    expect(readCalls).toEqual([[0, size]]);
  });

  it('keeps an exact 64 KiB single-line transcript on the fast path without falling back', async () => {
    const template = line('user', {
      padding: '',
      message: { role: 'user', parts: [{ text: '精确 64 KiB 单行' }] },
    });
    const padLen = 64 * 1024 - Buffer.byteLength(template);
    expect(padLen).toBeGreaterThan(0);
    fs.writeFileSync(
      transcript,
      line('user', {
        padding: 'p'.repeat(padLen),
        message: { role: 'user', parts: [{ text: '精确 64 KiB 单行' }] },
      }),
    );
    const size = fs.statSync(transcript).size;
    expect(size).toBe(64 * 1024);

    const readCalls: Array<[number | null | undefined, number | undefined]> =
      [];
    expect(await expectSingleOpen(readCalls)).toMatchObject({
      prompt: '精确 64 KiB 单行',
    });
    expect(readCalls).toEqual([[0, size]]);
  });

  it('preserves multi-byte UTF-8 across the 64 KiB continuation boundary without falling back', async () => {
    const l0 = line('system', {
      subtype: 'parent_session',
      systemPayload: { parentSessionId: 'parent-utf8' },
    });
    const l1Template = line('system', {
      subtype: 'attribution_snapshot',
      systemPayload: { snapshot: '' },
    });
    const l2Template = line('user', {
      padding: '',
      message: { role: 'user', parts: [{ text: '中文跨边界🚀' }] },
    });
    const textOffsetInLine = Buffer.byteLength(
      l2Template.slice(0, l2Template.indexOf('中文跨边界🚀')),
    );
    const l2PadLen = 256;
    const l1SnapLen =
      64 * 1024 -
      Buffer.byteLength(`${l0}\n${l1Template}\n`) -
      textOffsetInLine -
      l2PadLen -
      1;
    expect(l1SnapLen).toBeGreaterThan(0);
    const l1 = line('system', {
      subtype: 'attribution_snapshot',
      systemPayload: { snapshot: 'a'.repeat(l1SnapLen) },
    });
    // '中' (E4 B8 AD) starts at byte 65535, splitting across 65535 | 65536..65537.
    const l2 = line('user', {
      padding: 'p'.repeat(l2PadLen),
      message: { role: 'user', parts: [{ text: '中文跨边界🚀' }] },
    });
    const l3 = line('assistant', { padding: 'b'.repeat(70 * 1024) });
    const raw = Buffer.from([l0, l1, l2, l3].join('\n'), 'utf8');
    expect(raw[64 * 1024 - 1]).toBe(0xe4);
    expect(raw[64 * 1024]).toBe(0xb8);
    expect(raw[64 * 1024 + 1]).toBe(0xad);
    fs.writeFileSync(transcript, raw);
    expect(await expectSingleOpen()).toMatchObject({
      prompt: '中文跨边界🚀',
      parentSessionId: 'parent-utf8',
    });
  });

  it('reassembles a single ~200 KiB multi-fragment record spanning 3+ chunks on the fast path', async () => {
    fs.writeFileSync(
      transcript,
      [
        prompt('单条 200 KiB 多块重组'),
        line('system', {
          subtype: 'attribution_snapshot',
          systemPayload: { snapshot: 'a'.repeat(200 * 1024) },
        }),
        line('system', {
          subtype: 'parent_session',
          systemPayload: { parentSessionId: 'multi-frag-parent' },
        }),
        source('channel'),
        line('assistant', { padding: 'b'.repeat(70 * 1024) }),
      ].join('\n') + '\n',
    );
    const size = fs.statSync(transcript).size;
    const readCalls: Array<[number | null | undefined, number | undefined]> =
      [];
    expect(await expectSingleOpen(readCalls)).toMatchObject({
      prompt: '单条 200 KiB 多块重组',
      parentSessionId: 'multi-frag-parent',
      sourceType: 'channel',
      sourceId: 'source-id',
    });
    // Initial 64 KiB head + incremental 64 KiB continuation chunks up to EOF + 64 KiB+1 tail.
    expect(readCalls).toEqual([
      [0, 64 * 1024],
      [64 * 1024, 64 * 1024],
      [128 * 1024, 64 * 1024],
      [192 * 1024, 64 * 1024],
      [256 * 1024, size - 256 * 1024],
      [size - 64 * 1024 - 1, 64 * 1024 + 1],
    ]);
  });

  it('still falls back when snapshots push session_source past the 1 MiB bounded head cap', async () => {
    fs.writeFileSync(
      transcript,
      [
        prompt('超 1 MiB 快照回退'),
        line('system', {
          subtype: 'attribution_snapshot',
          systemPayload: { snapshot: 'a'.repeat(1050 * 1024) },
        }),
        source('channel'),
        line('assistant', { padding: 'a'.repeat(70 * 1024) }),
      ].join('\n'),
    );
    const baseline = await service.listSessions();
    const actual = await service.listSessions({ forCatalog: true });
    expect(actual).toEqual({ ...baseline, catalogReadFallbacks: 1 });
    expect(actual.items[0]).toMatchObject({
      prompt: '超 1 MiB 快照回退',
      sourceType: 'channel',
    });
  });

  it('still falls back when a >1 MiB snapshot exceeds the bounded head cap with no session_source', async () => {
    fs.writeFileSync(
      transcript,
      [
        prompt('无 source 且超 1 MiB 快照回退'),
        line('system', {
          subtype: 'attribution_snapshot',
          systemPayload: { snapshot: 'a'.repeat(1050 * 1024) },
        }),
        line('assistant', { padding: 'a'.repeat(70 * 1024) }),
      ].join('\n'),
    );
    const baseline = await service.listSessions();
    const actual = await service.listSessions({ forCatalog: true });
    expect(actual).toEqual({ ...baseline, catalogReadFallbacks: 1 });
    expect(actual.items[0]).toMatchObject({
      prompt: '无 source 且超 1 MiB 快照回退',
    });
    expect(actual.items[0]?.sourceType).toBeUndefined();
  });

  it('continues scanning past a chunk-boundary session_source to preserve a later parent_session', async () => {
    const l0 = prompt('跨块边界的延迟 parent');
    const l2 = source('channel');
    const l3 = line('system', {
      subtype: 'parent_session',
      systemPayload: { parentSessionId: 'late-parent' },
    });
    const l4 = line('assistant', { padding: 'b'.repeat(70 * 1024) });
    const snapTemplate = line('system', {
      subtype: 'attribution_snapshot',
      systemPayload: { snapshot: '' },
    });
    const snapPad =
      128 * 1024 - Buffer.byteLength(`${l0}\n${snapTemplate}\n${l2}\n`);
    expect(snapPad).toBeGreaterThan(64 * 1024);
    const l1 = line('system', {
      subtype: 'attribution_snapshot',
      systemPayload: { snapshot: 's'.repeat(snapPad) },
    });
    const prefix = `${l0}\n${l1}\n${l2}\n`;
    expect(Buffer.byteLength(prefix)).toBe(128 * 1024);
    fs.writeFileSync(transcript, `${prefix}${l3}\n${l4}\n`);
    expect(await expectSingleOpen()).toMatchObject({
      prompt: '跨块边界的延迟 parent',
      sourceType: 'channel',
      sourceId: 'source-id',
      parentSessionId: 'late-parent',
    });
  });

  it('falls back at the 1 MiB cap even after session_source is seen so a later parent_session is not lost', async () => {
    fs.writeFileSync(
      transcript,
      [
        prompt('1 MiB 上限后的延迟 parent'),
        line('system', {
          subtype: 'attribution_snapshot',
          systemPayload: { snapshot: 'a'.repeat(100 * 1024) },
        }),
        source('channel'),
        line('system', {
          subtype: 'memory_catalog_snapshot',
          padding: 'm'.repeat(1050 * 1024),
        }),
        line('system', {
          subtype: 'parent_session',
          systemPayload: { parentSessionId: 'past-cap-parent' },
        }),
        line('assistant', { padding: 'b'.repeat(70 * 1024) }),
      ].join('\n'),
    );
    const baseline = await service.listSessions();
    const actual = await service.listSessions({ forCatalog: true });
    expect(actual).toEqual({ ...baseline, catalogReadFallbacks: 1 });
    expect(actual.items[0]).toMatchObject({
      prompt: '1 MiB 上限后的延迟 parent',
      sourceType: 'channel',
      parentSessionId: 'past-cap-parent',
    });
  });

  it('falls back when a glued record is attached to a large snapshot past 64 KiB', async () => {
    fs.writeFileSync(
      transcript,
      [
        prompt('粘连大快照'),
        line('system', {
          subtype: 'attribution_snapshot',
          systemPayload: { snapshot: 'a'.repeat(90 * 1024) },
        }) + source('channel'),
        line('assistant', { padding: 'b'.repeat(70 * 1024) }),
      ].join('\n'),
    );
    const baseline = await service.listSessions();
    const actual = await service.listSessions({ forCatalog: true });
    expect(actual).toEqual({ ...baseline, catalogReadFallbacks: 1 });
    expect(actual.items[0]).toMatchObject({
      prompt: '粘连大快照',
      sourceType: 'channel',
    });
  });

  it('falls back when a glued record appears in the 64-128 KiB fits continuation', async () => {
    const body = [
      prompt('fits 区间粘连大快照'),
      line('system', {
        subtype: 'attribution_snapshot',
        systemPayload: { snapshot: 'g'.repeat(72 * 1024) },
      }) +
        line('system', {
          subtype: 'parent_session',
          systemPayload: { parentSessionId: 'fits-glued-parent' },
        }) +
        source('channel'),
    ].join('\n');
    fs.writeFileSync(transcript, body);
    const size = fs.statSync(transcript).size;
    expect(size).toBeGreaterThan(64 * 1024);
    expect(size).toBeLessThanOrEqual(128 * 1024);

    const baseline = await service.listSessions();
    const actual = await service.listSessions({ forCatalog: true });
    expect(actual).toEqual({ ...baseline, catalogReadFallbacks: 1 });
    expect(actual.items[0]).toMatchObject({
      prompt: 'fits 区间粘连大快照',
      parentSessionId: 'fits-glued-parent',
      sourceType: 'channel',
      sourceId: 'source-id',
    });
  });

  it('closes the handle and preserves the cancellation reason during extended head continuation', async () => {
    fs.writeFileSync(
      transcript,
      [
        prompt('续读取消'),
        line('system', {
          subtype: 'attribution_snapshot',
          systemPayload: { snapshot: 'a'.repeat(150 * 1024) },
        }),
        line('assistant', { padding: 'b'.repeat(70 * 1024) }),
      ].join('\n'),
    );
    const controller = new AbortController();
    const reason = new Error('canceled during continuation');
    const realOpen = fs.promises.open.bind(fs.promises);
    const close = vi.fn();
    let reads = 0;
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args);
      const realRead = handle.read.bind(handle);
      vi.spyOn(handle, 'read').mockImplementation(async (...readArgs) => {
        reads++;
        const res = await realRead(...readArgs);
        if (reads === 2) {
          controller.abort(reason);
        }
        return res;
      });
      const realClose = handle.close.bind(handle);
      handle.close = async () => {
        close();
        await realClose();
      };
      return handle;
    });
    await expect(
      service.listSessions({ forCatalog: true, signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(reads).toBe(2);
    expect(close).toHaveBeenCalledOnce();
  });

  it.skipIf(process.platform === 'win32')(
    'does not reopen a symlink through the legacy path',
    async () => {
      const target = path.join(root, 'outside-chat.jsonl');
      fs.writeFileSync(target, prompt());
      fs.symlinkSync(target, transcript);
      const stream = vi.spyOn(fs, 'createReadStream');
      expect(await service.listSessions({ forCatalog: true })).toMatchObject({
        items: [],
        catalogReadFallbacks: 0,
      });
      expect(stream).not.toHaveBeenCalled();
    },
  );

  it('rejects undersized buffers before reading in readCatalogHeadWindow', async () => {
    fs.writeFileSync(transcript, `${prompt()}\n`);
    const handle = await fs.promises.open(transcript, 'r');
    try {
      const { size } = await handle.stat();
      const readSpy = vi.spyOn(handle, 'read');
      await expect(
        readCatalogHeadWindow(
          handle,
          transcript,
          Buffer.alloc(CATALOG_HEAD_WINDOW_BUF_SIZE - 1),
          size,
          10,
          () => true,
        ),
      ).rejects.toThrow(RangeError);
      expect(readSpy).not.toHaveBeenCalled();
    } finally {
      await handle.close();
    }
  });

  it('reads an exact CATALOG_HEAD_WINDOW_BUF_SIZE file in a single combined read', async () => {
    expect(CATALOG_HEAD_WINDOW_BUF_SIZE).toBe(LITE_READ_BUF_SIZE * 2);
    const first = prompt('边界');
    const baseSecond = line('assistant', { padding: '' });
    const padLen =
      CATALOG_HEAD_WINDOW_BUF_SIZE -
      Buffer.byteLength(`${first}\n${baseSecond}`, 'utf8');
    const content = `${first}\n${line('assistant', { padding: 'x'.repeat(padLen) })}`;
    expect(Buffer.byteLength(content, 'utf8')).toBe(
      CATALOG_HEAD_WINDOW_BUF_SIZE,
    );
    fs.writeFileSync(transcript, content);

    const handle = await fs.promises.open(transcript, 'r');
    try {
      const readSpy = vi.spyOn(handle, 'read');
      const result = await readCatalogHeadWindow(
        handle,
        transcript,
        Buffer.alloc(CATALOG_HEAD_WINDOW_BUF_SIZE),
        CATALOG_HEAD_WINDOW_BUF_SIZE,
        10,
        () => false,
      );
      expect(result).toMatchObject({
        status: 'ok',
        fits: true,
        headLength: CATALOG_HEAD_WINDOW_BUF_SIZE,
        headComplete: false,
      });
      if (result.status === 'ok') {
        expect(result.records).toHaveLength(2);
      }
      expect(readSpy).toHaveBeenCalledTimes(1);
    } finally {
      await handle.close();
    }
  });

  it('readCatalogSessionItem reads a single transcript and title sidecar asynchronously with zero sync readdir/stat calls', async () => {
    fs.writeFileSync(transcript, `${prompt('hello incremental')}\n`);
    const chatsDir = path.dirname(transcript);
    fs.writeFileSync(
      path.join(chatsDir, `${SESSION_ID}.title.json`),
      JSON.stringify({
        version: 1,
        displayName: 'Sidecar Title',
        source: 'manual',
        updatedAt: '2026-06-01T00:00:00.000Z',
      }),
    );

    const syncReaddirSpy = vi.spyOn(fs, 'readdirSync');
    const syncStatSpy = vi.spyOn(fs, 'statSync');
    try {
      const item = await service.readCatalogSessionItem(SESSION_ID, 'active');
      expect(item).not.toBeNull();
      expect(item?.sessionId).toBe(SESSION_ID);
      expect(item?.prompt).toBe('hello incremental');
      expect(item?.customTitle).toBe('Sidecar Title');
      expect(item?.titleSource).toBe('manual');
      expect(syncReaddirSpy).not.toHaveBeenCalled();
      expect(syncStatSpy).not.toHaveBeenCalled();

      // Excluded source returns null.
      fs.writeFileSync(
        transcript,
        `${prompt('hidden agent')}\n${source('agent')}\n`,
      );
      expect(
        await service.readCatalogSessionItem(SESSION_ID, 'active', {
          excludeSourceTypes: ['agent'],
        }),
      ).toBeNull();

      // Symlink transcript is refused.
      const linkId = '550e8400-e29b-41d4-a716-446655440099';
      const targetFile = path.join(path.dirname(chatsDir), 'target.jsonl');
      fs.writeFileSync(
        targetFile,
        `${JSON.stringify({
          uuid: 'u-link',
          parentUuid: null,
          sessionId: linkId,
          timestamp: '2026-06-01T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'linked' }] },
          cwd: root,
        })}\n`,
      );
      fs.symlinkSync(targetFile, path.join(chatsDir, `${linkId}.jsonl`));
      expect(await service.readCatalogSessionItem(linkId, 'active')).toBeNull();

      // Deleted file returns null.
      fs.unlinkSync(transcript);
      expect(
        await service.readCatalogSessionItem(SESSION_ID, 'active'),
      ).toBeNull();
    } finally {
      syncReaddirSpy.mockRestore();
      syncStatSpy.mockRestore();
    }
  });

  it('readCatalogSessionItem returns undefined on transient EMFILE and reuses a provided scratchBuffer (R1-4, R1-11)', async () => {
    fs.writeFileSync(transcript, `${prompt('transient error test')}\n`);
    const emfile = Object.assign(new Error('too many open files'), {
      code: 'EMFILE',
    });

    // Transient EMFILE on lstat must return undefined (not null/absent).
    const lstatSpy = vi
      .spyOn(fs.promises, 'lstat')
      .mockRejectedValueOnce(emfile);
    try {
      expect(
        await service.readCatalogSessionItem(SESSION_ID, 'active'),
      ).toBeUndefined();
    } finally {
      lstatSpy.mockRestore();
    }

    // Transient EMFILE on open must also return undefined while the file exists.
    const openSpy = vi.spyOn(fs.promises, 'open').mockRejectedValue(emfile);
    try {
      expect(
        await service.readCatalogSessionItem(SESSION_ID, 'active'),
      ).toBeUndefined();
    } finally {
      openSpy.mockRestore();
    }

    // Reusing a caller-owned 128 KiB scratch buffer avoids allocating per call.
    const scratchBuffer = Buffer.alloc(128 * 1024);
    const allocSpy = vi.spyOn(Buffer, 'alloc');
    try {
      const first = await service.readCatalogSessionItem(SESSION_ID, 'active', {
        scratchBuffer,
      });
      const second = await service.readCatalogSessionItem(
        SESSION_ID,
        'active',
        { scratchBuffer },
      );
      expect(first?.prompt).toBe('transient error test');
      expect(second?.prompt).toBe('transient error test');
      const largeAllocs = allocSpy.mock.calls.filter(
        ([size]) => typeof size === 'number' && size >= 64 * 1024,
      );
      expect(largeAllocs).toHaveLength(0);
    } finally {
      allocSpy.mockRestore();
    }
  });
});
