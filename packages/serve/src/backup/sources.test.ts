/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import nodeFs from 'node:fs';
import { DirectoryBackupStorage } from './directory.js';
import { BackupService } from './engine.js';
import {
  appendFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { rebuildAutoMemoryIndexAtRoot } from '@qwen-code/qwen-code-core/memory/indexer.js';
import { isManagedExecutionTranscriptSync } from '@qwen-code/qwen-code-core/utils/sessionStorageUtils.js';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isReservedBackupSegment } from './session-snapshot.js';
import { isSessionBackupPath, streamBackupFiles } from './sources.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, open: vi.fn(fs.open), lstat: vi.fn(fs.lstat) };
});

const realNodeFsOpen = nodeFs.promises.open;

let base: string;
let qwenHome: string;
let runtimeRoot: string;

beforeEach(async () => {
  nodeFs.promises.open = open;
  base = await mkdtemp(join(await realpath(tmpdir()), 'backup-sources-'));
  qwenHome = join(base, 'home');
  runtimeRoot = join(base, 'runtime');
  await mkdir(qwenHome);
  await mkdir(runtimeRoot);
});

afterEach(async () => {
  nodeFs.promises.open = realNodeFsOpen;
  vi.mocked(open).mockReset();
  vi.mocked(lstat).mockReset();
  await rm(base, { recursive: true, force: true });
});

async function put(root: string, path: string, data = 'excluded') {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, data);
  return target;
}

async function collectBackupFiles(
  options: Parameters<typeof streamBackupFiles>[0],
) {
  const files: Array<{ path: string; source: string; data: Buffer }> = [];
  for await (const { path, source, size, chunks } of streamBackupFiles(
    options,
  )) {
    const data = Buffer.alloc(size);
    let offset = 0;
    for await (const chunk of chunks) {
      data.set(chunk, offset);
      offset += chunk.length;
    }
    files.push({ path, source, data });
  }
  return files;
}

function collect() {
  return collectBackupFiles({ qwenHome, runtimeRoot });
}

it('copies global context and memory markdown topics byte for byte', async () => {
  const project = 'projects/-work-923873c3d1a2b7df/memory';
  const expected = [
    ['global', 'QWEN.md', 'global\r\n'],
    ['user-memory', 'memories/MEMORY.md', 'index'],
    ['user-memory', 'memories/feedback/偏好.md', '偏好'],
    ['user-memory', 'memories/.dotfile.md', 'dot file'],
    ['user-memory', 'memories/.hidden/note.md', 'dot dir'],
    ['project-memory', `${project}/pinned/keep.md`, 'pinned'],
    ['project-memory', 'projects/-legacy/memory/project.md', 'legacy'],
  ];
  for (const [source, path, text] of expected) {
    await put(source === 'global' ? qwenHome : runtimeRoot, path, text);
  }
  await put(qwenHome, 'memories/user/wrong-root.md');
  await put(runtimeRoot, 'QWEN.md');
  for (const root of [qwenHome, runtimeRoot]) {
    for (const path of [
      'settings.json',
      'oauth_creds.json',
      'managed-local/state.json',
      'managed-local/memories/MEMORY.md',
      'logs/debug.md',
      'cache/topic.md',
      'projects/-work/QWEN.md',
      'projects/-work/src/README.md',
      'memories/user/credentials.json',
      'memories/archive/old.md',
      `${project}/archive/secret.md`,
      `${project}/meta.json`,
    ])
      await put(root, path);
  }
  const files = await collect();
  expect(files).toHaveLength(expected.length);
  for (const [source, path, text] of expected) {
    expect(files).toContainEqual({ source, path, data: Buffer.from(text) });
  }
  expect(open).toHaveBeenCalledTimes(expected.length);
});

it('collects settled turn and archive transcripts only when sessions are requested', async () => {
  runtimeRoot = qwenHome;
  await put(qwenHome, 'QWEN.md', 'global');
  const chats = 'projects/-work-923873c3d1a2b7df/chats';
  for (const [folder, sessionId] of [
    ['', '01111111-1111-4111-8111-111111111111'],
    ['archive/', '02222222-2222-4222-8222-222222222222'],
  ]) {
    const result = {
      uuid: '03333333-3333-4333-8333-333333333333',
      parentUuid: null,
      sessionId,
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: '/work',
      version: 'unknown',
      type: 'system',
      provenance: 'system',
      subtype: 'turn_result',
      systemPayload: {
        promptId: `${sessionId}#1`,
        state: 'completed',
        endedAt: 1767225600000,
      },
    };
    await put(
      runtimeRoot,
      `${chats}/${folder}${sessionId}.jsonl`,
      `${JSON.stringify(result)}\n`,
    );
  }
  expect((await collect()).map((file) => file.path)).toEqual(['QWEN.md']);
  expect(open).toHaveBeenCalledTimes(1);
  const optedIn = await withSessions();
  expect(optedIn.map((file) => file.path).sort()).toEqual(
    [
      'QWEN.md',
      `${chats}/01111111-1111-4111-8111-111111111111.jsonl`,
      `${chats}/archive/02222222-2222-4222-8222-222222222222.jsonl`,
    ].sort(),
  );
  expect(open).toHaveBeenCalledTimes(4);
});

