import { expect, it } from 'vitest';
import { appendPurgeRecord } from './purge-records.js';

it('preserves null and primitive entries when appending a purge record', () => {
  const routes = [{ sessionId: 'user-era-1' }];
  const records = appendPurgeRecord(
    [null, 'junk', 42],
    'qq',
    'app-123',
    'single',
    routes,
  );

  expect(records).toEqual([
    null,
    'junk',
    42,
    {
      channelName: 'qq',
      workspaceScope: 'app-123',
      purgedAt: expect.any(String),
      sessionScope: 'single',
      routes,
    },
  ]);
});

it('evicts only the oldest purge for the original channel name in a shared file', () => {
  const workspaceScope = 'app-123';
  const channelName = 'qa:pilot';
  const prior = Array.from({ length: 20 }, (_, i) => ({
    channelName,
    workspaceScope,
    routes: [{ sessionId: `prior-${i}` }],
  }));
  const legacy = { routes: [{ sessionId: 'legacy' }] };
  const sibling = {
    channelName: 'qa_pilot',
    workspaceScope,
    routes: [{ sessionId: 'other' }],
  };
  const routes = [{ sessionId: 'new' }];
  const records = appendPurgeRecord(
    [legacy, prior[0], prior[1], sibling, ...prior.slice(2)],
    channelName,
    workspaceScope,
    'thread',
    routes,
  );

  expect(records).toEqual([
    legacy,
    prior[1],
    sibling,
    ...prior.slice(2),
    {
      channelName,
      workspaceScope,
      purgedAt: expect.any(String),
      sessionScope: 'thread',
      routes,
    },
  ]);
});
