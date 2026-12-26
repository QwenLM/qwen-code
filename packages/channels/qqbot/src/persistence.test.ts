import { writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockSendQQMessage, mockFetchAccessToken } = vi.hoisted(() => ({
  mockSendQQMessage: vi.fn(),
  mockFetchAccessToken: vi.fn(),
}));

let fsStore: Record<string, string> = {};
let fsExists: Record<string, boolean> = {};

vi.mock('node:fs', () => ({
  mkdirSync: vi.fn(),
  readFileSync: vi.fn((path: string) => {
    const content = fsStore[path];
    if (content === undefined) throw new Error('ENOENT');
    return content;
  }),
  writeFileSync: vi.fn((path: string, data: string) => {
    fsStore[path] = data;
  }),
  existsSync: vi.fn((path: string) => !!fsExists[path] || path in fsStore),
  renameSync: vi.fn((src: string, dst: string) => {
    fsStore[dst] = fsStore[src];
    delete fsStore[src];
  }),
}));

vi.mock('./api.js', () => ({
  sendQQMessage: mockSendQQMessage,
  getApiBase: () => 'https://api.sgroup.qq.com',
  fetchAccessToken: mockFetchAccessToken,
  fetchGatewayUrl: vi.fn(),
}));

const { mockLoadCredentials } = vi.hoisted(() => ({
  mockLoadCredentials: vi.fn<() => { appId: string; appSecret: string } | null>(
    () => null,
  ),
}));

vi.mock('./accounts.js', () => ({
  getCredsFilePath: () => '/tmp/test-creds.json',
  loadCredentials: mockLoadCredentials,
  saveCredentials: vi.fn(),
}));

const { mockQrCodeLogin } = vi.hoisted(() => ({
  mockQrCodeLogin: vi.fn(async () => ({
    appId: 'qr-app',
    appSecret: 'qr-secret',
  })),
}));

vi.mock('./login.js', () => ({
  qrCodeLogin: mockQrCodeLogin,
  startQrLogin: vi.fn(),
}));

// The pure channel-base helpers stay the shipped implementations rather than
// hand-written mirrors, so a test that drives one cannot diverge from what
// production imports. Every helper QQChannel imports from
// `@qwen-code/channel-base` is aliased here and pinned to the real module by
// the test double suite at the bottom of this file.
const realChannelBase = await vi.importActual<
  typeof import('@qwen-code/channel-base')
>('@qwen-code/channel-base');

vi.mock('@qwen-code/channel-base', () => ({
  ChannelBase: class {
    protected config: Record<string, unknown> = {};
    protected bridge: Record<string, unknown> = {};
    protected router: Record<string, unknown> = {};
    protected name: string = '';
    constructor(
      name: string,
      config: Record<string, unknown>,
      bridge: Record<string, unknown>,
      options?: Record<string, unknown>,
    ) {
      this.name = name;
      this.config = config;
      this.bridge = bridge;
      this.router = (options?.['router'] ?? {}) as Record<string, unknown>;
    }
    protected handleInbound(_env: unknown): Promise<void> {
      return Promise.resolve();
    }
  },
  SessionRouter: class {
    restoreSessions(): Promise<void> {
      return Promise.resolve();
    }
  },
  getGlobalQwenDir: () => '/tmp/test-qwen',
  getWorkspaceScopeDirName: realChannelBase.getWorkspaceScopeDirName,
  sanitizeSenderName: realChannelBase.sanitizeSenderName,
  sanitizePromptText: realChannelBase.sanitizePromptText,
  sanitizeLogText: realChannelBase.sanitizeLogText,
  singleScopeRoutingKey: realChannelBase.singleScopeRoutingKey,
  truncateCodePoints: realChannelBase.truncateCodePoints,
  truncateUtf16Units: realChannelBase.truncateUtf16Units,
  unwrapMessageRoutingKey: realChannelBase.unwrapMessageRoutingKey,
}));

const { QQChannel } = await import('./QQChannel.js');

type QQChannelClass = InstanceType<typeof QQChannel>;