it('rejects a sessions-only snapshot without opening active chats or links', async () => {
  const chats = 'projects/-work/chats';
  const id = '04444444-4444-4444-8444-444444444444';
  await put(runtimeRoot, `${chats}/${id}.jsonl`);
  await put(runtimeRoot, `${chats}/${id}.runtime.json`);
  await put(runtimeRoot, `tmp/session-writer-locks/${id}.lock`);
  const secret = await put(qwenHome, 'oauth_creds.json');
  await symlink(secret, join(runtimeRoot, chats, 'alias.jsonl'));
  await link(secret, join(runtimeRoot, chats, 'hard.jsonl'));
  await expect(collect()).rejects.toThrow('No backup data');
  expect(open).not.toHaveBeenCalled();
});

const chats = 'projects/-work/chats';
const sessionId = '01111111-1111-4111-8111-111111111111';
const transcript = `${chats}/${sessionId}.jsonl`;
const line = `${JSON.stringify({
  uuid: '03333333-3333-4333-8333-333333333333',
  parentUuid: null,
  sessionId,
  timestamp: '2026-01-01T00:00:00.000Z',
  cwd: '/work',
  version: 'unknown',
  type: 'user',
  message: { role: 'user', parts: [{ text: '你好' }] },
})}\n`;

function withSessions() {
  return collectBackupFiles({ qwenHome, runtimeRoot, includeSessions: true });
}

it('reads only the selected memory and session roots', async () => {
  const memoryRoot = join(base, 'memory');
  const sessionRoot = join(base, 'sessions');
  const user = 'memories/user/topic.md';
  const project = 'projects/-work-abc/memory/topic.md';
  await put(runtimeRoot, user);
  await put(memoryRoot, user, 'user');
  await put(memoryRoot, project, 'project');
  await put(memoryRoot, transcript);
  await put(sessionRoot, project);
  await put(sessionRoot, transcript, line);
  const options = { qwenHome, runtimeRoot, memoryRoot, sessionRoot };
  const memory = [
    { path: user, source: 'user-memory', data: Buffer.from('user') },
    { path: project, source: 'project-memory', data: Buffer.from('project') },
  ];
  expect(await collectBackupFiles(options)).toEqual(memory);
  expect(
    await collectBackupFiles({ ...options, includeSessions: true }),
  ).toEqual([
    ...memory,
    { path: transcript, source: 'sessions', data: Buffer.from(line) },
  ]);
});

it('allows initially absent optional directories and ignores disabled session roots', async () => {
  await put(qwenHome, 'QWEN.md');
  const sessionRoot = join(base, 'missing');
  const options = { qwenHome, runtimeRoot, sessionRoot };
  expect(await collectBackupFiles(options)).toHaveLength(1);
  await expect(
    collectBackupFiles({ ...options, includeSessions: true }),
  ).rejects.toThrow();
  await expect(
    collectBackupFiles({ ...options, memoryRoot: sessionRoot }),
  ).rejects.toThrow();
});

it.each(['memories', 'projects', 'projects/-work/memory', chats])(
  'rejects disappearance of %s while streaming global context',
  async (directory) => {
    await put(qwenHome, 'QWEN.md');
    await put(runtimeRoot, 'memories/topic.md');
    await put(runtimeRoot, 'projects/-work/memory/topic.md');
    await put(runtimeRoot, transcript, line);
    async function consume() {
      for await (const file of streamBackupFiles({
        qwenHome,
        runtimeRoot,
        includeSessions: true,
      })) {
        if (file.source === 'global') {
          await rm(join(runtimeRoot, directory), { recursive: true });
        }
        for await (const chunk of file.chunks)
          expect(chunk.length).toBeGreaterThan(0);
      }
    }
    await expect(consume()).rejects.toThrow();
  },
);

it('rechecks already streamed roots before completing the snapshot', async () => {
  await put(runtimeRoot, 'memories/topic.md');
  await put(runtimeRoot, transcript, line);
  const consumed: string[] = [];
  async function consume() {
    for await (const file of streamBackupFiles({
      qwenHome,
      runtimeRoot,
      includeSessions: true,
    })) {
      if (file.source === 'sessions') {
        await rm(join(runtimeRoot, 'memories'), { recursive: true });
      }
      for await (const chunk of file.chunks)
        expect(chunk.length).toBeGreaterThan(0);
      consumed.push(file.source);
    }
  }
  await expect(consume()).rejects.toMatchObject({ code: 'ENOENT' });
  expect(consumed).toEqual(['user-memory', 'sessions']);
});

