import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  channelEventFilePath,
  type ChannelAgentBridge,
  type ChannelConfig,
  type Envelope,
} from '@qwen-code/channel-base';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GithubChannel } from './GithubAdapter.js';

class RigGithubChannel extends GithubChannel {
  readonly delivered: Envelope[] = [];

  protected override startPollLoop(): void {}

  override async handleInbound(envelope: Envelope): Promise<void> {
    this.delivered.push(envelope);
  }

  async pollForRig(): Promise<void> {
    await this.pollOnce();
    await this.whenPublicTasksIdle();
  }
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

describe('GitHub filter logging against a real HTTP endpoint', () => {
  it('keeps per-poll summaries bounded and stays quiet for an allowed-only poll', async () => {
    const previousHome = process.env.QWEN_HOME;
    const home = mkdtempSync(join(tmpdir(), 'qwen-github-filter-rig-'));
    const cwd = join(home, 'work');
    process.env.QWEN_HOME = home;
    vi.stubEnv('QWEN_CHANNEL_DEBUG_PAYLOAD', 'filter-log-rig');
    cleanups.push(async () => {
      rmSync(home, { recursive: true, force: true });
      if (previousHome === undefined) delete process.env.QWEN_HOME;
      else process.env.QWEN_HOME = previousHome;
    });

    let baseUrl = '';
    const quietRound = 10;
    let round = 0;
    let notificationsRequests = 0;
    let commentRequests = 0;
    let markReadRequests = 0;
    const unexpectedRequests: string[] = [];
    const timestamp = (index: number) =>
      `2026-07-02T10:${String(index + 1).padStart(2, '0')}:00.000Z`;
    const notification = (
      id: string,
      repository: string,
      issue: number,
      reason: string,
      updatedAt = '2026-07-02T10:00:00.000Z',
    ) => ({
      id,
      unread: true,
      reason,
      updated_at: updatedAt,
      last_read_at: null,
      subject: {
        title: `Issue ${issue}`,
        url: `${baseUrl}/repos/${repository}/issues/${issue}`,
        type: 'Issue',
      },
      repository: { full_name: repository },
    });
    const server = createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        const method = req.method ?? 'GET';
        const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        const respond = (body: unknown, status = 200) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.headers.authorization !== 'token log-rig-token') {
          unexpectedRequests.push(`${method} ${path}: authorization`);
          respond({ message: 'Bad credentials' }, 401);
          return;
        }
        if (method === 'GET' && path === '/user') {
          respond({ id: 1, login: 'log-rig-bot' });
          return;
        }
        if (method === 'GET' && path === '/notifications') {
          notificationsRequests += 1;
          // Distinct per-filter totals: a swapped repoFilter/reasonFilter label in
          // the summary, the *.skip debug kind, or the collapsed-detail row fails.
          const isRepoOnlyRound = round === quietRound + 1;
          const isReasonOnlyRound = round === quietRound + 2;
          let excludedCount = round === quietRound ? 0 : 100;
          let reasonExcludedCount = round === quietRound ? 0 : 99;
          if (isRepoOnlyRound) {
            excludedCount = 3;
            reasonExcludedCount = 0;
          }
          if (isReasonOnlyRound) {
            excludedCount = 0;
            reasonExcludedCount = 4;
          }
          respond([
            ...Array.from({ length: excludedCount }, (_, index) =>
              notification(
                `repo-${index}`,
                `noise/repo-${index}`,
                100 + index,
                'mention',
              ),
            ),
            ...Array.from({ length: reasonExcludedCount }, (_, index) =>
              notification(
                `reason-${index}`,
                'owner/repo',
                300 + index,
                'comment',
              ),
            ),
            notification(
              `allowed-${round}`,
              'owner/repo',
              1000 + round,
              'mention',
              timestamp(round),
            ),
          ]);
          return;
        }
        if (method === 'PUT' && path === '/notifications') {
          markReadRequests += 1;
          respond({}, 202);
          return;
        }
        if (
          method === 'GET' &&
          path === `/repos/owner/repo/issues/${1000 + round}/comments`
        ) {
          commentRequests += 1;
          respond([
            {
              id: 2000 + round,
              node_id: `C_${2000 + round}`,
              body: '@log-rig-bot please fix this',
              user: { id: 2, login: 'alice' },
              created_at: timestamp(round),
              updated_at: timestamp(round),
            },
          ]);
          return;
        }
        unexpectedRequests.push(`${method} ${path}`);
        respond({ message: 'Not Found' }, 404);
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (typeof address !== 'object' || address === null) {
      throw new Error('loopback server did not expose its port');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
    cleanups.push(() => closeServer(server));

    const bridge = {
      newSession: vi.fn().mockResolvedValue('session-1'),
      loadSession: vi.fn(),
      prompt: vi.fn().mockResolvedValue('response'),
      cancelSession: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
      emit: vi.fn(),
    } as unknown as ChannelAgentBridge;
    const config: ChannelConfig & Record<string, unknown> = {
      type: 'github',
      token: 'log-rig-token',
      baseUrl,
      senderPolicy: 'open',
      allowedUsers: [],
      sessionScope: 'chat_thread',
      cwd,
      groupPolicy: 'open',
      dmPolicy: 'open',
      groups: { '*': {} },
      repoFilterMode: 'allowlist',
      repoFilter: ['owner/repo'],
      reasonFilter: ['mention'],
    };
    const channel = new RigGithubChannel('filter-log-rig', config, bridge);
    cleanups.push(async () => channel.disconnect());
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const filterLineCount = () =>
      stderr.mock.calls
        .map((call) => String(call[0]))
        .filter(
          (line) =>
            line.includes('skipping notification (') ||
            line.includes('notification(s) by filters'),
        ).length;
    await channel.connect();
    channel.disconnect();
    channel.cursor = { lastProcessedAt: '2026-07-01T00:00:00.000Z' };
    for (round = 0; round < quietRound; round++) await channel.pollForRig();
    const beforeQuiet = filterLineCount();
    await channel.pollForRig();
    expect(filterLineCount()).toBe(beforeQuiet);
    for (round = quietRound + 1; round <= quietRound + 2; round++)
      await channel.pollForRig();

    const lines = stderr.mock.calls.map((call) => String(call[0]));
    const filterLines = lines.filter(
      (line) =>
        line.includes('skipping notification (') ||
        line.includes('notification(s) by filters'),
    );
    expect(filterLines).toHaveLength(quietRound + 2);
    expect(filterLines).toEqual([
      ...Array(quietRound).fill(
        '[Channel:filter-log-rig] skipped 199 notification(s) by filters (repoFilter=100, reasonFilter=99)\n',
      ),
      '[Channel:filter-log-rig] skipped 3 notification(s) by filters (repoFilter=3, reasonFilter=0)\n',
      '[Channel:filter-log-rig] skipped 4 notification(s) by filters (repoFilter=0, reasonFilter=4)\n',
    ]);
    expect(
      ['repoFilter', 'reasonFilter'].map(
        (kind) =>
          lines.filter((line) => line.includes(`"${kind}.skip"`)).length,
      ),
    ).toEqual([quietRound * 100 + 3, quietRound * 99 + 4]);
    expect(channel.delivered.map((envelope) => envelope.chatId)).toEqual(
      Array(quietRound + 3).fill('owner/repo'),
    );
    const events = readFileSync(
      channelEventFilePath('filter-log-rig', cwd),
      'utf-8',
    )
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const reason of ['repo_filter', 'reason_filter']) {
      const filteredEvents = events.filter(
        (event) => event['reason'] === reason,
      );
      expect(filteredEvents).toHaveLength(
        quietRound * 21 + (reason === 'repo_filter' ? 3 : 4),
      );
      expect(
        filteredEvents
          .filter((event) => event['detail'] !== undefined)
          .map((event) => event['detail']),
      ).toEqual(
        Array.from({ length: quietRound }, () => ({
          filtered: reason === 'reason_filter' ? 79 : 80,
        })),
      );
    }
    expect({
      notificationsRequests,
      commentRequests,
      markReadRequests,
    }).toEqual({
      notificationsRequests: quietRound + 3,
      commentRequests: quietRound + 3,
      markReadRequests: quietRound + 3,
    });
    expect(unexpectedRequests).toEqual([]);
  });
});
