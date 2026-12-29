/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import {
  createInboxLearningClient,
  DaemonHttpError,
  type DaemonInboxLearningClient,
  type DaemonInboxObservation,
  type DaemonInboxObservationPage,
  type DaemonInboxObservationsQuery,
} from '../../src/daemon/index.js';

const baseUrl = 'http://daemon/prefix';
const OBS_ID_1 = '11111111-1111-4111-8111-111111111111';
const OBS_ID_2 = '22222222-2222-4222-8222-222222222222';
const CASE_ID_1 = '40ad9f80-f74e-49e6-96b4-323860792837';

const sampleObservation: DaemonInboxObservation = {
  id: OBS_ID_1,
  workspaceId: 'w1',
  caseId: CASE_ID_1,
  caseRevision: 2,
  action: 'dispatch_playbook',
  playbookId: 'maintain_pr',
  prSignals: ['failingCi', 'conflict'],
  usage: {
    configuredModel: 'qwen-flash',
    responseModel: 'qwen-flash-2026',
    inputTokens: 120,
    outputTokens: 35,
    cacheReadTokens: 40,
    cacheCreationTokens: 10,
  },
  recordedAt: 1_800_000_000_000,
};

const samplePage: DaemonInboxObservationPage = {
  items: [sampleObservation],
  snapshotId: 'a'.repeat(64),
  nextCursor: 'v1:next',
  summary: {
    totalCount: 2,
    withUsageCount: 1,
    byAction: { dispatch_playbook: 1, defer: 1 },
    byPrSignal: { failingCi: 1, conflict: 1 },
    byModel: [
      {
        configuredModel: 'qwen-flash',
        responseModel: 'qwen-flash-2026',
        callCount: 1,
        inputTokens: 120,
        outputTokens: 35,
        cacheReadTokens: 40,
        cacheCreationTokens: 10,
      },
    ],
    tokens: {
      inputTokens: 120,
      outputTokens: 35,
      cacheReadTokens: 40,
      cacheCreationTokens: 10,
    },
  },
};

function makeClient(
  payload: unknown,
  status = 200,
): { client: DaemonClient; fetchMock: ReturnType<typeof vi.fn> } {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(JSON.stringify(payload), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  );
  const client = new DaemonClient({
    baseUrl,
    token: 't1',
    fetch: fetchMock as unknown as typeof fetch,
  });
  return { client, fetchMock };
}

