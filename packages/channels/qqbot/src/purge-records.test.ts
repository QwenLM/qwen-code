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