it.runIf(process.platform !== 'win32')(
  'captures the original prefix when a valid record is appended before the first open',
  async () => {
    const path = await put(runtimeRoot, transcript, line);
    const fs =
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      );
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      await appendFile(path, line);
      return fs.open(...args);
    });
    expect((await withSessions())[0].data).toEqual(Buffer.from(line));
  },
);

it('shares one Windows reserved-segment rule with session paths', () => {
  expect(isReservedBackupSegment('com1')).toBe(true);
  expect(isReservedBackupSegment('lpt9')).toBe(true);
  expect(isReservedBackupSegment('normal')).toBe(false);
  expect(
    isSessionBackupPath(`projects/com1/chats/${'d'.repeat(32)}.jsonl`),
  ).toBe(false);
  expect(isSessionBackupPath(transcript)).toBe(true);
});

it('includes only opted-in runtime transcripts and preserves archive paths', async () => {
  const archivedId = 'a'.repeat(32);
  const archive = `${chats}/archive/${archivedId}.jsonl`;
  const archived = line.replace(sessionId, archivedId);
  await put(runtimeRoot, transcript, line);
  await put(runtimeRoot, archive, archived);
  await put(qwenHome, transcript);
  for (const path of [
    `${chats}/${sessionId}.ledger.jsonl`,
    `${chats}/${sessionId}.runtime.json`,
    `${chats}/oauth_creds.json`,
    `${chats}/notes.md`,
    `${chats}/logs/${sessionId}.jsonl`,
    `${chats}/archive/archive/${sessionId}.jsonl`,
    `${chats}/debug.jsonl`,
    `projects/../chats/${sessionId}.jsonl`,
    `/${transcript}`,
    transcript.replaceAll('/', '\\'),
  ]) {
    expect(isSessionBackupPath(path)).toBe(false);
    if (path.startsWith(chats)) await put(runtimeRoot, path);
  }
  const secret = await put(base, 'outside/secret');
  await symlink(secret, join(runtimeRoot, chats, `${'b'.repeat(32)}.jsonl`));
  await symlink(secret, join(runtimeRoot, chats, `${'c'.repeat(32)}.jsonl`));
  await mkdir(join(runtimeRoot, 'projects/-alias'));
  await symlink(
    dirname(secret),
    join(runtimeRoot, 'projects/-alias/chats'),
    'dir',
  );
  await expect(collect()).rejects.toThrow('No backup data');
  expect(open).not.toHaveBeenCalled();
  const files = await withSessions();
  expect(files).toHaveLength(2);
  expect(files).toContainEqual({
    source: 'sessions',
    path: transcript,
    data: Buffer.from(line),
  });
  expect(files).toContainEqual({
    source: 'sessions',
    path: archive,
    data: Buffer.from(archived),
  });
  expect(open).toHaveBeenCalledTimes(2);
});

it('cuts only the unterminated tail, even inside a UTF-8 character', async () => {
  const path = await put(runtimeRoot, transcript, line);
  const next = Buffer.from(line.replace('03333333', '04444444'));
  await appendFile(path, next.subarray(0, next.indexOf('你') + 1));
  expect((await withSessions())[0].data).toEqual(Buffer.from(line));
  await appendFile(path, next.subarray(next.indexOf('你') + 1));
  expect((await withSessions())[0].data).toEqual(
    Buffer.concat([Buffer.from(line), next]),
  );
});

it('omits partial UTF-8 after a newline without dropping complete whitespace', async () => {
  const path = await put(runtimeRoot, transcript, line + ' ');
  await appendFile(path, Buffer.from('你').subarray(0, 2));
  expect((await withSessions())[0].data).toEqual(Buffer.from(line));
  await writeFile(path, line + '  ');
  expect((await withSessions())[0].data).toEqual(Buffer.from(line + '  '));
});

it('distinguishes unfinished nested JSON from a malformed final record', async () => {
  const path = await put(
    runtimeRoot,
    transcript,
    line + '{"message":{"text":"你好"}',
  );
  expect((await withSessions())[0].data).toEqual(Buffer.from(line));
  await writeFile(path, line + '{broken}');
  await expect(withSessions()).rejects.toThrow('Invalid session record');
});

const withFields = (patch: Record<string, unknown>) =>
  JSON.stringify({ ...JSON.parse(line), ...patch });