function makeChannel(): QQChannelClass {
  const ch = new QQChannel(
    'test-bot',
    {
      type: 'qq',
      token: '',
      senderPolicy: 'open' as const,
      allowedUsers: [],
      sessionScope: 'user' as const,
      cwd: '/tmp',
      groupPolicy: 'disabled' as const,
      groups: {},
      appID: 'test-app-id',
      appSecret: 'test-secret',
    },
    {} as unknown as import('@qwen-code/channel-base').AcpBridge,
  );
  return ch;
}

const statePath = join('/tmp/test-qwen', 'channels', 'test-bot-state.json');
const sessionsPath = join(
  '/tmp/test-qwen',
  'channels',
  'test-bot-sessions.json',
);
const globalSessionsPath = join('/tmp/test-qwen', 'channels', 'sessions.json');
const sessionsBackupPath = join(
  '/tmp/test-qwen',
  'channels',
  'test-bot-sessions-backup.json',
);

beforeEach(() => {
  vi.useFakeTimers();
  fsStore = {};
  fsExists = {};
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

// ─── saveQQState ─────────────────────────────────────────────────

describe('saveQQState', () => {
  it('debounces writes — does not write immediately', () => {
    const ch = makeChannel();
    (ch as unknown as { saveQQState: () => void }).saveQQState();
    expect(writeFileSync).not.toHaveBeenCalled();
  });

  it('writes to tmp file then renames after 500ms debounce', () => {
    const ch = makeChannel();
    (ch as unknown as { saveQQState: () => void }).saveQQState();
    vi.advanceTimersByTime(500);

    const tmpPath = statePath + '.tmp';
    expect(writeFileSync).toHaveBeenCalledWith(tmpPath, expect.any(String), {
      mode: 0o600,
    });
    expect(renameSync).toHaveBeenCalledWith(tmpPath, statePath);
  });

  it('persists chatTypeMap, replyMsgId, msgSeqMap, groupActiveMsgEnabled', () => {
    const ch = makeChannel();
    const chatTypeMap = (
      ch as unknown as { chatTypeMap: Map<string, 'c2c' | 'group'> }
    ).chatTypeMap;
    const replyMsgId = (
      ch as unknown as {
        replyMsgId: Map<string, { msgId: string; timestamp: number }>;
      }
    ).replyMsgId;
    const msgSeqMap = (ch as unknown as { msgSeqMap: Map<string, number> })
      .msgSeqMap;
    const groupActiveMsgEnabled = (
      ch as unknown as { groupActiveMsgEnabled: Map<string, boolean> }
    ).groupActiveMsgEnabled;

    chatTypeMap.set('u1', 'c2c');
    chatTypeMap.set('g1', 'group');
    replyMsgId.set('u1', { msgId: 'msg_abc', timestamp: 1000 });
    msgSeqMap.set('msg_abc', 3);
    groupActiveMsgEnabled.set('g1', true);
    const botOpenIdByGroup = (
      ch as unknown as { botOpenIdByGroup: Map<string, string> }
    ).botOpenIdByGroup;
    botOpenIdByGroup.set('g1', 'abc123def456abc123def456abc123de');

    (ch as unknown as { saveQQState: () => void }).saveQQState();
    vi.advanceTimersByTime(500);

    const written = fsStore[statePath];
    const parsed = JSON.parse(written);
    expect(parsed.chatTypeMap).toEqual([
      ['u1', 'c2c'],
      ['g1', 'group'],
    ]);
    expect(parsed.replyMsgId).toEqual([
      ['u1', { msgId: 'msg_abc', timestamp: 1000 }],
    ]);
    expect(parsed.msgSeqMap).toEqual([['msg_abc', 3]]);
    expect(parsed.groupActiveMsgEnabled).toEqual([['g1', true]]);
    expect(parsed.botOpenIdByGroup).toEqual([
      ['g1', 'abc123def456abc123def456abc123de'],
    ]);
  });

  it('debounces multiple calls within 500ms into a single write', () => {
    const ch = makeChannel();
    (ch as unknown as { saveQQState: () => void }).saveQQState();
    (ch as unknown as { saveQQState: () => void }).saveQQState();
    (ch as unknown as { saveQQState: () => void }).saveQQState();
    vi.advanceTimersByTime(500);
    expect(writeFileSync).toHaveBeenCalledTimes(1);
  });
});

// ─── flushQQState ────────────────────────────────────────────────

describe('flushQQState', () => {
  it('writes immediately (skips debounce)', () => {
    const ch = makeChannel();
    (ch as unknown as { flushQQState: () => void }).flushQQState();
    expect(writeFileSync).toHaveBeenCalledWith(
      statePath + '.tmp',
      expect.any(String),
      { mode: 0o600 },
    );
  });

  it('cancels pending debounce when flushing', () => {
    const ch = makeChannel();
    (ch as unknown as { saveQQState: () => void }).saveQQState();
    (ch as unknown as { flushQQState: () => void }).flushQQState();
    vi.advanceTimersByTime(500);
    expect(writeFileSync).toHaveBeenCalledTimes(1);
  });

  it('called during disconnect()', () => {
    const ch = makeChannel();
    ch.disconnect();
    expect(writeFileSync).toHaveBeenCalledWith(
      statePath + '.tmp',
      expect.any(String),
      { mode: 0o600 },
    );
  });
});

// ─── restoreQQState ──────────────────────────────────────────────

describe('restoreQQState', () => {
  it('returns false when state file does not exist', () => {
    const ch = makeChannel();
    const result = (
      ch as unknown as { restoreQQState: () => boolean }
    ).restoreQQState();
    expect(result).toBe(false);
  });

  it('restores chatTypeMap from disk', () => {
    fsStore[statePath] = JSON.stringify({
      chatTypeMap: [
        ['u1', 'c2c'],
        ['g1', 'group'],
      ],
    });
    const ch = makeChannel();
    const result = (
      ch as unknown as { restoreQQState: () => boolean }
    ).restoreQQState();
    expect(result).toBe(true);

    const chatTypeMap = (
      ch as unknown as { chatTypeMap: Map<string, 'c2c' | 'group'> }
    ).chatTypeMap;
    expect(chatTypeMap.get('u1')).toBe('c2c');
    expect(chatTypeMap.get('g1')).toBe('group');
  });

  it('restores replyMsgId from disk', () => {
    fsStore[statePath] = JSON.stringify({
      replyMsgId: [['u1', 'msg_abc']],
    });
    const ch = makeChannel();
    (ch as unknown as { restoreQQState: () => boolean }).restoreQQState();

    const replyMsgId = (ch as unknown as { replyMsgId: Map<string, string> })
      .replyMsgId;
    expect(replyMsgId.get('u1')?.msgId).toBe('msg_abc');
  });

  it('restores msgSeqMap from disk', () => {
    fsStore[statePath] = JSON.stringify({
      replyMsgId: [['u1', 'msg_abc']],
      msgSeqMap: [['msg_abc', 5]],
    });
    const ch = makeChannel();
    (ch as unknown as { restoreQQState: () => boolean }).restoreQQState();

    const msgSeqMap = (ch as unknown as { msgSeqMap: Map<string, number> })
      .msgSeqMap;
    expect(msgSeqMap.get('msg_abc')).toBe(5);
  });

  it('keeps a sequence counter whose msg_seq is still held by a session anchor', () => {
    fsStore[statePath] = JSON.stringify({
      replyMsgId: [['u1', 'msg-current']],
      msgSeqMap: [
        ['msg-current', 2],
        ['msg-live', 5],
      ],
    });
    const ch = makeChannel();
    // A live session is still anchored to msg-live (the chat-level entry only
    // names the newer msg-current), so restoring must not drop its counter.
    const sessionReplyMsgId = (
      ch as unknown as {
        sessionReplyMsgId: Map<string, { msgId: string; timestamp: number }>;
      }
    ).sessionReplyMsgId;
    sessionReplyMsgId.set('s1', { msgId: 'msg-live', timestamp: Date.now() });
    (ch as unknown as { restoreQQState: () => boolean }).restoreQQState();

    const msgSeqMap = (ch as unknown as { msgSeqMap: Map<string, number> })
      .msgSeqMap;
    expect(msgSeqMap.get('msg-live')).toBe(5);
    expect(msgSeqMap.get('msg-current')).toBe(2);
  });

  it('discards sequence counters without a restored reply context', () => {
    fsStore[statePath] = JSON.stringify({
      replyMsgId: [['u1', 'msg-current']],
      msgSeqMap: [
        ['msg-current', 2],
        ['msg-orphan', 7],
      ],
    });
    const ch = makeChannel();
    (ch as unknown as { restoreQQState: () => boolean }).restoreQQState();

    const msgSeqMap = (ch as unknown as { msgSeqMap: Map<string, number> })
      .msgSeqMap;
    expect(msgSeqMap.get('msg-current')).toBe(2);
    expect(msgSeqMap.has('msg-orphan')).toBe(false);
  });

  it('restores groupActiveMsgEnabled from disk', () => {
    fsStore[statePath] = JSON.stringify({
      groupActiveMsgEnabled: [
        ['g1', true],
        ['g2', false],
      ],
    });
    const ch = makeChannel();
    (ch as unknown as { restoreQQState: () => boolean }).restoreQQState();

    const groupActiveMsgEnabled = (
      ch as unknown as { groupActiveMsgEnabled: Map<string, boolean> }
    ).groupActiveMsgEnabled;
    expect(groupActiveMsgEnabled.get('g1')).toBe(true);
    expect(groupActiveMsgEnabled.get('g2')).toBe(false);
  });

  it('normalizes string-format replyMsgId entries to object format', () => {
    fsStore[statePath] = JSON.stringify({
      replyMsgId: [
        ['u1', 'msg_old'],
        ['u2', 'msg_new'],
      ],
    });
    const ch = makeChannel();
    (ch as unknown as { restoreQQState: () => boolean }).restoreQQState();

    const replyMsgId = (ch as unknown as { replyMsgId: Map<string, string> })
      .replyMsgId;
    expect(replyMsgId.get('u1')?.msgId).toBe('msg_old');
    expect(replyMsgId.get('u2')?.msgId).toBe('msg_new');
  });

  it('does not crash on invalid JSON', () => {
    fsStore[statePath] = 'not json {{{';
    const ch = makeChannel();
    const result = (
      ch as unknown as { restoreQQState: () => boolean }
    ).restoreQQState();
    expect(result).toBe(false);
  });

  it('filters invalid chatTypeMap values (only c2c/group accepted)', () => {
    fsStore[statePath] = JSON.stringify({
      chatTypeMap: [
        ['u1', 'c2c'],
        ['u2', 'invalid'],
        ['u3', 'group'],
      ],
    });
    const ch = makeChannel();
    (ch as unknown as { restoreQQState: () => boolean }).restoreQQState();

    const chatTypeMap = (
      ch as unknown as { chatTypeMap: Map<string, 'c2c' | 'group'> }
    ).chatTypeMap;
    expect(chatTypeMap.get('u1')).toBe('c2c');
    expect(chatTypeMap.has('u2')).toBe(false);
    expect(chatTypeMap.get('u3')).toBe('group');
  });

  it('filters invalid msgSeqMap values (negative or non-number)', () => {
    fsStore[statePath] = JSON.stringify({
      replyMsgId: [['u1', 'a']],
      msgSeqMap: [
        ['a', 3],
        ['b', -1],
        ['c', 'notanum'],
      ],
    });
    const ch = makeChannel();
    (ch as unknown as { restoreQQState: () => boolean }).restoreQQState();

    const msgSeqMap = (ch as unknown as { msgSeqMap: Map<string, number> })
      .msgSeqMap;
    expect(msgSeqMap.get('a')).toBe(3);
    expect(msgSeqMap.has('b')).toBe(false);
    expect(msgSeqMap.has('c')).toBe(false);
  });

  it('normalizes old-format replyMsgId (string only) to new format', () => {
    fsStore[statePath] = JSON.stringify({
      replyMsgId: [['u1', 'msg_old_fmt']],
    });
    const ch = makeChannel();
    (ch as unknown as { restoreQQState: () => boolean }).restoreQQState();

    const replyMsgId = (ch as unknown as { replyMsgId: Map<string, string> })
      .replyMsgId;
    const entry = replyMsgId.get('u1');
    expect(entry?.msgId).toBe('msg_old_fmt');
  });
});

// ─── backupGlobalSessions / restoreGlobalSessions ────────────────

describe('backupGlobalSessions / restoreGlobalSessions', () => {
  it('backupGlobalSessions copies sessions.json to backup path on disconnect', () => {
    fsStore[sessionsPath] = JSON.stringify({ key: 'session-data' });
    const ch = makeChannel();
    ch.disconnect();

    expect(fsStore[sessionsBackupPath]).toBe(
      JSON.stringify({ key: 'session-data' }),
    );
  });

  it('backupGlobalSessions does nothing when sessions.json does not exist', () => {
    const ch = makeChannel();
    ch.disconnect();
    expect(fsStore[sessionsBackupPath]).toBeUndefined();
  });

  it('backupGlobalSessions does nothing for empty sessions.json', () => {
    fsStore[sessionsPath] = '';
    const ch = makeChannel();
    ch.disconnect();
    expect(fsStore[sessionsBackupPath]).toBeUndefined();
  });

  it('restoreGlobalSessions restores from backup when sessions.json missing', () => {
    fsStore[sessionsBackupPath] = JSON.stringify({ restored: true });
    const ch = makeChannel();
    (
      ch as unknown as { restoreGlobalSessions: () => void }
    ).restoreGlobalSessions();

    expect(fsStore[sessionsPath]).toBe(JSON.stringify({ restored: true }));
  });

  it('restoreGlobalSessions does not overwrite existing sessions.json', () => {
    fsStore[sessionsPath] = JSON.stringify({ existing: true });
    fsStore[sessionsBackupPath] = JSON.stringify({ restored: true });
    const ch = makeChannel();
    (
      ch as unknown as { restoreGlobalSessions: () => void }
    ).restoreGlobalSessions();

    expect(fsStore[sessionsPath]).toBe(JSON.stringify({ existing: true }));
  });

  it('restoreGlobalSessions does nothing when backup is also missing', () => {
    const ch = makeChannel();
    (
      ch as unknown as { restoreGlobalSessions: () => void }
    ).restoreGlobalSessions();
    expect(fsStore[sessionsPath]).toBeUndefined();
  });

  it('backup/restore failures do not crash (caught by try/catch)', () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    vi.mocked(writeFileSync).mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    fsStore[sessionsPath] = JSON.stringify({ key: 'data' });
    const ch = makeChannel();
    try {
      expect(() => ch.disconnect()).not.toThrow();
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('flushQQState write failed: disk full'),
      );
    } finally {
      stderr.mockRestore();
    }
  });
});

