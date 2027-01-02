/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createHttpManagedSessionStores } from './http-managed-session-store.js';
import type { ManagedSessionKey } from './managed-session-records.js';

const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-environment',
  workspaceId: 'workspace-environment',
  sessionId: '550e8400-e29b-41d4-a716-446655440000',
};

const REF = {
  resourceId: 'host-instructions-a',
  kind: 'managed-host-instructions',
  schemaVersion: 1,
  byteLength: 5,
  digest: 'a'.repeat(64),
};
const SHARED = '/turn-settings:query';
const ENVIRONMENT_ONLY = '/shell-environment:query';

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  });
}

interface Offer {
  readonly shellEnvironment?: boolean;
  readonly turnSettings?: boolean;
}

async function openStores(offer: Offer, answer?: unknown, renewed = offer) {
  const queries: Array<{ route: string; body: unknown }> = [];
  const stores = createHttpManagedSessionStores({
    baseUrl: 'http://127.0.0.1:8080',
    sessionKey: SESSION_KEY,
    writerId: 'harness-a',
    writerToken: 'a'.repeat(32),
    fetchFn: vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const route = [SHARED, ENVIRONMENT_ONLY].find((name) =>
        url.endsWith(name),
      );
      if (!route)
        return jsonResponse({
          writerGeneration: 1,
          leaseUntil: Date.now() + 60_000,
          journalRevision: 0,
          committedSequence: 0,
          lastCommitDigest: null,
          activationEpoch: 0,
          ...(url.endsWith('/writers:renew') ? renewed : offer),
        });
      queries.push({ route, body: JSON.parse(String(init?.body)) });
      return jsonResponse(answer);
    }),
  });
  await stores.journalStore.open({ sessionKey: SESSION_KEY });
  return { stores, queries };
}

describe('HTTP Managed Session store Turn settings', () => {
  const environment = { PROJECT_ID: 'alpha', REGION: null };
  const both = { shellEnvironment: true, turnSettings: true };

  it.each([
    [
      'every setting through the shared query',
      both,
      SHARED,
      {
        shellEnvironment: environment,
        hostInstructionsRef: REF,
        disabledSkills: ['data-tools:export'],
      },
      {
        shellEnvironment: environment,
        hostInstructionsRef: REF,
        disabledSkills: ['data-tools:export'],
      },
    ],
    [
      'instructions of a server without Shell variables',
      { turnSettings: true },
      SHARED,
      { hostInstructionsRef: REF },
      { hostInstructionsRef: REF },
    ],
    ['nothing through the shared query', both, SHARED, {}, {}],
    [
      'the environment of an older server',
      { shellEnvironment: true },
      ENVIRONMENT_ONLY,
      environment,
      { shellEnvironment: environment },
    ],
    [
      'no environment of an older server',
      { shellEnvironment: true },
      ENVIRONMENT_ONLY,
      null,
      {},
    ],
  ])('reads %s', async (_name, offer, route, answer, expected) => {
    const { stores, queries } = await openStores(offer, answer);
    try {
      await expect(stores.turnSettings('loop:1')).resolves.toEqual(expected);
      expect(queries).toEqual([
        {
          route,
          body: {
            workspaceId: SESSION_KEY.workspaceId,
            writerId: 'harness-a',
            writerGeneration: 1,
            inputId: 'loop:1',
          },
        },
      ]);
    } finally {
      await stores.stopLocal();
    }
  });

  it.each<[Offer, unknown, string]>([
    [both, { shellEnvironment: { PATH: '/tmp' } }, 'refused name'],
    [{ shellEnvironment: true }, { PATH: '/tmp' }, 'refused name'],
    [both, null, 'turn settings'],
    ...[
      'loop',
      null,
      [7],
      ['two words'],
      [''],
      ['é'.repeat(65)],
      Array(129).fill('loop'),
      Array(65).fill('x'.repeat(127)),
    ].map((disabledSkills): [Offer, unknown, string] => [
      both,
      { disabledSkills },
      'Invalid disabled Skills',
    ]),
    ...[
      { kind: 'managed-user-instructions' },
      { byteLength: 0 },
      { byteLength: 64 * 1024 + 1 },
      { schemaVersion: 2 },
    ].map((change): [Offer, unknown, string] => [
      both,
      { hostInstructionsRef: { ...REF, ...change } },
      'Invalid host instructions reference',
    ]),
  ])(
    'fails closed on a malformed answer: %j %j',
    async (offer, answer, text) => {
      const { stores } = await openStores(offer, answer);
      try {
        await expect(stores.turnSettings('loop:1')).rejects.toThrow(text);
      } finally {
        await stores.stopLocal();
      }
    },
  );

  it('follows the offer of the latest writer grant', async () => {
    const { stores, queries } = await openStores({}, {}, both);
    try {
      await expect(stores.turnSettings('loop:1')).resolves.toEqual({});
      expect(queries).toHaveLength(0);
      await stores.assertWritable();
      await stores.turnSettings('loop:1');
      expect(queries.map(({ route }) => route)).toEqual([SHARED]);
    } finally {
      await stores.stopLocal();
    }
    const dropped = await openStores({ turnSettings: true }, {}, {});
    try {
      await expect(dropped.stores.turnSettings('loop:1')).resolves.toEqual({});
      expect(dropped.queries).toHaveLength(0);
    } finally {
      await dropped.stores.stopLocal();
    }
    const downgraded = await openStores(both, environment, {
      shellEnvironment: true,
    });
    try {
      await expect(downgraded.stores.turnSettings('loop:1')).resolves.toEqual({
        shellEnvironment: environment,
      });
      expect(downgraded.queries).toEqual([
        {
          route: ENVIRONMENT_ONLY,
          body: {
            workspaceId: SESSION_KEY.workspaceId,
            writerId: 'harness-a',
            writerGeneration: 1,
            inputId: 'loop:1',
          },
        },
      ]);
    } finally {
      await downgraded.stores.stopLocal();
    }
    const droppedLegacy = await openStores(
      { shellEnvironment: true },
      environment,
      {},
    );
    try {
      await expect(
        droppedLegacy.stores.turnSettings('loop:1'),
      ).resolves.toEqual({});
      expect(droppedLegacy.queries).toHaveLength(0);
    } finally {
      await droppedLegacy.stores.stopLocal();
    }
  });
});