it.each([
  `${line}{broken}\n${line}`,
  `${line}{}\n`,
  line.replace(sessionId, 'wrong'),
  line.replace('user', 'log'),
  withFields({ timestamp: 'not a date' }),
  withFields({ parentUuid: 42 }),
  withFields({ cwd: 123 }),
  withFields({ version: 7 }),
  withFields({ uuid: '' }),
  Buffer.from(line).fill(
    0xff,
    Buffer.from(line).indexOf('你'),
    Buffer.from(line).indexOf('你') + 1,
  ),
])(
  'rejects invalid or missing complete records (#%#) even with other data',
  async (bad) => {
    await put(qwenHome, 'QWEN.md', 'global');
    const path = await put(runtimeRoot, transcript);
    await writeFile(path, bad);
    await expect(withSessions()).rejects.toThrow(/session record/);
  },
);

async function changeAfterRead(
  change: (path: string) => Promise<void>,
  afterBoundary = false,
) {
  const path = await put(runtimeRoot, transcript, line);
  const fs =
    await vi.importActual<typeof import('node:fs/promises')>(
      'node:fs/promises',
    );
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    const file = await fs.open(...args);
    const stat = file.stat.bind(file);
    vi.spyOn(file, 'stat')
      .mockImplementationOnce(() => stat({ bigint: true }))
      .mockImplementationOnce(async () => {
        const boundary = afterBoundary
          ? await stat({ bigint: true })
          : undefined;
        await change(path);
        return boundary ?? stat({ bigint: true });
      });
    return file;
  });
}

it.runIf(process.platform !== 'win32')(
  'publishes a consistent prefix when a rewrite completes before pass 1 reads',
  async () => {
    const path = await put(runtimeRoot, transcript, line);
    const fs =
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      );
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const file = await fs.open(...args);
      const stat = file.stat.bind(file);
      vi.spyOn(file, 'stat').mockImplementationOnce(async () => {
        const opened = await stat({ bigint: true });
        await writeFile(path, line.replace('你好', '再见') + line);
        return opened;
      });
      return file;
    });
    expect((await withSessions())[0].data).toEqual(
      Buffer.from(line.replace('你好', '再见')),
    );
  },
);

it('captures the original prefix when growth lands during pass-1 finalization', async () => {
  await changeAfterRead((path) => appendFile(path, line));
  expect((await withSessions())[0].data).toEqual(Buffer.from(line));
});

it('captures the original prefix when a writer appends mid-pass-1 reading', async () => {
  const path = await put(runtimeRoot, transcript, line);
  const fs =
    await vi.importActual<typeof import('node:fs/promises')>(
      'node:fs/promises',
    );
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    const file = await fs.open(...args);
    const read = file.read.bind(file);
    vi.spyOn(file, 'read').mockImplementationOnce(async (...readArgs) => {
      const result = await read(...readArgs);
      await appendFile(path, line);
      return result;
    });
    return file;
  });
  expect((await withSessions())[0].data).toEqual(Buffer.from(line));
});

it('captures the original boundary when a writer appends after the first digest is stable', async () => {
  await changeAfterRead((path) => appendFile(path, line), true);
  expect((await withSessions())[0].data).toEqual(Buffer.from(line));
});

it.each(['truncate', 'rewrite', 'regrow', 'replace'])(
  'rejects concurrent %s',
  async (operation) => {
    await changeAfterRead(async (path) => {
      if (operation === 'truncate') await truncate(path, 0);
      else if (operation === 'replace')
        await rename(await put(base, 'other', line), path);
      else
        await writeFile(
          path,
          line.replace('你好', '再见') + (operation === 'regrow' ? line : ''),
        );
    });
    await expect(withSessions()).rejects.toThrow('Backup source changed');
  },
);

it('follows a symlinked global context file while skipping inner symlinks and collecting hardlinks', async () => {
  const secret = await put(base, 'outside/memory/secret.md', 'hardlinked body');
  await put(runtimeRoot, 'memories/ok.md', 'ok');
  await mkdir(join(runtimeRoot, 'projects', '-real'), { recursive: true });
  await symlink(secret, join(qwenHome, 'QWEN.md'));
  await link(secret, join(runtimeRoot, 'memories/hard.md'));
  await symlink(dirname(secret), join(runtimeRoot, 'memories/user'), 'dir');
  await symlink(
    join(base, 'outside'),
    join(runtimeRoot, 'projects/-alias'),
    'dir',
  );
  await symlink(
    dirname(secret),
    join(runtimeRoot, 'projects/-real/memory'),
    'dir',
  );
  const files = await collect();
  expect(files.map((file) => file.path).sort()).toEqual(
    ['QWEN.md', 'memories/hard.md', 'memories/ok.md'].sort(),
  );
  expect(
    files.find((file) => file.path === 'memories/hard.md')?.data.toString(),
  ).toBe('hardlinked body');
  expect(files.find((file) => file.path === 'QWEN.md')?.data.toString()).toBe(
    'hardlinked body',
  );
  expect(open).toHaveBeenCalledTimes(3);
});