// ─── fixRestoredSessions ─────────────────────────────────────────

describe('fixRestoredSessions', () => {
  it('fixes undefined sessionIds in SessionRouter maps', () => {
    const toSession = new Map<string, string>();
    const toTarget = new Map<string, unknown>();
    const toCwd = new Map<string, string>();

    const entryKey = 'some_key';
    toSession.set(entryKey, undefined as unknown as string);

    const sessionsData: Record<
      string,
      { sessionId: string; target: unknown; cwd: string }
    > = {};
    sessionsData[entryKey] = {
      sessionId: 'correct-sid',
      target: { chatId: 'u1' },
      cwd: '/tmp/u1',
    };
    fsStore[globalSessionsPath] = JSON.stringify(sessionsData);

    const ch = new QQChannel(
      'test-bot',
      {
        type: 'qq',
        token: '',
        senderPolicy: 'open' as const,
        allowedUsers: [],
        sessionScope: 'user' as const,
        cwd: '/tmp',
        groupPolicy: 'disabled' as const,
        groups: {},
        appID: 'test-app-id',
        appSecret: 'test-secret',
      },
      {} as unknown as import('@qwen-code/channel-base').AcpBridge,
      {
        router: {
          restoreSessions: () => Promise.resolve(),
          toSession,
          toTarget,
          toCwd,
        } as unknown as import('@qwen-code/channel-base').SessionRouter,
      },
    );

    (
      ch as unknown as { fixRestoredSessions: () => void }
    ).fixRestoredSessions();

    expect(toSession.get(entryKey)).toBe('correct-sid');
    expect(toTarget.get('correct-sid')).toEqual({ chatId: 'u1' });
    expect(toCwd.get('correct-sid')).toBe('/tmp/u1');
    expect(toTarget.has(undefined as unknown as string)).toBe(false);
  });

  it('does nothing when sessions.json does not exist', () => {
    const toSession = new Map<string, string>();
    const ch = new QQChannel(
      'test-bot',
      {
        type: 'qq',
        token: '',
        senderPolicy: 'open' as const,
        allowedUsers: [],
        sessionScope: 'user' as const,
        cwd: '/tmp',
        groupPolicy: 'disabled' as const,
        groups: {},
        appID: 'test-app-id',
        appSecret: 'test-secret',
      },
      {} as unknown as import('@qwen-code/channel-base').AcpBridge,
      {
        router: {
          restoreSessions: () => Promise.resolve(),
          toSession,
          toTarget: new Map(),
        } as unknown as import('@qwen-code/channel-base').SessionRouter,
      },
    );

    (
      ch as unknown as { fixRestoredSessions: () => void }
    ).fixRestoredSessions();
    expect(toSession.size).toBe(0);
  });

  it('skips entries that already have valid sessionIds', () => {
    const toSession = new Map<string, string>();
    const toTarget = new Map<string, unknown>();

    toSession.set('k1', 'already-valid');
    toTarget.set('already-valid', { chatId: 'existing' });

    fsStore[globalSessionsPath] = JSON.stringify({
      k1: {
        sessionId: 'already-valid',
        target: { chatId: 'existing' },
        cwd: '/tmp',
      },
    });

    const ch = new QQChannel(
      'test-bot',
      {
        type: 'qq',
        token: '',
        senderPolicy: 'open' as const,
        allowedUsers: [],
        sessionScope: 'user' as const,
        cwd: '/tmp',
        groupPolicy: 'disabled' as const,
        groups: {},
        appID: 'test-app-id',
        appSecret: 'test-secret',
      },
      {} as unknown as import('@qwen-code/channel-base').AcpBridge,
      {
        router: {
          restoreSessions: () => Promise.resolve(),
          toSession,
          toTarget,
        } as unknown as import('@qwen-code/channel-base').SessionRouter,
      },
    );

    (
      ch as unknown as { fixRestoredSessions: () => void }
    ).fixRestoredSessions();

    expect(toSession.get('k1')).toBe('already-valid');
  });
});

