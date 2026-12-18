import { expect, it, vi } from 'vitest';
import { fulfillTurnIndex } from '../e2e/utils/turnIndexRoute';

async function request(query: string) {
  const fulfill = vi.fn().mockResolvedValue(undefined);
  await fulfillTurnIndex(
    { fulfill },
    new URL(`http://localhost/turn-index?${query}`),
    {
      sessionId: 'session-a',
      totalTurns: 120,
      turnId: (n) => `turn-${n}`,
      label: (n) => `Prompt ${n}`,
    },
  );
  return fulfill.mock.calls[0][0];
}

it.each([
  ['limit=1.5', 'positive integer'],
  ['limit=1&limit=2', 'positive integer'],
  ['limit=0', 'between 1 and 500'],
  ['limit=501', 'between 1 and 500'],
  ['snapshot=+', 'non-empty string'],
  ['snapshot=a&snapshot=b', 'non-empty string'],
  ['start=-1&snapshot=a', 'non-negative integer'],
  ['start=1&start=2&snapshot=a', 'non-negative integer'],
  ['start=9007199254740992&snapshot=a', 'safe integer'],
  ['start=0', 'requires `snapshot`'],
])('rejects %s', async (query, error) => {
  expect(await request(query)).toMatchObject({
    status: 400,
    json: { error: expect.stringContaining(error) },
  });
});

it('limits snapshots to 64 KiB of UTF-8 bytes', async () => {
  const query = 'start=0&limit=1&snapshot=' + 'é'.repeat(32768);
  expect(await request(query)).toMatchObject({
    json: { start: 0, turns: [{ ordinal: 0 }] },
  });
  expect(await request(query + 'x')).toMatchObject({
    status: 400,
    json: { error: '`snapshot` exceeds the maximum size' },
  });
});

it('defaults to the newest 100 turns', async () => {
  const { json } = await request('');
  expect(json.start).toBe(20);
  expect(json.turns).toHaveLength(100);
});

it('accepts the end of the index and rejects starts beyond it', async () => {
  expect(await request('start=120&snapshot=mock-snapshot')).toMatchObject({
    json: { start: 120, turns: [] },
  });
  expect(await request('start=121&snapshot=mock-snapshot')).toMatchObject({
    status: 400,
    json: {
      error: 'Invalid transcript cursor',
      code: 'invalid_transcript_cursor',
    },
  });
});