it('requires both real roots even when one contains data', async () => {
  await put(qwenHome, 'QWEN.md');
  await put(runtimeRoot, 'memories/ok.md');
  const missing = join(base, 'missing');
  const alias = join(base, 'alias');
  await symlink(runtimeRoot, alias, 'dir');
  for (const root of [missing, alias, '']) {
    await expect(
      collectBackupFiles({ qwenHome, runtimeRoot: root }),
    ).rejects.toThrow();
    await expect(
      collectBackupFiles({ qwenHome: root, runtimeRoot }),
    ).rejects.toThrow();
  }
  expect(open).not.toHaveBeenCalled();
});

it('rejects absent and zero-byte-only content', async () => {
  await expect(collect()).rejects.toThrow('No backup data');
  await put(qwenHome, 'QWEN.md', '');
  await expect(collect()).rejects.toThrow('No backup data');
});

it('validates records split inside a UTF-8 character and ignores the partial tail', async () => {
  const record = line.replace(
    '你好',
    'x'.repeat(65535 - Buffer.from(line).indexOf('你')) + '你好',
  );
  await put(runtimeRoot, transcript, record + line + '{');
  expect((await withSessions())[0].data).toEqual(Buffer.from(record + line));
});

it.each(['', '\n'])(
  'enforces the 8 MiB record limit with terminator %j',
  async (ending) => {
    const emptyRecord = line.trimEnd().replace('你好', '');
    const padding = 'x'.repeat(
      8 * 1024 * 1024 - Buffer.byteLength(emptyRecord),
    );
    const exact = line.trimEnd().replace('你好', padding);
    const input = line + exact + ending;
    const path = await put(runtimeRoot, transcript, input);
    const [file] = await withSessions();
    expect(file.data.equals(Buffer.from(input))).toBe(true);

    const oversized = line.trimEnd().replace('你好', padding + 'x');
    await writeFile(path, line + oversized + ending);
    await expect(withSessions()).rejects.toThrow('Oversized session record');
  },
);

it.each(['', '\n'])(
  'rejects complete JSON with the wrong session ID with terminator %j',
  async (ending) => {
    const wrong = line.trimEnd().replace(sessionId, 'b'.repeat(32));
    await put(runtimeRoot, transcript, line + wrong + ending);
    await expect(withSessions()).rejects.toThrow('Invalid session record');
  },
);

it('refuses to advance over partially consumed streams', async () => {
  await put(qwenHome, 'QWEN.md', 'data');
  const files = streamBackupFiles({ qwenHome, runtimeRoot })[
    Symbol.asyncIterator
  ]();
  await files.next();
  await expect(files.next()).rejects.toThrow('Incomplete');
});

it('enforces the aggregate byte budget before allocating for a sparse file', async () => {
  await put(qwenHome, 'QWEN.md', 'x');
  await truncate(
    await put(runtimeRoot, 'memories/large.md'),
    1024 * 1024 * 1024 * 1024,
  );
  await expect(collect()).rejects.toThrow('snapshot limits');
  expect(open).toHaveBeenCalledTimes(1);
});

it('fails the collection when a path is replaced while its handle is open', async () => {
  const path = await put(qwenHome, 'QWEN.md', 'old');
  const replacement = await put(base, 'new', 'new');
  const fs =
    await vi.importActual<typeof import('node:fs/promises')>(
      'node:fs/promises',
    );
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    const file = await fs.open(...args);
    await rename(replacement, path);
    return file;
  });
  await expect(collect()).rejects.toThrow('Backup source changed');
});

it.skipIf(process.platform === 'win32')(
  'rejects nonportable names',
  async () => {
    await put(runtimeRoot, 'memories/CON.md');
    await expect(collect()).rejects.toThrow('Invalid backup path');
  },
);

it.skipIf(process.platform !== 'linux')('rejects case collisions', async () => {
  await put(runtimeRoot, 'memories/Topic.md');
  await put(runtimeRoot, 'memories/topic.md');
  await expect(collect()).rejects.toThrow('Conflicting backup paths');
});