// Pin the mock's pure channel-base helpers to the shipped module: dropping an
// export from the factory (as happened to `truncateUtf16Units`) reddens here
// instead of leaving a latent "No export is defined on the mock" error for the
// next test that drives QQChannel's call sites. This covers every helper
// QQChannel imports from `@qwen-code/channel-base`.
describe('channel-base test double', () => {
  it('exposes the shipped channel-base helpers by identity', async () => {
    const actual = await vi.importActual<
      typeof import('@qwen-code/channel-base')
    >('@qwen-code/channel-base');
    const mocked = await import('@qwen-code/channel-base');
    expect(mocked.getWorkspaceScopeDirName).toBe(
      actual.getWorkspaceScopeDirName,
    );
    expect(mocked.sanitizeSenderName).toBe(actual.sanitizeSenderName);
    expect(mocked.sanitizePromptText).toBe(actual.sanitizePromptText);
    expect(mocked.sanitizeLogText).toBe(actual.sanitizeLogText);
    expect(mocked.singleScopeRoutingKey).toBe(actual.singleScopeRoutingKey);
    expect(mocked.truncateCodePoints).toBe(actual.truncateCodePoints);
    expect(mocked.truncateUtf16Units).toBe(actual.truncateUtf16Units);
    expect(mocked.unwrapMessageRoutingKey).toBe(actual.unwrapMessageRoutingKey);
  });
});

