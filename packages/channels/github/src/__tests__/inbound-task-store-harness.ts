/**
 * Shared on-disk store helpers for the GitHub channel tests. The file-name
 * encoding mirrors the adapter's own `channelFilePath`: the display segment is
 * the sanitised channel name cut at 200 characters, and the hash segment is the
 * raw name. `pathMatchesProductionChannelFile` pins that equality against the
 * adapter's private helper, so a rename on either side cannot silently point an
 * assertion at a file the adapter never writes.
 * Lives under `__tests__/` so it is neither collected as a suite nor counted as
 * production source.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getWorkspaceScopeDirName } from '@qwen-code/channel-base';

const DISPLAY_NAME_MAX = 200;

/**
 * Test-only stand-in for the adapter's private `channelFilePath`. Kept as one
 * function so a suite cannot reintroduce the raw-name interpolation that made
 * negative assertions pass against files nothing had written.
 */
export function channelFilePath(
  fileName: string,
  cwd = '/tmp/test',
  channelName = 'test-github',
): string {
  const encodedName = channelName
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, DISPLAY_NAME_MAX);
  const nameHash = createHash('sha256')
    .update(channelName)
    .digest('hex')
    .slice(0, 16);
  return join(
    process.env['QWEN_HOME']!,
    'channels',
    getWorkspaceScopeDirName(cwd),
    `${encodedName}-${nameHash}-${fileName}`,
  );
}

export function inboundTaskPath(
  cwd = '/tmp/test',
  channelName = 'test-github',
): string {
  return channelFilePath('github-inbound-tasks.json', cwd, channelName);
}

/** Mirrors channelFilePath('github-bound-deadletter.jsonl') for assertions. */
export function boundDeadLetterPath(
  cwd = '/tmp/test',
  channelName = 'test-github',
): string {
  return channelFilePath('github-bound-deadletter.jsonl', cwd, channelName);
}

export function makeInboundTaskRecord(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> & {
  envelope: Record<string, unknown>;
} {
  const envelope = {
    channelName: 'test-github',
    senderId: 'alice',
    senderName: 'alice',
    chatId: 'owner/repo',
    threadId: 'issue:42',
    messageId: '1001',
    text: 'please fix this',
    isGroup: true,
    isMentioned: true,
    isExplicitMention: true,
    isReplyToBot: false,
    metadata: 'Trigger: mention.',
  };
  return {
    version: 1,
    id: 'inbound-task-1',
    createdAt: '2026-07-02T10:00:00.000Z',
    updatedAt: '2026-07-02T10:00:00.000Z',
    state: 'accepted',
    issueNumber: 42,
    source: {
      chatId: envelope.chatId,
      threadId: envelope.threadId,
      messageId: envelope.messageId,
    },
    envelope,
    dedupe: { dispatchedComments: ['C_1001'] },
    ...overrides,
  };
}

export function writeInboundTasks(records: unknown[]): void {
  const path = inboundTaskPath();
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(records)}\n`, 'utf-8');
}

export function readInboundTasks(): Array<Record<string, unknown>> {
  return JSON.parse(readFileSync(inboundTaskPath(), 'utf-8')) as Array<
    Record<string, unknown>
  >;
}