it('keeps the healthy snapshot through source loss, recreation and reopen', async () => {
  const directory = join(base, 'repository');
  await mkdir(directory);
  const repositoryId = 'a'.repeat(32);
  const options = {
    directory,
    repositoryId,
    protectedRoots: [qwenHome, runtimeRoot],
  };
  const key = randomBytes(32);
  await BackupService.initialize(
    await DirectoryBackupStorage.create(options),
    repositoryId,
    key,
  );
  const reopen = async () =>
    BackupService.open(
      await DirectoryBackupStorage.open(options),
      repositoryId,
      key,
    );
  const run = async () =>
    (await reopen()).createStream(
      streamBackupFiles({ qwenHome, runtimeRoot }),
      { protectAgainstLoss: true },
    );
  await put(qwenHome, 'QWEN.md', 'a'.repeat(100));
  const first = await run();
  await rename(qwenHome, join(base, 'original'));
  await expect(run()).rejects.toThrow(/ENOENT/);
  await mkdir(qwenHome);
  await expect(run()).rejects.toThrow(/No backup data/);
  for (const size of [10, 20]) {
    await put(qwenHome, 'QWEN.md', 'b'.repeat(size));
    await expect(run()).rejects.toThrow(/loss/);
  }
  const service = await reopen();
  expect(await service.list()).toEqual([first]);
  expect((await service.restore(first.snapshotId))[0].data).toEqual(
    Buffer.from('a'.repeat(100)),
  );
  await put(qwenHome, 'QWEN.md', 'c'.repeat(120));
  const second = await run();
  expect(await service.list()).toEqual(expect.arrayContaining([first, second]));
});

it('collects every indexer-linked memory body including imports and imported project roots', async () => {
  const projectRel = 'projects/-work-923873c3d1a2b7df/memory';
  const identity = 'b'.repeat(64);
  const importedRel = `imported-project-memory/${identity}`;
  const roots = [
    { dir: 'memories', scope: 'user' as const },
    { dir: projectRel, scope: 'project' as const },
    { dir: importedRel, scope: 'project' as const },
  ];
  const topics = [
    'memories/imported/batch-1/0.md',
    'memories/custom/nested/topic.md',
    'memories/.dotfile.md',
    'memories/.hidden/note.md',
    `${projectRel}/project/subtopic/note.md`,
    `${projectRel}/.project-hidden/topic.md`,
    `${importedRel}/imported/batch-2/0.md`,
    `${importedRel}/.imported-hidden/topic.md`,
  ];
  const bodies = new Map<string, string>();
  for (const rel of topics) {
    const text = `---\ntype: project\nname: ${rel}\ndescription: fixture\n---\nbody of ${rel}\n`;
    bodies.set(rel, text);
    await put(runtimeRoot, rel, text);
  }
  const indexes = new Map<string, string>();
  for (const { dir, scope } of roots) {
    indexes.set(
      `${dir}/MEMORY.md`,
      await rebuildAutoMemoryIndexAtRoot(join(runtimeRoot, dir), scope),
    );
    await put(runtimeRoot, `${dir}/archive/ignored.md`, 'archived');
    await put(runtimeRoot, `${dir}/meta.json`, '{}');
  }
  await put(qwenHome, 'QWEN.md', 'global');

  const files = await collect();
  const byPath = new Map(
    files.map((f) => [f.path, Buffer.from(f.data).toString('utf8')]),
  );
  expect(files.map((f) => f.path).sort()).toEqual(
    ['QWEN.md', ...topics, ...indexes.keys()].sort(),
  );
  expect(byPath.get('memories/imported/batch-1/0.md')).toBe(
    bodies.get('memories/imported/batch-1/0.md'),
  );
  for (const [indexPath, content] of indexes) {
    expect(byPath.get(indexPath)).toBe(content);
    const baseDir = indexPath.slice(0, indexPath.lastIndexOf('/'));
    const links = [...content.matchAll(/\]\(([^)\s]+\.md)\)/g)].map(
      (match) => `${baseDir}/${decodeURIComponent(match[1])}`,
    );
    expect(links.length).toBeGreaterThan(0);
    for (const target of links) {
      expect(byPath.has(target)).toBe(true);
    }
  }
});

async function managedTranscript() {
  const fixture = JSON.parse(
    await readFile(
      new URL(
        '../../../core/src/managed-runtime/contracts/managed-session-store-v1.fixtures.json',
        import.meta.url,
      ),
      'utf8',
    ),
  ) as { genesisTransaction: { records: Array<Record<string, unknown>> } };
  const records = fixture.genesisTransaction.records;
  return {
    sessionId: records[0]['sessionId'] as string,
    records,
    jsonl: records.map((record) => JSON.stringify(record)).join('\n') + '\n',
  };
}