describe('shared credentials file adoption', () => {
  const FOREIGN = { appId: 'OTHER-WORKSPACE-APPID', appSecret: 'other-secret' };
  const originalServe = process.env['QWEN_CODE_SERVE'];

  const channel = () =>
    new QQChannel(
      'qq-bot',
      {
        type: 'qq',
        token: '',
        senderPolicy: 'open' as const,
        allowedUsers: [],
        sessionScope: 'user' as const,
        cwd: '/tmp',
        groupPolicy: 'disabled' as const,
        groups: {},
      },
      {} as unknown as import('@qwen-code/channel-base').AcpBridge,
    );

  afterEach(() => {
    if (originalServe === undefined) delete process.env['QWEN_CODE_SERVE'];
    else process.env['QWEN_CODE_SERVE'] = originalServe;
    mockLoadCredentials.mockReset();
    mockLoadCredentials.mockReturnValue(null);
    vi.restoreAllMocks();
  });

  it('never adopts the name-keyed file in a daemon worker', async () => {
    process.env['QWEN_CODE_SERVE'] = '1';
    mockLoadCredentials.mockReturnValue(FOREIGN);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const ch = channel();
    await expect(
      (ch as unknown as { fetchToken: () => Promise<void> }).fetchToken.call(
        ch,
      ),
    ).rejects.toThrow(/has no appID\/appSecret/);
    // The file holds another workspace's bot; it must not be consulted at all.
    expect(mockLoadCredentials).not.toHaveBeenCalled();
    expect(mockFetchAccessToken).not.toHaveBeenCalled();
  });

  it('still adopts the file for an interactive CLI run', async () => {
    delete process.env['QWEN_CODE_SERVE'];
    mockLoadCredentials.mockReturnValue(FOREIGN);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    mockFetchAccessToken.mockResolvedValue({
      accessToken: 'tok',
      expiresIn: 7200,
    });
    const ch = channel();
    await expect(
      (ch as unknown as { fetchToken: () => Promise<void> }).fetchToken.call(
        ch,
      ),
    ).resolves.toBeUndefined();
    expect(mockFetchAccessToken).toHaveBeenCalledWith(
      FOREIGN.appId,
      FOREIGN.appSecret,
    );
  });
});