describe('DaemonClient inboxLearning.listInboxObservations', () => {
  it('requests GET /daemon/inbox/agent/learning/observations with query params and AbortSignal', async () => {
    const { client, fetchMock } = makeClient(samplePage);
    const learning = createInboxLearningClient(client);
    const controller = new AbortController();
    const query: DaemonInboxObservationsQuery = {
      workspaceId: 'w1',
      cursor: 'v1:abc',
      limit: 10,
    };

    const result = await learning.listInboxObservations(
      query,
      controller.signal,
    );
    expect(result).toStrictEqual(samplePage);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      `${baseUrl}/daemon/inbox/agent/learning/observations?workspaceId=w1&cursor=v1%3Aabc&limit=10`,
    );
    expect(init.method).toBe('GET');
    expect(init.signal).toBeDefined();
    expect(init.signal?.aborted).toBe(false);
    controller.abort();
    expect(init.signal?.aborted).toBe(true);
  });

  it('supports default empty query and empty summary responses', async () => {
    const emptyPage: DaemonInboxObservationPage = {
      items: [],
      summary: {
        totalCount: 0,
        withUsageCount: 0,
        byAction: {},
        byPrSignal: {},
        byModel: [],
        tokens: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
        },
      },
    };
    const { client, fetchMock } = makeClient(emptyPage);
    const result = await client.inboxLearning.listInboxObservations();
    expect(result).toStrictEqual(emptyPage);
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe(`${baseUrl}/daemon/inbox/agent/learning/observations`);
  });

  it('redacts query cursors from HTTP error messages and preserves 404 status', async () => {
    const { client } = makeClient({ error: 'Not found' }, 404);
    const err = await client.inboxLearning
      .listInboxObservations({ cursor: 'secret-cursor-token' })
      .catch((error: unknown) => error);
    expect(err).toBeInstanceOf(DaemonHttpError);
    expect((err as DaemonHttpError).status).toBe(404);
    expect((err as Error).message).not.toContain('secret-cursor-token');
  });

  it.each<[string, unknown, DaemonInboxObservationsQuery?]>([
    ['invalid snapshot id', { ...samplePage, snapshotId: 'invalid' }],
    [
      'extra forbidden field on observation',
      {
        ...samplePage,
        items: [{ ...sampleObservation, reason: 'SECRET' }],
      },
    ],
    [
      'extra forbidden field on usage',
      {
        ...samplePage,
        items: [
          {
            ...sampleObservation,
            usage: { ...sampleObservation.usage, cost: 0.1 },
          },
        ],
      },
    ],
    [
      'empty usage object',
      {
        ...samplePage,
        items: [{ ...sampleObservation, usage: {} }],
      },
    ],
    [
      'inbox-http model identifier',
      {
        ...samplePage,
        items: [
          {
            ...sampleObservation,
            usage: { configuredModel: 'inbox-http:abc', inputTokens: 10 },
          },
        ],
      },
    ],
    [
      'URL in responseModel',
      {
        ...samplePage,
        items: [
          {
            ...sampleObservation,
            usage: { responseModel: 'https://model.example/v1' },
          },
        ],
      },
    ],
    [
      'cache tokens exceed inputTokens',
      {
        ...samplePage,
        items: [
          {
            ...sampleObservation,
            usage: {
              inputTokens: 10,
              cacheReadTokens: 6,
              cacheCreationTokens: 5,
            },
          },
        ],
      },
    ],
    [
      'cache tokens without inputTokens',
      {
        ...samplePage,
        items: [
          {
            ...sampleObservation,
            usage: { cacheReadTokens: 5 },
          },
        ],
      },
    ],
    [
      'dispatch_playbook missing playbookId',
      {
        ...samplePage,
        items: [{ ...sampleObservation, playbookId: undefined }],
      },
    ],
    [
      'non-dispatch action carrying playbookId',
      {
        ...samplePage,
        items: [{ ...sampleObservation, action: 'defer' }],
      },
    ],
    [
      'duplicate prSignals',
      {
        ...samplePage,
        items: [
          { ...sampleObservation, prSignals: ['failingCi', 'failingCi'] },
        ],
      },
    ],
    [
      'unknown prSignal',
      {
        ...samplePage,
        items: [{ ...sampleObservation, prSignals: ['secretSignal'] }],
      },
    ],
    [
      'duplicate observation IDs in page',
      {
        ...samplePage,
        items: [sampleObservation, sampleObservation],
        nextCursor: undefined,
      },
    ],
    [
      'mismatched workspaceId when filtered',
      {
        ...samplePage,
        items: [{ ...sampleObservation, workspaceId: 'w2' }],
      },
      { workspaceId: 'w1' },
    ],
    [
      'byAction sum disagrees with totalCount',
      {
        ...samplePage,
        summary: { ...samplePage.summary, byAction: { dispatch_playbook: 1 } },
      },
    ],
    [
      'byModel token sum disagrees with tokens',
      {
        ...samplePage,
        summary: {
          ...samplePage.summary,
          tokens: { ...samplePage.summary.tokens, inputTokens: 999 },
        },
      },
    ],
    [
      'duplicate byModel group',
      {
        ...samplePage,
        summary: {
          ...samplePage.summary,
          withUsageCount: 2,
          byModel: [
            samplePage.summary.byModel[0],
            samplePage.summary.byModel[0],
          ],
          tokens: {
            inputTokens: 240,
            outputTokens: 70,
            cacheReadTokens: 80,
            cacheCreationTokens: 20,
          },
        },
      },
    ],
    [
      'recordedAt beyond JS Date range',
      {
        ...samplePage,
        items: [{ ...sampleObservation, recordedAt: 8_640_000_000_000_001 }],
      },
    ],
    [
      'nextCursor returned when all items already fit',
      {
        ...samplePage,
        items: [
          sampleObservation,
          { ...sampleObservation, id: OBS_ID_2, recordedAt: 1_799_999_999_000 },
        ],
        nextCursor: 'v1:extra',
      },
    ],
  ])(
    'rejects malformed observation payload (%s)',
    async (_label, payload, query) => {
      const { client } = makeClient(payload);
      await expect(
        client.inboxLearning.listInboxObservations(query),
      ).rejects.toThrow('Invalid Inbox Learning response');
    },
  );

  it('exposes the expected TypeScript method signature', () => {
    expectTypeOf<
      DaemonInboxLearningClient['listInboxObservations']
    >().toEqualTypeOf<
      (
        query?: DaemonInboxObservationsQuery,
        signal?: AbortSignal,
      ) => Promise<DaemonInboxObservationPage>
    >();
  });
});