it('excludes Managed transcripts from active and archive chats while keeping ordinary sessions', async () => {
  const managed = await managedTranscript();
  const archivedManagedId = 'c'.repeat(32);
  const archivedManaged = managed.records.map((record) =>
    JSON.stringify({ ...record, sessionId: archivedManagedId }),
  );
  await put(
    runtimeRoot,
    `projects/demo/chats/${managed.sessionId}.jsonl`,
    managed.jsonl,
  );
  await put(
    runtimeRoot,
    `projects/demo/chats/archive/${archivedManagedId}.jsonl`,
    archivedManaged.join('\n') + '\n',
  );

  const ordinaryId = 'd'.repeat(32);
  const markerLine = `${JSON.stringify({
    sessionId: ordinaryId,
    uuid: 'u1',
    parentUuid: null,
    sessionMarker: 'subtype="managed_session_header_v1"',
    timestamp: '2026-01-01T00:00:00.000Z',
    cwd: '/work',
    version: '1',
    type: 'user',
    message: {
      role: 'user',
      parts: [{ text: 'literal "subtype":"managed_session_header_v1"' }],
    },
  })}\n`;
  const ordinaryPath = `projects/demo/chats/${ordinaryId}.jsonl`;
  await put(runtimeRoot, ordinaryPath, markerLine);
  await put(runtimeRoot, 'memories/ok.md', 'memory');

  const files = await withSessions();
  expect(files.map((f) => f.path).sort()).toEqual(
    ['memories/ok.md', ordinaryPath].sort(),
  );
  expect(files.find((f) => f.path === ordinaryPath)?.data.toString()).toBe(
    markerLine,
  );
});

it('preserves trailing blank lines and accepts records without version', async () => {
  const withoutVersion = JSON.stringify({
    sessionId,
    uuid: 'no-version-uuid',
    parentUuid: null,
    timestamp: '2026-01-01T00:00:00.000Z',
    cwd: '/work',
    type: 'user',
  });
  const content = `${line}${withoutVersion}\n\n  \n`;
  await put(runtimeRoot, transcript, content);
  const files = await withSessions();
  expect(files).toEqual([
    {
      source: 'sessions',
      path: transcript,
      data: Buffer.from(content),
    },
  ]);
});

it('does not drop non-Managed system records with engine subtypes', async () => {
  const subtypeRecord = `${JSON.stringify({
    sessionId,
    uuid: 'engine-record-1',
    parentUuid: null,
    timestamp: '2026-01-01T00:00:00.000Z',
    cwd: '/work',
    version: '1',
    type: 'system',
    subtype: 'session_execution_engine',
    systemPayload: { engine: 'legacy', version: 1 },
  })}\n`;
  await put(runtimeRoot, transcript, subtypeRecord);
  const files = await withSessions();
  expect(files[0].data.toString()).toBe(subtypeRecord);
});

it('concatenates a cross-chunk record once per pass instead of per chunk', async () => {
  const bigLine =
    JSON.stringify({
      sessionId,
      uuid: 'big-record',
      parentUuid: null,
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: '/work',
      version: '1',
      type: 'user',
      padding: 'x'.repeat(1024 * 1024),
    }) + '\n';
  await put(runtimeRoot, transcript, bigLine);
  const realConcat = Buffer.concat;
  const concat = vi
    .spyOn(Buffer, 'concat')
    .mockImplementation((...args) => realConcat(...args));
  try {
    const files = await withSessions();
    expect(files[0].data.byteLength).toBe(Buffer.byteLength(bigLine));
    expect(concat.mock.calls.length).toBeLessThanOrEqual(4);
  } finally {
    concat.mockRestore();
  }
});

it('rejects an oversized first record even if a valid record follows', async () => {
  const huge = withFields({
    uuid: 'huge',
    padding: 'z'.repeat(8 * 1024 * 1024),
  });
  await put(runtimeRoot, transcript, `${huge}\n${line}`);
  await expect(withSessions()).rejects.toThrow('Oversized session record');
});

it.each(['directory', 'file'])(
  'rejects inode zero on a memory %s',
  async (kind) => {
    const notes = join(base, 'notes');
    const topic = await put(notes, 'topic.md', 'topic');
    await symlink(notes, join(runtimeRoot, 'memories'), 'junction');
    await put(qwenHome, 'QWEN.md', 'global');
    const target = kind === 'file' ? topic : notes;
    const realLstat = (
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      )
    ).lstat;
    vi.mocked(lstat).mockImplementation(async (file) => {
      const st = await realLstat(file, { bigint: true });
      if (String(file) === target) st.ino = 0n;
      return st;
    });
    await expect(collect()).rejects.toThrow('Backup source changed');
  },
);