describe('credential-less QR fallback visibility guard', () => {
  // A stream cannot distinguish a pipe to a human-visible `tee` from a pipe to
  // a daemon worker, so the guard keys on the supervisor's explicit context.
  // Every terminal shape must keep working, including the piped ones.
  const cells: Array<[string, boolean, boolean, boolean, boolean]> = [
    ['daemon worker, stdout tty', true, true, true, true],
    ['daemon worker, stdout piped', true, false, false, true],
    ['terminal, both tty', false, true, true, false],
    ['terminal, stdout piped through tee', false, false, true, false],
    ['terminal, stderr redirected', false, true, false, false],
  ];

  const original = {
    out: Object.getOwnPropertyDescriptor(process.stdout, 'isTTY'),
    err: Object.getOwnPropertyDescriptor(process.stderr, 'isTTY'),
    serve: process.env['QWEN_CODE_SERVE'],
  };
  const setTTY = (stream: NodeJS.WriteStream, value: boolean) => {
    Object.defineProperty(stream, 'isTTY', {
      value,
      configurable: true,
      writable: true,
    });
  };

  afterEach(() => {
    for (const [stream, desc] of [
      [process.stdout, original.out],
      [process.stderr, original.err],
    ] as const) {
      if (desc) Object.defineProperty(stream, 'isTTY', desc);
      else delete (stream as unknown as Record<string, unknown>)['isTTY'];
    }
    if (original.serve === undefined) delete process.env['QWEN_CODE_SERVE'];
    else process.env['QWEN_CODE_SERVE'] = original.serve;
    vi.restoreAllMocks();
  });

  it.each(cells)(
    '%s -> throws=%s',
    async (_label, daemon, stdoutTTY, stderrTTY, shouldThrow) => {
      if (daemon) process.env['QWEN_CODE_SERVE'] = '1';
      else delete process.env['QWEN_CODE_SERVE'];
      setTTY(process.stdout, stdoutTTY);
      setTTY(process.stderr, stderrTTY);
      vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      mockFetchAccessToken.mockResolvedValue({
        accessToken: 'tok',
        expiresIn: 7200,
      });
      const ch = new QQChannel(
        'guard-bot',
        {
          type: 'qq',
          token: '',
          senderPolicy: 'open' as const,
          allowedUsers: [],
          sessionScope: 'user' as const,
          cwd: '/tmp',
          groupPolicy: 'disabled' as const,
          groups: {},
        },
        {} as unknown as import('@qwen-code/channel-base').AcpBridge,
      );
      const fetchToken = (
        ch as unknown as { fetchToken: () => Promise<void> }
      ).fetchToken.bind(ch);
      if (shouldThrow) {
        await expect(fetchToken()).rejects.toThrow(/has no appID\/appSecret/);
      } else {
        await expect(fetchToken()).resolves.toBeUndefined();
      }
    },
  );
});