it('follows a symlinked user memory root like core while rejecting inner links', async () => {
  const dotfiles = join(base, 'dotfiles');
  await mkdir(dotfiles);
  await writeFile(join(dotfiles, 'style.md'), 'user style');
  await mkdir(join(dotfiles, 'sub'));
  await symlink(join(dotfiles, 'style.md'), join(dotfiles, 'sub', 'linked.md'));
  await symlink(dotfiles, join(runtimeRoot, 'memories'), 'dir');
  await put(qwenHome, 'QWEN.md', 'global');
  const files = await collect();
  expect(files.map((f) => [f.source, f.path])).toEqual([
    ['global', 'QWEN.md'],
    ['user-memory', 'memories/style.md'],
  ]);
  expect(files[1].data.toString()).toBe('user style');
}, 10000);

it('does not let excluded Managed transcripts consume the file-count budget', async () => {
  const count = 10_000;
  await mkdir(join(runtimeRoot, 'memories'));
  for (let start = 0; start < count; start += 200) {
    await Promise.all(
      Array.from({ length: Math.min(200, count - start) }, (_, i) =>
        writeFile(join(runtimeRoot, 'memories', `t${start + i}.md`), 'x'),
      ),
    );
  }
  const managed = await managedTranscript();
  const managedPath = `projects/-demo/chats/${managed.sessionId}.jsonl`;
  await put(runtimeRoot, managedPath, managed.jsonl);
  const paths: string[] = [];
  for await (const file of streamBackupFiles({
    qwenHome,
    runtimeRoot,
    includeSessions: true,
  })) {
    for await (const chunk of file.chunks) void chunk;
    paths.push(file.path);
  }
  expect(paths).toHaveLength(count);
  expect(paths).not.toContain(managedPath);
}, 60000);

it('excludes the whole Managed transcript regardless of the final newline', async () => {
  const managedRecord = JSON.stringify({
    sessionId,
    uuid: 'managed-tail',
    parentUuid: null,
    timestamp: '2026-01-01T00:00:00.000Z',
    cwd: '/work',
    version: '1',
    type: 'system',
    subtype: 'session_execution_engine',
    systemPayload: { engine: 'managed' },
  });
  await put(runtimeRoot, 'memories/keep.md', 'memory');
  for (const prefix of ['', '\n', line]) {
    for (const ending of ['', '\n']) {
      const path = await put(
        runtimeRoot,
        transcript,
        prefix + managedRecord + ending,
      );
      expect(isManagedExecutionTranscriptSync(path)).toBe(true);
      const files = await withSessions();
      expect(files.map((f) => f.path)).toEqual(['memories/keep.md']);
    }
  }
});

it('keeps a complete final record without newline and drops an unfinished one', async () => {
  const first = line;
  const second = line.replace('03333333', '07777777').trimEnd();
  await put(runtimeRoot, transcript, first + second);
  const withTail = await withSessions();
  expect(withTail).toEqual([
    { source: 'sessions', path: transcript, data: Buffer.from(first + second) },
  ]);
  await writeFile(join(runtimeRoot, transcript), first + second.slice(0, -15));
  const partial = await withSessions();
  expect(partial[0].data).toEqual(Buffer.from(first));
  await writeFile(join(runtimeRoot, transcript), second);
  const single = await withSessions();
  expect(single[0].data).toEqual(Buffer.from(second));
});

it('collects every hard-linked body indexed by core with zero dangling links', async () => {
  const general =
    '---\ntype: user\nname: general\ndescription: g\n---\nshared body\n';
  const generalPath = join(runtimeRoot, 'memories', 'general.md');
  await mkdir(dirname(generalPath), { recursive: true });
  await writeFile(generalPath, general);
  await link(generalPath, join(runtimeRoot, 'memories', 'linked.md'));
  const index = await rebuildAutoMemoryIndexAtRoot(
    join(runtimeRoot, 'memories'),
    'user',
  );
  expect(index).toContain('general.md');
  expect(index).toContain('linked.md');
  await put(qwenHome, 'QWEN.md', 'global');
  const files = await collect();
  const paths = files.map((f) => f.path).sort();
  expect(paths).toEqual(
    [
      'QWEN.md',
      'memories/MEMORY.md',
      'memories/general.md',
      'memories/linked.md',
    ].sort(),
  );
  for (const name of ['memories/general.md', 'memories/linked.md']) {
    expect(files.find((f) => f.path === name)?.data.toString()).toBe(general);
  }
  for (const m of index.matchAll(/\]\(([^)\s]+\.md)\)/g)) {
    expect(paths).toContain(`memories/${decodeURIComponent(m[1])}`);
  }
});

it('rejects a same-size write made through another hardlink name', async () => {
  const other = join(base, 'outside-alias.jsonl');
  await put(runtimeRoot, transcript, line);
  await link(join(runtimeRoot, transcript), other);
  await changeAfterRead(() => writeFile(other, line.replace('你', '他')));
  await expect(withSessions()).rejects.toThrow('Backup source changed');
});
