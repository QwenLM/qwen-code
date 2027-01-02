/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, assertType, describe, expect, it, vi } from 'vitest';
import { openManagedSession } from './managed-session-assembly.js';
import { ManagedHookActivationController } from './managed-hook-activation.js';
import { enableManagedSessionDiagnostics } from './managed-session-diagnostics.js';
import { enableManagedExecutionDiagnostics } from './managed-execution-diagnostics.js';
import {
  ManagedSessionMessageProjection,
  projectManagedSessionRecords,
} from './managed-session-message-projection.js';
import {
  HTTP_MANAGED_SESSION_STORE_CONTRACT,
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
  collectNestedResourceRefs,
  createHttpManagedSessionStores,
  describeDecodedTransaction,
  describeTransaction,
  managedSessionInlineResourceBytes,
  readOnlyManagedSessionSnapshot,
  type HttpManagedSessionStores,
} from './http-managed-session-store.js';
import type { McpConfiguration } from './managed-mcp-record.js';
import type { HookExecution, HookRegistration } from './managed-hook-record.js';
import {
  MANAGED_SESSION_COMMIT_SUBTYPE,
  MANAGED_SESSION_EVENT_SUBTYPE,
  MANAGED_SESSION_HEADER_SUBTYPE,
  MANAGED_SESSION_LIMITS,
  ManagedSessionAppendUnsettledError,
  ManagedSessionResourceUnreadableError,
  createManagedSessionEventInterner,
  managedSessionEventRefs,
  managedSessionEventsDigest,
  parseManagedSessionEvent,
  parseManagedSessionHeader,
} from './managed-session-records.js';
import {
  ManagedSessionCommitRejectedError,
  decodeManagedSessionJournalLine,
  scanManagedSessionJournal,
  type ManagedSessionActivationLease,
} from './managed-session-storage.js';
import type {
  ManagedSessionDurableRef,
  ManagedSessionKey,
} from './managed-session-records.js';
import {
  createInitialHarnessCheckpoint,
  encodeHarnessCheckpointV1,
} from './managed-harness-checkpoint.js';
import { MANAGED_TOOL_RESULT_KINDS } from './managed-tool-result.js';
import {
  MANAGED_MESSAGE_INLINE_BYTES,
  MANAGED_MESSAGE_READ_BATCH_SIZE,
} from './managed-message-chunks.js';

// monitor_run is enabled by H3; the Stage H case below runs ahead of it.
vi.mock('./managed-session-records.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./managed-session-records.js')>();
  return {
    ...actual,
    assertManagedSessionDomainEnabled: (
      domain: Parameters<typeof actual.assertManagedSessionDomainEnabled>[0],
    ) => {
      if (domain !== 'monitor_run') {
        actual.assertManagedSessionDomainEnabled(domain);
      }
    },
  };
});

// The Stage H golden case needs the IDs a writer draws to repeat.
const ids = vi.hoisted(() => ({ fixed: false, next: 0 }));
const fixedId = () =>
  `00000000-0000-4000-8000-${String(++ids.next).padStart(12, '0')}`;
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    randomUUID: () => (ids.fixed ? fixedId() : actual.randomUUID()),
  };
});
vi.mock('uuid', async (importOriginal) => {
  const actual = await importOriginal<typeof import('uuid')>();
  return { ...actual, v7: () => (ids.fixed ? fixedId() : actual.v7()) };
});

const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-a',
  workspaceId: 'workspace-a',
  sessionId: '550e8400-e29b-41d4-a716-446655440000',
};
const TOKEN_A = 'a'.repeat(32);
const TOKEN_B = 'b'.repeat(32);

describe('HTTP Managed Session store', () => {
  const temporaryDirectories: string[] = [];

  it('scopes personal memory operations to the acquired writer and never sends provider selectors', async () => {
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
      requestUrl(input).endsWith('/memory:query')
        ? jsonResponse({
            status: 'found',
            memoryId: 'entry',
            content: 'synthetic',
          })
        : server.fetch(input, init),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const query = {
        operation: 'get' as const,
        inputId: 'input',
        callId: 'call',
        memoryId: 'entry',
      };
      await expect(stores.memory(query)).rejects.toThrow();
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await expect(stores.memory(query)).resolves.toMatchObject({
        status: 'found',
      });
      const requests = fetchFn.mock.calls.filter(([input]) =>
        requestUrl(input).endsWith('/memory:query'),
      );
      expect(requests).toHaveLength(1);
      const init = requests[0]![1];
      expect(JSON.parse(String(init?.body))).toEqual({
        ...query,
        workspaceId: SESSION_KEY.workspaceId,
        writerId: 'harness-a',
        writerGeneration: 1,
      });
      expect(
        new Headers(init?.headers).get('X-Qwen-Managed-Writer-Token'),
      ).toBe(TOKEN_A);
      expect(new Headers(init?.headers).get('X-Qwen-Tenant-Id')).toBe(
        SESSION_KEY.tenantId,
      );
    } finally {
      await stores.stopLocal();
    }
  });

  it('does not automatically retry a personal memory write after a lost reply', async () => {
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).endsWith('/memory:query'))
        throw new TypeError('lost memory reply');
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await expect(
        stores.memory({
          operation: 'remember',
          inputId: 'input',
          callId: 'call',
          content: 'synthetic',
        }),
      ).rejects.toBeInstanceOf(ManagedSessionStoreTransportError);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/memory:query'),
        ),
      ).toHaveLength(1);
    } finally {
      await stores.stopLocal();
    }
  });

  it.each([
    ['synthetic-private-invalid-json', 'invalid JSON'],
    ['x'.repeat(65537), 'byte limit'],
  ])(
    'bounds and redacts invalid personal memory responses',
    async (body, reason) => {
      const server = new FakeManagedSessionStore();
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn: async (input, init) =>
          requestUrl(input).endsWith('/memory:query')
            ? new Response(body, { headers: { 'Cache-Control': 'no-store' } })
            : server.fetch(input, init),
      });
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        const failure = await stores
          .memory({ operation: 'binding' })
          .catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(Error);
        expect(String(failure)).not.toContain(body);
        expect(String(failure)).toContain(reason);
      } finally {
        await stores.stopLocal();
      }
    },
  );

  describe('fixed-interval loop automation routes', () => {
    const automation = {
      id: 'asch_abc',
      object: 'automation',
      session_id: SESSION_KEY.sessionId,
      definition_revision: 1,
      digest: `sha256:${'b'.repeat(64)}`,
      goal: 'watch the build',
      cron: '*/5 * * * *',
      timezone: 'UTC',
      session_mode: 'persistent',
      overlap: 'skip',
      catch_up: 'none',
      catch_up_limit: null,
      enabled: true,
      state: 'active',
      created_at: 1,
      updated_at: 1,
      gate: null,
      gate_status: null,
    };
    const parsedAutomation = {
      id: 'asch_abc',
      sessionId: SESSION_KEY.sessionId,
      cron: '*/5 * * * *',
      timezone: 'UTC',
      goal: 'watch the build',
      state: 'active',
      enabled: true,
    };
    const openStores = (fetchFn: typeof fetch) =>
      createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });

    it('creates a definition with the writer binding and the derived Idempotency-Key', async () => {
      const server = new FakeManagedSessionStore();
      const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
        requestUrl(input).endsWith('/automations:create')
          ? jsonResponse({ body: automation, replayed: false })
          : server.fetch(input, init),
      );
      const stores = openStores(fetchFn);
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        const definition = {
          cron: '*/5 * * * *',
          prompt: 'check the build',
          session_mode: 'persistent' as const,
        };
        const result = await stores.automationsCreate(
          definition,
          'loop:call-1:create',
        );
        expect(result).toEqual({
          automation: parsedAutomation,
          replayed: false,
        });
        const requests = fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/automations:create'),
        );
        expect(requests).toHaveLength(1);
        const init = requests[0]![1];
        expect(JSON.parse(String(init?.body))).toEqual({
          workspaceId: SESSION_KEY.workspaceId,
          writerId: 'harness-a',
          writerGeneration: 1,
          definition,
        });
        expect(new Headers(init?.headers).get('Idempotency-Key')).toBe(
          'loop:call-1:create',
        );
      } finally {
        await stores.stopLocal();
      }
    });

    it('does not retry a create whose reply was lost; the re-drive reuses the key', async () => {
      const server = new FakeManagedSessionStore();
      const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
        if (requestUrl(input).endsWith('/automations:create'))
          throw new TypeError('lost create reply');
        return server.fetch(input, init);
      });
      const stores = openStores(fetchFn);
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        await expect(
          stores.automationsCreate(
            {
              cron: '*/5 * * * *',
              prompt: 'check the build',
              session_mode: 'persistent',
            },
            'loop:call-1:create',
          ),
        ).rejects.toBeInstanceOf(ManagedSessionStoreTransportError);
        expect(
          fetchFn.mock.calls.filter(([input]) =>
            requestUrl(input).endsWith('/automations:create'),
          ),
        ).toHaveLength(1);
      } finally {
        await stores.stopLocal();
      }
    });

    it('lists a page of the bound Session definitions with the cursor contract', async () => {
      const server = new FakeManagedSessionStore();
      const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
        requestUrl(input).endsWith('/automations:list')
          ? jsonResponse({
              object: 'list',
              data: [automation],
              has_more: true,
              next_cursor: 'cursor-2',
            })
          : server.fetch(input, init),
      );
      const stores = openStores(fetchFn);
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        const page = await stores.automationsList('cursor-1', 100);
        expect(page).toEqual({
          data: [parsedAutomation],
          hasMore: true,
          nextCursor: 'cursor-2',
        });
        const requests = fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/automations:list'),
        );
        expect(requests).toHaveLength(1);
        expect(JSON.parse(String(requests[0]![1]?.body))).toEqual({
          workspaceId: SESSION_KEY.workspaceId,
          writerId: 'harness-a',
          writerGeneration: 1,
          cursor: 'cursor-1',
          limit: 100,
        });
      } finally {
        await stores.stopLocal();
      }
    });

    it('retires a definition with the writer binding and the derived Idempotency-Key', async () => {
      const server = new FakeManagedSessionStore();
      const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
        requestUrl(input).endsWith('/automations:retire')
          ? jsonResponse({
              body: { ...automation, state: 'retired' },
              replayed: true,
            })
          : server.fetch(input, init),
      );
      const stores = openStores(fetchFn);
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        const result = await stores.automationsRetire(
          'asch_abc',
          'loop:call-2:retire',
        );
        expect(result).toEqual({
          automation: { ...parsedAutomation, state: 'retired' },
          replayed: true,
        });
        const requests = fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/automations:retire'),
        );
        expect(requests).toHaveLength(1);
        const init = requests[0]![1];
        expect(JSON.parse(String(init?.body))).toEqual({
          workspaceId: SESSION_KEY.workspaceId,
          writerId: 'harness-a',
          writerGeneration: 1,
          automationId: 'asch_abc',
        });
        expect(new Headers(init?.headers).get('Idempotency-Key')).toBe(
          'loop:call-2:retire',
        );
      } finally {
        await stores.stopLocal();
      }
    });
  });

  it('reads a model configuration only with an acquired writer and a bound digest', async () => {
    const server = new FakeManagedSessionStore();
    const digest = `sha256:${'a'.repeat(64)}`;
    const response = { digest, config: { api_key: 'synthetic-key' } };
    const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
      requestUrl(input).endsWith('/model-config:query')
        ? jsonResponse(response)
        : server.fetch(input, init),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      await expect(stores.modelConfig(digest)).rejects.toThrow();
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await expect(stores.modelConfig('invalid')).rejects.toThrow();
      await expect(stores.modelConfig(digest)).resolves.toEqual(response);
      const requests = fetchFn.mock.calls.filter(([input]) =>
        requestUrl(input).endsWith('/model-config:query'),
      );
      expect(requests).toHaveLength(1);
      const init = requests[0]![1];
      expect(JSON.parse(String(init?.body))).toEqual({
        workspaceId: SESSION_KEY.workspaceId,
        writerId: 'harness-a',
        writerGeneration: 1,
        expectedDigest: digest,
      });
      expect(
        new Headers(init?.headers).get('X-Qwen-Managed-Writer-Token'),
      ).toBe(TOKEN_A);
      await stores.modelConfig(digest, 'legacy-close');
      expect(
        JSON.parse(String(fetchFn.mock.calls.at(-1)?.[1]?.body)),
      ).toMatchObject({ kind: 'legacy-close', expectedDigest: digest });
    } finally {
      await stores.stopLocal();
    }
  });

  it.each([
    [
      'synthetic-secret-invalid-json',
      'Model configuration response is invalid JSON.',
    ],
    ['x'.repeat(17000), 'Model configuration response exceeds its byte limit.'],
  ])(
    'bounds and redacts an invalid private model response',
    async (body, message) => {
      const server = new FakeManagedSessionStore();
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn: async (input, init) =>
          requestUrl(input).endsWith('/model-config:query')
            ? new Response(body, { headers: { 'Cache-Control': 'no-store' } })
            : server.fetch(input, init),
      });
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        const failure = await stores
          .modelConfig(`sha256:${'a'.repeat(64)}`)
          .catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toContain(message);
        expect(String(failure)).not.toContain(body);
      } finally {
        await stores.stopLocal();
      }
    },
  );

  it('retries and classifies private model response stream failures without exposing transport details', async () => {
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
      requestUrl(input).endsWith('/model-config:query')
        ? new Response(
            new ReadableStream({
              pull() {
                throw new TypeError('synthetic-private-transport-detail');
              },
            }),
            { headers: { 'Cache-Control': 'no-store' } },
          )
        : server.fetch(input, init),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      const failure = await stores
        .modelConfig(`sha256:${'a'.repeat(64)}`)
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ManagedSessionStoreTransportError);
      expect(String(failure)).not.toContain(
        'synthetic-private-transport-detail',
      );
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/model-config:query'),
        ),
      ).toHaveLength(3);
    } finally {
      await stores.stopLocal();
    }
  });

  it.each([false, true])(
    'claims user messages with the current writer and initialOnly=%s',
    async (initialOnly) => {
      const server = new FakeManagedSessionStore();
      const messages = [
        {
          id: 'umsg_1',
          revision: 2,
          input: [{ type: 'text', text: 'guidance' }],
        },
      ];
      const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
        requestUrl(input).endsWith('/user-messages:claim')
          ? jsonResponse(messages)
          : server.fetch(input, init),
      );
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        await expect(
          stores.claimUserMessages('prompt-a', initialOnly),
        ).resolves.toEqual(messages);
        const [, init] = fetchFn.mock.calls.find(([input]) =>
          requestUrl(input).endsWith('/user-messages:claim'),
        )!;
        expect(JSON.parse(String(init?.body))).toEqual({
          workspaceId: SESSION_KEY.workspaceId,
          writerId: 'harness-a',
          writerGeneration: 1,
          promptId: 'prompt-a',
          initialOnly,
        });
        expect(
          new Headers(init?.headers).get('X-Qwen-Managed-Writer-Token'),
        ).toBe(TOKEN_A);
        expect(server.renewCount).toBe(0);
      } finally {
        await stores.stopLocal();
      }
    },
  );

  it('renews a writer lease that is about to lapse before claiming user messages', async () => {
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
      requestUrl(input).endsWith('/user-messages:claim')
        ? jsonResponse([])
        : server.fetch(input, init),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    const now = vi.spyOn(Date, 'now');
    try {
      const openedAt = Date.now();
      now.mockReturnValue(openedAt);
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      // The fake store grants 300 s.
      now.mockReturnValue(openedAt + 290_000);
      await expect(stores.claimUserMessages('prompt-a')).resolves.toEqual([]);
      expect(
        fetchFn.mock.calls
          .slice(-2)
          .map(([input]) => requestUrl(input).replace(/^.*\//u, '')),
      ).toEqual(['writers:renew', 'user-messages:claim']);
    } finally {
      now.mockRestore();
      await stores.stopLocal();
    }
  });

  it('keeps old stores compatible without hiding a fenced queue refusal', async () => {
    const server = new FakeManagedSessionStore();
    let status = 404;
    let code = 'not_found';
    const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
      requestUrl(input).endsWith('/user-messages:claim')
        ? jsonResponse({ error: { code, message: 'unavailable' } }, status)
        : server.fetch(input, init),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await expect(stores.claimUserMessages('prompt-a')).resolves.toEqual([]);
      code = 'session_not_found';
      await expect(stores.claimUserMessages('prompt-a')).rejects.toBeInstanceOf(
        ManagedSessionStoreHttpError,
      );
      status = 409;
      await expect(stores.claimUserMessages('prompt-a')).rejects.toBeInstanceOf(
        ManagedSessionStoreHttpError,
      );
    } finally {
      await stores.stopLocal();
    }
  });

  it.each([
    { mode: 'default', revision: 0 },
    { mode: 'auto-edit', revision: 2 },
    {
      mode: 'auto',
      revision: 4,
      permissionRules: { allow: ['Read'], ask: ['Bash(git push*)'], deny: [] },
    },
    { mode: 'yolo', revision: 3 },
    null,
  ])(
    'queries the current approval policy with the active writer credential: %j',
    async (selection) => {
      const server = new FakeManagedSessionStore();
      const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
        requestUrl(input).endsWith('/approval:query')
          ? jsonResponse(selection)
          : server.fetch(input, init),
      );
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        await expect(stores.approvalSelection()).resolves.toEqual(
          selection ?? undefined,
        );
        const [, init] = fetchFn.mock.calls.find(([input]) =>
          requestUrl(input).endsWith('/approval:query'),
        )!;
        expect(init?.method).toBe('POST');
        expect(JSON.parse(String(init?.body))).toEqual({
          workspaceId: SESSION_KEY.workspaceId,
          writerId: 'harness-a',
          writerGeneration: 1,
        });
        const headers = new Headers(init?.headers);
        expect(headers.get('X-Qwen-Tenant-Id')).toBe(SESSION_KEY.tenantId);
        expect(headers.get('X-Qwen-Managed-Writer-Token')).toBe(TOKEN_A);
      } finally {
        await stores.stopLocal();
      }
    },
  );

  it.each([
    {},
    { mode: 'AUTO', revision: 1 },
    { mode: 'auto', revision: 0 },
    {
      mode: 'default',
      revision: 1,
      permissionRules: { allow: ['Read(./secret)'], ask: [], deny: [] },
    },
    {
      mode: 'default',
      revision: 0,
      permissionRules: { allow: ['Read'], ask: [], deny: [] },
    },
    { mode: 'yolo', revision: -1 },
    { mode: 'yolo', revision: '1' },
    { mode: 'yolo', revision: Number.MAX_SAFE_INTEGER + 1 },
    { mode: 'yolo', revision: 1, extra: true },
  ])('fails closed on malformed approval policy %j', async (selection) => {
    const server = new FakeManagedSessionStore();
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) =>
        requestUrl(input).endsWith('/approval:query')
          ? jsonResponse(selection)
          : server.fetch(input, init),
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await expect(stores.approvalSelection()).rejects.toThrow(
        'approval selection',
      );
    } finally {
      await stores.stopLocal();
    }
  });

  it('propagates an approval-query writer fencing refusal', async () => {
    const server = new FakeManagedSessionStore();
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) =>
        requestUrl(input).endsWith('/approval:query')
          ? jsonResponse(
              {
                error: {
                  code: 'managed_session_writer_conflict',
                  message: 'writer fenced',
                },
              },
              409,
            )
          : server.fetch(input, init),
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await expect(stores.approvalSelection()).rejects.toMatchObject({
        status: 409,
        remoteCode: 'managed_session_writer_conflict',
      });
    } finally {
      await stores.stopLocal();
    }
  });

  it('queries session skill grant authorization and falls back cleanly on null or unmapped 404', async () => {
    const server = new FakeManagedSessionStore();
    const authorization = {
      policyVersion: 'v1:abc',
      skills: [
        {
          skillName: 'ops:diag',
          extensionId: 'ops',
          packageRevision: 2,
          packageDigest: 'a'.repeat(64),
          permittedRules: ['Read', 'Bash(git status)'],
          refusedGrants: [
            { rule: 'Edit(src/**)', reason: 'rule_unsupported' as const },
          ],
        },
      ],
    };
    const pins = [
      {
        extensionId: 'ops',
        packageRevision: 2,
        packageDigest: 'a'.repeat(64),
      },
    ];
    let responseFactory: () => Response = () => jsonResponse(authorization);
    const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
      requestUrl(input).endsWith('/skill-grants:query')
        ? responseFactory()
        : server.fetch(input, init),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await expect(stores.skillGrants(pins)).resolves.toEqual(authorization);
      const [, init] = fetchFn.mock.calls.find(([input]) =>
        requestUrl(input).endsWith('/skill-grants:query'),
      )!;
      expect(JSON.parse(String(init?.body))).toEqual({
        workspaceId: SESSION_KEY.workspaceId,
        writerId: 'harness-a',
        writerGeneration: 1,
        pins,
        includeMcpTrust: true,
        includeSubagents: true,
      });

      responseFactory = () => jsonResponse(null);
      await expect(stores.skillGrants(pins)).resolves.toBeUndefined();

      responseFactory = () =>
        jsonResponse(
          { error: { code: 'not_found', message: 'unmapped' } },
          404,
        );
      await expect(stores.skillGrants(pins)).resolves.toBeUndefined();

      responseFactory = () =>
        jsonResponse(
          {
            error: {
              code: 'managed_session_not_found',
              message: 'missing session',
            },
          },
          404,
        );
      await expect(stores.skillGrants(pins)).rejects.toMatchObject({
        status: 404,
        remoteCode: 'managed_session_not_found',
      });

      responseFactory = () => jsonResponse({ policyVersion: 123, skills: [] });
      await expect(stores.skillGrants(pins)).rejects.toThrow(
        /skill grant authorization is invalid/,
      );
    } finally {
      await stores.stopLocal();
    }
  });

  async function createSessionOpener(server: FakeManagedSessionStore) {
    const runtimeBaseDir = await mkdtemp(
      path.join(tmpdir(), 'managed-http-store-'),
    );
    temporaryDirectories.push(runtimeBaseDir);
    const transcriptPath = path.join(runtimeBaseDir, 'session.jsonl');
    return async (writerId: string, writerToken: string) => {
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId,
        writerToken,
        fetchFn: server.fetch,
      });
      const create =
        writerId === 'harness-a'
          ? {
              definitionRef: await stores.resourceStore.publish(
                'managed-session-definition',
                Buffer.from('{}', 'utf8'),
              ),
              rootSnapshotRef: await stores.resourceStore.publish(
                'managed-session-root-snapshot',
                Buffer.from('{}', 'utf8'),
              ),
              createdBy: 'test',
            }
          : undefined;
      return openManagedSession({
        runtimeBaseDir,
        sessionId: SESSION_KEY.sessionId,
        transcriptPath,
        sessionKey: SESSION_KEY,
        cwd: '/workspace',
        version: 'test',
        workerId: writerId,
        activationLeaseDurationMs: 60_000,
        journalStore: stores.journalStore,
        resourceStore: stores.resourceStore,
        ...(create === undefined ? {} : { create }),
      });
    };
  }

  it.each(['instructions', 'skills', 'both'])(
    'includes nested %s after the definition leaves the staged transaction closure',
    async (extensions) => {
      const server = new FakeManagedSessionStore();
      const runtimeBaseDir = await mkdtemp(
        path.join(tmpdir(), 'definition-closure-'),
      );
      temporaryDirectories.push(runtimeBaseDir);
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn: server.fetch,
      });
      const instructionsBytes = Buffer.from('Definition instructions');
      const skillsBytes = Buffer.from(
        JSON.stringify([
          { name: 'review', description: 'Review', body: 'Read the diff.' },
        ]),
      );
      const instructionsRef = await stores.resourceStore.publish(
        'managed-agent-instructions',
        instructionsBytes,
      );
      // UUIDv7: time-ordered ids keep the server's resource-id index local.
      expect(instructionsRef.resourceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
      const skillsRef = await stores.resourceStore.publish(
        'managed-agent-skills',
        skillsBytes,
      );
      const nested = [
        ...(extensions !== 'skills' ? [instructionsRef] : []),
        ...(extensions !== 'instructions' ? [skillsRef] : []),
      ];
      const definitionRef = await stores.resourceStore.publish(
        'managed-definition',
        Buffer.from(
          JSON.stringify({
            engine: 'managed',
            agentDefinition: {
              agentId: `agent_${'a'.repeat(32)}`,
              revision: '1',
              digest: 'b'.repeat(64),
              ...(extensions !== 'skills' ? { instructionsRef } : {}),
              ...(extensions !== 'instructions' ? { skillsRef } : {}),
            },
          }),
        ),
      );
      const rootSnapshotRef = await stores.resourceStore.publish(
        'managed-root',
        Buffer.from('{}'),
      );
      const session = await openManagedSession({
        runtimeBaseDir,
        sessionId: SESSION_KEY.sessionId,
        transcriptPath: path.join(runtimeBaseDir, 'session.jsonl'),
        sessionKey: SESSION_KEY,
        cwd: '/workspace',
        version: 'test',
        workerId: 'harness-a',
        activationLeaseDurationMs: 60000,
        journalStore: stores.journalStore,
        resourceStore: stores.resourceStore,
        create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
      });
      expect(server.commits[0]?.['resources']).toEqual(
        expect.arrayContaining(
          nested.map((ref) => expect.objectContaining(ref)),
        ),
      );
      const recoveryRef = await session.resources.publish(
        'hosted-model-request',
        Buffer.from(
          JSON.stringify({
            v: 1,
            sessionKey: SESSION_KEY,
            promptId: 'prompt',
            definitionRef,
            rootSnapshotRef,
          }),
        ),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'model.attempt',
          commandId: 'model-1',
          sessionKey: SESSION_KEY,
          contentDigest: 'e'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'model-1',
          sessionKey: SESSION_KEY,
          kind: 'model.attempt',
          occurredAt: Date.now(),
          subject: {
            type: 'activation',
            scopeId: session.activation.activationId,
            ...session.activation,
          },
          payload: {
            attemptId: 'prompt:main:0',
            routeRef: rootSnapshotRef,
            inputCheckpointRef: null,
            state: 'started',
            usageRef: null,
            recoveryRef,
          },
        }),
        { class: 'harness', activation: session.activation },
      );
      expect(server.commits.at(-1)?.['resources']).toEqual(
        expect.arrayContaining([
          expect.objectContaining(definitionRef),
          ...nested.map((ref) => expect.objectContaining(ref)),
        ]),
      );
      for (const ref of [definitionRef, ...nested])
        expect(
          (
            server.commits.at(-1)?.['resources'] as Array<
              Record<string, unknown>
            >
          ).find((entry) => entry['resourceId'] === ref.resourceId),
        ).not.toHaveProperty('bytesBase64');
      await session.close();
      const restored = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-b',
        writerToken: TOKEN_B,
        fetchFn: server.fetch,
      });
      await restored.journalStore.open({ sessionKey: SESSION_KEY });
      for (const ref of nested)
        expect(await restored.resourceStore.read(ref)).toEqual(
          ref === instructionsRef ? instructionsBytes : skillsBytes,
        );
    },
  );

  it('commits the declared nested refs of a resource without parsing or reading it back', async () => {
    const server = new FakeManagedSessionStore();
    const open = await createSessionOpener(server);
    const session = await open('harness-a', TOKEN_A);
    const { definitionRef, rootSnapshotRef } = session.authority.sessionHeader;
    const unparsable = Buffer.from('not json');
    await expect(
      session.resources.publish('hosted-model-request', unparsable, undefined, [
        { ...definitionRef, extra: true } as ManagedSessionDurableRef,
      ]),
    ).rejects.toThrow(/nested resource/);
    const recoveryRef = await session.resources.publish(
      'hosted-model-request',
      unparsable,
      undefined,
      [definitionRef, rootSnapshotRef],
    );
    expect(() => collectNestedResourceRefs(recoveryRef, unparsable)).toThrow(
      /not valid JSON/,
    );
    const routeRef = await session.resources.publish(
      'managed-hosted-model-route',
      Buffer.from('{}'),
    );
    const commitAttempt = (state: 'started' | 'output_committed') =>
      session.authority.appendExecutionEvent(
        {
          operation: 'model.attempt',
          commandId: `model-1:${state}`,
          sessionKey: SESSION_KEY,
          contentDigest: 'e'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: `model-1:${state}`,
          sessionKey: SESSION_KEY,
          kind: 'model.attempt',
          occurredAt: Date.now(),
          subject: {
            type: 'activation',
            scopeId: session.activation.activationId,
            ...session.activation,
          },
          payload: {
            attemptId: 'prompt:main:0',
            routeRef,
            inputCheckpointRef: null,
            state,
            usageRef: null,
            recoveryRef,
          },
        }),
        { class: 'harness', activation: session.activation },
      );
    await commitAttempt('started');
    const resources = server.commits.at(-1)?.['resources'];
    expect(resources).toHaveLength(4);
    expect(resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ...recoveryRef,
          bytesBase64: unparsable.toString('base64'),
        }),
        expect.objectContaining(routeRef),
        expect.objectContaining(definitionRef),
        expect.objectContaining(rootSnapshotRef),
      ]),
    );

    await commitAttempt('output_committed');
    const terminal = server.commits.at(-1)?.['resources'] as Array<
      Record<string, unknown>
    >;
    expect(terminal).toHaveLength(4);
    expect(terminal).toEqual(
      expect.arrayContaining([
        expect.objectContaining(routeRef),
        expect.objectContaining(definitionRef),
        expect.objectContaining(rootSnapshotRef),
      ]),
    );
    expect(
      terminal.find(
        (resource) => resource['resourceId'] === recoveryRef.resourceId,
      ),
    ).toEqual(recoveryRef);
    expect(
      server.fetch.mock.calls.filter(([url]) =>
        requestUrl(url).includes(`/resources/${recoveryRef.resourceId}`),
      ),
    ).toHaveLength(0);
    await session.close();
  });

  it('reads a persisted definition only once across the model rounds that close over it', async () => {
    const server = new FakeManagedSessionStore();
    const open = await createSessionOpener(server);
    const session = await open('harness-a', TOKEN_A);
    const { rootSnapshotRef } = session.authority.sessionHeader;
    const definitionRef = await session.resources.publish(
      'managed-definition',
      Buffer.from(
        JSON.stringify({
          agentDefinition: { instructionsRef: rootSnapshotRef },
        }),
      ),
    );
    const routeRef = await session.resources.publish(
      'managed-hosted-model-route',
      Buffer.from('{}'),
    );
    const commitAttempt = (
      round: number,
      state: 'started' | 'output_committed',
      recoveryRef: ManagedSessionDurableRef,
    ) =>
      session.authority.appendExecutionEvent(
        {
          operation: 'model.attempt',
          commandId: `model-${round}:${state}`,
          sessionKey: SESSION_KEY,
          contentDigest: 'e'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: `model-${round}:${state}`,
          sessionKey: SESSION_KEY,
          kind: 'model.attempt',
          occurredAt: Date.now(),
          subject: {
            type: 'activation',
            scopeId: session.activation.activationId,
            ...session.activation,
          },
          payload: {
            attemptId: `prompt:main:${round}`,
            routeRef,
            inputCheckpointRef: null,
            state,
            usageRef: null,
            recoveryRef,
          },
        }),
        { class: 'harness', activation: session.activation },
      );

    for (const round of [0, 1, 2]) {
      const recoveryRef = await session.resources.publish(
        'hosted-model-request',
        Buffer.from('{}'),
        undefined,
        [definitionRef],
      );
      for (const state of ['started', 'output_committed'] as const) {
        await commitAttempt(round, state, recoveryRef);
        // The definition and what it names stay in every commit's census.
        expect(server.commits.at(-1)?.['resources']).toEqual(
          expect.arrayContaining([
            expect.objectContaining(definitionRef),
            expect.objectContaining(rootSnapshotRef),
          ]),
        );
      }
    }
    // The first commit uploaded it and promoted the committed bytes into the
    // session's verified resource cache, so neither the later closure walks
    // nor subsequent direct reads need an HTTP GET back to the store.
    expect(
      server.fetch.mock.calls.filter(
        ([url, init]) =>
          (init?.method ?? 'GET') === 'GET' &&
          requestUrl(url).includes(`/resources/${definitionRef.resourceId}`),
      ),
    ).toHaveLength(0);
    // Subsequent direct reads of the committed resource hit the bounded LRU
    // cache without extra HTTP GETs and return defensive copies.
    const cached1 = await session.resources.read(definitionRef);
    const originalFirstByte = cached1[0];
    cached1[0] = (originalFirstByte ?? 0) ^ 0xff;
    const cached2 = await session.resources.read(definitionRef);
    expect(cached2[0]).toBe(originalFirstByte);
    expect(
      server.fetch.mock.calls.filter(
        ([url, init]) =>
          (init?.method ?? 'GET') === 'GET' &&
          requestUrl(url).includes(`/resources/${definitionRef.resourceId}`),
      ),
    ).toHaveLength(0);
    await session.close();
    // On a cold reopen by a fresh session instance, the first read fetches
    // once from the server and subsequent reads hit the verified cache.
    const reopened = await open('harness-b', TOKEN_B);
    const cold1 = await reopened.resources.read(definitionRef);
    const cold2 = await reopened.resources.read(definitionRef);
    expect(cold1.equals(cold2)).toBe(true);
    expect(
      server.fetch.mock.calls.filter(
        ([url, init]) =>
          (init?.method ?? 'GET') === 'GET' &&
          requestUrl(url).includes(`/resources/${definitionRef.resourceId}`),
      ),
    ).toHaveLength(1);
    await reopened.close();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      temporaryDirectories
        .splice(0)
        .map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  async function bootOriginalCsiAuthority(
    server: FakeManagedSessionStore,
    fetchFn = server.fetch,
  ) {
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      leaseDurationMs: 1000,
      fetchFn,
    });
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    const definitionRef = await stores.resourceStore.publish(
      'managed-definition',
      Buffer.from(
        JSON.stringify({
          engine: 'managed',
          sessionId: SESSION_KEY.sessionId,
          toolProfile: 'csi-files-retirement/1',
        }),
      ),
    );
    const rootSnapshotRef = await stores.resourceStore.publish(
      'managed-root',
      Buffer.from('{"cwd":"/workspace"}'),
    );
    const authority = await LocalManagedSessionAuthority.open({
      journal,
      resources: stores.resourceStore,
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'hosted-harness/1',
      create: { definitionRef, rootSnapshotRef, createdBy: 'hosted-harness' },
    });
    await authority.installActivation({
      activationId: randomUUID(),
      workerId: 'harness-a',
      leaseDurationMs: 60_000,
    });
    return { stores, authority, journal };
  }

  it('bounds idle activation renewal journal growth', async () => {
    const server = new FakeManagedSessionStore();
    server.activationLeaseRenewal = true;
    const { stores, authority } = await bootOriginalCsiAuthority(server);
    try {
      const initialTransactions = server.commits.length;
      const initialSequence = authority.committedSequence;
      const initialExpiry = authority.currentActivation!.expiresAt;
      for (let renewal = 1; renewal <= 100; renewal++) {
        await authority.renewActivation({
          leaseDurationMs: 60_000 + renewal,
        });
      }
      expect(authority.currentActivation!.expiresAt).toBeGreaterThan(
        initialExpiry,
      );
      expect(server.commits.length).toBe(initialTransactions);
      expect(authority.committedSequence).toBe(initialSequence);
      expect(authority.currentActivation!.renewalSeq).toBe(100);
      const restored = await LocalManagedSessionAuthority.open({
        journal: await stores.journalStore.open({ sessionKey: SESSION_KEY }),
        sessionKey: SESSION_KEY,
        cwd: '/workspace',
        version: 'test',
        resources: stores.resourceStore,
      });
      expect(restored.currentActivation).toEqual(authority.currentActivation);
    } finally {
      await stores.stopLocal();
    }
  });

  it('returns the settled active compact renewal after a lost acknowledgement', async () => {
    const server = new FakeManagedSessionStore();
    server.activationLeaseRenewal = true;
    let dropAcknowledgements = true;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const response = await server.fetch(input, init);
      if (
        dropAcknowledgements &&
        requestUrl(input).endsWith('/writers:renew') &&
        JSON.parse(String(init?.body)).activation
      )
        throw new TypeError('lost activation renewal acknowledgement');
      return response;
    });
    const { stores, authority } = await bootOriginalCsiAuthority(
      server,
      fetchFn,
    );
    try {
      const initial = authority.currentActivation!;
      await expect(
        authority.renewActivation({ leaseDurationMs: 120_000 }),
      ).rejects.toBeInstanceOf(ManagedSessionAppendUnsettledError);
      dropAcknowledgements = false;
      const renewed = await authority.renewActivation({
        leaseDurationMs: 120_000,
      });
      expect(authority.currentActivation).toMatchObject({
        activationId: initial.activationId,
        epoch: initial.epoch,
        phase: 'active',
        renewalSeq: 1,
      });
      expect(authority.currentActivation!.expiresAt).toBeGreaterThan(
        initial.expiresAt,
      );
      expect(authority.writesStopped).toBe(false);
      expect(server.commits).toHaveLength(2);
      expect(renewed).toEqual(authority.currentActivation);
    } finally {
      await stores.stopLocal();
    }
  });

  it('settles a compact renewal with a lost acknowledgement before releasing the activation', async () => {
    const server = new FakeManagedSessionStore();
    server.activationLeaseRenewal = true;
    let dropAcknowledgements = true;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const response = await server.fetch(input, init);
      if (
        dropAcknowledgements &&
        requestUrl(input).endsWith('/writers:renew') &&
        JSON.parse(String(init?.body)).activation
      )
        throw new TypeError('lost activation renewal acknowledgement');
      return response;
    });
    const { stores, authority } = await bootOriginalCsiAuthority(
      server,
      fetchFn,
    );
    try {
      await expect(
        authority.renewActivation({ leaseDurationMs: 120_000 }),
      ).rejects.toBeInstanceOf(ManagedSessionAppendUnsettledError);
      expect(server.commits).toHaveLength(2);
      expect(authority.currentActivation!.renewalSeq).toBe(0);
      dropAcknowledgements = false;
      await authority.releaseActivation();
      expect(authority.currentActivation!.phase).toBe('released');
      const release = server.storedTransactions.at(-1)!;
      const event = JSON.parse(
        Buffer.from(String(release['recordBytesBase64']), 'base64')
          .toString('utf8')
          .split('\n')[0],
      );
      expect(event.managedSession.payload.expiresAt).toBe(
        authority.currentActivation!.expiresAt,
      );
      expect(authority.currentActivation!.expiresAt).toBeGreaterThan(
        Date.now() + 100_000,
      );
      expect(server.commits).toHaveLength(3);
    } finally {
      await stores.stopLocal();
    }
  });

  it('refuses a restored compact lease for a different activation or a journal prefix', async () => {
    const server = new FakeManagedSessionStore();
    server.activationLeaseRenewal = true;
    const { stores, authority } = await bootOriginalCsiAuthority(server);
    try {
      await authority.renewActivation({ leaseDurationMs: 120_000 });
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      const complete = await journal.read();
      const prefix = await journal.read({ maxBytes: complete.committedBytes });
      expect(prefix.activation!.renewalSeq).toBe(0);
      expect(complete.activation!.renewalSeq).toBe(1);
      server.headOverrides['activationLease'] = {
        ...complete.activation,
        activationId: 'foreign',
      };
      await expect(journal.read()).rejects.toThrow(
        'activation lease conflicts',
      );
    } finally {
      await stores.stopLocal();
    }
  });

  it.each([
    'workspace_lifecycle_admission_closed',
    'workspace_lifecycle_claim_fenced',
  ])('keeps compact renewal writable after rollbackable %s', async (code) => {
    const server = new FakeManagedSessionStore();
    server.activationLeaseRenewal = true;
    let refuse = true;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (
        refuse &&
        requestUrl(input).endsWith('/writers:renew') &&
        JSON.parse(String(init?.body)).activation
      )
        return jsonResponse(
          { error: { code, message: 'Lifecycle claim pending.' } },
          409,
        );
      return server.fetch(input, init);
    });
    const { stores, authority } = await bootOriginalCsiAuthority(
      server,
      fetchFn,
    );
    try {
      await expect(
        authority.renewActivation({ leaseDurationMs: 120_000 }),
      ).rejects.toBeInstanceOf(ManagedSessionCommitRejectedError);
      expect(authority.writesStopped).toBe(false);
      expect(server.sealCount).toBe(0);
      refuse = false;
      await authority.renewActivation({ leaseDurationMs: 120_000 });
      expect(authority.currentActivation!.renewalSeq).toBe(1);
    } finally {
      await stores.stopLocal();
    }
  });

  // A boot lapse spends the grant the same way, without the clock moving.
  it.each([
    ['managed_session_writer_conflict', 300_001],
    ['managed_session_writer_boot_lapsed', 0],
  ])(
    'reacquires a compact renewal lease refused with %s while the request is in flight',
    async (code, elapsed) => {
      const server = new FakeManagedSessionStore();
      server.activationLeaseRenewal = true;
      let now = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      let lapse = true;
      const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
        if (
          lapse &&
          requestUrl(input).endsWith('/writers:renew') &&
          JSON.parse(String(init?.body)).activation
        ) {
          lapse = false;
          now += elapsed;
          return jsonResponse(
            { error: { code, message: 'Lease expired in flight.' } },
            409,
          );
        }
        return server.fetch(input, init);
      });
      const { stores, authority } = await bootOriginalCsiAuthority(
        server,
        fetchFn,
      );
      try {
        await expect(
          authority.renewActivation({ leaseDurationMs: 120_000 }),
        ).rejects.toBeInstanceOf(ManagedSessionAppendUnsettledError);
        expect(authority.writesStopped).toBe(false);
        await authority.renewActivation({ leaseDurationMs: 120_000 });
        expect(authority.currentActivation!.renewalSeq).toBe(1);
        expect(server.commits).toHaveLength(2);
        expect(server.sealCount).toBe(0);
      } finally {
        await stores.stopLocal();
      }
    },
  );

  it('expires the writer grant when uploadDeliverableContent receives managed_session_writer_boot_lapsed', async () => {
    const server = new FakeManagedSessionStore();
    server.activationLeaseRenewal = true;
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let lapse = true;
    let acquireCount = 0;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith('/writers:acquire')) acquireCount += 1;
      if (url.includes('/deliverables/deliv-1/content:upload')) {
        if (lapse) {
          lapse = false;
          return jsonResponse(
            {
              error: {
                code: 'managed_session_writer_boot_lapsed',
                message: 'Writer boot lease lapsed.',
              },
            },
            409,
          );
        }
        return jsonResponse({
          deliverable: {
            id: 'deliv-1',
            revision: 1,
            storage: 'workspace',
            content_status: 'available',
          },
        });
      }
      return server.fetch(input, init);
    });
    const { stores, authority } = await bootOriginalCsiAuthority(
      server,
      fetchFn,
    );
    try {
      expect(acquireCount).toBe(1);
      await expect(
        stores.deliverables!.uploadDeliverableContent({
          deliverableId: 'deliv-1',
          body: Buffer.from('hello'),
          expectedRevision: 1,
        }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof ManagedSessionStoreHttpError &&
          error.status === 409 &&
          error.remoteCode === 'managed_session_writer_boot_lapsed',
      );
      // Without advancing the clock, the expired grant forces a re-acquire.
      await authority.renewActivation({ leaseDurationMs: 120_000 });
      expect(acquireCount).toBe(2);
      const uploaded = await stores.deliverables!.uploadDeliverableContent({
        deliverableId: 'deliv-1',
        body: Buffer.from('hello'),
        expectedRevision: 1,
      });
      expect(uploaded.content_status).toBe('available');
      expect(authority.currentActivation!.renewalSeq).toBe(1);
    } finally {
      await stores.stopLocal();
    }
  });

  // While a /writers:acquire round trip is in flight, a seal that starts
  // inside that window must wait for the acquire and seal the grant handed
  // back, instead of sealing the expired grant and leaving the late lease live.
  it('holds a close open until the deferred acquire answers, then seals the late grant', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: true });
    let renewal: Promise<unknown> | undefined;
    let closing: Promise<void> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      expect(rig.observed.acquiresAfterBoot).toBe(1);
      // The expired boot grant stays installed while the acquire is parked.
      expect(rig.grant()?.leaseUntil).toBe(rig.observed.bootLeaseUntil);
      let closed = false;
      closing = rig.stores.close().then(() => {
        closed = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(closed).toBe(false);
      expect(rig.server.sealCount).toBe(0);
      rig.releaseAcquire();
      await closing;
      expect(rig.server.sealCount).toBe(1);
      expect(rig.journal.writerSealed).toBe(true);
    } finally {
      rig.releaseAcquire();
      rig.release();
      await closing?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // stopLocal() holds the client open for the whole acquire round trip, so
  // the late grant it waited for arrives on a client that has already
  // stopped. Sealing it is refused locally, so `reacquireWriter` restores the
  // expired grant it replaced: nothing adopts the late grant, and the next
  // renewal must not be scheduled against it.
  it('holds a local stop open until the deferred acquire answers and does not resume renewal', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: true });
    let renewal: Promise<unknown> | undefined;
    let stopping: Promise<void> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      // The stop below rejects this renewal, and fake timers flush the
      // microtask queue before the `finally` handler is attached. Attach one
      // now so the rejection is never unhandled; the assertions below still
      // read the settled promise.
      void renewal.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.observed.acquiresAfterBoot).toBe(1);
      let stopped = false;
      stopping = rig.stores.stopLocal().then(() => {
        stopped = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      // The stop does not resolve before the parked acquire does.
      expect(stopped).toBe(false);
      const sealsWhileWaiting = rig.server.sealCount;
      const renewalsWhileWaiting = rig.observed.ordinaryRenewals;
      rig.releaseAcquire();
      await stopping;
      expect(stopped).toBe(true);
      // A locally stopped client seals nothing: stopLocal is a local close,
      // and the lease it waited for is left to lapse on the Store.
      expect(rig.server.sealCount).toBe(sealsWhileWaiting);
      await expect(renewal).rejects.toThrow('locally stopped');
      // The expired grant is back, not a writer-less client: the late grant
      // was acquired for a client that stopped meanwhile, so `sealGrant()`
      // refused it locally and `reacquireWriter`'s catch restored the grant
      // it replaced. That is why the lease below is `bootLeaseUntil` and not
      // the late grant's `bootLeaseUntil + 300_001`.
      expect(rig.grant()?.leaseUntil).toBe(rig.observed.bootLeaseUntil);
      // No renewal timer survives the stop, so the late grant is not kept
      // alive.
      await vi.advanceTimersByTimeAsync(rig.observed.bootLeaseUntil);
      expect(rig.observed.ordinaryRenewals).toBe(renewalsWhileWaiting);
    } finally {
      rig.releaseAcquire();
      rig.release();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // joinOriginalCsiWriter refuses while an acquire is parked: it stops the
  // renewal timer and joins the current one, so handing back a writer it
  // never joined would let the retirement fence a lease that is still being
  // minted. Nor may the refusal be permanent: once the acquire answers, the
  // client holds its grant and the join must report the real reason the late
  // grant cannot retire instead of the stale "unresolved authority".
  it('refuses the original CSI writer join while a deferred acquire is in flight', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: true });
    let renewal: Promise<unknown> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.observed.acquiresAfterBoot).toBe(1);
      await expect(rig.stores.csiRetirement.joinWriter()).rejects.toThrow(
        'unresolved authority',
      );
      rig.releaseAcquire();
      await renewal?.catch(() => undefined);
      // The deferred acquire bumped the writer generation, so the client now
      // holds a grant retirement cannot prepare. Asserting the re-join
      // rejects on that reason proves the refusal above did not latch a
      // permanently poisoned join.
      await expect(rig.stores.csiRetirement.joinWriter()).rejects.toThrow(
        'original CSI writer cannot prepare retirement',
      );
    } finally {
      rig.releaseAcquire();
      rig.release();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // A failed re-acquisition must put the expired grant back: dropping it
  // would turn the next settlement into a writer-less client that fences a
  // log the Store never actually took away.
  it('restores the expired grant and surfaces the failure when the acquire is refused', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    const originalFetch = rig.server.fetch.getMockImplementation()!;
    let refuseAcquire = false;
    rig.server.fetch.mockImplementation(async (input, init) => {
      if (refuseAcquire && requestUrl(input).endsWith('/writers:acquire'))
        return jsonResponse(
          {
            error: {
              code: 'managed_session_writer_conflict',
              message: 'The writer lease was taken by another boot.',
            },
          },
          409,
        );
      return originalFetch(input, init);
    });
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      refuseAcquire = true;
      await expect(
        rig.authority.renewActivation({ leaseDurationMs: 120_000 }),
      ).rejects.toBeInstanceOf(ManagedSessionStoreHttpError);
      expect(rig.observed.acquiresAfterBoot).toBe(1);
      // The expired grant is back, not a writer-less client.
      expect(rig.grant()?.leaseUntil).toBe(rig.observed.bootLeaseUntil);
    } finally {
      rig.release();
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // Boots a writer whose ordinary renewals after boot are processed by the
  // Store but have their answers held until release(); with refuseRenewal
  // the held answer is a refusal instead, and the request never reaches the
  // Store. The refusal is a 409 writer conflict or, with another
  // refusalStatus, that status as Store unavailable. It records the leases
  // the Store granted, counts the ordinary renewals and acquires the client
  // sends after boot and, optionally, holds those acquires too. It also
  // counts the renewal timers the client arms, and which of them are
  // retries. With fenceActivationRenewal, activation renewals after boot
  // meet the lifecycle claim fence without reaching the Store; acquires and
  // ordinary renewals are not fenced.
  async function bootWithHeldRenewalAnswer(options: {
    holdAcquires: boolean;
    refuseRenewal?: boolean;
    refusalStatus?: number;
    fenceActivationRenewal?: boolean;
  }) {
    const server = new FakeManagedSessionStore();
    server.activationLeaseRenewal = true;
    const observed = {
      bootLeaseUntil: 0,
      renewedLeaseUntil: 0,
      ordinaryRenewals: 0,
      refusedRenewals: 0,
      acquiresAfterBoot: 0,
    };
    let booted = false;
    const gates: { renewal?: Promise<void> } = {};
    let releaseRenewal = () => {};
    let releaseAcquire!: () => void;
    const acquireGate = new Promise<void>((resolve) => {
      releaseAcquire = resolve;
    });
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith('/lifecycle:authorize')) return jsonResponse({});
      if (url.endsWith('/writers:acquire') && booted) {
        observed.acquiresAfterBoot++;
        if (options.holdAcquires) await acquireGate;
      }
      if (
        options.fenceActivationRenewal &&
        booted &&
        url.endsWith('/writers:renew') &&
        JSON.parse(String(init?.body)).activation
      )
        return jsonResponse(
          {
            error: {
              code: 'workspace_lifecycle_claim_fenced',
              message: 'A lifecycle claim holds this Session.',
            },
          },
          409,
        );
      const ordinaryRenewal =
        gates.renewal !== undefined &&
        url.endsWith('/writers:renew') &&
        !JSON.parse(String(init?.body)).activation;
      if (ordinaryRenewal) observed.ordinaryRenewals++;
      if (ordinaryRenewal && options.refuseRenewal) {
        observed.refusedRenewals++;
        await gates.renewal;
        const status = options.refusalStatus ?? 409;
        return jsonResponse(
          status === 409
            ? {
                error: {
                  code: 'managed_session_writer_conflict',
                  message: 'The writer lease has lapsed.',
                },
              }
            : {
                error: {
                  code: 'store_unavailable',
                  message: 'The Session Store is unavailable.',
                },
              },
          status,
        );
      }
      const response = await server.fetch(input, init);
      if (url.endsWith('/writers:acquire') && !booted)
        observed.bootLeaseUntil = (await response.clone().json()).leaseUntil;
      if (ordinaryRenewal) {
        observed.renewedLeaseUntil = (await response.clone().json()).leaseUntil;
        await gates.renewal;
      }
      return response;
    });
    const { stores, authority, journal } = await bootOriginalCsiAuthority(
      server,
      fetchFn,
    );
    booted = true;
    gates.renewal = new Promise<void>((resolve) => {
      releaseRenewal = resolve;
    });
    // The client is a plain field of the journal store; spying on it is the
    // only way to see that the lapse was handled while the answer was held,
    // and reading its grant and timer the only way to see which grant object
    // it holds and whether a renewal is armed.
    const client = (
      stores.journalStore as unknown as {
        client: {
          reacquireWriter(): Promise<void>;
          scheduleRenewal(retrying?: boolean): void;
          grant?: { leaseUntil: number };
          renewTimer?: unknown;
        };
      }
    ).client;
    const reacquire = vi.spyOn(client, 'reacquireWriter');
    const scheduleRenewal = client.scheduleRenewal.bind(client);
    const armed = { timers: 0, retries: 0 };
    let afterNextArm: (() => void) | undefined;
    vi.spyOn(client, 'scheduleRenewal').mockImplementation((retrying) => {
      scheduleRenewal(retrying);
      if (client.renewTimer === undefined) return;
      armed.timers++;
      if (retrying) armed.retries++;
      const after = afterNextArm;
      afterNextArm = undefined;
      after?.();
    });
    return {
      server,
      stores,
      authority,
      journal,
      grant: () => client.grant,
      renewTimer: () => client.renewTimer,
      armed,
      scheduleRenewal: (retrying?: boolean) => client.scheduleRenewal(retrying),
      // Runs once, synchronously, right after the next timer is armed and
      // before scheduleRenewal returns to the client.
      afterNextArm: (run: () => void) => {
        afterNextArm = run;
      },
      observed,
      reacquire,
      release: () => releaseRenewal(),
      releaseAcquire: () => releaseAcquire(),
    };
  }

  // HostedShellLifecycleRecoveryIT spring-kill: an ordinary renewal was in
  // flight when the grant it was renewing lapsed. The activation renewal saw
  // the lapsed grant and reacquired the writer after that renewal answered,
  // dropping the fresh grant; while the acquire was held by the Store, every
  // lifecycle call failed locally with "writer is not active".
  it('keeps the grant an in-flight renewal refreshed instead of reacquiring the writer', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: true });
    let renewal: Promise<unknown> | undefined;
    try {
      // The scheduled ordinary renewal lands on the Store; its answer is held.
      await vi.advanceTimersByTimeAsync(500);
      expect(rig.server.renewCount).toBe(1);
      // The grant the client holds lapses while that answer is in flight,
      // but the lease the Store just renewed has not.
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      expect(rig.observed.renewedLeaseUntil).toBeGreaterThan(Date.now());
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      rig.release();
      await vi.advanceTimersByTimeAsync(0);
      await expect(rig.stores.authorizeLifecycle()).resolves.toBeUndefined();
      rig.releaseAcquire();
      await renewal;
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      expect(rig.authority.currentActivation!.renewalSeq).toBe(1);
    } finally {
      rig.release();
      rig.releaseAcquire();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('still reacquires when the renewal it waited for answers with a lease already lapsed', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    let renewal: Promise<unknown> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(rig.server.renewCount).toBe(1);
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      // By the time the held answer arrives, the lease the Store granted in
      // it has lapsed too (a lease ending now counts as lapsed).
      vi.setSystemTime(rig.observed.renewedLeaseUntil);
      rig.release();
      await renewal;
      expect(rig.observed.acquiresAfterBoot).toBe(1);
      expect(rig.authority.currentActivation!.renewalSeq).toBe(1);
    } finally {
      rig.release();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('still reacquires after a refused renewal when the clock steps back during it', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({
      holdAcquires: false,
      refuseRenewal: true,
    });
    let renewal: Promise<unknown> | undefined;
    try {
      // The scheduled ordinary renewal is on its way to a refusal.
      await vi.advanceTimersByTimeAsync(500);
      expect(rig.observed.refusedRenewals).toBe(1);
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      // A wall-clock step back makes the lapsed grant look live again; the
      // refused renewal did not replace it, so it is still reacquired.
      vi.setSystemTime(rig.observed.bootLeaseUntil - 1000);
      rig.release();
      await renewal;
      expect(rig.observed.acquiresAfterBoot).toBe(1);
      expect(rig.authority.currentActivation!.renewalSeq).toBe(1);
    } finally {
      rig.release();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('still reacquires after a refused renewal when a journal read copies the lapsed lease into a new grant', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({
      holdAcquires: false,
      refuseRenewal: true,
    });
    let renewal: Promise<unknown> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(rig.observed.refusedRenewals).toBe(1);
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      const lapsed = rig.grant();
      // After a wall-clock step back, a journal read re-baselines the grant
      // onto the head while the refusal is held: a new grant object that
      // carries the lapsed lease, which now looks live. Only the check that
      // the lease moved forward tells it apart from a renewed grant. The step
      // leaves more than leaseDurationMs / 3 on that lease, so the read does
      // not renew, which would wait on the held refusal.
      vi.setSystemTime(rig.observed.bootLeaseUntil - 1000);
      await rig.journal.read();
      expect(rig.grant()).not.toBe(lapsed);
      expect(rig.grant()?.leaseUntil).toBe(rig.observed.bootLeaseUntil);
      rig.release();
      await renewal;
      expect(rig.observed.acquiresAfterBoot).toBe(1);
      expect(rig.authority.currentActivation!.renewalSeq).toBe(1);
    } finally {
      rig.release();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // Holds every seal the client sends. answer(index) passes that seal on to
  // the Store. With a status, optionally with its code, it refuses the seal
  // without reaching the Store. With 'unreadable' the Store seals but its
  // receipt names another writer generation, and with 'lost' the Store
  // seals but the answer never reaches the client.
  function holdSeals(server: FakeManagedSessionStore) {
    const serve = server.fetch.getMockImplementation()!;
    type Answer =
      | number
      | { status: number; code: string }
      | 'unreadable'
      | 'lost'
      | undefined;
    const held: Array<(answer?: Answer) => void> = [];
    server.fetch.mockImplementation(async (input, init) => {
      if (!requestUrl(input).endsWith('/writers:seal'))
        return serve(input, init);
      const status = await new Promise<Answer>((resolve) => {
        held.push(resolve);
      });
      if (status === undefined) return serve(input, init);
      if (status === 'unreadable') {
        await serve(input, init);
        return jsonResponse({
          writerGeneration: 999,
          state: 'SEALED',
          replayed: false,
        });
      }
      if (status === 'lost') {
        await serve(input, init);
        throw new TypeError('fetch failed');
      }
      const refusal =
        typeof status === 'number'
          ? {
              status,
              code:
                status === 409
                  ? 'managed_session_writer_conflict'
                  : 'store_unavailable',
            }
          : status;
      return jsonResponse(
        {
          error: { code: refusal.code, message: 'The seal was not applied.' },
        },
        refusal.status,
      );
    });
    return {
      held: () => held.length,
      answer: (index: number, answer?: Answer) => held[index]?.(answer),
      answerAll: () => held.forEach((answer) => answer()),
    };
  }

  // A Hosted Session with a lifecycle closes without waiting for an
  // activation renewal in flight, so a seal can be on its way while that
  // renewal replaces a lapsed lease. The Store gives a sealed head a new
  // writer generation on acquire, so an acquire that reaches it after the
  // seal would reopen the Session behind the seal under a lease nobody
  // renews. A seal that has already answered is safe: acquireWriter refuses
  // a sealed client.
  it('does not reacquire the writer while a seal that started during its wait is in flight', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({
      holdAcquires: false,
      refuseRenewal: true,
    });
    const seals = holdSeals(rig.server);
    let closing: Promise<unknown> | undefined;
    let renewal: Promise<unknown> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(rig.observed.refusedRenewals).toBe(1);
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      closing = rig.authority.close();
      rig.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(seals.held()).toBe(1);
      expect(rig.server.state).toBe('ACTIVE');
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      seals.answer(0);
      await closing;
      await expect(renewal).rejects.toThrow(
        'the HTTP Managed Session writer is already opened or sealed.',
      );
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      expect(rig.server.state).toBe('SEALED');
    } finally {
      rig.release();
      seals.answerAll();
      await closing?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('does not reacquire the writer while a seal that started before it is in flight', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    const seals = holdSeals(rig.server);
    let closing: Promise<unknown> | undefined;
    let renewal: Promise<unknown> | undefined;
    try {
      // The lease lapses before the scheduled renewal runs, and the seal
      // is on its way when the activation renewal sees the lapse.
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      closing = rig.authority.close();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      expect(seals.held()).toBe(1);
      expect(rig.server.state).toBe('ACTIVE');
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      seals.answer(0);
      await closing;
      await expect(renewal).rejects.toThrow(
        'the HTTP Managed Session writer is already opened or sealed.',
      );
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      expect(rig.server.state).toBe('SEALED');
    } finally {
      seals.answerAll();
      await closing?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('waits for a seal that starts while it waits on an earlier one', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    const seals = holdSeals(rig.server);
    let firstClose: Promise<unknown> | undefined;
    let secondClose: Promise<unknown> | undefined;
    let renewal: Promise<unknown> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      firstClose = rig.authority.close();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      secondClose = rig.authority.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(seals.held()).toBe(2);
      // The Store refuses the first seal, which alone would let the
      // reacquire go ahead; the second is still on its way.
      seals.answer(0, {
        status: 409,
        code: 'workspace_lifecycle_claim_fenced',
      });
      await expect(firstClose).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      seals.answer(1);
      await secondClose;
      await expect(renewal).rejects.toThrow(
        'the HTTP Managed Session writer is already opened or sealed.',
      );
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      expect(rig.server.state).toBe('SEALED');
    } finally {
      seals.answerAll();
      await firstClose?.catch(() => undefined);
      await secondClose?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('waits for every seal in flight, not only the last one to start', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    const seals = holdSeals(rig.server);
    let firstClose: Promise<unknown> | undefined;
    let secondClose: Promise<unknown> | undefined;
    let renewal: Promise<unknown> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      firstClose = rig.authority.close();
      secondClose = rig.authority.close();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(seals.held()).toBe(2);
      // The later seal is refused first, while the earlier one is still on
      // its way and then lands without an answer.
      seals.answer(1, {
        status: 409,
        code: 'workspace_lifecycle_claim_fenced',
      });
      await expect(secondClose).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      seals.answer(0, 'lost');
      await expect(firstClose).rejects.toThrow();
      await expect(renewal).rejects.toBeInstanceOf(
        ManagedSessionAppendUnsettledError,
      );
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      expect(rig.server.state).toBe('SEALED');
    } finally {
      seals.answerAll();
      await firstClose?.catch(() => undefined);
      await secondClose?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('reacquires the writer after a seal the Store refused', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    const seals = holdSeals(rig.server);
    let closing: Promise<unknown> | undefined;
    let renewal: Promise<unknown> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      closing = rig.authority.close();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(seals.held()).toBe(1);
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      // A refusal says this seal did not land, so the Session stays usable
      // and the lapsed lease is replaced. (The fake Store does not fence the
      // acquire that follows the way a lifecycle claim would.)
      seals.answer(0, {
        status: 409,
        code: 'workspace_lifecycle_claim_fenced',
      });
      await expect(closing).rejects.toThrow();
      await renewal;
      expect(rig.observed.acquiresAfterBoot).toBe(1);
      expect(rig.authority.currentActivation!.renewalSeq).toBe(1);
      expect(rig.authority.writerSealed).toBe(false);
      expect(rig.server.state).toBe('ACTIVE');
    } finally {
      seals.answerAll();
      await closing?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each([503, 500, 429, 'lost'] as const)(
    'stays unsettled without reacquiring after a seal that failed without a refusal (%s)',
    async (failure) => {
      vi.useFakeTimers();
      const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
      const seals = holdSeals(rig.server);
      let closing: Promise<unknown> | undefined;
      let renewal: Promise<unknown> | undefined;
      try {
        vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
        closing = rig.authority.close();
        renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
        await vi.advanceTimersByTimeAsync(0);
        expect(seals.held()).toBe(1);
        // Without a refusal it stays open whether the Store sealed the head,
        // so an acquire could reopen the Session behind a seal that landed.
        seals.answer(0, failure);
        await expect(closing).rejects.toThrow();
        await expect(renewal).rejects.toBeInstanceOf(
          ManagedSessionAppendUnsettledError,
        );
        expect(rig.observed.acquiresAfterBoot).toBe(0);
        // A later close seals the head with the same writer generation.
        const retry = rig.authority.close();
        await vi.advanceTimersByTimeAsync(0);
        expect(seals.held()).toBe(2);
        seals.answer(1);
        await retry;
        expect(rig.server.state).toBe('SEALED');
        expect(rig.observed.acquiresAfterBoot).toBe(0);
      } finally {
        seals.answerAll();
        await closing?.catch(() => undefined);
        await renewal?.catch(() => undefined);
        await rig.stores.stopLocal();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  it('stays unsettled without reacquiring after a seal whose answer could not be read', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    const seals = holdSeals(rig.server);
    let closing: Promise<unknown> | undefined;
    let renewal: Promise<unknown> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      closing = rig.authority.close();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(seals.held()).toBe(1);
      // The Store sealed the head, but the client cannot read that from the
      // receipt; only a refusal from the Store says nothing was sealed.
      seals.answer(0, 'unreadable');
      await expect(closing).rejects.toThrow(
        'seal receipt does not match the active writer.',
      );
      expect(rig.server.state).toBe('SEALED');
      await expect(renewal).rejects.toBeInstanceOf(
        ManagedSessionAppendUnsettledError,
      );
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      expect(rig.server.state).toBe('SEALED');
    } finally {
      seals.answerAll();
      await closing?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('reacquires the writer once a writer conflict answers a seal after one that failed without a refusal', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    const seals = holdSeals(rig.server);
    let closing: Promise<unknown> | undefined;
    let renewal: Promise<unknown> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      closing = rig.authority.close();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      seals.answer(0, 503);
      await expect(closing).rejects.toThrow();
      await expect(renewal).rejects.toBeInstanceOf(
        ManagedSessionAppendUnsettledError,
      );
      // A writer conflict comes after the Store replays a seal that landed,
      // so the head has left this writer generation, no seal of it can still
      // decide the Session, and the lapsed lease can be replaced. (The Java Store answers one only once the head has
      // moved past this generation; the fake Store answers what it is told.)
      closing = rig.authority.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(seals.held()).toBe(2);
      seals.answer(1, 409);
      await expect(closing).rejects.toThrow();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await renewal;
      expect(rig.observed.acquiresAfterBoot).toBe(1);
      expect(rig.authority.currentActivation!.renewalSeq).toBe(1);
      expect(rig.server.state).toBe('ACTIVE');
    } finally {
      seals.answerAll();
      await closing?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('stays unsettled when a gate refuses the seal after one that failed without a refusal', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    const seals = holdSeals(rig.server);
    let closing: Promise<unknown> | undefined;
    let renewal: Promise<unknown> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      closing = rig.authority.close();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      seals.answer(0, 503);
      await expect(closing).rejects.toThrow();
      await expect(renewal).rejects.toBeInstanceOf(
        ManagedSessionAppendUnsettledError,
      );
      // A lifecycle fence refuses before the Store would replay a seal that
      // landed, so it says nothing about the first one.
      closing = rig.authority.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(seals.held()).toBe(2);
      seals.answer(1, {
        status: 409,
        code: 'workspace_lifecycle_claim_fenced',
      });
      await expect(closing).rejects.toThrow();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await expect(renewal).rejects.toBeInstanceOf(
        ManagedSessionAppendUnsettledError,
      );
      expect(rig.observed.acquiresAfterBoot).toBe(0);
    } finally {
      seals.answerAll();
      await closing?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('refuses to reacquire once a seal answered, even if an earlier seal fails afterwards', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    const seals = holdSeals(rig.server);
    let firstClose: Promise<unknown> | undefined;
    let secondClose: Promise<unknown> | undefined;
    let renewal: Promise<unknown> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      firstClose = rig.authority.close();
      secondClose = rig.authority.close();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(seals.held()).toBe(2);
      seals.answer(1);
      await secondClose;
      // The earlier seal fails without a definite answer only after the
      // client is sealed, which already settles the writer's end.
      seals.answer(0, 503);
      await expect(firstClose).rejects.toThrow();
      await expect(renewal).rejects.toThrow(
        'the HTTP Managed Session writer is already opened or sealed.',
      );
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      expect(rig.server.state).toBe('SEALED');
    } finally {
      seals.answerAll();
      await firstClose?.catch(() => undefined);
      await secondClose?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // reacquireWriter stops the renewal timer before it waits; when it keeps
  // the grant, only the renewal that refreshed it re-armed the timer. An
  // activation renewal that the lifecycle claim then fences must leave the
  // timer armed, as it does for a grant whose lease never lapsed. A real
  // claim would also fence the ordinary renewals; the case only looks at
  // whether the client sends the next one.
  it('keeps renewing the kept grant after the activation renewal meets the claim fence', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({
      holdAcquires: false,
      fenceActivationRenewal: true,
    });
    let renewal: Promise<unknown> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(rig.observed.ordinaryRenewals).toBe(1);
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      rig.release();
      await expect(renewal).rejects.toBeInstanceOf(
        ManagedSessionCommitRejectedError,
      );
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      expect(rig.grant()?.leaseUntil).toBe(rig.observed.renewedLeaseUntil);
      // Nothing renewed on the way, so the next renewal can only come from
      // the timer, and it has to go out before the kept lease ends.
      expect(rig.observed.ordinaryRenewals).toBe(1);
      await vi.advanceTimersByTimeAsync(
        rig.observed.renewedLeaseUntil - Date.now() - 1,
      );
      expect(rig.observed.ordinaryRenewals).toBe(2);
    } finally {
      rig.release();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // reacquireWriter is holding an acquire after the wait re-armed the timer
  // at most 500 ms out. Even though the expired grant stays installed (and a
  // wall-clock step back makes its leaseUntil appear ahead of now), no renewal
  // may be armed or fire until the acquire answers. Once the acquire and the
  // activation renewal have answered, a timer is armed again.
  async function expectNoRenewalWhileAcquireHeld(
    rig: Awaited<ReturnType<typeof bootWithHeldRenewalAnswer>>,
    renewal: Promise<unknown>,
  ) {
    expect(rig.observed.acquiresAfterBoot).toBe(1);
    expect(rig.grant()).toBeDefined();
    expect(rig.renewTimer()).toBeUndefined();
    // A renewal asked for now must not arm either. One that the timer
    // joined after a lifecycle authority change can fail only after the
    // drop, and its transient-error handler then asks for a retry.
    rig.scheduleRenewal(true);
    expect(rig.renewTimer()).toBeUndefined();
    const timerError = await vi.advanceTimersByTimeAsync(600).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(timerError).toBeUndefined();
    rig.releaseAcquire();
    await renewal;
    expect(rig.authority.currentActivation!.renewalSeq).toBe(1);
    expect(rig.renewTimer()).toBeDefined();
  }

  it('leaves no renewal timer armed while the acquire that replaces a lapsed grant is held, after a renewal retry was armed', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({
      holdAcquires: true,
      refuseRenewal: true,
      refusalStatus: 503,
    });
    let renewal: Promise<unknown> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(rig.observed.refusedRenewals).toBe(1);
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      // The timer started this renewal, so the 503 schedules a retry before
      // reacquireWriter resumes. After a wall-clock step back the lapsed
      // lease looks live, so that retry is armed, 500 ms out (1000 ms left
      // on the lease, less 500). The refusal did not move the lease, so the
      // expired grant stays installed for an acquire. The fake Store's 300 s
      // leases put the clock far past the request's own 30 s retry budget, so
      // the request gives up on the 503 at once instead of retrying it.
      vi.setSystemTime(rig.observed.bootLeaseUntil - 1000);
      rig.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.armed.retries).toBe(1);
      await expectNoRenewalWhileAcquireHeld(rig, renewal);
    } finally {
      rig.release();
      rig.releaseAcquire();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('leaves no renewal timer armed while the acquire that replaces a lapsed grant is held, after a renewal answered with an earlier lease', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: true });
    let renewal: Promise<unknown> | undefined;
    try {
      // The wall clock steps back a second just before the scheduled
      // renewal, so the fake Store renews to a lease that ends before the
      // boot lease; its answer is held. (A real Store keeps the later of the
      // two and answers with the boot lease itself. Either way the lease
      // does not move past the lapsed one.)
      vi.setSystemTime(Date.now() - 1000);
      await vi.advanceTimersByTimeAsync(500);
      expect(rig.server.renewCount).toBe(1);
      expect(rig.observed.renewedLeaseUntil).toBeLessThan(
        rig.observed.bootLeaseUntil,
      );
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      // After another step back the renewed lease looks live when its
      // answer arrives, so the renewal arms the next one, 500 ms out (1000
      // ms left on the lease, less 500). That lease did not move past the
      // lapsed one, so the expired grant stays installed for an acquire.
      vi.setSystemTime(rig.observed.renewedLeaseUntil - 1000);
      const armedBefore = rig.armed.timers;
      rig.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.armed.timers - armedBefore).toBe(1);
      expect(rig.armed.retries).toBe(0);
      await expectNoRenewalWhileAcquireHeld(rig, renewal);
    } finally {
      rig.release();
      rig.releaseAcquire();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('leaves no renewal timer armed while the acquire that replaces a lapsed grant is held, after a renewed lease ended as its answer arrived', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: true });
    let renewal: Promise<unknown> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(rig.server.renewCount).toBe(1);
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      // The renewed lease moved past the lapsed one and has 1 ms left when
      // its answer arms the next renewal, 250 ms out (the floor). The clock,
      // moving only forward, crosses that millisecond before reacquireWriter
      // checks the lease, so it has lapsed and the grant is dropped for an
      // acquire.
      expect(rig.observed.renewedLeaseUntil).toBeGreaterThan(
        rig.observed.bootLeaseUntil,
      );
      vi.setSystemTime(rig.observed.renewedLeaseUntil - 1);
      rig.afterNextArm(() => vi.setSystemTime(rig.observed.renewedLeaseUntil));
      const armedBefore = rig.armed.timers;
      rig.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.armed.timers - armedBefore).toBe(1);
      expect(rig.armed.retries).toBe(0);
      await expectNoRenewalWhileAcquireHeld(rig, renewal);
    } finally {
      rig.release();
      rig.releaseAcquire();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('retries the frozen ownership release after a lost acknowledgement without reacquiring', async () => {
    const server = new FakeManagedSessionStore();
    const attempts: Array<Record<string, unknown>> = [];
    const quiesces: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).endsWith('/writers:quiesce-ownership')) {
        quiesces.push(
          JSON.parse(String(init?.body)) as Record<string, unknown>,
        );
        return jsonResponse({ state: 'QUIESCING' });
      }
      if (!requestUrl(input).endsWith('/writers:release-ownership'))
        return server.fetch(input, init);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      attempts.push(body);
      server.state = 'SEALED';
      if (attempts.length === 1)
        throw new TypeError('Lost release acknowledgement');
      return jsonResponse({
        format: 'qwen-hosted-harness-release/1',
        state: 'RELEASED',
        ...SESSION_KEY,
        operationId: body['operationId'],
        instanceId: body['instanceId'],
        bootId: body['bootId'],
        placementEpoch: body['placementEpoch'],
        writerGeneration: body['writerGeneration'],
        journalRevision: body['journalRevision'],
        commitProof: body['commitProof'],
        committedSequence: (
          body['commitProof'] as { lastCommitSequence: number }
        ).lastCommitSequence,
      });
    });
    const { stores, authority } = await bootOriginalCsiAuthority(
      server,
      fetchFn,
    );
    try {
      await stores.quiesceOwnership({
        instanceId: 'pod-a',
        bootId: 'harness-a',
        placementEpoch: 1,
      });
      expect(quiesces).toEqual([
        {
          workspaceId: SESSION_KEY.workspaceId,
          writerId: 'harness-a',
          writerGeneration: 1,
          instanceId: 'pod-a',
          bootId: 'harness-a',
          placementEpoch: 1,
        },
      ]);
      await authority.releaseActivation();
      const request = {
        instanceId: 'pod-a',
        bootId: 'harness-a',
        placementEpoch: 1,
        operationId: randomUUID(),
        commitProof: authority.commitProof,
      };
      const acquisitions = server.fetch.mock.calls.filter(([url]) =>
        requestUrl(url).endsWith('/writers:acquire'),
      ).length;
      await expect(stores.releaseOwnership(request)).rejects.toThrow(
        'Lost release acknowledgement',
      );
      await expect(stores.assertWritable()).rejects.toThrow(
        'ownership release',
      );
      const receipt = await stores.releaseOwnership(request);
      expect(receipt.state).toBe('RELEASED');
      expect(attempts[1]).toEqual(attempts[0]);
      expect(
        server.fetch.mock.calls.filter(([url]) =>
          requestUrl(url).endsWith('/writers:acquire'),
        ).length,
      ).toBe(acquisitions);
      expect(server.sealCount).toBe(0);
      await expect(
        stores.releaseOwnership({ ...request, operationId: randomUUID() }),
      ).rejects.toThrow('identity changed');
    } finally {
      await stores.stopLocal();
    }
  });

  it('releases a quiesced placement with the retained grant after a wake seal', async () => {
    const server = new FakeManagedSessionStore();
    server.wakeDispatch = true;
    server.suspensionPlacementRelease = true;
    const releases: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).endsWith('/writers:quiesce-ownership')) {
        return jsonResponse({ state: 'QUIESCING' });
      }
      if (requestUrl(input).endsWith('/writers:release-ownership')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        releases.push(body);
        return jsonResponse({
          format: 'qwen-hosted-harness-release/1',
          state: 'RELEASED',
          ...SESSION_KEY,
          operationId: body['operationId'],
          instanceId: body['instanceId'],
          bootId: body['bootId'],
          placementEpoch: body['placementEpoch'],
          writerGeneration: body['writerGeneration'],
          journalRevision: body['journalRevision'],
          commitProof: body['commitProof'],
          committedSequence: (
            body['commitProof'] as { lastCommitSequence: number }
          ).lastCommitSequence,
        });
      }
      return server.fetch(input, init);
    });
    const { stores, authority } = await bootOriginalCsiAuthority(
      server,
      fetchFn,
    );
    try {
      expect(stores.supportsSuspensionPlacementRelease()).toBe(true);
      await stores.quiesceOwnership({
        instanceId: 'pod-a',
        bootId: 'harness-a',
        placementEpoch: 1,
      });
      await authority.releaseActivation();
      await authority.close({ pending: false, dueAt: 0 });
      const receipt = await stores.releaseOwnership({
        instanceId: 'pod-a',
        bootId: 'harness-a',
        placementEpoch: 1,
        operationId: randomUUID(),
        commitProof: authority.commitProof,
      });

      expect(receipt.state).toBe('RELEASED');
      expect(releases).toHaveLength(1);
      expect(server.sealCount).toBe(1);
    } finally {
      await stores.stopLocal();
    }
  });

  it('joins the queued original renewal and stages one exact release without HTTP or append', async () => {
    const server = new FakeManagedSessionStore();
    let enterRenewal!: () => void;
    let finishRenewal!: () => void;
    const entered = new Promise<void>((resolve) => {
      enterRenewal = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      finishRenewal = resolve;
    });
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const response = await server.fetch(input, init);
      if (
        requestUrl(input).endsWith('/transactions:commit') &&
        JSON.parse(String(init?.body)).operation === 'renewActivation'
      ) {
        enterRenewal();
        await gate;
      }
      return response;
    });
    const { stores, authority } = await bootOriginalCsiAuthority(
      server,
      fetchFn,
    );
    try {
      const renewal = authority.renewActivation({ leaseDurationMs: 90_000 });
      await entered;
      const preparation = authority.prepareOriginalCsiRelease();
      await expect(
        authority.renewActivation({ leaseDurationMs: 60_000 }),
      ).rejects.toThrow('admission is closed');
      finishRenewal();
      const renewed = await renewal;
      const records = await preparation;
      await stores.csiRetirement.joinWriter();
      const count = fetchFn.mock.calls.length;
      const commits = server.commits.length;
      const prepared = await stores.csiRetirement.prepare(records);
      expect(await authority.prepareOriginalCsiRelease()).toBe(records);
      expect(await stores.csiRetirement.prepare(records)).toEqual(prepared);
      expect(fetchFn).toHaveBeenCalledTimes(count);
      expect(server.commits).toHaveLength(commits);
      expect(authority.currentActivation).toEqual(renewed);
      const bytes = Buffer.from(prepared.commitBodyBase64, 'base64');
      expect(prepared.preparedCommitSha256).toBe(
        createHash('sha256').update(bytes).digest('hex'),
      );
      const body = JSON.parse(bytes.toString('utf8'));
      const lines = Buffer.from(body.recordBytesBase64, 'base64')
        .toString('utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(body).toMatchObject({
        operation: 'releaseActivation',
        writerGeneration: 1,
        activationEpoch: 1,
        expectedCommittedSequence: authority.committedSequence,
        latestCheckpointResourceId: null,
        recordCount: 2,
        eventCount: 1,
      });
      expect(lines[0].managedSession.payload.expiresAt).toBe(
        renewed!.expiresAt,
      );
      expect(lines[1].parentUuid).toBe(lines[0].uuid);
      expect(body.resources).toHaveLength(1);
      const boundary = JSON.parse(
        Buffer.from(body.resources[0].bytesBase64, 'base64').toString('utf8'),
      );
      expect(boundary).toMatchObject({
        committedSequence: authority.committedSequence,
        lastRecordUuid: lines[0].parentUuid,
      });
      await expect(stores.assertWritable()).rejects.toThrow(
        'writer renewal is closed',
      );
      await expect(authority.close()).rejects.toThrow(
        'owns the final boundary',
      );
      await expect(stores.close()).rejects.toThrow('owns the final boundary');
      expect(server.sealCount).toBe(0);
    } finally {
      finishRenewal();
      await stores.stopLocal();
    }
  });

  it('joins the actual writer renewal successfully without disabling its grant or rescheduling', async () => {
    vi.useFakeTimers();
    const server = new FakeManagedSessionStore();
    let finishRenewal!: () => void;
    const gate = new Promise<void>((resolve) => {
      finishRenewal = resolve;
    });
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const response = await server.fetch(input, init);
      if (requestUrl(input).endsWith('/writers:renew')) await gate;
      return response;
    });
    const { stores, authority } = await bootOriginalCsiAuthority(
      server,
      fetchFn,
    );
    try {
      await vi.advanceTimersByTimeAsync(500);
      let joined = false;
      const pending = stores.csiRetirement.joinWriter().then(() => {
        joined = true;
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(joined).toBe(false);
      finishRenewal();
      await pending;
      const records = await authority.prepareOriginalCsiRelease();
      await expect(
        stores.csiRetirement.prepare(records),
      ).resolves.toHaveProperty('commitBodyBase64');
      await vi.advanceTimersByTimeAsync(5000);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:renew'),
        ),
      ).toHaveLength(1);
      expect(server.sealCount).toBe(0);
    } finally {
      finishRenewal();
      await stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('retains a failed scheduled writer renewal after its promise leaves the active slot', async () => {
    vi.useFakeTimers();
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>((input, init) =>
      requestUrl(input).endsWith('/writers:renew')
        ? Promise.resolve(jsonResponse({ code: 'renewal_refused' }, 409))
        : server.fetch(input, init),
    );
    const { stores } = await bootOriginalCsiAuthority(server, fetchFn);
    try {
      await vi.advanceTimersByTimeAsync(500);
      await expect(stores.csiRetirement.joinWriter()).rejects.toBeInstanceOf(
        ManagedSessionStoreHttpError,
      );
      expect(server.sealCount).toBe(0);
    } finally {
      await stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('retries a saved cut through read-only status without acquiring or preparing a writer', async () => {
    const retirementId = randomUUID();
    const status = {
      format: 'qwen-csi-application-retirement/1',
      retirementId,
      stage: 'CUT',
      progressVersion: 3,
      frozenRequestSha256: 'a'.repeat(64),
      cutSha256: 'b'.repeat(64),
      finalizeReceiptSha256: null,
    };
    const fetchFn = vi.fn<typeof fetch>(async (input) =>
      jsonResponse(
        requestUrl(input).includes('/csi-retirement:finalize')
          ? {
              ...status,
              stage: 'DRAINED',
              progressVersion: 4,
              finalizeReceiptSha256: 'c'.repeat(64),
            }
          : status,
      ),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      await expect(
        stores.csiRetirement.complete(retirementId),
      ).resolves.toMatchObject({ stage: 'DRAINED' });
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(
        fetchFn.mock.calls.map(([input]) =>
          new URL(requestUrl(input)).pathname.split('/').at(-1),
        ),
      ).toEqual(['csi-retirement', 'csi-retirement:finalize']);
    } finally {
      await stores.stopLocal();
    }
  });

  it.each([
    ['FROZEN', 'CUT', 'frozenRequestSha256'],
    ['FROZEN', 'DRAINED', 'frozenRequestSha256'],
    ['CUT', 'DRAINED', 'frozenRequestSha256'],
    ['CUT', 'DRAINED', 'cutSha256'],
  ])(
    'refuses %s → %s when the saved %s changes',
    async (initialStage, nextStage, changedField) => {
      const retirementId = randomUUID();
      const initial = {
        format: 'qwen-csi-application-retirement/1',
        retirementId,
        stage: initialStage,
        progressVersion: initialStage === 'FROZEN' ? 2 : 3,
        frozenRequestSha256: 'a'.repeat(64),
        cutSha256: initialStage === 'FROZEN' ? null : 'b'.repeat(64),
        finalizeReceiptSha256: null,
      };
      const next = {
        ...initial,
        stage: nextStage,
        progressVersion: nextStage === 'CUT' ? 3 : 4,
        cutSha256: 'b'.repeat(64),
        finalizeReceiptSha256: nextStage === 'DRAINED' ? 'c'.repeat(64) : null,
        [changedField]: 'd'.repeat(64),
      };
      const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
        jsonResponse(
          init?.method === 'GET'
            ? initial
            : requestUrl(input).includes('/csi-retirement:cut')
              ? next
              : {
                  ...next,
                  stage: 'DRAINED',
                  progressVersion: 4,
                  finalizeReceiptSha256: 'c'.repeat(64),
                },
        ),
      );
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });
      try {
        await expect(
          stores.csiRetirement.complete(retirementId),
        ).rejects.toThrow('status changed its saved progress');
        expect(fetchFn).toHaveBeenCalledTimes(2);
        expect(fetchFn.mock.calls.map(([, init]) => init?.method)).toEqual([
          'GET',
          'POST',
        ]);
        expect(requestUrl(fetchFn.mock.calls[1]![0])).toContain(
          initialStage === 'FROZEN'
            ? '/csi-retirement:cut'
            : '/csi-retirement:finalize',
        );
      } finally {
        await stores.stopLocal();
      }
    },
  );

  it.each(['frozenRequestSha256', 'cutSha256'])(
    'refuses a final %s change after a matching cut response',
    async (changedField) => {
      const retirementId = randomUUID();
      const frozen = {
        format: 'qwen-csi-application-retirement/1',
        retirementId,
        stage: 'FROZEN',
        progressVersion: 2,
        frozenRequestSha256: 'a'.repeat(64),
        cutSha256: null,
        finalizeReceiptSha256: null,
      };
      const cut = {
        ...frozen,
        stage: 'CUT',
        progressVersion: 3,
        cutSha256: 'b'.repeat(64),
      };
      const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
        jsonResponse(
          init?.method === 'GET'
            ? frozen
            : requestUrl(input).includes('/csi-retirement:cut')
              ? cut
              : {
                  ...cut,
                  stage: 'DRAINED',
                  progressVersion: 4,
                  finalizeReceiptSha256: 'c'.repeat(64),
                  [changedField]: 'd'.repeat(64),
                },
        ),
      );
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });
      try {
        await expect(
          stores.csiRetirement.complete(retirementId),
        ).rejects.toThrow('status changed its saved progress');
        expect(fetchFn).toHaveBeenCalledTimes(3);
        expect(
          JSON.parse(String(fetchFn.mock.calls[1]![1]?.body)),
        ).toMatchObject({
          frozenRequestSha256: 'a'.repeat(64),
        });
        expect(
          JSON.parse(String(fetchFn.mock.calls[2]![1]?.body)),
        ).toMatchObject({
          cutSha256: 'b'.repeat(64),
        });
      } finally {
        await stores.stopLocal();
      }
    },
  );

  it.each([
    { stages: ['FROZEN', 'CUT', 'DRAINED'] },
    { stages: ['FROZEN', 'DRAINED'] },
    { stages: ['DRAINED'] },
  ])(
    'completes matching $stages without acquiring a writer',
    async ({ stages }) => {
      const retirementId = randomUUID();
      let index = 0;
      const fetchFn = vi.fn<typeof fetch>(async () => {
        const stage = stages[index++];
        return jsonResponse({
          format: 'qwen-csi-application-retirement/1',
          retirementId,
          stage,
          progressVersion:
            ['SETTLING', 'FROZEN', 'CUT', 'DRAINED'].indexOf(stage!) + 1,
          frozenRequestSha256: 'a'.repeat(64),
          cutSha256: stage === 'FROZEN' ? null : 'b'.repeat(64),
          finalizeReceiptSha256: stage === 'DRAINED' ? 'c'.repeat(64) : null,
        });
      });
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });
      try {
        await expect(
          stores.csiRetirement.complete(retirementId),
        ).resolves.toEqual({
          format: 'qwen-csi-application-retirement/1',
          retirementId,
          stage: 'DRAINED',
          progressVersion: 4,
          frozenRequestSha256: 'a'.repeat(64),
          cutSha256: 'b'.repeat(64),
          finalizeReceiptSha256: 'c'.repeat(64),
        });
        expect(fetchFn).toHaveBeenCalledTimes(stages.length);
        expect(
          fetchFn.mock.calls.map(([input]) =>
            new URL(requestUrl(input)).pathname.split('/').at(-1),
          ),
        ).toEqual(
          stages.length === 3
            ? [
                'csi-retirement',
                'csi-retirement:cut',
                'csi-retirement:finalize',
              ]
            : stages.length === 2
              ? ['csi-retirement', 'csi-retirement:cut']
              : ['csi-retirement'],
        );
        expect(fetchFn.mock.calls[0]![1]?.method).toBe('GET');
      } finally {
        await stores.stopLocal();
      }
    },
  );

  it('refuses backwards progress before another retirement command', async () => {
    const retirementId = randomUUID();
    const frozen = {
      format: 'qwen-csi-application-retirement/1',
      retirementId,
      stage: 'FROZEN',
      progressVersion: 2,
      frozenRequestSha256: 'a'.repeat(64),
      cutSha256: null,
      finalizeReceiptSha256: null,
    };
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) =>
      jsonResponse(
        init?.method === 'GET'
          ? frozen
          : {
              ...frozen,
              stage: 'SETTLING',
              progressVersion: 1,
              frozenRequestSha256: null,
            },
      ),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      await expect(stores.csiRetirement.complete(retirementId)).rejects.toThrow(
        'status changed its saved progress',
      );
      expect(fetchFn).toHaveBeenCalledTimes(2);
    } finally {
      await stores.stopLocal();
    }
  });

  it.each([
    ['SETTLING', 2],
    ['FROZEN', 1],
    ['CUT', 4],
    ['DRAINED', 3],
  ])(
    'refuses %s status at progress version %s before advancing',
    async (stage, progressVersion) => {
      const retirementId = randomUUID();
      const fetchFn = vi.fn<typeof fetch>(async () =>
        jsonResponse({
          format: 'qwen-csi-application-retirement/1',
          retirementId,
          stage,
          progressVersion,
          frozenRequestSha256: stage === 'SETTLING' ? null : 'a'.repeat(64),
          cutSha256: ['CUT', 'DRAINED'].includes(stage) ? 'b'.repeat(64) : null,
          finalizeReceiptSha256: stage === 'DRAINED' ? 'c'.repeat(64) : null,
        }),
      );
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });
      try {
        await expect(
          stores.csiRetirement.complete(retirementId),
        ).rejects.toThrow('progress is incomplete');
        expect(fetchFn).toHaveBeenCalledTimes(1);
        expect(fetchFn.mock.calls[0][1]?.method).toBe('GET');
      } finally {
        await stores.stopLocal();
      }
    },
  );

  async function bootStoresAndSession(
    server: FakeManagedSessionStore,
    requestTimeoutMs?: number,
  ): Promise<{
    stores: ReturnType<typeof createHttpManagedSessionStores>;
    session: Awaited<ReturnType<typeof openManagedSession>>;
  }> {
    const runtimeBaseDir = await mkdtemp(
      path.join(tmpdir(), 'managed-http-store-'),
    );
    temporaryDirectories.push(runtimeBaseDir);
    const transcriptPath = path.join(runtimeBaseDir, 'session.jsonl');
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: server.fetch,
      ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
    });
    const definitionRef = await stores.resourceStore.publish(
      'managed-session-definition',
      Buffer.from('{"model":"test"}', 'utf8'),
    );
    const rootSnapshotRef = await stores.resourceStore.publish(
      'managed-session-root-snapshot',
      Buffer.from('{"version":1,"messages":[]}', 'utf8'),
    );
    const session = await openManagedSession({
      runtimeBaseDir,
      sessionId: SESSION_KEY.sessionId,
      transcriptPath,
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'test',
      workerId: 'harness-a',
      activationLeaseDurationMs: 60_000,
      journalStore: stores.journalStore,
      resourceStore: stores.resourceStore,
      create: {
        definitionRef,
        rootSnapshotRef,
        createdBy: 'test',
      },
    });
    return { stores, session };
  }

  it.each([false, true])(
    'stamps a clean suspension seal with its wake projection (wakeDispatch=%s)',
    async (wakeDispatch) => {
      const server = new FakeManagedSessionStore();
      server.wakeDispatch = wakeDispatch;
      const { stores, session } = await bootStoresAndSession(server);
      expect(stores.supportsWakeDispatch()).toBe(wakeDispatch);
      await session.authority.close({ pending: true, dueAt: 1234 });
      expect(server.sealBodies.at(-1)?.['wake']).toEqual({
        revision: server.storedTransactions.length,
        pending: true,
        dueAt: 1234,
      });
    },
  );

  it('carries the action-parking capability and seal certificate', async () => {
    const server = new FakeManagedSessionStore();
    server.wakeDispatch = true;
    server.actionParking = true;
    server.actionParkIdleMs = 30_000;
    const { stores, session } = await bootStoresAndSession(server);
    expect(stores.supportsActionParking()).toBe(true);
    expect(stores.actionParkIdleMs?.()).toBe(30_000);
    await session.authority.close({
      pending: false,
      dueAt: 0,
      parkedTurn: { promptId: 'prompt-1', wakeAt: 2345, approvalRevision: 7 },
    });
    expect(server.sealBodies.at(-1)?.['wake']).toEqual({
      revision: server.storedTransactions.length,
      pending: false,
      dueAt: 0,
      parkedTurn: { promptId: 'prompt-1', wakeAt: 2345, approvalRevision: 7 },
    });
  });

  it('carries a park certificate beside a background hold', async () => {
    const server = new FakeManagedSessionStore();
    server.wakeDispatch = true;
    server.actionParking = true;
    const { stores, session } = await bootStoresAndSession(server);
    expect(stores.supportsBackgroundActionParking()).toBe(false);
    server.backgroundActionParking = true;
    await stores.assertWritable();
    expect(stores.supportsBackgroundActionParking()).toBe(true);
    await session.authority.close({
      pending: false,
      dueAt: 0,
      backgroundHeld: true,
      parkedTurn: { promptId: 'prompt-1', wakeAt: 2345 },
    });
    expect(server.sealBodies.at(-1)?.['wake']).toEqual({
      revision: server.storedTransactions.length,
      pending: false,
      dueAt: 0,
      backgroundHeld: true,
      parkedTurn: { promptId: 'prompt-1', wakeAt: 2345 },
    });
  });

  it("carries a wake-started Turn's park certificate with its wake claim", async () => {
    const server = new FakeManagedSessionStore();
    server.wakeDispatch = true;
    server.actionParking = true;
    const { stores, session } = await bootStoresAndSession(server);
    expect(stores.supportsWakeActionParking()).toBe(false);
    server.wakeActionParking = true;
    await stores.assertWritable();
    expect(stores.supportsWakeActionParking()).toBe(true);
    await session.authority.close({
      pending: true,
      dueAt: 2345,
      parkedTurn: {
        promptId: 'monitor-1:notify:1',
        wakeAt: 2345,
        owner: 'wake',
      },
    });
    expect(server.sealBodies.at(-1)?.['wake']).toEqual({
      revision: server.storedTransactions.length,
      pending: true,
      dueAt: 2345,
      parkedTurn: {
        promptId: 'monitor-1:notify:1',
        wakeAt: 2345,
        owner: 'wake',
      },
    });
  });

  it('sends no wake stamp on a bare seal', async () => {
    const server = new FakeManagedSessionStore();
    server.wakeDispatch = true;
    const { session } = await bootStoresAndSession(server);
    await session.authority.close();
    expect(server.sealBodies.at(-1)).not.toHaveProperty('wake');
  });

  it('refreshes grant capabilities on every ordinary writer renewal', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    try {
      expect(stores.supportsWakeDispatch()).toBe(false);
      expect(stores.supportsActionParking()).toBe(false);
      expect(stores.actionParkIdleMs?.()).toBeUndefined();
      server.wakeDispatch = true;
      server.actionParking = true;
      server.actionParkIdleMs = 45_000;
      await stores.assertWritable();
      expect(stores.supportsWakeDispatch()).toBe(true);
      expect(stores.supportsActionParking()).toBe(true);
      expect(stores.actionParkIdleMs?.()).toBe(45_000);
      server.wakeDispatch = false;
      server.actionParking = false;
      server.actionParkIdleMs = undefined;
      await stores.assertWritable();
      expect(stores.supportsWakeDispatch()).toBe(false);
      expect(stores.supportsActionParking()).toBe(false);
      expect(stores.actionParkIdleMs?.()).toBeUndefined();
    } finally {
      await session.close().catch(() => undefined);
    }
  });

  it('refreshes the suspension placement-release capability with the grant', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    try {
      expect(stores.supportsSuspensionPlacementRelease()).toBe(false);
      expect(stores.supportsStepHandOver()).toBe(false);
      server.suspensionPlacementRelease = true;
      server.stepHandOver = true;
      await stores.assertWritable();
      expect(stores.supportsSuspensionPlacementRelease()).toBe(true);
      expect(stores.supportsStepHandOver()).toBe(true);
      server.suspensionPlacementRelease = false;
      server.stepHandOver = false;
      await stores.assertWritable();
      expect(stores.supportsSuspensionPlacementRelease()).toBe(false);
      expect(stores.supportsStepHandOver()).toBe(false);
    } finally {
      await session.close().catch(() => undefined);
    }
  });

  it('refreshes the wake-dispatch capability on an activation renewal', async () => {
    const server = new FakeManagedSessionStore();
    server.activationLeaseRenewal = true;
    const { stores, authority } = await bootOriginalCsiAuthority(server);
    try {
      expect(stores.supportsWakeDispatch()).toBe(false);
      expect(stores.supportsActionParking()).toBe(false);
      server.wakeDispatch = true;
      server.actionParking = true;
      await authority.renewActivation({ leaseDurationMs: 60_000 });
      expect(stores.supportsWakeDispatch()).toBe(true);
      expect(stores.supportsActionParking()).toBe(true);
    } finally {
      await stores.stopLocal();
    }
  });

  it('commits model statistics', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    try {
      expect(stores.supportsModelDiagnostics()).toBe(true);
      await enableManagedSessionDiagnostics(session);
      await new ManagedHookActivationController(session).runTurn(
        'diagnostics-turn',
        async (scope) => {
          const complete = await scope.beginMainAttempt('model');
          await complete(true, []);
        },
      );
      const event = session.authority.lastEventOfKind('model.attempt')!;
      expect(event.payload['state']).toBe('output_committed');
    } finally {
      await session.close().catch(() => undefined);
    }
  });

  it('commits execution diagnostics', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    try {
      expect(stores.supportsExecutionDiagnostics()).toBe(true);
      await enableManagedExecutionDiagnostics(session);
      const record = {
        uuid: 'activity-request',
        parentUuid: null,
        sessionId: SESSION_KEY.sessionId,
        timestamp: new Date().toISOString(),
        type: 'assistant' as const,
        cwd: '/workspace',
        version: 'test',
        message: {
          role: 'model',
          parts: [
            { functionCall: { id: 'call', name: 'read_file', args: {} } },
          ],
        },
      };
      await session.sink.write(record);
      expect(
        session.authority.lastEventOfKind('message.committed')?.payload[
          'diagnosticsRef'
        ],
      ).toBeDefined();
    } finally {
      await session.close().catch(() => undefined);
    }
  });

  it('continues writing and cold restores after diagnostics commits', async () => {
    const server = new FakeManagedSessionStore();
    const first = await bootStoresAndSession(server);
    try {
      await enableManagedSessionDiagnostics(first.session);
      await new ManagedHookActivationController(first.session).runTurn(
        'diagnostics-before-promotion',
        async (scope) => {
          const complete = await scope.beginMainAttempt('model');
          await complete(true, []);
        },
      );
      await appendMessage(
        first.session,
        1,
        await first.session.resources.publish('managed-message', MESSAGE_BODY),
      );
    } finally {
      await first.session.close().catch(() => undefined);
    }
    const second = await bootStoresAndSession(server);
    try {
      await enableManagedSessionDiagnostics(second.session);
      expect(second.stores.supportsModelDiagnostics()).toBe(true);
      await appendMessage(
        second.session,
        2,
        await second.session.resources.publish('managed-message', MESSAGE_BODY),
      );
      expect(
        second.session.authority.lastEventOfKind('message.committed')?.payload[
          'messageId'
        ],
      ).toBe('m-2');
    } finally {
      await second.session.close();
    }
  });

  it('commits a bounded retraction through the recovery commit route', async () => {
    const server = new FakeManagedSessionStore();
    const { session } = await bootStoresAndSession(server);
    try {
      const before = server.commits.length;
      await session.authority.appendExecutionEvent(
        {
          operation: 'assistantRetract',
          commandId: 'bounded',
          sessionKey: SESSION_KEY,
          contentDigest: 'a'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'bounded',
          sessionKey: SESSION_KEY,
          kind: 'message.retracted',
          occurredAt: Date.now(),
          subject: {
            type: 'activation',
            scopeId: session.activation.activationId,
            ...session.activation,
          },
          payload: {
            messageId: 'message',
            turnId: 'turn',
            fromSequence: 1,
            sourceBootId: 'boot',
            sourceEventEpoch: 'epoch',
            throughSequence: 1,
          },
        }),
        { class: 'harness', activation: session.activation },
      );
      expect(server.commits.length).toBe(before + 1);
    } finally {
      await session.close().catch(() => undefined);
    }
  });

  // A committed message body must be the reader-facing record the cold
  // projection will replay: the commit-time fence refuses anything else.
  const MESSAGE_BODY = Buffer.from(
    JSON.stringify({
      uuid: 'rec-message-1',
      parentUuid: null,
      sessionId: SESSION_KEY.sessionId,
      timestamp: '2026-09-01T10:00:00.000Z',
      type: 'user',
      cwd: '/workspace',
      version: 'test',
      message: { role: 'user', parts: [{ text: 'hi' }] },
    }),
    'utf8',
  );

  async function appendMessage(
    session: Awaited<ReturnType<typeof openManagedSession>>,
    index: number,
    contentRef: ManagedSessionDurableRef,
    operation = 'message.commit',
  ): Promise<void> {
    await session.authority.appendExecutionEvent(
      {
        operation,
        commandId: `m-${index}`,
        sessionKey: SESSION_KEY,
        contentDigest: 'e'.repeat(64),
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: `message:m-${index}`,
        sessionKey: SESSION_KEY,
        kind: 'message.committed',
        occurredAt: index,
        subject: {
          type: 'activation',
          scopeId: session.activation.activationId,
          activationId: session.activation.activationId,
          epoch: session.activation.epoch,
        },
        payload: {
          messageId: `m-${index}`,
          role: 'user',
          contentRef,
          parentMessageId: index === 1 ? null : `m-${index - 1}`,
        },
      }),
      {
        class: 'harness',
        activation: session.activation,
      },
    );
  }

  it('verifies committed publication receipts with the scoped Session writer', async () => {
    const server = new FakeManagedSessionStore();
    const request = { executionCallId: 'execution-1', historyRevision: 7 };
    const verified = vi.fn();
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) => {
        const url = new URL(requestUrl(input));
        if (!url.pathname.endsWith('/receipts/verify'))
          return server.fetch(input, init);
        verified();
        expect(url.pathname).toBe(
          `/internal/managed-tool-publications/v1/sessions/${SESSION_KEY.sessionId}/receipts/verify`,
        );
        expect(url.searchParams.get('workspaceId')).toBe(
          SESSION_KEY.workspaceId,
        );
        const headers = new Headers(init?.headers);
        expect(headers.get('X-Qwen-Tenant-Id')).toBe(SESSION_KEY.tenantId);
        expect(headers.get('X-Qwen-Managed-Writer-Token')).toBe(TOKEN_A);
        expect(init?.method).toBe('POST');
        expect(JSON.parse(String(init?.body))).toEqual(request);
        return jsonResponse(request);
      },
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await expect(
        stores.publication.request('/receipts/verify', request),
      ).resolves.toEqual(request);
      expect(verified).toHaveBeenCalledOnce();
      await expect(
        stores.publication.request('/receipts/other', request),
      ).rejects.toThrow('owner path is invalid');
    } finally {
      await stores.close();
    }
  });

  it('refuses plaintext http on non-loopback hosts without an opt-in', () => {
    const options = {
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: (async () => jsonResponse({})) as typeof fetch,
    };
    for (const baseUrl of [
      'http://session-store.test',
      'http://203.0.113.10:8080',
      'http://[fd00::1]:8080',
      'http://127.example.com:8080',
    ]) {
      expect(() =>
        createHttpManagedSessionStores({ ...options, baseUrl }),
      ).toThrow(/plaintext HTTP/);
    }
    for (const baseUrl of [
      'http://127.0.0.1:8080',
      'http://127.1:8080',
      'http://localhost:8080',
      'http://broker.localhost',
      'http://[::1]:8080',
      'https://broker.example.com',
    ]) {
      expect(() =>
        createHttpManagedSessionStores({ ...options, baseUrl }),
      ).not.toThrow();
    }
    expect(() =>
      createHttpManagedSessionStores({
        ...options,
        baseUrl: 'http://session-store.test',
        allowInsecureHttp: true,
      }),
    ).not.toThrow();
  });

  it('scopes lifecycle authorization to the current claim and preserves writer identity', async () => {
    const server = new FakeManagedSessionStore();
    const observed: Array<{
      path: string;
      claim: string | null;
      operation: string | null;
    }> = [];
    const stores = createHttpManagedSessionStores({
      baseUrl: 'https://session-store.test',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) => {
        const url = new URL(requestUrl(input));
        if (!url.pathname.endsWith(':authorize'))
          return server.fetch(input, init);
        const headers = new Headers(init?.headers);
        expect(headers.get('X-Qwen-Managed-Writer-Token')).toBe(TOKEN_A);
        expect(JSON.parse(String(init?.body))).toMatchObject({
          workspaceId: SESSION_KEY.workspaceId,
          writerId: 'harness-a',
          writerGeneration: 1,
        });
        observed.push({
          path: url.pathname.split('/').at(-1)!,
          claim: headers.get('X-Qwen-Lifecycle-Claim-Generation'),
          operation: headers.get('X-Qwen-Lifecycle-Operation-Id'),
        });
        return jsonResponse({});
      },
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      stores.setLifecycleAuthority({
        operationId: 'delete-original',
        claimGeneration: 1,
      });
      await stores.authorizeLifecycle('delete');
      stores.setLifecycleAuthority({
        operationId: 'delete-original',
        claimGeneration: 2,
      });
      await stores.authorizeLifecycle();
      stores.setLifecycleAuthority();
      await stores.authorizeOrdinary();
      expect(observed).toEqual([
        {
          path: 'lifecycle:authorize',
          operation: 'delete-original',
          claim: '1',
        },
        {
          path: 'lifecycle:authorize',
          operation: 'delete-original',
          claim: '2',
        },
        { path: 'execution:authorize', operation: null, claim: null },
      ]);
    } finally {
      await stores.close();
    }
  });

  it('authorizes cleanup with the original expired or sealed writer without renewing it', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000, toFake: ['Date'] });
    const server = new FakeManagedSessionStore();
    const authorize = vi.fn();
    const stores = createHttpManagedSessionStores({
      baseUrl: 'https://session-store.test',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) => {
        const path = new URL(requestUrl(input)).pathname;
        if (path.endsWith('/writers:renew'))
          throw new Error('Original writer lease expired');
        if (path.endsWith('/lifecycle:authorize')) {
          authorize();
          expect(JSON.parse(String(init?.body))).toEqual({
            workspaceId: SESSION_KEY.workspaceId,
            writerId: 'harness-a',
            writerGeneration: 1,
          });
          const headers = new Headers(init?.headers);
          expect(headers.get('X-Qwen-Managed-Writer-Token')).toBe(TOKEN_A);
          expect(headers.get('X-Qwen-Lifecycle-Operation-Id')).toBe(
            'delete-original',
          );
          expect(headers.get('X-Qwen-Lifecycle-Claim-Generation')).toBe('2');
          return jsonResponse({});
        }
        return server.fetch(input, init);
      },
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      vi.setSystemTime(1_790_000_400_000);
      stores.setLifecycleAuthority({
        operationId: 'delete-original',
        claimGeneration: 2,
      });
      await stores.authorizeLifecycle();
      expect(authorize).toHaveBeenCalledTimes(1);
      await expect(stores.authorizeLifecycle('delete')).rejects.toThrow(
        'Original writer lease expired',
      );
      expect(authorize).toHaveBeenCalledTimes(1);
      await stores.close();
      await stores.authorizeLifecycle();
      expect(authorize).toHaveBeenCalledTimes(2);
      await expect(stores.authorizeLifecycle('delete')).rejects.toThrow(
        'writer is not active',
      );
      expect(authorize).toHaveBeenCalledTimes(2);
    } finally {
      await stores.close();
      vi.useRealTimers();
    }
  });

  it.each([
    ['ordinary', false],
    ['previous', false],
    ['same', false],
    ['ordinary', true],
  ] as const)(
    'rechecks a changed claim after an in-flight %s renewal (refused=%s)',
    async (previous, refused) => {
      const server = new FakeManagedSessionStore();
      const claims: Array<string | null> = [];
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const stores = createHttpManagedSessionStores({
        baseUrl: 'https://session-store.test',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn: async (input, init) => {
          if (requestUrl(input).endsWith('/writers:renew')) {
            const headers = new Headers(init?.headers);
            claims.push(headers.get('X-Qwen-Lifecycle-Claim-Generation'));
            if (claims.length === 1) await barrier;
            else if (refused)
              return jsonResponse(
                {
                  error: {
                    code: 'workspace_lifecycle_claim_fenced',
                    message: 'The lifecycle claim is fenced.',
                  },
                },
                409,
              );
          }
          return server.fetch(input, init);
        },
      });
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        if (previous !== 'ordinary')
          stores.setLifecycleAuthority({
            operationId: 'delete',
            claimGeneration: previous === 'same' ? 2 : 1,
          });
        const old = stores.assertWritable();
        await vi.waitFor(() => expect(claims).toHaveLength(1));
        stores.setLifecycleAuthority({
          operationId: 'delete',
          claimGeneration: 2,
        });
        const current = stores.assertWritable();
        release();
        await old;
        if (refused)
          await expect(current).rejects.toMatchObject({
            status: 409,
            remoteCode: 'workspace_lifecycle_claim_fenced',
          });
        else await current;
        expect(claims).toEqual(
          previous === 'same'
            ? ['2']
            : [previous === 'ordinary' ? null : '1', '2'],
        );
      } finally {
        release();
        await stores.close();
      }
    },
  );

  it('renews under a newly set claim when the in-flight ordinary renewal is fenced', async () => {
    const server = new FakeManagedSessionStore();
    const claims: Array<string | null> = [];
    const authorized: Array<string | null> = [];
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'https://session-store.test',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) => {
        if (requestUrl(input).endsWith('/writers:renew')) {
          const headers = new Headers(init?.headers);
          claims.push(headers.get('X-Qwen-Lifecycle-Claim-Generation'));
          if (claims.length === 1) {
            await barrier;
            // The close was admitted while this ordinary renewal was in
            // flight, so the store fences it on arrival.
            return jsonResponse(
              {
                error: {
                  code: 'workspace_lifecycle_claim_fenced',
                  message: 'Workspace lifecycle recovery is blocked.',
                },
              },
              409,
            );
          }
        }
        if (requestUrl(input).endsWith('/lifecycle:authorize')) {
          const headers = new Headers(init?.headers);
          authorized.push(headers.get('X-Qwen-Lifecycle-Claim-Generation'));
          return jsonResponse({});
        }
        return server.fetch(input, init);
      },
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      const ordinary = stores.assertWritable();
      await vi.waitFor(() => expect(claims).toHaveLength(1));
      stores.setLifecycleAuthority({
        operationId: 'close',
        claimGeneration: 1,
      });
      const lifecycle = stores.authorizeLifecycle('close');
      release();
      await expect(ordinary).rejects.toMatchObject({
        status: 409,
        remoteCode: 'workspace_lifecycle_claim_fenced',
      });
      await lifecycle;
      expect(claims).toEqual([null, '1']);
      expect(authorized).toEqual(['1']);
    } finally {
      release();
      await stores.close();
    }
  });

  it('publishes bounded tool output immediately under the original writer grant', async () => {
    const server = new FakeManagedSessionStore();
    let publication: Record<string, unknown> | undefined;
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) => {
        if (!requestUrl(input).endsWith('/tool-results:publish'))
          return server.fetch(input, init);
        expect(
          new Headers(init?.headers).get('X-Qwen-Managed-Writer-Token'),
        ).toBe(TOKEN_A);
        publication = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const { resourceId, kind, schemaVersion, byteLength, digest } =
          publication;
        return jsonResponse({
          resourceId,
          kind,
          schemaVersion,
          byteLength,
          digest,
        });
      },
    });
    await stores.journalStore.open({ sessionKey: SESSION_KEY });
    try {
      const bytes = Buffer.alloc(1024 * 1024, 0x91);
      const ref = await stores.toolResultResources.publish(
        'managed-tool-result-content',
        bytes,
        'segment-id',
      );
      expect(publication).toMatchObject({
        resourceId: 'segment-id',
        workspaceId: SESSION_KEY.workspaceId,
        writerId: 'harness-a',
        writerGeneration: 1,
        byteLength: bytes.length,
        bytesBase64: bytes.toString('base64'),
      });
      expect(ref.byteLength).toBe(bytes.length);
      expect(server.commits).toHaveLength(0);
      // Over-cap resources externalize over the OSS routes under the same
      // writer grant instead of rejecting; the cold reads below prove the
      // bytes landed server-side without a journal commit.
      const ordinary = await stores.resourceStore.publish('ordinary', bytes);
      expect(ordinary.byteLength).toBe(bytes.length);
      expect((await stores.toolResultResources.read(ordinary)).byteLength).toBe(
        bytes.length,
      );
      const checkpoint = await stores.resourceStore.publish(
        'managed-checkpoint',
        Buffer.alloc(MANAGED_SESSION_LIMITS.maxEventBytes, 0x61),
      );
      expect((await stores.resourceStore.read(checkpoint)).byteLength).toBe(
        MANAGED_SESSION_LIMITS.maxEventBytes,
      );
      const oversizedCheckpoint = await stores.resourceStore.publish(
        'managed-checkpoint',
        Buffer.alloc(MANAGED_SESSION_LIMITS.maxEventBytes + 1),
      );
      expect(oversizedCheckpoint.byteLength).toBe(
        MANAGED_SESSION_LIMITS.maxEventBytes + 1,
      );
      expect(
        (await stores.toolResultResources.read(oversizedCheckpoint)).byteLength,
      ).toBe(MANAGED_SESSION_LIMITS.maxEventBytes + 1);
      const attachment = await stores.resourceStore.publish(
        'managed-input',
        Buffer.alloc(7 * 1024 * 1024, 0x61),
      );
      expect((await stores.resourceStore.read(attachment)).byteLength).toBe(
        7 * 1024 * 1024,
      );
      const oversizedInput = await stores.resourceStore.publish(
        'managed-input',
        Buffer.alloc(8 * 1024 * 1024 + 1),
      );
      expect(oversizedInput.byteLength).toBe(8 * 1024 * 1024 + 1);
      expect(
        (await stores.toolResultResources.read(oversizedInput)).byteLength,
      ).toBe(8 * 1024 * 1024 + 1);
      const snapshot = await stores.resourceStore.publish(
        'hosted-model-request',
        Buffer.alloc(9 * 1024 * 1024, 0x61),
      );
      expect((await stores.resourceStore.read(snapshot)).byteLength).toBe(
        9 * 1024 * 1024,
      );
      const oversizedSnapshot = await stores.resourceStore.publish(
        'hosted-model-request',
        Buffer.alloc(32 * 1024 * 1024 + 1),
      );
      expect(oversizedSnapshot.byteLength).toBe(32 * 1024 * 1024 + 1);
      expect(
        (await stores.toolResultResources.read(oversizedSnapshot)).byteLength,
      ).toBe(32 * 1024 * 1024 + 1);
      expect(server.commits).toHaveLength(0);
      await expect(
        stores.toolResultResources.publish('ordinary', bytes),
      ).rejects.toThrow('Unsupported');
      await expect(
        stores.toolResultResources.publish(
          'managed-tool-result-content',
          Buffer.alloc(bytes.length + 1),
        ),
      ).rejects.toThrow('Unsupported');
      await stores.assertWritable();
      expect(
        server.fetch.mock.calls.some(([input]) =>
          requestUrl(input).endsWith('/writers:renew'),
        ),
      ).toBe(true);
    } finally {
      await stores.close();
    }
  });

  it('refuses a changed durable publication receipt rather than staging it', async () => {
    const server = new FakeManagedSessionStore();
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) => {
        if (!requestUrl(input).endsWith('/tool-results:publish'))
          return server.fetch(input, init);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({
          resourceId: 'other',
          kind: body['kind'],
          schemaVersion: 1,
          byteLength: body['byteLength'],
          digest: body['digest'],
        });
      },
    });
    await stores.journalStore.open({ sessionKey: SESSION_KEY });
    try {
      await expect(
        stores.toolResultResources.publish(
          'managed-tool-result-content',
          Buffer.from('bytes'),
          'original',
        ),
      ).rejects.toThrow('different metadata');
      expect(server.commits).toHaveLength(0);
    } finally {
      await stores.close();
    }
  });

  it('retries a busy receipt commit with the original transaction', async () => {
    const server = new FakeManagedSessionStore();
    const runtimeBaseDir = await mkdtemp(
      path.join(tmpdir(), 'managed-http-store-'),
    );
    temporaryDirectories.push(runtimeBaseDir);
    const requests: Array<Record<string, unknown>> = [];
    let outcomeRef: ManagedSessionDurableRef;
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) => {
        if (!new URL(requestUrl(input)).pathname.endsWith('/receipts/commit'))
          return server.fetch(input, init);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requests.push(body);
        if (requests.length === 1)
          return jsonResponse(
            { error: { code: 'managed_tool_publication_busy' } },
            429,
          );
        const committed = await server.fetch(
          `http://127.0.0.1:8080/internal/managed-session-store/v1/sessions/${SESSION_KEY.sessionId}/transactions:commit`,
          init,
        );
        return jsonResponse({
          ...(await committed.json()),
          historyRevision: body['lastSequence'],
          toolOutcomeRef: outcomeRef,
        });
      },
    });
    const definitionRef = await stores.resourceStore.publish(
      'managed-session-definition',
      Buffer.from('{}'),
    );
    const rootSnapshotRef = await stores.resourceStore.publish(
      'managed-session-root-snapshot',
      Buffer.from('{}'),
    );
    const session = await openManagedSession({
      runtimeBaseDir,
      sessionId: SESSION_KEY.sessionId,
      transcriptPath: path.join(runtimeBaseDir, 'session.jsonl'),
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'test',
      workerId: 'harness-a',
      activationLeaseDurationMs: 60_000,
      journalStore: stores.journalStore,
      resourceStore: stores.resourceStore,
      create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
    });
    try {
      outcomeRef = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}'),
      );
      stores.publication.rememberAdmission('publication-a', outcomeRef);
      await session.authority.appendExecutionEvent(
        {
          operation: 'recordToolResult',
          commandId: 'receipt-a',
          sessionKey: SESSION_KEY,
          contentDigest: 'a'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'receipt:a',
          sessionKey: SESSION_KEY,
          kind: 'tool.receipt',
          occurredAt: 1,
          payload: {
            executionCallId: 'execution-a',
            toolOutcomeRef: outcomeRef,
            resultRef: null,
            resources: [],
            historyRevision: sequence,
          },
        }),
        { class: 'trusted_entry' },
      );
      expect(requests).toHaveLength(2);
      expect(requests[1]).toEqual(requests[0]);
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'recordToolResult',
        ),
      ).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  it.each([
    // The first refusal lands ~200 ms before the shared budget ends. A gate
    // that infers the spend from wall-clock time alone throws here and the
    // second fetch never happens (#13800 R2-2).
    ['a contended refusal near the deadline', 'contended'],
    // A stall that alone burns the whole request budget used to leave the
    // earned restart with an already-expired timeout (#13800 R2-2).
    ['a first attempt that stalls until its deadline', 'stall'],
  ] as const)(
    'restarts a publication commit after %s',
    async (_label, firstAttempt) => {
      const server = new FakeManagedSessionStore();
      const runtimeBaseDir = await mkdtemp(
        path.join(tmpdir(), 'managed-http-store-'),
      );
      temporaryDirectories.push(runtimeBaseDir);
      const requests: Array<Record<string, unknown>> = [];
      let outcomeRef: ManagedSessionDurableRef;
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        requestTimeoutMs: 1_200,
        fetchFn: async (input, init) => {
          if (!new URL(requestUrl(input)).pathname.endsWith('/receipts/commit'))
            return server.fetch(input, init);
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          requests.push(body);
          if (requests.length === 1) {
            if (firstAttempt === 'stall') {
              // Never answers: only the request's own timeout ends it.
              await abortableDelay(60_000, init?.signal);
            }
            await abortableDelay(1_000, init?.signal);
            return jsonResponse(
              { error: { code: 'tenant_guard_contended', message: 'held' } },
              503,
            );
          }
          // The restart honours its signal like a real fetch, so one issued
          // with the spent shared deadline as its timeout aborts before this
          // answer arrives.
          await abortableDelay(100, init?.signal);
          const committed = await server.fetch(
            `http://127.0.0.1:8080/internal/managed-session-store/v1/sessions/${SESSION_KEY.sessionId}/transactions:commit`,
            init,
          );
          return jsonResponse({
            ...(await committed.json()),
            historyRevision: body['lastSequence'],
            toolOutcomeRef: outcomeRef,
          });
        },
      });
      const definitionRef = await stores.resourceStore.publish(
        'managed-session-definition',
        Buffer.from('{}'),
      );
      const rootSnapshotRef = await stores.resourceStore.publish(
        'managed-session-root-snapshot',
        Buffer.from('{}'),
      );
      const session = await openManagedSession({
        runtimeBaseDir,
        sessionId: SESSION_KEY.sessionId,
        transcriptPath: path.join(runtimeBaseDir, 'session.jsonl'),
        sessionKey: SESSION_KEY,
        cwd: '/workspace',
        version: 'test',
        workerId: 'harness-a',
        activationLeaseDurationMs: 60_000,
        journalStore: stores.journalStore,
        resourceStore: stores.resourceStore,
        create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
      });
      try {
        outcomeRef = await session.resources.publish(
          'managed-tool-outcome',
          Buffer.from('{}'),
        );
        stores.publication.rememberAdmission('publication-a', outcomeRef);
        await session.authority.appendExecutionEvent(
          {
            operation: 'recordToolResult',
            commandId: 'receipt-a',
            sessionKey: SESSION_KEY,
            contentDigest: 'a'.repeat(64),
          },
          (sequence) => ({
            v: 1,
            sequence,
            eventId: 'receipt:a',
            sessionKey: SESSION_KEY,
            kind: 'tool.receipt',
            occurredAt: 1,
            payload: {
              executionCallId: 'execution-a',
              toolOutcomeRef: outcomeRef,
              resultRef: null,
              resources: [],
              historyRevision: sequence,
            },
          }),
          { class: 'trusted_entry' },
        );
        expect(requests).toHaveLength(2);
        expect(requests[1]).toEqual(requests[0]);
        expect(
          server.commits.filter(
            (commit) => commit['operation'] === 'recordToolResult',
          ),
        ).toHaveLength(1);
      } finally {
        await session.close();
      }
    },
  );

  it.each([
    'uncommitted-503',
    'lost-commit-response',
    'lost-response-body',
    'permanent-409',
    'exhausted-503',
    'changed-receipt',
    'invalid-json',
    'lifecycle-403',
    'lifecycle-409',
    'uncertain-lifecycle-403',
    'ordinary-lifecycle-409',
    'uncertain-ordinary-lifecycle-409',
  ])(
    'preserves activation transaction identity and failure fencing after %s',
    async (failure) => {
      const server = new FakeManagedSessionStore();
      const runtimeBaseDir = await mkdtemp(
        path.join(tmpdir(), 'managed-http-store-'),
      );
      temporaryDirectories.push(runtimeBaseDir);
      const requests: string[] = [];
      const recoverable =
        failure === 'uncommitted-503' ||
        failure === 'lost-commit-response' ||
        failure === 'lost-response-body';
      const refused =
        failure === 'lifecycle-403' ||
        failure === 'lifecycle-409' ||
        failure === 'ordinary-lifecycle-409';
      const ordinaryLifecycle = failure.includes('ordinary-lifecycle-409');
      const uncertainLifecycle =
        failure === 'uncertain-lifecycle-403' ||
        failure === 'uncertain-ordinary-lifecycle-409';
      let armed = false;
      let replay: unknown;
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn: async (input, init) => {
          if (armed && requestUrl(input).endsWith('/transactions:commit')) {
            const body = JSON.parse(String(init?.body)) as Record<
              string,
              unknown
            >;
            if (body['operation'] === 'installActivation') {
              requests.push(String(init?.body));
              if (ordinaryLifecycle)
                expect(
                  new Headers(init?.headers).has(
                    'X-Qwen-Lifecycle-Operation-Id',
                  ),
                ).toBe(false);
              if (refused || uncertainLifecycle)
                return jsonResponse(
                  {
                    error: {
                      message: 'Lifecycle authorization revoked',
                      code: ordinaryLifecycle
                        ? 'workspace_lifecycle_admission_closed'
                        : failure === 'lifecycle-409'
                          ? 'workspace_lifecycle_authorization_revoked'
                          : 'workspace_access_denied',
                    },
                  },
                  uncertainLifecycle && requests.length === 1
                    ? 503
                    : ordinaryLifecycle || failure === 'lifecycle-409'
                      ? 409
                      : 403,
                );
              if (failure === 'permanent-409' || failure === 'exhausted-503')
                return jsonResponse(
                  { error: { code: 'commit_rejected' } },
                  failure === 'permanent-409' ? 409 : 503,
                );
              if (failure === 'changed-receipt') {
                const receipt = (await (
                  await server.fetch(input, init)
                ).json()) as Record<string, unknown>;
                return jsonResponse({ ...receipt, transactionId: 'different' });
              }
              if (failure === 'invalid-json')
                return new Response('{', {
                  headers: { 'Cache-Control': 'no-store' },
                });
              if (requests.length === 1) {
                if (failure === 'uncommitted-503')
                  return jsonResponse(
                    { error: { code: 'temporary_failure' } },
                    503,
                  );
                replay = await (await server.fetch(input, init)).json();
                if (failure === 'lost-response-body')
                  return new Response(
                    new ReadableStream({
                      start(controller) {
                        controller.error(
                          new TypeError('Response stream terminated'),
                        );
                      },
                    }),
                    { headers: { 'Cache-Control': 'no-store' } },
                  );
                throw new TypeError('Commit response lost');
              }
              armed = false;
              if (replay !== undefined) return jsonResponse(replay);
            }
          }
          return server.fetch(input, init);
        },
      });
      const definitionRef = await stores.resourceStore.publish(
        'managed-session-definition',
        Buffer.from('{}'),
      );
      const rootSnapshotRef = await stores.resourceStore.publish(
        'managed-session-root-snapshot',
        Buffer.from('{}'),
      );
      const session = await openManagedSession({
        runtimeBaseDir,
        sessionId: SESSION_KEY.sessionId,
        transcriptPath: path.join(runtimeBaseDir, 'session.jsonl'),
        sessionKey: SESSION_KEY,
        cwd: '/workspace',
        version: 'test',
        workerId: 'harness-a',
        activationLeaseDurationMs: 60_000,
        journalStore: stores.journalStore,
        resourceStore: stores.resourceStore,
        create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
      });
      try {
        if ((refused || uncertainLifecycle) && !ordinaryLifecycle)
          stores.setLifecycleAuthority({
            operationId: 'lifecycle',
            claimGeneration: 1,
          });
        armed = true;
        const controller = new ManagedHookActivationController(session);
        const run = vi.fn(async () => 'completed');
        const operation = controller.runHookOperation(
          {
            operationId: 'notification',
            occurrenceId: 'notification',
            originTurnId: null,
          },
          run,
        );
        if (recoverable) {
          await expect(operation).resolves.toBe('completed');
          expect(run).toHaveBeenCalledOnce();
          expect(requests).toHaveLength(2);
          const transaction = JSON.parse(requests[0]) as Record<
            string,
            unknown
          >;
          expect(
            server.commits.filter(
              (commit) =>
                commit['transactionId'] === transaction['transactionId'],
            ),
          ).toHaveLength(1);
          expect(session.authority.writesStopped).toBe(false);
          expect(session.authority.currentActivation).toMatchObject({
            ...session.activation,
            phase: 'active',
            epoch: 3,
          });
          expect(session.authority.currentActivationSubject?.type).not.toBe(
            'hook_operation',
          );
          await expect(
            controller.runTurn('next-turn', async () => 'accepted'),
          ).resolves.toBe('accepted');
        } else if (refused) {
          await expect(operation).rejects.toThrow();
          expect(run).not.toHaveBeenCalled();
          expect(requests).toHaveLength(2);
          expect(JSON.parse(requests[1])).toMatchObject({
            firstSequence: JSON.parse(requests[0]).firstSequence,
            previousCommitDigest: JSON.parse(requests[0]).previousCommitDigest,
          });
          expect(session.authority.writesStopped).toBe(false);
          armed = false;
          if (ordinaryLifecycle)
            stores.setLifecycleAuthority({
              operationId: 'lifecycle',
              claimGeneration: 1,
            });
          await expect(
            controller.runHookOperation(
              {
                operationId: 'notification-retry',
                occurrenceId: 'notification-retry',
                originTurnId: null,
              },
              run,
            ),
          ).resolves.toBe('completed');
          expect(run).toHaveBeenCalledOnce();
        } else if (failure === 'exhausted-503') {
          await expect(operation).rejects.toThrow(
            'session log append outcome is unknown',
          );
          expect(run).not.toHaveBeenCalled();
          expect(requests).toHaveLength(9);
          const restoresBefore = server.fetch.mock.calls.filter(([input]) =>
            requestUrl(input).includes('/restore'),
          ).length;
          expect(restoresBefore).toBeGreaterThanOrEqual(2);
          expect(session.authority.writesStopped).toBe(false);
          armed = false;
          await expect(
            controller.runHookOperation(
              {
                operationId: 'notification',
                occurrenceId: 'notification',
                originTurnId: null,
              },
              run,
            ),
          ).resolves.toBe('completed');
          expect(run).toHaveBeenCalledOnce();
          expect(
            server.fetch.mock.calls.filter(([input]) =>
              requestUrl(input).includes('/restore'),
            ).length,
          ).toBeGreaterThan(restoresBefore);
          expect(session.authority.currentActivation?.epoch).toBe(4);
        } else {
          await expect(operation).rejects.toThrow('writes stopped');
          expect(run).not.toHaveBeenCalled();
          expect(requests).toHaveLength(uncertainLifecycle ? 2 : 1);
          expect(session.authority.writesStopped).toBe(true);
          await expect(controller.runTurn('next-turn', run)).rejects.toThrow(
            'current Session activation',
          );
        }
        if (!refused)
          expect(requests.every((body) => body === requests[0])).toBe(true);
      } finally {
        armed = false;
        await session.close();
      }
    },
  );

  it('commits staged resources and restores without a local transcript', async () => {
    const server = new FakeManagedSessionStore();
    const runtimeBaseDir = await mkdtemp(
      path.join(tmpdir(), 'managed-http-store-'),
    );
    temporaryDirectories.push(runtimeBaseDir);
    const transcriptPath = path.join(runtimeBaseDir, 'session.jsonl');
    const firstStores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: server.fetch,
    });
    const definitionRef = await firstStores.resourceStore.publish(
      'managed-session-definition',
      Buffer.from('{"model":"test"}', 'utf8'),
    );
    const rootSnapshotRef = await firstStores.resourceStore.publish(
      'managed-session-root-snapshot',
      Buffer.from('{"version":1,"messages":[]}', 'utf8'),
    );

    const first = await openManagedSession({
      runtimeBaseDir,
      sessionId: SESSION_KEY.sessionId,
      transcriptPath,
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'test',
      workerId: 'harness-a',
      activationLeaseDurationMs: 60_000,
      journalStore: firstStores.journalStore,
      resourceStore: firstStores.resourceStore,
      create: {
        definitionRef,
        rootSnapshotRef,
        createdBy: 'test',
      },
    });

    expect(server.commits[0]).toMatchObject({
      expectedJournalRevision: 0,
      expectedCommittedSequence: 0,
      operation: 'session.create',
      firstSequence: 0,
      lastSequence: 0,
      eventCount: 0,
      activationEpoch: 0,
      recordCount: 2,
    });
    expect(server.commits[0]?.['resources']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resourceId: definitionRef.resourceId,
          bytesBase64: Buffer.from('{"model":"test"}').toString('base64'),
        }),
        expect.objectContaining({
          resourceId: rootSnapshotRef.resourceId,
          bytesBase64: Buffer.from('{"version":1,"messages":[]}').toString(
            'base64',
          ),
        }),
      ]),
    );
    expect(server.commits[1]).toMatchObject({
      expectedJournalRevision: 1,
      expectedCommittedSequence: 0,
      operation: 'installActivation',
      firstSequence: 1,
      lastSequence: 1,
      eventCount: 1,
      activationEpoch: 1,
      recordCount: 2,
    });
    const genesisRecords = Buffer.from(
      String(server.commits[0]?.['recordBytesBase64']),
      'base64',
    )
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as unknown);
    const foreignHeader = genesisRecords[1] as {
      managedSession: { sessionKey: { sessionId: string } };
    };
    foreignHeader.managedSession.sessionKey.sessionId =
      '550e8400-e29b-41d4-a716-446655440001';
    const firstJournal = await firstStores.journalStore.open({
      sessionKey: SESSION_KEY,
    });
    await expect(
      firstJournal.appendTransaction(genesisRecords),
    ).rejects.toThrow(/different session/);
    expect(server.commits).toHaveLength(2);
    foreignHeader.managedSession.sessionKey.sessionId = SESSION_KEY.sessionId;
    (foreignHeader as unknown as { sessionId: string }).sessionId =
      '550e8400-e29b-41d4-a716-446655440001';
    await expect(
      firstJournal.appendTransaction(genesisRecords),
    ).rejects.toThrow(/different session/);
    expect(server.commits).toHaveLength(2);
    const record = {
      uuid: 'record-user-1',
      parentUuid: null,
      sessionId: SESSION_KEY.sessionId,
      timestamp: '2026-09-22T00:00:00.000Z',
      type: 'user' as const,
      cwd: '/workspace',
      version: 'test',
      message: { role: 'user' as const, parts: [{ text: 'restore me' }] },
    };
    await new ManagedSessionMessageProjection(
      first.authority,
      first.resources,
    ).commit(
      {
        operation: 'message.commit',
        commandId: 'message-1',
        sessionKey: SESSION_KEY,
        contentDigest: 'c'.repeat(64),
      },
      { record },
      {
        class: 'harness',
        activation: first.activation,
      },
    );
    const messageCommitCount = server.commits.length;
    const foreignEventRecords = Buffer.from(
      String(server.commits.at(-1)?.['recordBytesBase64']),
      'base64',
    )
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as unknown);
    const foreignEvent = foreignEventRecords[0] as {
      managedSession: { sessionKey: { tenantId: string } };
    };
    foreignEvent.managedSession.sessionKey.tenantId = 'tenant-b';
    await expect(
      firstJournal.appendTransaction(foreignEventRecords),
    ).rejects.toThrow(/different session/);
    expect(server.commits).toHaveLength(messageCommitCount);
    await expect(stat(transcriptPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    await first.close();
    const committedBeforeRestore = server.commits.length;
    const secondStores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-b',
      writerToken: TOKEN_B,
      fetchFn: server.fetch,
    });
    const [reader, repeatedReader] = await Promise.all([
      secondStores.journalStore.open({ sessionKey: SESSION_KEY }),
      secondStores.journalStore.open({ sessionKey: SESSION_KEY }),
    ]);
    expect(repeatedReader).toBe(reader);
    const scan = await reader.read();
    await expect(
      projectManagedSessionRecords({
        scan,
        resources: secondStores.resourceStore,
      }),
    ).resolves.toEqual([record]);
    const restored = await openManagedSession({
      runtimeBaseDir,
      sessionId: SESSION_KEY.sessionId,
      transcriptPath,
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'test',
      workerId: 'harness-b',
      activationLeaseDurationMs: 60_000,
      journalStore: secondStores.journalStore,
      resourceStore: secondStores.resourceStore,
    });

    expect(server.transactionReads).toBeGreaterThan(0);
    expect(server.commits).toHaveLength(committedBeforeRestore + 1);
    expect(server.commits.at(-1)).toMatchObject({
      operation: 'installActivation',
      activationEpoch: 2,
    });
    expect(restored.activation.epoch).toBe(2);
    expect(await restored.authority.restoreBundle()).toMatchObject({
      sessionKey: SESSION_KEY,
      recoveryStatus: 'ok',
    });
    await restored.close();
  });

  it('commits Action input before a checkpoint without uploading unrelated staged input', async () => {
    const server = new FakeManagedSessionStore();
    const runtimeBaseDir = await mkdtemp(
      path.join(tmpdir(), 'managed-action-input-'),
    );
    temporaryDirectories.push(runtimeBaseDir);
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: server.fetch,
    });
    const definitionRef = await stores.resourceStore.publish(
      'managed-session-definition',
      Buffer.from('{}'),
    );
    const rootSnapshotRef = await stores.resourceStore.publish(
      'managed-session-root-snapshot',
      Buffer.from('{}'),
    );
    const session = await openManagedSession({
      runtimeBaseDir,
      sessionId: SESSION_KEY.sessionId,
      transcriptPath: path.join(runtimeBaseDir, 'session.jsonl'),
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'test',
      workerId: 'harness-a',
      activationLeaseDurationMs: 60_000,
      journalStore: stores.journalStore,
      resourceStore: stores.resourceStore,
      create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
    });
    try {
      const inputRef = await session.resources.publish(
        'managed-tool-input',
        Buffer.from('{"input":"approved"}'),
      );
      const unrelated = await session.resources.publish(
        'managed-tool-input',
        Buffer.from('{"input":"unrelated"}'),
      );
      const optionsRef = await session.resources.publish(
        'managed-action-options',
        Buffer.from(JSON.stringify({ v: 2, inputRef })),
      );
      await session.authority.requestToolAction(
        {
          operation: 'requestToolAction',
          commandId: 'approval-first',
          sessionKey: SESSION_KEY,
          contentDigest: 'a'.repeat(64),
        },
        {
          requestId: 'approval-first',
          kind: 'permission',
          inputRevision: 1,
          optionsRef,
        },
        { class: 'harness', activation: session.activation },
      );
      expect(session.authority.latestCheckpoint).toBeUndefined();
      const resources = server.commits.at(-1)!['resources'] as Array<{
        resourceId: string;
        bytesBase64?: string;
      }>;
      expect(resources.map(({ resourceId }) => resourceId).sort()).toEqual(
        [optionsRef.resourceId, inputRef.resourceId].sort(),
      );
      expect(
        resources.find(({ resourceId }) => resourceId === inputRef.resourceId)
          ?.bytesBase64,
      ).toBe(Buffer.from('{"input":"approved"}').toString('base64'));
      expect(
        resources.some(({ resourceId }) => resourceId === unrelated.resourceId),
      ).toBe(false);

      // The read-only snapshot inspector walks the same options -> input edge.
      // Without it the committed input is enumerated but never referenced, so
      // restoring a Session that raised a native approval would fail closed.
      const snapshotResources = new Map<
        string,
        {
          ref: ManagedSessionDurableRef;
          bytesBase64: string;
          referencedRevisions: number[];
        }
      >();
      for (const [index, commit] of server.commits.entries()) {
        for (const raw of commit['resources'] as ManagedSessionDurableRef[]) {
          const ref = {
            resourceId: raw.resourceId,
            kind: raw.kind,
            schemaVersion: raw.schemaVersion,
            byteLength: raw.byteLength,
            digest: raw.digest,
          };
          const resource = snapshotResources.get(ref.resourceId) ?? {
            ref,
            bytesBase64: (await session.resources.read(ref)).toString('base64'),
            referencedRevisions: [],
          };
          resource.referencedRevisions.push(index + 1);
          snapshotResources.set(ref.resourceId, resource);
        }
      }
      const transactions = server.commits.map((commit, index) => ({
        ...commit,
        journalRevision: index + 1,
        recordEncoding: 'identity',
        byteLength: Buffer.from(String(commit['recordBytesBase64']), 'base64')
          .length,
      }));
      const snapshot = readOnlyManagedSessionSnapshot({
        format: 'qwen-csi-receipt-checkpoint-snapshot/1',
        sessionKey: SESSION_KEY,
        head: {
          state: 'ACTIVE',
          writerGeneration: 1,
          journalRevision: transactions.length,
          committedSequence: session.authority.committedSequence,
          lastCommitDigest: session.authority.commitProof.committedPrefixHash,
          activationEpoch: session.activation.epoch,
          latestCheckpointResourceId: null,
          compactedThroughRevision: 0,
          recoveryStatus: 'READY',
          recoveryDetailCode: null,
        },
        transactions,
        resources: [...snapshotResources.values()],
      });
      await expect(snapshot.resources.read(inputRef)).resolves.toEqual(
        Buffer.from('{"input":"approved"}'),
      );
      await expect(snapshot.resources.read(unrelated)).rejects.toThrow(
        'Managed Session Store: snapshot resource is missing.',
      );
    } finally {
      await session.close();
    }
  });

  it('commits only checkpoint resources and their dependencies for a cold owner', async () => {
    const server = new FakeManagedSessionStore();
    const runtimeBaseDir = await mkdtemp(
      path.join(tmpdir(), 'managed-http-store-'),
    );

    temporaryDirectories.push(runtimeBaseDir);
    const transcriptPath = path.join(runtimeBaseDir, 'session.jsonl');
    const firstStores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: server.fetch,
    });
    const definitionRef = await firstStores.resourceStore.publish(
      'managed-session-definition',
      Buffer.from('{"model":"test"}', 'utf8'),
    );
    const rootSnapshotRef = await firstStores.resourceStore.publish(
      'managed-session-root-snapshot',
      Buffer.from('{"version":1,"messages":[]}', 'utf8'),
    );

    const first = await openManagedSession({
      runtimeBaseDir,
      sessionId: SESSION_KEY.sessionId,
      transcriptPath,
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'test',
      workerId: 'harness-a',
      activationLeaseDurationMs: 60_000,
      journalStore: firstStores.journalStore,
      resourceStore: firstStores.resourceStore,
      create: {
        definitionRef,
        rootSnapshotRef,
        createdBy: 'test',
      },
    });

    const historyBytes = Buffer.from(
      '[{"role":"user","parts":[{"text":"earlier context"}]}]',
    );
    const historyRef = await first.resources.publish(
      'managed-api-history',
      historyBytes,
    );
    const unusedRef = await first.resources.publish(
      'managed-api-history',
      Buffer.from('[]'),
    );
    const checkpoint = createInitialHarnessCheckpoint({
      sessionKey: SESSION_KEY,
      checkpointId: 'ckpt-2',
      coveredSequence: 1,
      activationId: first.activation.activationId,
      turnId: null,
      promptId: null,
      definitionRevision: definitionRef.resourceId,
      configRevision: rootSnapshotRef.resourceId,
      inputDigest: definitionRef.digest,
      previousCheckpointId: null,
    });
    const state = encodeHarnessCheckpointV1({
      ...checkpoint,
      resume: { ...checkpoint.resume, apiHistoryRef: historyRef },
    });
    await first.authority.commitCheckpoint(
      {
        operation: 'commitCheckpoint',
        commandId: 'test-checkpoint',
        sessionKey: SESSION_KEY,
        contentDigest: 'c'.repeat(64),
      },
      { state, boundary: null },
      { class: 'harness', activation: first.activation },
    );
    const checkpointRef = first.authority.latestCheckpoint!.stateRef;
    const committedResources = server.commits.at(-1)!['resources'] as Array<{
      resourceId: string;
    }>;
    expect(
      committedResources.map(({ resourceId }) => resourceId).sort(),
    ).toEqual([checkpointRef.resourceId, historyRef.resourceId].sort());
    // The turn.settled fence reads the result body back, so the event must
    // carry a genuine reader-facing record; the old checkpoint rides in
    // pendingOwnersRef to prove a later commit ships a previously committed
    // resource.
    const turnResultRef = await first.resources.publish(
      'managed-turn-result',
      Buffer.from(
        JSON.stringify({
          uuid: 'record-turn-old-root',
          parentUuid: null,
          sessionId: SESSION_KEY.sessionId,
          timestamp: '2026-09-22T00:00:01.000Z',
          type: 'system',
          subtype: 'turn_result',
          cwd: '/workspace',
          version: 'test',
          systemPayload: {
            promptId: 'old-root',
            state: 'completed',
            stopReason: 'end_turn',
          },
        }),
        'utf8',
      ),
    );
    await first.authority.appendExecutionEvent(
      {
        operation: 'referenceOldCheckpoint',
        commandId: 'old-root',
        sessionKey: SESSION_KEY,
        contentDigest: 'd'.repeat(64),
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: 'old-root',
        sessionKey: SESSION_KEY,
        kind: 'turn.settled',
        occurredAt: Date.now(),
        subject: {
          type: 'activation',
          scopeId: first.activation.activationId,
          ...first.activation,
        },
        payload: {
          turnId: 'old-root',
          outcome: 'completed',
          stopReason: 'end_turn',
          resultRef: turnResultRef,
          usageRef: null,
          pendingOwnersRef: checkpointRef,
        },
      }),
      { class: 'harness', activation: first.activation },
    );
    const referencedResources = server.commits.at(-1)!['resources'] as Array<{
      resourceId: string;
    }>;
    // The settled Turn carries the checkpoint, the checkpoint's own api
    // history dependency, and the payload-referenced result record a cold
    // projection replays.
    expect(
      referencedResources.map(({ resourceId }) => resourceId).sort(),
    ).toEqual(
      [
        checkpointRef.resourceId,
        historyRef.resourceId,
        turnResultRef.resourceId,
      ].sort(),
    );
    const snapshotResources = new Map<
      string,
      {
        ref: ManagedSessionDurableRef;
        bytesBase64: string;
        referencedRevisions: number[];
      }
    >();
    for (const [index, commit] of server.commits.entries()) {
      for (const raw of commit['resources'] as ManagedSessionDurableRef[]) {
        const ref = {
          resourceId: raw.resourceId,
          kind: raw.kind,
          schemaVersion: raw.schemaVersion,
          byteLength: raw.byteLength,
          digest: raw.digest,
        };
        const resource = snapshotResources.get(ref.resourceId) ?? {
          ref,
          bytesBase64: (await first.resources.read(ref)).toString('base64'),
          referencedRevisions: [],
        };
        resource.referencedRevisions.push(index + 1);
        snapshotResources.set(ref.resourceId, resource);
      }
    }
    const transactions = server.commits.map((commit, index) => ({
      ...commit,
      journalRevision: index + 1,
      recordEncoding: 'identity',
      byteLength: Buffer.from(String(commit['recordBytesBase64']), 'base64')
        .length,
    }));
    const fetchCount = server.fetch.mock.calls.length;
    const snapshot = readOnlyManagedSessionSnapshot({
      format: 'qwen-csi-receipt-checkpoint-snapshot/1',
      sessionKey: SESSION_KEY,
      head: {
        state: 'ACTIVE',
        writerGeneration: 1,
        journalRevision: transactions.length,
        committedSequence: first.authority.committedSequence,
        lastCommitDigest: first.authority.commitProof.committedPrefixHash,
        activationEpoch: first.activation.epoch,
        latestCheckpointResourceId: checkpointRef.resourceId,
        compactedThroughRevision: 0,
        recoveryStatus: 'READY',
        recoveryDetailCode: null,
      },
      transactions,
      resources: [...snapshotResources.values()],
    });
    expect((await snapshot.journal.read()).committed).toBe(
      first.authority.committedSequence,
    );
    expect(await snapshot.resources.read(historyRef)).toEqual(historyBytes);
    expect(server.fetch.mock.calls.length).toBe(fetchCount);
    await first.close();

    const secondStores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-b',
      writerToken: TOKEN_B,
      fetchFn: server.fetch,
    });
    const restored = await openManagedSession({
      runtimeBaseDir,
      sessionId: SESSION_KEY.sessionId,
      transcriptPath,
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'test',
      workerId: 'harness-b',
      activationLeaseDurationMs: 60_000,
      journalStore: secondStores.journalStore,
      resourceStore: secondStores.resourceStore,
    });
    try {
      await expect(restored.authority.readCheckpointState()).resolves.toEqual(
        state,
      );
      await expect(restored.resources.read(historyRef)).resolves.toEqual(
        historyBytes,
      );
      await expect(restored.resources.read(unusedRef)).rejects.toMatchObject({
        status: 404,
        remoteCode: 'managed_session_resource_not_found',
      });
    } finally {
      await restored.close();
    }
  });

  it('surfaces structured Java errors without exposing the token', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse(
        {
          error: {
            code: 'managed_session_writer_conflict',
            message: 'The Managed Session has another writer.',
            request_id: 'request-2',
          },
        },
        409,
      ),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });

    const error = await stores.journalStore
      .open({ sessionKey: SESSION_KEY })
      .catch((cause: unknown) => cause);
    expect(error).toMatchObject<Partial<ManagedSessionStoreHttpError>>({
      status: 409,
      remoteCode: 'managed_session_writer_conflict',
      message: 'The Managed Session has another writer.',
      // Review #14522: the refusing route travels in its own field — the
      // public message is shared across server predicates.
      route: 'POST /writers:acquire',
    });
    expect((error as ManagedSessionStoreHttpError).details).toEqual({
      request_id: 'request-2',
    });
    expect(String(error)).not.toContain(TOKEN_A);
  });

  it('pairs the refused writer grant with the store head on a conflict', async () => {
    // Review #14522 discriminator: a writer-conflict refusal must carry,
    // in fields only, the grant this writer presented and the store-head
    // verdict at the same instant — never the lease token.
    const leaseUntil = Date.now() + 60_000;
    const head = {
      state: 'ACTIVE',
      writerGeneration: 2,
      journalRevision: 5,
      committedSequence: 5,
      lastCommitDigest: null,
      activationEpoch: 0,
      latestCheckpointResourceId: null,
      compactedThroughRevision: 0,
      recoveryStatus: 'READY',
      recoveryDetailCode: null,
    };
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.includes('/writers:acquire')) {
          return jsonResponse({
            writerGeneration: 1,
            leaseUntil,
            journalRevision: 5,
            committedSequence: 5,
            lastCommitDigest: null,
            activationEpoch: 0,
          });
        }
        if (url.includes('/writers:renew')) {
          return jsonResponse(
            {
              error: {
                code: 'managed_session_writer_conflict',
                message:
                  'The Managed Session writer grant is stale or unavailable.',
              },
            },
            409,
          );
        }
        if (url.includes('/restore')) {
          return jsonResponse(head);
        }
        throw new Error(
          `unexpected store call: ${init?.method ?? 'GET'} ${url}`,
        );
      });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    await stores.journalStore.open({ sessionKey: SESSION_KEY });
    const refused = await stores
      .assertWritable()
      .catch((cause: unknown) => cause);
    expect(refused).toMatchObject<Partial<ManagedSessionStoreHttpError>>({
      status: 409,
      remoteCode: 'managed_session_writer_conflict',
      route: 'POST /writers:renew',
    });
    const context = (refused as ManagedSessionStoreHttpError)
      .writerRefusalContext;
    expect(context).toBeDefined();
    expect(context).toContain('writerId=harness-a');
    expect(context).toContain('grantGeneration=1');
    expect(context).toContain('headGeneration=2');
    expect(context).toContain('headRevision=5');
    expect(context).toContain('state=ACTIVE');
    expect(context ?? '').not.toContain(TOKEN_A);
    expect(String(refused)).not.toContain(TOKEN_A);
    await stores.close().catch(() => undefined);
  });

  it('carries the scalar fields of a publication refusal envelope', async () => {
    const server = new FakeManagedSessionStore();
    let grants = 0;
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) => {
        if (!new URL(requestUrl(input)).pathname.endsWith('/grants'))
          return server.fetch(input, init);
        if (++grants === 1)
          return jsonResponse(
            { error: { code: 'invalid_request', message: 'invalid' } },
            400,
          );
        return jsonResponse(
          {
            error: {
              code: 'managed_tool_publication_capacity_exhausted',
              message:
                'Tool publication reservation refused at the active_captures limit',
              request_id: 'request-1',
              limit: 'active_captures',
              admits: 2,
              retryable: false,
              nested: { admits: 9 },
              list: [9],
              missing: null,
            },
          },
          429,
        );
      },
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      // An envelope with nothing beyond its code and message has no details.
      const invalid = await stores.publication
        .request('/grants', { operation: 'reserve' })
        .catch((cause: unknown) => cause);
      expect(invalid).toMatchObject({
        status: 400,
        remoteCode: 'invalid_request',
      });
      expect((invalid as ManagedSessionStoreHttpError).details).toBeUndefined();
      const error = await stores.publication
        .request('/grants', { operation: 'reserve' })
        .catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(ManagedSessionStoreHttpError);
      expect(error).toMatchObject<Partial<ManagedSessionStoreHttpError>>({
        status: 429,
        remoteCode: 'managed_tool_publication_capacity_exhausted',
        message:
          'Tool publication reservation refused at the active_captures limit',
      });
      expect((error as ManagedSessionStoreHttpError).details).toEqual({
        request_id: 'request-1',
        limit: 'active_captures',
        admits: 2,
        retryable: false,
      });
    } finally {
      await stores.close();
    }
  });

  it('persists a fenced recovery block through the active writer', async () => {
    const server = new FakeManagedSessionStore();
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: server.fetch,
    });
    const handle = await stores.journalStore.open({ sessionKey: SESSION_KEY });

    await handle.blockRecovery?.({
      status: 'BLOCKED_EXECUTION',
      detailCode: 'runtime_execution_outcome_unknown',
    });

    expect(server.recoveryBlocks).toEqual([
      {
        workspaceId: SESSION_KEY.workspaceId,
        writerId: 'harness-a',
        writerGeneration: 1,
        recoveryStatus: 'BLOCKED_EXECUTION',
        recoveryDetailCode: 'runtime_execution_outcome_unknown',
      },
    ]);
    await stores.close();
  });

  it('seals without committing an activation boundary after recovery is blocked', async () => {
    const server = new FakeManagedSessionStore();
    const runtimeBaseDir = await mkdtemp(
      path.join(tmpdir(), 'managed-http-store-blocked-'),
    );
    temporaryDirectories.push(runtimeBaseDir);
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: server.fetch,
    });
    const definitionRef = await stores.resourceStore.publish(
      'managed-session-definition',
      Buffer.from('{"model":"test"}', 'utf8'),
    );
    const rootSnapshotRef = await stores.resourceStore.publish(
      'managed-session-root-snapshot',
      Buffer.from('{"version":1,"messages":[]}', 'utf8'),
    );
    const session = await openManagedSession({
      runtimeBaseDir,
      sessionId: SESSION_KEY.sessionId,
      transcriptPath: path.join(runtimeBaseDir, 'session.jsonl'),
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'test',
      workerId: 'harness-a',
      activationLeaseDurationMs: 60_000,
      journalStore: stores.journalStore,
      resourceStore: stores.resourceStore,
      create: {
        definitionRef,
        rootSnapshotRef,
        createdBy: 'test',
      },
    });
    await session.authority.blockRecovery({
      status: 'BLOCKED_EXECUTION',
      detailCode: 'runtime_execution_outcome_unknown',
    });
    const committedBeforeClose = server.commits.length;

    await session.close();

    expect(server.commits).toHaveLength(committedBeforeClose);
    expect(server.sealCount).toBe(1);
  });

  it.each(['uncommitted-503', 'lost-ack'])(
    'recovers activation renewal after its HTTP retry budget is exhausted (%s)',
    async (failure) => {
      vi.useFakeTimers({ now: 1_790_000_000_000 });
      const server = new FakeManagedSessionStore();
      const originalFetch = server.fetch.getMockImplementation()!;
      const failedRequests: string[] = [];
      let unavailable = false;
      let lostReceipt: unknown;
      server.fetch.mockImplementation(async (input, init) => {
        if (/\/transactions:commit(?:-v2)?$/.test(requestUrl(input))) {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          if (body['operation'] === 'renewActivation' && unavailable) {
            failedRequests.push(String(init?.body));
            if (failure === 'lost-ack') {
              lostReceipt ??= await (await originalFetch(input, init)).json();
              throw new TypeError('Activation commit acknowledgement lost');
            }
            return jsonResponse(
              {
                error: {
                  code: 'store_unavailable',
                  message: 'temporary outage',
                },
              },
              503,
            );
          }
          if (
            lostReceipt !== undefined &&
            String(init?.body) === failedRequests[0]
          ) {
            return jsonResponse(lostReceipt);
          }
        }
        return originalFetch(input, init);
      });
      const { stores, session } = await bootStoresAndSession(server);
      try {
        const originalActivation = session.authority.currentActivation!;
        const contentRef = await stores.resourceStore.publish(
          'managed-input',
          Buffer.from('after-transient-outage'),
        );
        unavailable = true;
        await vi.advanceTimersByTimeAsync(21_000);
        expect(failedRequests).toHaveLength(3);
        expect(new Set(failedRequests).size).toBe(1);
        unavailable = false;
        await vi.advanceTimersByTimeAsync(44_000);
        const outcome = await session.authority
          .submitInput(
            {
              operation: 'submitInput',
              commandId: 'after-transient-outage',
              sessionKey: SESSION_KEY,
              contentDigest: createHash('sha256')
                .update('after-transient-outage')
                .digest('hex'),
            },
            {
              inputId: 'after-transient-outage',
              turnId: 'after-transient-outage',
              source: 'web_shell',
              contentRef,
              deadline: null,
              admissionRef: contentRef,
              wakeReason: 'input',
            },
          )
          .then(
            (value) => ({ value, error: undefined }),
            (error: unknown) => ({
              value: undefined,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        const observation = {
          failure,
          failedActivationRequests: failedRequests.length,
          writerRenewals: server.renewCount,
          writesStopped: session.authority.writesStopped,
          activationIdUnchanged:
            session.authority.currentActivation?.activationId ===
            originalActivation.activationId,
          originalActivationExpiry: originalActivation.expiresAt,
          currentActivationExpiry:
            session.authority.currentActivation?.expiresAt,
          now: Date.now(),
          inputAccepted: session.authority
            .readEvents()
            .filter(
              (event) =>
                event.kind === 'input.accepted' &&
                event.payload['inputId'] === 'after-transient-outage',
            ).length,
          submitError: outcome.error,
        };
        console.info('ACTIVATION_RENEWAL_OUTAGE_OBSERVATION', observation);
        expect(server.renewCount).toBeGreaterThan(0);
        expect(observation).toMatchObject({
          writesStopped: false,
          activationIdUnchanged: true,
          inputAccepted: 1,
          submitError: undefined,
        });
        expect(observation.currentActivationExpiry).toBeGreaterThan(
          observation.now,
        );
        expect(outcome.value).toMatchObject({ replayed: false });
        const transaction = JSON.parse(failedRequests[0]) as Record<
          string,
          unknown
        >;
        expect(
          server.commits.filter(
            (commit) => commit['commandId'] === transaction['commandId'],
          ),
        ).toEqual([transaction]);
      } finally {
        await session.close().catch(() => undefined);
        await stores.close().catch(() => undefined);
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  it('does not reopen a spent tenant guard budget for activation renewal', async () => {
    const startedAt = 1_790_000_000_000;
    vi.useFakeTimers({ now: startedAt });
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server, 1200);
    const originalFetch = server.fetch.getMockImplementation()!;
    const attempts: Array<{ at: number; body: string }> = [];
    const renewal = vi.spyOn(session.authority, 'renewActivation');
    server.fetch.mockImplementation(async (input, init) => {
      if (/\/transactions:commit(?:-v2)?$/.test(requestUrl(input))) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body['operation'] === 'renewActivation') {
          attempts.push({ at: Date.now(), body: String(init?.body) });
          return jsonResponse(
            { error: { code: 'tenant_guard_contended', message: 'held' } },
            503,
          );
        }
      }
      return originalFetch(input, init);
    });
    try {
      await vi.advanceTimersByTimeAsync(22_000);
      await expect(renewal.mock.results[0]?.value).rejects.toMatchObject({
        status: 503,
        remoteCode: 'tenant_guard_contended',
        contentionExhausted: true,
      });
      expect(session.authority.writesStopped).toBe(true);
      expect(attempts.length).toBeGreaterThan(3);
      expect(attempts.length).toBeLessThanOrEqual(6);
      expect(new Set(attempts.map((attempt) => attempt.body)).size).toBe(1);
      expect(attempts.at(-1)!.at - (startedAt + 20_000)).toBeLessThanOrEqual(
        1200,
      );
      const spentAttempts = attempts.length;
      await vi.advanceTimersByTimeAsync(90_000);
      expect(attempts).toHaveLength(spentAttempts);
      expect(server.renewCount).toBe(0);
      expect(server.sealCount).toBe(0);
      expect(
        server.fetch.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:acquire'),
        ),
      ).toHaveLength(1);
    } finally {
      await stores.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await session.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each(['slow-first-guard', 'timeout-then-guard'])(
    'does not restart activation contention without an internal guard retry (%s)',
    async (failure) => {
      const startedAt = 1_790_000_000_000;
      vi.useFakeTimers({ now: startedAt });
      const server = new FakeManagedSessionStore();
      const originalFetch = server.fetch.getMockImplementation()!;
      const attempts: Array<{ at: number; body: string }> = [];
      server.fetch.mockImplementation(async (input, init) => {
        const url = requestUrl(input);
        if (/\/transactions:commit(?:-v2)?$/.test(url)) {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          if (body['operation'] === 'renewActivation') {
            attempts.push({ at: Date.now(), body: String(init?.body) });
            if (failure === 'slow-first-guard') {
              await new Promise((resolve) => setTimeout(resolve, 1100));
            } else if (attempts.length === 1) {
              await new Promise((resolve) => setTimeout(resolve, 1200));
              throw new DOMException('request budget elapsed', 'TimeoutError');
            }
            return jsonResponse(
              { error: { code: 'tenant_guard_contended', message: 'held' } },
              503,
            );
          }
        }
        const response = await originalFetch(input, init);
        if (/\/writers:(?:acquire|renew)$/.test(url)) {
          return jsonResponse({
            ...(await response.json()),
            leaseUntil: Date.now() + 60_000,
          });
        }
        return response;
      });
      const { stores, session } = await bootStoresAndSession(server, 1200);
      const renewal = vi.spyOn(session.authority, 'renewActivation');
      try {
        await vi.advanceTimersByTimeAsync(24_000);
        const after24s = {
          attempts: attempts.length,
          writesStopped: session.authority.writesStopped,
        };
        await vi.advanceTimersByTimeAsync(41_000);
        console.info('ACTIVATION_CONTENTION_WITHOUT_GUARD_RETRY', {
          failure,
          after24s,
          totalAttempts: attempts.length,
          firstAttemptMs: attempts[0]!.at - startedAt,
          lastAttemptMs: attempts.at(-1)!.at - startedAt,
          writesStopped: session.authority.writesStopped,
        });
        await expect(renewal.mock.results[0]?.value).rejects.toMatchObject({
          status: 503,
          remoteCode: 'tenant_guard_contended',
        });
        expect.soft(after24s.writesStopped).toBe(true);
        expect
          .soft(attempts.length)
          .toBe(failure === 'slow-first-guard' ? 1 : 2);
        expect(new Set(attempts.map((attempt) => attempt.body)).size).toBe(1);
        expect(
          server.fetch.mock.calls.filter(([input]) =>
            requestUrl(input).endsWith('/writers:acquire'),
          ),
        ).toHaveLength(1);
        expect(server.sealCount).toBe(0);
      } finally {
        await stores.close().catch(() => undefined);
        await vi.advanceTimersByTimeAsync(2000);
        await session.close().catch(() => undefined);
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  it('preserves a newer writer lease when a delayed activation commit returns', async () => {
    const startedAt = 1_790_000_000_000;
    vi.useFakeTimers({ now: startedAt });
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    let waiting = false;
    server.fetch.mockImplementation(async (input, init) => {
      if (/\/transactions:commit(?:-v2)?$/.test(requestUrl(input))) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body['operation'] === 'renewActivation') {
          waiting = true;
          await commitGate;
        }
      }
      return originalFetch(input, init);
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(waiting).toBe(true);
      expect(server.renewCount).toBe(0);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(server.renewCount).toBe(1);
      releaseCommit();
      await vi.advanceTimersByTimeAsync(0);
      expect(session.authority.writesStopped).toBe(false);
      expect(session.authority.currentActivation?.renewalSeq).toBe(1);
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'renewActivation',
        ),
      ).toHaveLength(1);
      // The initial lease expired at +300s; the concurrent renewal granted
      // +330s. A read at +305s must use that newer grant without renewing.
      vi.setSystemTime(startedAt + 305_000);
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await journal.read();
      expect(server.renewCount).toBe(1);
      expect(
        server.fetch.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:acquire'),
        ),
      ).toHaveLength(1);
      const renewals = server.fetch.mock.calls.filter(([input]) =>
        requestUrl(input).endsWith('/writers:renew'),
      );
      expect(
        renewals.map(([, init]) => JSON.parse(String(init?.body))),
      ).toMatchObject([{ writerId: 'harness-a', writerGeneration: 1 }]);
    } finally {
      releaseCommit();
      await session.close().catch(() => undefined);
      await stores.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('stops writer keepalive after a permanent fence', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let activationRequests = 0;
    server.fetch.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (/\/transactions:commit(?:-v2)?$/.test(url)) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body['operation'] === 'renewActivation') {
          activationRequests++;
          return jsonResponse(
            {
              error: {
                code: 'managed_session_writer_conflict',
                message: 'permanent-fence',
              },
            },
            409,
          );
        }
      }
      const response = await originalFetch(input, init);
      if (url.endsWith('/writers:acquire')) {
        return jsonResponse({
          ...(await response.json()),
          leaseUntil: Date.now() + 50_000,
        });
      }
      return response;
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      await vi.advanceTimersByTimeAsync(21_000);
      expect(session.authority.writesStopped).toBe(true);
      const stoppedAt = {
        renewals: server.renewCount,
        activationRequests,
      };
      expect(stoppedAt.renewals).toBe(0);
      expect(stoppedAt.activationRequests).toBeGreaterThanOrEqual(1);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(server.renewCount).toBe(stoppedAt.renewals);
      expect(activationRequests).toBe(stoppedAt.activationRequests);
      expect(
        server.fetch.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:acquire'),
        ),
      ).toHaveLength(1);
      expect(server.sealCount).toBe(0);
      expect(server.state).toBe('ACTIVE');
    } finally {
      await stores.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await session.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('re-attests after an outage outlasts the writer lease', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let unavailable = false;
    server.fetch.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (unavailable) {
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'outage' } },
          503,
        );
      }
      const response = await originalFetch(input, init);
      if (url.endsWith('/writers:acquire')) {
        return jsonResponse({
          ...(await response.json()),
          leaseUntil: Date.now() + 50_000,
        });
      }
      return response;
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      unavailable = true;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(session.authority.writesStopped).toBe(false);
      unavailable = false;
      await vi.advanceTimersByTimeAsync(25_000);
      expect(session.authority.writesStopped).toBe(false);
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'renewActivation',
        ),
      ).toHaveLength(2);
      expect(session.authority.currentActivation?.renewalSeq).toBe(2);
      expect(server.replayedGrants).toBeGreaterThanOrEqual(1);
      const messageRef = await stores.resourceStore.publish(
        'managed-message',
        MESSAGE_BODY,
      );
      await appendMessage(
        session,
        session.authority.committedSequence + 1,
        messageRef,
      );
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'message.commit',
        ),
      ).toHaveLength(1);
    } finally {
      await stores.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await session.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('settles a renewal that landed before its acknowledgement was lost', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let unavailable = false;
    let loseFirstAck = true;
    server.fetch.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (unavailable) {
        if (
          loseFirstAck &&
          /\/transactions:commit(?:-v2)?$/.test(url) &&
          (JSON.parse(String(init?.body)) as Record<string, unknown>)[
            'operation'
          ] === 'renewActivation'
        ) {
          loseFirstAck = false;
          await originalFetch(input, init);
        }
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'outage' } },
          503,
        );
      }
      const response = await originalFetch(input, init);
      if (url.endsWith('/writers:acquire')) {
        return jsonResponse({
          ...(await response.json()),
          leaseUntil: Date.now() + 50_000,
        });
      }
      return response;
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const committedBefore = session.authority.committedSequence;
      unavailable = true;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(session.authority.writesStopped).toBe(false);
      unavailable = false;
      // Let any in-flight settle poll finish, then settle on demand; assert
      // before the renewed lease expires again so a second, legitimate
      // renewal stays outside the window.
      await vi.advanceTimersByTimeAsync(500);
      await session.authority.settlePendingAppend();
      expect(session.authority.writesStopped).toBe(false);
      expect(session.authority.committedSequence).toBe(committedBefore + 1);
      expect(session.authority.currentActivation?.renewalSeq).toBe(1);
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'renewActivation',
        ),
      ).toHaveLength(1);
      const messageRef = await stores.resourceStore.publish(
        'managed-message',
        MESSAGE_BODY,
      );
      await appendMessage(session, committedBefore + 2, messageRef);
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'message.commit',
        ),
      ).toHaveLength(1);
    } finally {
      await stores.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await session.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('settles a pending append on demand before a caller reads replay state', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let unavailable = false;
    let loseFirstAck = true;
    server.fetch.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (unavailable) {
        if (
          loseFirstAck &&
          /\/transactions:commit(?:-v2)?$/.test(url) &&
          (JSON.parse(String(init?.body)) as Record<string, unknown>)[
            'operation'
          ] === 'renewActivation'
        ) {
          loseFirstAck = false;
          await originalFetch(input, init);
        }
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'outage' } },
          503,
        );
      }
      const response = await originalFetch(input, init);
      if (url.endsWith('/writers:acquire')) {
        return jsonResponse({
          ...(await response.json()),
          leaseUntil: Date.now() + 50_000,
        });
      }
      return response;
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const committedBefore = session.authority.committedSequence;
      unavailable = true;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(session.authority.writesStopped).toBe(false);
      unavailable = false;
      // Let any in-flight settle poll finish first: it rides the serial
      // queue, and under fake timers it only completes when timers advance.
      await vi.advanceTimersByTimeAsync(500);
      // The funnel's new entry settles on demand before it reads replay.
      await session.authority.settlePendingAppend();
      expect(session.authority.writesStopped).toBe(false);
      expect(session.authority.committedSequence).toBe(committedBefore + 1);
      expect(session.authority.currentActivation?.renewalSeq).toBe(1);
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'renewActivation',
        ),
      ).toHaveLength(1);
    } finally {
      await stores.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await session.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("fences a journal whose append position holds another writer's transaction", async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let unavailable = false;
    let loseFirstAck = true;
    server.fetch.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (unavailable) {
        if (
          loseFirstAck &&
          /\/transactions:commit(?:-v2)?$/.test(url) &&
          (JSON.parse(String(init?.body)) as Record<string, unknown>)[
            'operation'
          ] === 'renewActivation'
        ) {
          loseFirstAck = false;
          await originalFetch(input, init);
        }
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'outage' } },
          503,
        );
      }
      const response = await originalFetch(input, init);
      if (url.endsWith('/writers:acquire')) {
        return jsonResponse({
          ...(await response.json()),
          leaseUntil: Date.now() + 50_000,
        });
      }
      return response;
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      unavailable = true;
      await vi.advanceTimersByTimeAsync(60_000);
      unavailable = false;
      // The revision our renewal occupied now holds a different transaction,
      // as if another writer had extended the log while ours was unknown.
      server.editStoredTransaction(server.storedTransactions.length - 1, {
        recordDigest: 'f'.repeat(64),
      });
      await vi.advanceTimersByTimeAsync(500);
      await session.authority.settlePendingAppend().catch(() => undefined);
      expect(session.authority.writesStopped).toBe(true);
      const probeRef = await stores.resourceStore.publish(
        'managed-message',
        MESSAGE_BODY,
      );
      await expect(
        appendMessage(
          session,
          session.authority.committedSequence + 1,
          probeRef,
        ),
      ).rejects.toThrow(/different transaction at this append position/);
      const acquiresCount = () =>
        server.fetch.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:acquire'),
        ).length;
      const atFence = {
        renewals: server.renewCount,
        acquires: acquiresCount(),
        commits: server.commits.length,
      };
      await vi.advanceTimersByTimeAsync(90_000);
      expect(server.renewCount).toBe(atFence.renewals);
      expect(acquiresCount()).toBe(atFence.acquires);
      expect(server.commits).toHaveLength(atFence.commits);
    } finally {
      await stores.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await session.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('replays a landed domain record before publishing a second body', async () => {
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let failing = true;
    let landedOnce = false;
    server.fetch.mockImplementation(async (input, init) => {
      if (/\/transactions:commit(?:-v2)?$/.test(requestUrl(input))) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (failing && body['operation'] === 'recordGoalState') {
          if (!landedOnce) {
            landedOnce = true;
            await originalFetch(input, init);
          }
          return jsonResponse(
            { error: { code: 'store_unavailable', message: 'ack lost' } },
            503,
          );
        }
      }
      return originalFetch(input, init);
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const command = {
        operation: 'recordGoalState',
        commandId: 'goal-lost-ack',
        sessionKey: SESSION_KEY,
        contentDigest: 'c'.repeat(64),
      };
      const request = {
        domain: 'goal_state' as const,
        content: { record: JSON.parse(MESSAGE_BODY.toString('utf8')) },
      };
      // Same-call settlement proves the lost acknowledgement landed on this
      // call, so the caller observes a successful commit.
      await expect(
        session.authority.commitDomainRecord(command, request, {
          class: 'trusted_entry',
        }),
      ).resolves.toMatchObject({ receipt: { replayed: false } });
      failing = false;
      const replayed = await session.authority.commitDomainRecord(
        command,
        request,
        { class: 'trusted_entry' },
      );
      expect(replayed.receipt.replayed).toBe(true);
      const committed = server.commits.find(
        (commit) => commit['operation'] === 'recordGoalState',
      );
      const record = (
        committed?.['resources'] as Array<Record<string, unknown>>
      ).find((resource) => resource['kind'] === 'managed-goal_state');
      expect(replayed.recordRef.resourceId).toBe(record?.['resourceId']);
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'recordGoalState',
        ),
      ).toHaveLength(1);
    } finally {
      await session.close().catch(() => undefined);
      await stores.close().catch(() => undefined);
    }
  });

  it('replays a landed extension record before rebuilding its body', async () => {
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let failing = true;
    let landedOnce = false;
    server.fetch.mockImplementation(async (input, init) => {
      if (/\/transactions:commit(?:-v2)?$/.test(requestUrl(input))) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (failing && body['operation'] === 'commitMcpConfiguration') {
          if (!landedOnce) {
            landedOnce = true;
            await originalFetch(input, init);
          }
          return jsonResponse(
            { error: { code: 'store_unavailable', message: 'ack lost' } },
            503,
          );
        }
      }
      return originalFetch(input, init);
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const template = JSON.parse(
        readFileSync(
          new URL(
            './contracts/managed-mcp-record-v1.fixtures.json',
            import.meta.url,
          ),
          'utf8',
        ),
      ).templates.mcp_configuration;
      const command = {
        operation: 'commitMcpConfiguration',
        commandId: 'configure-lost-ack',
        sessionKey: SESSION_KEY,
        contentDigest: 'a'.repeat(64),
      };
      // Same-call settlement proves the lost acknowledgement landed on this
      // call, so the caller observes a successful commit.
      await expect(
        session.authority.commitExtensionRecord(
          command,
          { domain: 'mcp_configuration', record: template },
          { class: 'trusted_entry' },
        ),
      ).resolves.toMatchObject({ receipt: { replayed: false } });
      failing = false;
      await expect(
        session.authority.commitExtensionRecord(
          command,
          { domain: 'mcp_configuration', record: template },
          { class: 'trusted_entry' },
        ),
      ).resolves.toMatchObject({ receipt: { replayed: true } });
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'commitMcpConfiguration',
        ),
      ).toHaveLength(1);
    } finally {
      await session.close().catch(() => undefined);
      await stores.close().catch(() => undefined);
    }
  });

  it('re-acquires when the read grant lapses during settlement', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let unavailable = false;
    let duringSettlement = false;
    let lapsedRead = false;
    let replayedAtLapsedRead = 0;
    server.fetch.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (duringSettlement && !lapsedRead && url.includes('/restore')) {
        lapsedRead = true;
        replayedAtLapsedRead = server.replayedGrants;
        vi.setSystemTime(Date.now() + 60_000);
        return jsonResponse(
          {
            error: {
              code: 'managed_session_writer_conflict',
              message: 'lease lapsed during the read',
            },
          },
          409,
        );
      }
      if (unavailable) {
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'outage' } },
          503,
        );
      }
      const response = await originalFetch(input, init);
      if (url.endsWith('/writers:acquire')) {
        return jsonResponse({
          ...(await response.json()),
          leaseUntil: Date.now() + 50_000,
        });
      }
      return response;
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      unavailable = true;
      await vi.advanceTimersByTimeAsync(60_000);
      unavailable = false;
      duringSettlement = true;
      await vi.advanceTimersByTimeAsync(25_000);
      expect(lapsedRead).toBe(true);
      expect(server.replayedGrants).toBeGreaterThan(replayedAtLapsedRead);
      expect(session.authority.writesStopped).toBe(false);
      const messageRef = await stores.resourceStore.publish(
        'managed-message',
        MESSAGE_BODY,
      );
      await appendMessage(
        session,
        session.authority.committedSequence + 1,
        messageRef,
      );
    } finally {
      await stores.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await session.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // A claim fenced refusal reaches an ordinary write that was sent before
  // the Harness set the lifecycle claim; it is a non-commit either way.
  it.each([
    ['workspace_lifecycle_admission_closed', 'message.commit'],
    ['workspace_lifecycle_claim_fenced', 'message.commit'],
    ['context_compression_authorization_revoked', 'contextCompression'],
    ['workspace_unavailable', 'contextCompression'],
  ])(
    'keeps writer renewal after a rollbackable %s append rejection (%s)',
    async (code, operation) => {
      vi.useFakeTimers({ now: 1_790_000_000_000 });
      const server = new FakeManagedSessionStore();
      const { stores, session } = await bootStoresAndSession(server);
      const originalFetch = server.fetch.getMockImplementation()!;
      let refused = false;
      server.fetch.mockImplementation(async (input, init) => {
        if (/\/transactions:commit(?:-v2)?$/.test(requestUrl(input))) {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          if (body['operation'] === operation && !refused) {
            refused = true;
            return jsonResponse(
              {
                error: {
                  code,
                  message: 'temporarily held by lifecycle',
                },
              },
              409,
            );
          }
        }
        return originalFetch(input, init);
      });
      try {
        const messageRef = await stores.resourceStore.publish(
          'managed-message',
          MESSAGE_BODY,
        );
        await expect(
          appendMessage(session, 1, messageRef, operation),
        ).rejects.toThrow(ManagedSessionCommitRejectedError);
        expect(session.authority.writesStopped).toBe(false);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(server.renewCount).toBe(1);
        await appendMessage(session, 2, messageRef, operation);
        expect(session.authority.writesStopped).toBe(false);
        expect(
          server.commits.filter((commit) => commit['operation'] === operation),
        ).toHaveLength(1);
        expect(
          server.fetch.mock.calls.filter(([input]) =>
            requestUrl(input).endsWith('/writers:acquire'),
          ),
        ).toHaveLength(1);
        expect(server.sealCount).toBe(0);
      } finally {
        await session.close().catch(() => undefined);
        await stores.close().catch(() => undefined);
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  it('stops activation retries when its writer is explicitly sealed', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let activationRequests = 0;
    server.fetch.mockImplementation(async (input, init) => {
      if (/\/transactions:commit(?:-v2)?$/.test(requestUrl(input))) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body['operation'] === 'renewActivation') {
          activationRequests++;
          return jsonResponse(
            { error: { code: 'store_unavailable', message: 'outage' } },
            503,
          );
        }
      }
      return originalFetch(input, init);
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      await vi.advanceTimersByTimeAsync(21_000);
      expect(activationRequests).toBe(3);
      expect(session.authority.writesStopped).toBe(false);
      await stores.close();
      expect(server.sealCount).toBe(1);
      expect(server.state).toBe('SEALED');
      await vi.advanceTimersByTimeAsync(90_000);
      expect(activationRequests).toBe(3);
      expect(session.authority.writesStopped).toBe(true);
      expect(server.renewCount).toBe(0);
      expect(
        server.fetch.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:acquire'),
        ),
      ).toHaveLength(1);
    } finally {
      await session.close().catch(() => undefined);
      await stores.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    'keeps background renewal after an outage (request retries exhausted=%s)',
    async (exhausted) => {
      vi.useFakeTimers();
      const server = new FakeManagedSessionStore();
      let unavailable = true;
      const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
        if (requestUrl(input).endsWith('/writers:renew') && unavailable) {
          return jsonResponse(
            {
              error: { code: 'store_unavailable', message: 'temporary outage' },
            },
            503,
          );
        }
        return server.fetch(input, init);
      });
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        leaseDurationMs: 1000,
        fetchFn,
      });
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        await vi.advanceTimersByTimeAsync(500);
        if (exhausted) await vi.advanceTimersByTimeAsync(1000);
        expect(
          fetchFn.mock.calls.filter(([input]) =>
            requestUrl(input).endsWith('/writers:renew'),
          ).length,
        ).toBeGreaterThanOrEqual(exhausted ? 3 : 1);
        unavailable = false;
        await vi.advanceTimersByTimeAsync(1500);
        expect(server.renewCount).toBeGreaterThan(0);
      } finally {
        await stores.close();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  it.each([403, 409])(
    'does not retry a refused writer renewal (%s)',
    async (status) => {
      vi.useFakeTimers();
      const server = new FakeManagedSessionStore();
      const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
        requestUrl(input).endsWith('/writers:renew')
          ? jsonResponse(
              { error: { code: 'writer_refused', message: 'refused' } },
              status,
            )
          : server.fetch(input, init),
      );
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        leaseDurationMs: 1000,
        fetchFn,
      });
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(
          fetchFn.mock.calls.filter(([input]) =>
            requestUrl(input).endsWith('/writers:renew'),
          ),
        ).toHaveLength(1);
      } finally {
        await stores.close();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  it('stops outage retries when the original writer grant expires', async () => {
    vi.useFakeTimers();
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith('/writers:renew')) {
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'outage' } },
          503,
        );
      }
      const response = await server.fetch(input, init);
      if (url.endsWith('/writers:acquire')) {
        return jsonResponse({
          ...(await response.json()),
          leaseUntil: Date.now() + 2000,
        });
      }
      return response;
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      leaseDurationMs: 1000,
      requestTimeoutMs: 100,
      fetchFn,
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await vi.advanceTimersByTimeAsync(5000);
      const renewals = fetchFn.mock.calls.filter(([input]) =>
        requestUrl(input).endsWith('/writers:renew'),
      ).length;
      expect(renewals).toBeGreaterThan(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:renew'),
        ),
      ).toHaveLength(renewals);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:acquire'),
        ),
      ).toHaveLength(1);
    } finally {
      await stores.close();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('stops locally by joining renewal without sealing or losing staged resources', async () => {
    vi.useFakeTimers();
    const server = new FakeManagedSessionStore();
    let finishRenewal!: () => void;
    const gate = new Promise<void>((resolve) => {
      finishRenewal = resolve;
    });
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const response = await server.fetch(input, init);
      if (requestUrl(input).endsWith('/writers:renew')) await gate;
      return response;
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      leaseDurationMs: 1000,
      fetchFn,
    });
    try {
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      expect(journal.writerSealed).toBe(false);
      const bytes = Buffer.from('{"retained":true}');
      const ref = await stores.resourceStore.publish('managed-input', bytes);
      await vi.advanceTimersByTimeAsync(500);
      let joined = false;
      const stopped = stores.stopLocal().then(() => {
        joined = true;
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(joined).toBe(false);
      finishRenewal();
      await stopped;
      expect(journal.writerSealed).toBe(false);
      await vi.advanceTimersByTimeAsync(5000);
      await expect(stores.assertWritable()).rejects.toThrow('locally stopped');
      await expect(stores.close()).rejects.toThrow('locally stopped');
      expect(journal.writerSealed).toBe(false);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:renew'),
        ),
      ).toHaveLength(1);
      expect(server.sealCount).toBe(0);
      expect(await stores.resourceStore.read(ref)).toEqual(bytes);
    } finally {
      finishRenewal();
      await stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('does not restart renewal while an in-flight renewal races sealing', async () => {
    vi.useFakeTimers();
    const server = new FakeManagedSessionStore();
    let finishRenewal!: () => void;
    let finishSeal!: () => void;
    const renewalGate = new Promise<void>((resolve) => {
      finishRenewal = resolve;
    });
    const sealGate = new Promise<void>((resolve) => {
      finishSeal = resolve;
    });
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const response = await server.fetch(input, init);
      if (requestUrl(input).endsWith('/writers:renew')) await renewalGate;
      if (requestUrl(input).endsWith('/writers:seal')) await sealGate;
      return response;
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      leaseDurationMs: 1000,
      fetchFn,
    });
    try {
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      expect(journal.writerSealed).toBe(false);
      await vi.advanceTimersByTimeAsync(500);
      expect(
        fetchFn.mock.calls.some(([input]) =>
          requestUrl(input).endsWith('/writers:renew'),
        ),
      ).toBe(true);
      const closing = stores.close();
      finishRenewal();
      await vi.advanceTimersByTimeAsync(0);
      expect(server.sealCount).toBe(1);
      expect(journal.writerSealed).toBe(false);
      finishSeal();
      await closing;
      expect(journal.writerSealed).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:renew'),
        ),
      ).toHaveLength(1);
    } finally {
      finishRenewal();
      finishSeal();
      await stores.close();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each(['mismatched generation', 'unsealed state', 'invalid JSON'])(
    'keeps the external writer unsealed after a seal receipt with %s',
    async (failure) => {
      const server = new FakeManagedSessionStore();
      let invalidReceipt = true;
      const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
        const response = await server.fetch(input, init);
        if (!requestUrl(input).endsWith('/writers:seal') || !invalidReceipt)
          return response;
        if (failure === 'invalid JSON') {
          return new Response('not JSON', {
            headers: response.headers,
          });
        }
        return jsonResponse({
          ...(await response.json()),
          ...(failure === 'mismatched generation'
            ? { writerGeneration: 2 }
            : { state: 'ACTIVE' }),
        });
      });
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });
      try {
        const journal = await stores.journalStore.open({
          sessionKey: SESSION_KEY,
        });
        expect(journal.writerSealed).toBe(false);
        await expect(stores.close()).rejects.toThrow(
          failure === 'invalid JSON'
            ? 'invalid JSON'
            : 'seal receipt does not match the active writer',
        );
        expect(journal.writerSealed).toBe(false);
        invalidReceipt = false;
        await stores.close();
        expect(journal.writerSealed).toBe(true);
        expect(server.sealCount).toBe(2);
      } finally {
        await stores.stopLocal();
      }
    },
  );

  // Regression for R1-38: a failed close-time seal must not keep the grant
  // on the renewal cadence. The backend re-issues the same writer generation
  // to a same-credential re-acquire during a live lease (the replay branch in
  // ManagedSessionStore.acquireWriter), so a stale client still renewing
  // would seal the journal out from under the freshly re-attached session.
  // The grant simply lapses; a later close() still retries the seal, which
  // the backend accepts without a live lease.
  it('lets a same-credential re-attach keep writing after a close-time seal failure', async () => {
    vi.useFakeTimers();
    const server = new FakeManagedSessionStore();
    const options = {
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: server.fetch,
    } as const;
    const first = createHttpManagedSessionStores(options);
    const second = createHttpManagedSessionStores(options);
    try {
      const firstJournal = await first.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      expect(firstJournal.writerSealed).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(server.renewCount).toBe(1);

      server.sealFailuresRemaining = 1;
      await expect(first.close()).rejects.toThrow('backend down');
      expect(firstJournal.writerSealed).toBe(false);
      expect(server.sealCount).toBe(1);
      expect(server.state).toBe('ACTIVE');
      // `first` is the only writer in this window, so any renewal here is
      // the failed close's cadence surviving; the later assertions cannot
      // see it, because both stores share one writer identity (review round
      // 2, R2-10).
      await vi.advanceTimersByTimeAsync(60_000);
      expect(server.renewCount).toBe(1);

      // The broker redrives the attach with byte-identical credentials; the
      // backend replays the live lease and hands over the same generation.
      const secondJournal = await second.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      expect(server.replayedGrants).toBe(1);

      // No renewal cadence survives the failed close: nothing seals the
      // journal from the stale client while the re-attached one works.
      await vi.advanceTimersByTimeAsync(400_000);
      expect(server.sealCount).toBe(1);
      expect(server.state).toBe('ACTIVE');
      await expect(secondJournal.read()).resolves.toBeDefined();

      // The lapsed grant stays sealable by its own writer, so a caller that
      // retries close() still converges the journal to SEALED.
      await first.close();
      expect(firstJournal.writerSealed).toBe(true);
      expect(server.state).toBe('SEALED');
    } finally {
      await first.close().catch(() => undefined);
      await second.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
  it('swallows a renewal the Store fences after its writer sealed', async () => {
    vi.useFakeTimers();
    const server = new FakeManagedSessionStore();
    let finishRenewal!: () => void;
    const renewalGate = new Promise<void>((resolve) => {
      finishRenewal = resolve;
    });
    let fencedRenewals = 0;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const renewal = requestUrl(input).endsWith('/writers:renew');
      if (renewal) await renewalGate;
      const response = await server.fetch(input, init);
      if (renewal && response.status === 409) fencedRenewals++;
      return response;
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      leaseDurationMs: 1000,
      fetchFn,
    });
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await vi.advanceTimersByTimeAsync(500);
      const closing = stores.close();
      await vi.advanceTimersByTimeAsync(0);
      finishRenewal();
      await closing;
      await vi.advanceTimersByTimeAsync(0);
      expect(fencedRenewals).toBe(1);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
      finishRenewal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('retries journal reads through a transport failure and a transient 5xx', async () => {
    const server = new FakeManagedSessionStore();
    const failures = [
      new TypeError('fetch failed'),
      jsonResponse({ error: { code: 'boom', message: 'stored' } }, 503),
    ];
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).includes('/restore?') && failures.length > 0) {
        const failure = failures.shift()!;
        if (failure instanceof Error) throw failure;
        return failure;
      }
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await handle.read();
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).includes('/restore?'),
        ),
      ).toHaveLength(3);
    } finally {
      await stores.close();
    }
  });

  it.each([500, 502, 503, 504])(
    'recovers a journal read through two transient %i answers',
    async (status) => {
      const server = new FakeManagedSessionStore();
      let dropped = 2;
      const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
        if (requestUrl(input).includes('/restore?') && dropped > 0) {
          dropped--;
          return jsonResponse(
            { error: { code: 'boom', message: 'stored' } },
            status,
          );
        }
        return server.fetch(input, init);
      });
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://session-store.test',
        allowInsecureHttp: true,
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });
      try {
        const handle = await stores.journalStore.open({
          sessionKey: SESSION_KEY,
        });
        await handle.read();
        expect(
          fetchFn.mock.calls.filter(([input]) =>
            requestUrl(input).includes('/restore?'),
          ),
        ).toHaveLength(3);
      } finally {
        await stores.close();
      }
    },
  );

  it('answers the last consecutive transient read failure with the path and attempt count', async () => {
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).includes('/restore?'))
        return jsonResponse(
          { error: { code: 'boom', message: 'stored', request_id: 'r-3' } },
          503,
        );
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await expect(handle.read()).rejects.toThrow(ManagedSessionStoreHttpError);
      await expect(handle.read()).rejects.toMatchObject({
        status: 503,
        remoteCode: 'boom',
        details: { request_id: 'r-3' },
      });
      await expect(handle.read()).rejects.toThrow(
        /GET \/restore\?[^ ]* failed after 3 attempts/,
      );
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).includes('/restore?'),
        ),
      ).toHaveLength(9);
    } finally {
      await stores.close();
    }
  });

  it('keeps retrying a contended tenant guard past the attempt cap within one request budget', async () => {
    const server = new FakeManagedSessionStore();
    let contended = 5;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).includes('/restore?') && contended > 0) {
        contended--;
        return jsonResponse(
          { error: { code: 'tenant_guard_contended', message: 'held' } },
          503,
        );
      }
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await expect(handle.read()).resolves.toBeDefined();
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).includes('/restore?'),
        ),
      ).toHaveLength(6);
    } finally {
      await stores.close();
    }
  });

  it('keeps the transient retry allowance after spending guard retries', async () => {
    const server = new FakeManagedSessionStore();
    let contended = 4;
    let dropped = 2;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).includes('/restore?')) {
        if (contended > 0) {
          contended--;
          return jsonResponse(
            { error: { code: 'tenant_guard_contended', message: 'held' } },
            503,
          );
        }
        if (dropped > 0) {
          dropped--;
          throw new TypeError('fetch failed');
        }
      }
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      const started = Date.now();
      await expect(handle.read()).resolves.toBeDefined();
      const elapsedMs = Date.now() - started;
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).includes('/restore?'),
        ),
      ).toHaveLength(7);
      // Four 250 ms guard pauses, then the two transient backoffs at
      // their first and second steps (~200 ms and ~400 ms): about 1.7 s.
      // Scaling the transient backoff by the total attempt count instead
      // would sleep ~1.0 s and ~1.2 s there, about 3.3 s in all (#13800
      // R2-6).
      expect(elapsedMs).toBeLessThan(2_600);
    } finally {
      await stores.close();
    }
  });

  it('retries a contended guard on a non-retryable POST because the store rolled it back', async () => {
    const server = new FakeManagedSessionStore();
    let contended = 4;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).endsWith('/recovery:block') && contended > 0) {
        contended--;
        return jsonResponse(
          { error: { code: 'tenant_guard_contended', message: 'held' } },
          503,
        );
      }
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await stores.assertWritable();
      await handle.blockRecovery!({
        status: 'BLOCKED_RESOURCE',
        detailCode: 'managed_session_test',
      });
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/recovery:block'),
        ),
      ).toHaveLength(5);
    } finally {
      await stores.close();
    }
  });

  it('pushes ingest batches as the writer and allows only the park marker after the seal', async () => {
    const server = new FakeManagedSessionStore();
    const ingested: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).endsWith('/events:ingest')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        ingested.push(body);
        if (body['afterSequence'] === 9)
          return jsonResponse(
            {
              error: {
                code: 'managed_event_ingest_cursor_mismatch',
                message: 'behind',
                cursor: 2,
              },
            },
            409,
          );
        return jsonResponse({
          cursor: body['throughSequence'],
          leaseRenewAfterMillis: 20_000,
          terminal: body['end'] === undefined,
        });
      }
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    const request = {
      eventEpoch: 'epoch_1',
      turnId: 'turn_1',
      promptId: 'prompt-1',
      afterSequence: 0,
      throughSequence: 2,
      events: [{ v: 1, id: 1, type: 'session_update', data: {} }],
    };
    await stores.journalStore.open({ sessionKey: SESSION_KEY });
    await stores.assertWritable();
    await expect(stores.ingestEvents(request)).resolves.toEqual({
      cursor: 2,
      leaseRenewAfterMillis: 20_000,
      terminal: true,
    });
    expect(ingested[0]).toMatchObject({
      workspaceId: SESSION_KEY.workspaceId,
      writerId: 'harness-a',
      writerGeneration: expect.any(Number),
      ...request,
    });
    expect(ingested[0]).not.toHaveProperty('end');
    await expect(
      stores.ingestEvents({ ...request, afterSequence: 9 }),
    ).rejects.toMatchObject({
      remoteCode: 'managed_event_ingest_cursor_mismatch',
      details: { cursor: 2 },
    });

    await stores.close();
    await expect(stores.ingestEvents(request)).rejects.toThrow(
      'writer is not active',
    );
    for (const end of ['parked', 'handed_over'] as const) {
      await expect(
        stores.ingestEvents({ ...request, end }),
      ).resolves.toMatchObject({ cursor: 2, terminal: false });
      expect(ingested.at(-1)).toMatchObject({ end });
    }
  });

  it('gives up on a persistently contended guard at the request deadline', async () => {
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).includes('/restore?'))
        return jsonResponse(
          { error: { code: 'tenant_guard_contended', message: 'held' } },
          503,
        );
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
      requestTimeoutMs: 1_500,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      const started = Date.now();
      await expect(handle.read()).rejects.toMatchObject({
        status: 503,
        remoteCode: 'tenant_guard_contended',
      });
      // The guard retries run until less than one 250 ms pause of the
      // 1 500 ms budget remains, so the give-up lands at about 1 250 ms:
      // pin it from below too, or a client that quits early stays green.
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_200);
      expect(Date.now() - started).toBeLessThan(1_500 + 1_000);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).includes('/restore?'),
        ).length,
      ).toBeGreaterThan(3);
    } finally {
      await stores.close();
    }
  });

  it('answers the last consecutive transport failure with the path and attempt count', async () => {
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).includes('/restore?'))
        throw new TypeError('fetch failed');
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await expect(handle.read()).rejects.toThrow(
        ManagedSessionStoreTransportError,
      );
      await expect(handle.read()).rejects.toThrow(
        /GET \/restore\?[^ ]* failed after 3 attempts/,
      );
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).includes('/restore?'),
        ),
      ).toHaveLength(6);
    } finally {
      await stores.close();
    }
  });

  it('retries a journal read whose response body drops mid-stream', async () => {
    const server = new FakeManagedSessionStore();
    let dropped = true;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (dropped && requestUrl(input).includes('/restore?')) {
        dropped = false;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"part'));
              controller.error(new TypeError('terminated'));
            },
          }),
          {
            status: 200,
            headers: {
              'Cache-Control': 'no-store',
              'Content-Type': 'application/json',
            },
          },
        );
      }
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await handle.read();
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).includes('/restore?'),
        ),
      ).toHaveLength(2);
    } finally {
      await stores.close();
    }
  });

  it.each([
    { name: 'ordered response', status: 200, code: '', singles: 0 },
    { name: 'reordered response', status: 200, code: '', singles: 0 },
    { name: 'corrupt response', status: 200, code: '', singles: 0 },
    { name: 'missing route', status: 404, code: 'not_found', singles: 2 },
    { name: 'empty missing route', status: 404, code: '', singles: 2 },
    {
      name: 'method unsupported',
      status: 405,
      code: 'method_not_allowed',
      singles: 2,
    },
    {
      name: 'unsupported storage',
      status: 409,
      code: 'managed_session_message_read_batch_unsupported',
      singles: 2,
    },
    {
      name: 'missing body',
      status: 404,
      code: 'managed_session_resource_not_found',
      singles: 0,
    },
    {
      name: 'invalid writer',
      status: 403,
      code: 'writer_credential_invalid',
      singles: 0,
    },
  ])(
    'reads message bodies with $name',
    async ({ name, status, code, singles }) => {
      const bodies = [Buffer.from('{}'), Buffer.from('[]')];
      const makeRefs = (prefix: string) =>
        bodies.map((body, index) => ({
          resourceId: `${prefix}${index}`,
          kind: 'managed-message',
          schemaVersion: 1,
          byteLength: body.byteLength,
          digest: createHash('sha256').update(body).digest('hex'),
        }));
      const refs = makeRefs('message-');
      // A repeat read of the same refs is served from the verified resource
      // cache, so observing whether batching stays enabled needs uncached ids.
      const retryRefs = makeRefs('retry-');
      const served = new Map<
        string,
        { ref: (typeof refs)[number]; body: (typeof bodies)[number] }
      >();
      for (const set of [refs, retryRefs])
        set.forEach((ref, index) =>
          served.set(ref.resourceId, { ref, body: bodies[index]! }),
        );
      const server = new FakeManagedSessionStore();
      const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
        const path = new URL(requestUrl(input)).pathname;
        if (path.endsWith('/resources:read-batch')) {
          expect(init?.method).toBe('POST');
          const request = JSON.parse(String(init?.body)) as {
            resourceIds: string[];
          };
          const shape = (set: typeof refs) => ({
            workspaceId: SESSION_KEY.workspaceId,
            resourceIds: set.map((ref) => ref.resourceId),
          });
          expect([shape(refs), shape(retryRefs)]).toContainEqual(request);
          if (status !== 200)
            return code
              ? jsonResponse({ error: { code, message: name } }, status)
              : new Response(null, { status });
          const rows = request.resourceIds.map((resourceId) => {
            const entry = served.get(resourceId)!;
            return { ...entry.ref, bytes: entry.body.toString('base64') };
          });
          if (name === 'reordered response') rows.reverse();
          if (name === 'corrupt response') rows[0]!.bytes = rows[1]!.bytes;
          return jsonResponse(rows);
        }
        const resourceId = [...served.keys()].find((id) =>
          path.endsWith(`/resources/${id}`),
        );
        if (resourceId === undefined) return server.fetch(input, init);
        const entry = served.get(resourceId)!;
        return new Response(entry.body, {
          headers: {
            'Cache-Control': 'no-store',
            'X-Qwen-Resource-Kind': entry.ref.kind,
            'X-Qwen-Resource-Schema-Version': String(entry.ref.schemaVersion),
            'X-Qwen-Resource-Digest': entry.ref.digest,
          },
        });
      });
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://session-store.test',
        allowInsecureHttp: true,
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        const read = stores.resourceStore.readMessageBodies!(refs);
        if (name === 'ordered response' || singles > 0) {
          await expect(read).resolves.toEqual(bodies);
        } else if (status === 200) {
          await expect(read).rejects.toThrow(
            ManagedSessionResourceUnreadableError,
          );
          await expect(read).rejects.toThrow('integrity verification');
        } else {
          await expect(read).rejects.toMatchObject({
            status,
            remoteCode: code,
          });
        }
        expect(
          fetchFn.mock.calls.filter(([url]) =>
            requestUrl(url).includes('/resources/'),
          ),
        ).toHaveLength(singles);
        const batchCalls = () =>
          fetchFn.mock.calls.filter(([url]) =>
            requestUrl(url).endsWith('/resources:read-batch'),
          );
        // 404/405 mean the route is absent, so batching stays off; a 409 is a
        // per-call storage conflict, so the next uncached read batches again.
        if (singles > 0 && status !== 409) {
          await expect(
            stores.resourceStore.readMessageBodies!(retryRefs),
          ).resolves.toEqual(bodies);
          expect(batchCalls()).toHaveLength(1);
        } else if (status === 409) {
          await expect(
            stores.resourceStore.readMessageBodies!(retryRefs),
          ).resolves.toEqual(bodies);
          expect(batchCalls()).toHaveLength(2);
        }
      } finally {
        await stores.close();
      }
    },
  );

  it('falls back to single reads when batch preconditions are not met', async () => {
    const server = new FakeManagedSessionStore();
    const persisted = new Map<
      string,
      { ref: ManagedSessionDurableRef; bytes: Buffer }
    >();
    const addPersisted = (
      resourceId: string,
      bytes: Buffer,
      kind: string = 'managed-message',
    ): ManagedSessionDurableRef => {
      const ref: ManagedSessionDurableRef = {
        resourceId,
        kind,
        schemaVersion: 1,
        byteLength: bytes.byteLength,
        digest: createHash('sha256').update(bytes).digest('hex'),
      };
      persisted.set(resourceId, { ref, bytes });
      return ref;
    };
    const inlineRef = addPersisted('message-inline', Buffer.from('{"a":1}'));
    const oversizeBytes = Buffer.alloc(MANAGED_MESSAGE_INLINE_BYTES + 1, 0x61);
    const oversizeRef = addPersisted('message-oversize', oversizeBytes);
    const nonMessageRef = addPersisted(
      'other-kind',
      Buffer.from('{"other":true}'),
      'managed-checkpoint',
    );
    const batchOverLimitRefs = Array.from(
      { length: MANAGED_MESSAGE_READ_BATCH_SIZE + 1 },
      (_, index) =>
        addPersisted(`message-limit-${index}`, Buffer.from(`{"i":${index}}`)),
    );
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const pathname = new URL(requestUrl(input)).pathname;
      if (pathname.endsWith('/resources:read-batch')) {
        throw new Error('resources:read-batch must not be called');
      }
      const marker = '/resources/';
      const idx = pathname.indexOf(marker);
      if (idx !== -1) {
        const id = decodeURIComponent(pathname.slice(idx + marker.length));
        const entry = persisted.get(id);
        if (entry) {
          return new Response(new Uint8Array(entry.bytes), {
            headers: {
              'Cache-Control': 'no-store',
              'X-Qwen-Resource-Kind': entry.ref.kind,
              'X-Qwen-Resource-Schema-Version': String(entry.ref.schemaVersion),
              'X-Qwen-Resource-Digest': entry.ref.digest,
            },
          });
        }
      }
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      const stagedBytes = Buffer.from('{"staged":true}');
      const stagedRef = await stores.resourceStore.publish(
        'managed-message',
        stagedBytes,
      );

      await expect(
        stores.resourceStore.readMessageBodies!([inlineRef]),
      ).resolves.toEqual([persisted.get(inlineRef.resourceId)!.bytes]);
      await expect(
        stores.resourceStore.readMessageBodies!([stagedRef, inlineRef]),
      ).resolves.toEqual([
        stagedBytes,
        persisted.get(inlineRef.resourceId)!.bytes,
      ]);
      await expect(
        stores.resourceStore.readMessageBodies!([inlineRef, oversizeRef]),
      ).resolves.toEqual([
        persisted.get(inlineRef.resourceId)!.bytes,
        oversizeBytes,
      ]);
      await expect(
        stores.resourceStore.readMessageBodies!([inlineRef, nonMessageRef]),
      ).resolves.toEqual([
        persisted.get(inlineRef.resourceId)!.bytes,
        persisted.get(nonMessageRef.resourceId)!.bytes,
      ]);
      await expect(
        stores.resourceStore.readMessageBodies!([inlineRef, inlineRef]),
      ).resolves.toEqual([
        persisted.get(inlineRef.resourceId)!.bytes,
        persisted.get(inlineRef.resourceId)!.bytes,
      ]);
      await expect(
        stores.resourceStore.readMessageBodies!(batchOverLimitRefs),
      ).resolves.toEqual(
        batchOverLimitRefs.map((ref) => persisted.get(ref.resourceId)!.bytes),
      );
      expect(
        fetchFn.mock.calls.filter(([url]) =>
          requestUrl(url).endsWith('/resources:read-batch'),
        ),
      ).toHaveLength(0);
    } finally {
      await stores.close();
    }
  });

  it('retries a resource read whose response body drops mid-stream', async () => {
    const bytes = Buffer.from('{"captured":true}');
    const ref = {
      resourceId: 'segment-mid-stream',
      kind: 'managed-tool-result-content',
      schemaVersion: 1,
      byteLength: bytes.byteLength,
      digest: createHash('sha256').update(bytes).digest('hex'),
    };
    let dropped = true;
    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      const url = requestUrl(input);
      if (url.endsWith('/writers:acquire'))
        return jsonResponse({
          writerGeneration: 1,
          leaseUntil: Date.now() + 300_000,
          journalRevision: 0,
          committedSequence: 0,
          activationEpoch: 0,
        });
      if (url.endsWith('/writers:seal'))
        return jsonResponse({
          writerGeneration: 1,
          state: 'SEALED',
          replayed: false,
        });
      if (url.includes('/resources/')) {
        if (dropped) {
          dropped = false;
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(bytes.subarray(0, 4));
                controller.error(new TypeError('terminated'));
              },
            }),
            {
              status: 200,
              headers: {
                'Cache-Control': 'no-store',
                'Content-Type': 'application/octet-stream',
              },
            },
          );
        }
        return new Response(bytes, {
          status: 200,
          headers: {
            'Cache-Control': 'no-store',
            'Content-Type': 'application/octet-stream',
            'X-Qwen-Resource-Kind': ref.kind,
            'X-Qwen-Resource-Schema-Version': String(ref.schemaVersion),
            'X-Qwen-Resource-Digest': ref.digest,
          },
        });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await expect(stores.resourceStore.read(ref)).resolves.toEqual(bytes);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).includes('/resources/'),
        ),
      ).toHaveLength(2);
    } finally {
      await stores.close();
    }
  });

  it('blocks a wedged read for no longer than one requestTimeoutMs', async () => {
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>((input, init) =>
      requestUrl(input).includes('/restore?')
        ? new Promise<Response>((_resolve, reject) => {
            const signal = (init as RequestInit | undefined)?.signal;
            signal?.addEventListener('abort', () =>
              reject(signal.reason as Error),
            );
          })
        : server.fetch(input, init),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      requestTimeoutMs: 60,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      const started = Date.now();
      await expect(handle.read()).rejects.toThrow(
        ManagedSessionStoreTransportError,
      );
      await expect(handle.read()).rejects.toThrow(/GET \/restore\?/);
      const elapsed = Date.now() - started;
      // One wedged read must settle near one timeout, never three: the
      // deadline-boundary guard races the libuv timer, so a sub-millisecond
      // early abort can add one doomed ~1ms attempt plus backoff; bound the
      // result by the guarantee, not an exact count.
      expect(elapsed).toBeLessThan(900);
      const restores = fetchFn.mock.calls.filter(([input]) =>
        requestUrl(input).includes('/restore?'),
      );
      expect(restores.length).toBeGreaterThanOrEqual(1);
      expect(restores.length).toBeLessThanOrEqual(3);
    } finally {
      await stores.close();
    }
  });

  it('does not retry a read answered with a refusal status', async () => {
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).includes('/restore?'))
        return jsonResponse(
          { error: { code: 'managed_session_not_found', message: 'gone' } },
          404,
        );
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await expect(handle.read()).rejects.toThrow(ManagedSessionStoreHttpError);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).includes('/restore?'),
        ),
      ).toHaveLength(1);
    } finally {
      await stores.close();
    }
  });

  it('retries a lease renewal dropped mid-flight but never a commit', async () => {
    const server = new FakeManagedSessionStore();
    let dropRenew = true;
    let dropBlock = true;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = requestUrl(input);
      if (dropRenew && url.endsWith('/writers:renew')) {
        dropRenew = false;
        throw new TypeError('fetch failed');
      }
      if (dropBlock && url.endsWith('/recovery:block')) {
        dropBlock = false;
        throw new TypeError('fetch failed');
      }
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await stores.assertWritable();
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:renew'),
        ),
      ).toHaveLength(2);
      await expect(
        handle.blockRecovery!({
          status: 'BLOCKED_RESOURCE',
          detailCode: 'managed_session_test',
        }),
      ).rejects.toThrow(ManagedSessionStoreTransportError);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/recovery:block'),
        ),
      ).toHaveLength(1);
    } finally {
      await stores.close();
    }
  });

  it('commits the resources a Stage H record names and rebuilds it cold', async () => {
    const server = new FakeManagedSessionStore();
    const open = await createSessionOpener(server);
    const first = await open('harness-a', TOKEN_A);
    const commandRef = await first.resources.publish(
      'managed-tool-args',
      Buffer.from('{"command":"tail -f build.log"}', 'utf8'),
    );
    const start = {
      monitorId: 'monitor-1',
      ownerScopeId: 'scope-main',
      commandRef,
      maxEvents: 100,
      idleTimeoutMs: 60_000,
      debounceMs: 0,
      startReceiptRef: null,
      observationSequence: 0,
      lastObservationRef: null,
      notifiedThrough: 0,
      stopReason: null,
      outputRef: null,
      run: {
        state: 'admitted',
        reason: null,
        definition: null,
        executionCallId: 'call-monitor-1',
        effectId: null,
        dispatchId: null,
        deliveryId: null,
        execution: 'intent',
        runtime: null,
        delivery: null,
      },
    };
    const committed = await first.authority.commitExtensionRecord(
      {
        operation: 'commitMonitorRun',
        commandId: 'monitor-1:1',
        sessionKey: SESSION_KEY,
        contentDigest: 'e'.repeat(64),
      },
      { domain: 'monitor_run', record: start },
      { class: 'trusted_entry' },
    );
    // The args are named only inside the body, and still travel with it.
    expect(server.commits.at(-1)?.['resources']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resourceId: committed.recordRef.resourceId,
          kind: 'managed-monitor_run',
          bytesBase64: expect.any(String),
        }),
        expect.objectContaining({
          resourceId: commandRef.resourceId,
          bytesBase64: Buffer.from('{"command":"tail -f build.log"}').toString(
            'base64',
          ),
        }),
      ]),
    );
    const mcpTemplate = JSON.parse(
      readFileSync(
        new URL(
          './contracts/managed-mcp-record-v1.fixtures.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ).templates.mcp_configuration as McpConfiguration;
    const commitMcp = (commandId: string, record: unknown) =>
      first.authority.commitExtensionRecord(
        {
          operation: 'commitMcpConfiguration',
          commandId,
          sessionKey: SESSION_KEY,
          contentDigest: 'a'.repeat(64),
        },
        { domain: 'mcp_configuration', record },
        { class: 'trusted_entry' },
      );
    await commitMcp('configure-1', mcpTemplate);
    const dispatched = {
      ...mcpTemplate,
      run: {
        ...mcpTemplate.run,
        state: 'running',
        execution: 'dispatch_started',
        runtime: { runtimeBindingId: 'binding', generation: '1' },
      },
    };
    await commitMcp('configure-dispatch', dispatched);
    const catalogRef = await first.resources.publish(
      'mcp-catalog',
      Buffer.from('{"tools":[]}'),
    );
    const configured = {
      ...dispatched,
      catalogRef,
      catalogRevision: 1,
      connectionGeneration: 1,
      run: { ...dispatched.run, state: 'settled', execution: 'settled' },
    };
    await commitMcp('configure-settled', configured);
    expect(server.commits.at(-1)?.['resources']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resourceId: catalogRef.resourceId,
          bytesBase64: Buffer.from('{"tools":[]}').toString('base64'),
        }),
      ]),
    );
    const hookTemplates = JSON.parse(
      readFileSync(
        new URL(
          './contracts/managed-hook-record-v1.fixtures.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ).templates as {
      hook_registration: HookRegistration;
      hook_execution: HookExecution;
    };
    const registration = { ...hookTemplates.hook_registration, catalogRef };
    const commitHook = (
      commandId: string,
      domain: 'hook_registration' | 'hook_execution',
      record: unknown,
    ) =>
      first.authority.commitExtensionRecord(
        {
          operation: 'commitHookRecord',
          commandId,
          sessionKey: SESSION_KEY,
          contentDigest: 'b'.repeat(64),
        },
        { domain, record },
        { class: 'trusted_entry' },
      );
    for (const state of ['admitted', 'running', 'settled'] as const)
      await commitHook(`register-${state}`, 'hook_registration', {
        ...registration,
        run: { ...registration.run, state },
      });
    const orphanRef = await first.resources.publish(
      'untrusted-user-object',
      Buffer.from('{}'),
    );
    const messageCases = [
      [{ role: 'user', content: 'small snapshot' }],
      [{ role: 'user', content: '😀'.repeat(40_000) }],
    ];
    for (const [index, messages] of messageCases.entries()) {
      const bytes = Buffer.from(JSON.stringify(messages));
      const parts: ManagedSessionDurableRef[] = [];
      if (bytes.length > 60 * 1024) {
        for (let offset = 0; offset < bytes.length; offset += 60 * 1024)
          parts.push(
            await first.resources.publish(
              'managed-hook-message-part',
              bytes.subarray(offset, offset + 60 * 1024),
            ),
          );
      }
      const messagesRef = await first.resources.publish(
        parts.length ? 'managed-hook-message-chunks' : 'managed-hook-messages',
        parts.length ? Buffer.from(JSON.stringify({ parts })) : bytes,
      );
      const planRef = await first.resources.publish(
        'managed-hook-plan',
        Buffer.from(
          JSON.stringify({
            input: { userObject: orphanRef },
            messagesRef,
          }),
        ),
      );
      const executionId = `messages-${index}`;
      await commitHook(executionId, 'hook_execution', {
        ...hookTemplates.hook_execution,
        hookExecutionId: executionId,
        occurrenceId: executionId,
        planRef,
        inputRef: catalogRef,
        onceKey: null,
        run: { ...hookTemplates.hook_execution.run, effectId: executionId },
      });
      const uploaded = server.commits.at(-1)!['resources'] as Array<{
        resourceId: string;
      }>;
      expect(uploaded.map((ref) => ref.resourceId)).toEqual(
        expect.arrayContaining([
          planRef.resourceId,
          messagesRef.resourceId,
          ...parts.map((ref) => ref.resourceId),
        ]),
      );
      expect(uploaded.map((ref) => ref.resourceId)).not.toContain(
        orphanRef.resourceId,
      );
      const snapshotResources = new Map<
        string,
        {
          ref: ManagedSessionDurableRef;
          bytesBase64: string;
          referencedRevisions: number[];
        }
      >();
      for (const [revision, commit] of server.commits.entries()) {
        for (const raw of commit['resources'] as ManagedSessionDurableRef[]) {
          const { resourceId, kind, schemaVersion, byteLength, digest } = raw;
          const ref = { resourceId, kind, schemaVersion, byteLength, digest };
          const resource = snapshotResources.get(resourceId) ?? {
            ref,
            bytesBase64: (await first.resources.read(ref)).toString('base64'),
            referencedRevisions: [],
          };
          resource.referencedRevisions.push(revision + 1);
          snapshotResources.set(resourceId, resource);
        }
      }
      const transactions = server.commits.map((commit, revision) => ({
        ...commit,
        journalRevision: revision + 1,
        recordEncoding: 'identity',
        byteLength: Buffer.from(String(commit['recordBytesBase64']), 'base64')
          .length,
      }));
      const snapshotInput = {
        format: 'qwen-csi-receipt-checkpoint-snapshot/1',
        sessionKey: SESSION_KEY,
        head: {
          state: 'ACTIVE',
          writerGeneration: 1,
          journalRevision: transactions.length,
          committedSequence: first.authority.committedSequence,
          lastCommitDigest: first.authority.commitProof.committedPrefixHash,
          activationEpoch: first.activation.epoch,
          latestCheckpointResourceId: null,
          compactedThroughRevision: 0,
          recoveryStatus: 'READY',
          recoveryDetailCode: null,
        },
        transactions,
        resources: [...snapshotResources.values()],
      };
      const snapshot = readOnlyManagedSessionSnapshot(snapshotInput);
      expect((await snapshot.journal.read()).committed).toBe(
        first.authority.committedSequence,
      );
      expect(await snapshot.resources.read(messagesRef)).toEqual(
        await first.resources.read(messagesRef),
      );
      for (const part of parts)
        expect(await snapshot.resources.read(part)).toEqual(
          await first.resources.read(part),
        );
      expect(() =>
        readOnlyManagedSessionSnapshot({
          ...snapshotInput,
          resources: [
            ...snapshotInput.resources,
            {
              ref: orphanRef,
              bytesBase64: Buffer.from('{}').toString('base64'),
              referencedRevisions: [transactions.length],
            },
          ],
        }),
      ).toThrow('snapshot resource enumeration conflicts.');
    }
    const inputCases = [
      { tool_name: 'skill', tool_response: { output: 'small input' } },
      { tool_name: 'skill', tool_response: { output: '😀'.repeat(20_000) } },
    ];
    for (const [index, hookInput] of inputCases.entries()) {
      const bytes = Buffer.from(JSON.stringify(hookInput));
      const parts: ManagedSessionDurableRef[] = [];
      if (bytes.length > 60 * 1024) {
        for (let offset = 0; offset < bytes.length; offset += 60 * 1024)
          parts.push(
            await first.resources.publish(
              'managed-hook-input-part',
              bytes.subarray(offset, offset + 60 * 1024),
            ),
          );
      }
      const inputRef = await first.resources.publish(
        parts.length ? 'managed-hook-input-chunks' : 'managed-hook-input',
        parts.length ? Buffer.from(JSON.stringify({ parts })) : bytes,
      );
      const planRef = await first.resources.publish(
        'managed-hook-plan',
        Buffer.from(JSON.stringify({ inputRef })),
      );
      const executionId = `inputs-${index}`;
      const opening: HookExecution = {
        ...hookTemplates.hook_execution,
        hookExecutionId: executionId,
        occurrenceId: executionId,
        planRef,
        inputRef,
        onceKey: null,
        run: { ...hookTemplates.hook_execution.run, effectId: executionId },
      };
      await commitHook(executionId, 'hook_execution', opening);
      const uploaded = server.commits.at(-1)!['resources'] as Array<{
        resourceId: string;
      }>;
      expect(uploaded.map((ref) => ref.resourceId)).toEqual(
        expect.arrayContaining([
          planRef.resourceId,
          inputRef.resourceId,
          ...parts.map((ref) => ref.resourceId),
        ]),
      );
      // A subsequent revision after staging release still closes over committed parts.
      await commitHook(`${executionId}:running`, 'hook_execution', {
        ...opening,
        run: {
          ...opening.run,
          state: 'running',
          execution: 'dispatch_started',
        },
      });
      const secondUploaded = server.commits.at(-1)!['resources'] as Array<{
        resourceId: string;
      }>;
      expect(secondUploaded.map((ref) => ref.resourceId)).toEqual(
        expect.arrayContaining([
          planRef.resourceId,
          inputRef.resourceId,
          ...parts.map((ref) => ref.resourceId),
        ]),
      );
    }
    const views = first.authority.taskViews();
    expect(views).toHaveLength(1);
    await first.close();

    const restored = await open('harness-b', TOKEN_B);
    expect(restored.authority.taskViews()).toEqual(views);
    expect(
      restored.authority.extensionRecordsInDomain('mcp_configuration')[0],
    ).toMatchObject({
      task: null,
      record: configured,
    });
    expect(await restored.resources.read(catalogRef)).toEqual(
      Buffer.from('{"tools":[]}'),
    );
    expect(
      restored.authority.extensionRecord('monitor_run', 'monitor-1'),
    ).toMatchObject({ revision: 1, recordRef: committed.recordRef });
    for (const [index, messages] of messageCases.entries()) {
      const execution = restored.authority.extensionRecord(
        'hook_execution',
        `messages-${index}`,
      )!.record as HookExecution;
      const plan = JSON.parse(
        (await restored.resources.read(execution.planRef)).toString(),
      ) as { messagesRef: ManagedSessionDurableRef };
      let bytes = await restored.resources.read(plan.messagesRef);
      if (plan.messagesRef.kind === 'managed-hook-message-chunks') {
        const manifest = JSON.parse(bytes.toString()) as {
          parts: ManagedSessionDurableRef[];
        };
        bytes = Buffer.concat(
          await Promise.all(
            manifest.parts.map((ref) => restored.resources.read(ref)),
          ),
        );
      }
      expect(JSON.parse(bytes.toString('utf8'))).toEqual(messages);
    }
    for (const [index, hookInput] of inputCases.entries()) {
      const execution = restored.authority.extensionRecord(
        'hook_execution',
        `inputs-${index}`,
      )!.record as HookExecution;
      const plan = JSON.parse(
        (await restored.resources.read(execution.planRef)).toString(),
      ) as { inputRef: ManagedSessionDurableRef };
      let bytes = await restored.resources.read(plan.inputRef);
      if (plan.inputRef.kind === 'managed-hook-input-chunks') {
        const manifest = JSON.parse(bytes.toString()) as {
          parts: ManagedSessionDurableRef[];
        };
        bytes = Buffer.concat(
          await Promise.all(
            manifest.parts.map((ref) => restored.resources.read(ref)),
          ),
        );
      }
      expect(JSON.parse(bytes.toString('utf8'))).toEqual(hookInput);
    }
    await expect(restored.resources.read(orphanRef)).rejects.toMatchObject({
      status: 404,
    });
    await restored.close();
  });

  it('writes the Stage H transactions that the Java store replays', async () => {
    // ManagedSessionStoreIntegrationTest sends these requests to the Java
    // Session store, which must accept them and project the same tasks.
    const fixture = new URL(
      './contracts/managed-extension-journal-v1.fixtures.json',
      import.meta.url,
    );
    vi.useFakeTimers({ now: 1_790_000_000_000, toFake: ['Date'] });
    ids.fixed = true;
    ids.next = 0;
    try {
      const server = new FakeManagedSessionStore();
      const runtimeBaseDir = await mkdtemp(
        path.join(tmpdir(), 'managed-http-golden-'),
      );
      temporaryDirectories.push(runtimeBaseDir);
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn: server.fetch,
      });
      const session = await openManagedSession({
        runtimeBaseDir,
        sessionId: SESSION_KEY.sessionId,
        transcriptPath: path.join(runtimeBaseDir, 'session.jsonl'),
        sessionKey: SESSION_KEY,
        cwd: '/workspace',
        version: 'test',
        workerId: 'harness-a',
        activationLeaseDurationMs: 60_000,
        journalStore: stores.journalStore,
        resourceStore: stores.resourceStore,
        create: {
          definitionRef: await stores.resourceStore.publish(
            'managed-session-definition',
            Buffer.from('{}', 'utf8'),
          ),
          rootSnapshotRef: await stores.resourceStore.publish(
            'managed-session-root-snapshot',
            Buffer.from('{}', 'utf8'),
          ),
          createdBy: 'test',
        },
      });
      const command = (commandId: string) => ({
        operation: 'commitMonitorRun',
        commandId,
        sessionKey: SESSION_KEY,
        contentDigest: 'e'.repeat(64),
      });
      const start = {
        monitorId: 'monitor-1',
        ownerScopeId: 'scope-main',
        commandRef: await session.resources.publish(
          'managed-tool-args',
          Buffer.from('{"command":"tail -f build.log"}', 'utf8'),
        ),
        maxEvents: 100,
        idleTimeoutMs: 60_000,
        debounceMs: 0,
        startReceiptRef: null,
        observationSequence: 0,
        lastObservationRef: null,
        notifiedThrough: 0,
        stopReason: null,
        outputRef: null,
        run: {
          state: 'admitted',
          reason: null,
          definition: null,
          executionCallId: 'call-monitor-1',
          effectId: null,
          dispatchId: null,
          deliveryId: null,
          execution: 'intent',
          runtime: null,
          delivery: null,
        },
      };
      await session.authority.commitExtensionRecord(
        command('monitor-1:1'),
        { domain: 'monitor_run', record: start },
        { class: 'trusted_entry' },
      );
      vi.setSystemTime(1_790_000_001_000);
      // The second revision also queues a notification, so its transaction
      // holds the record event, the input and the wake.
      await session.authority.commitExtensionRecord(
        command('monitor-1:2'),
        {
          domain: 'monitor_run',
          record: {
            ...start,
            run: {
              ...start.run,
              execution: 'dispatch_started',
              runtime: { runtimeBindingId: 'binding-1', generation: '1' },
            },
          },
          input: {
            inputId: 'monitor-1:notify:1',
            turnId: 'monitor-1:notify:1',
            source: 'monitor',
            contentRef: await session.resources.publish(
              'managed-input',
              Buffer.from('{"text":"build.log changed"}', 'utf8'),
            ),
            deadline: null,
            admissionRef: await session.resources.publish(
              'managed-admission',
              Buffer.from('{}', 'utf8'),
            ),
            wakeReason: 'input',
          },
        },
        { class: 'trusted_entry' },
      );
      vi.setSystemTime(1_790_000_002_000);
      // A free-form cancel target names the five ref fields in a json
      // position: the writer must not collect it, and the oracle below
      // answers from the writer's own contract, so the two cannot drift.
      await session.authority.appendExecutionEvent(
        {
          operation: 'requestCancel',
          commandId: 'cancel-1',
          sessionKey: SESSION_KEY,
          contentDigest: 'e'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'cancel:req-1',
          sessionKey: SESSION_KEY,
          kind: 'cancel.requested',
          occurredAt: 1_790_000_002_000,
          payload: {
            requestId: 'req-1',
            target: {
              resourceId: 'not-a-ref',
              kind: 'not-a-ref-kind',
              schemaVersion: 1,
              byteLength: 2,
              digest: 'not-a-digest',
            },
            reason: 'user asked',
            requestedBy: 'test',
          },
        }),
        { class: 'trusted_entry' },
      );
      const written = {
        contractVersion: 1,
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        commits: server.commits,
        tasks: session.authority.taskViews(),
      };
      await session.close();
      if (process.env['QWEN_WRITE_GOLDEN'] === '1') {
        writeFileSync(fixture, `${JSON.stringify(written, null, 2)}\n`);
      }
      // Every ref a commit's own records declare must ship in that commit's
      // resources. This reads the writer's output rather than the fixture, so
      // regenerating the golden cannot launder a ref-collection regression
      // into a pass. One-directional by design: resources also carries the
      // transitive closure of refs nested inside resource bodies.
      for (const commit of written.commits) {
        const declared = refsDeclaredBy(String(commit['recordBytesBase64']));
        const shipped = new Set(
          (commit['resources'] as ManagedSessionDurableRef[]).map(
            (ref) => ref.resourceId,
          ),
        );
        for (const ref of declared) {
          expect(shipped.has(ref.resourceId)).toBe(true);
        }
      }
      expect(written).toEqual(JSON.parse(readFileSync(fixture, 'utf8')));
    } finally {
      ids.fixed = false;
      vi.useRealTimers();
    }
  });

  it('commits a cancel.requested whose free-form target names the five ref fields', async () => {
    const server = new FakeManagedSessionStore();
    const { session } = await bootStoresAndSession(server);
    try {
      // The target is a well-formed ref in a free-form json position: only a
      // harvester that collects refs beyond the schema-declared positions
      // would ship it, and this assertion fails on exactly that widening.
      const outcomeRef = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}', 'utf8'),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'requestCancel',
          commandId: 'cancel-1',
          sessionKey: SESSION_KEY,
          contentDigest: 'd'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'cancel:req-1',
          sessionKey: SESSION_KEY,
          kind: 'cancel.requested',
          occurredAt: 1,
          payload: {
            requestId: 'req-1',
            target: { ...outcomeRef },
            reason: 'user asked',
            requestedBy: 'test',
          },
        }),
        { class: 'trusted_entry' },
      );
      const commit = server.commits.at(-1);
      expect(commit).toMatchObject({ operation: 'requestCancel' });
      expect(commit?.['resources']).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it('commits the base transcript proof a reopen-over-existing-transcript header names', async () => {
    const server = new FakeManagedSessionStore();
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: server.fetch,
    });
    try {
      const definitionRef = await stores.resourceStore.publish(
        'managed-session-definition',
        Buffer.from('{}', 'utf8'),
      );
      const rootSnapshotRef = await stores.resourceStore.publish(
        'managed-session-root-snapshot',
        Buffer.from('{}', 'utf8'),
      );
      const proofRef = await stores.resourceStore.publish(
        'managed-transcript-proof',
        Buffer.from('proof', 'utf8'),
      );
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      // A replacement writer adopting a sealed session reopens over the base
      // transcript and its header names the proof; no writer in this repo
      // emits one yet, so the genesis records are written by hand.
      await journal.appendTransaction([
        {
          uuid: 'record-engine',
          parentUuid: null,
          sessionId: SESSION_KEY.sessionId,
          timestamp: '2026-09-22T00:00:00.000Z',
          type: 'system',
          subtype: 'session_execution_engine',
          cwd: '/workspace',
          version: 'test',
          systemPayload: { version: 1, engine: 'managed' },
        },
        {
          uuid: 'record-header',
          parentUuid: 'record-engine',
          sessionId: SESSION_KEY.sessionId,
          timestamp: '2026-09-22T00:00:00.000Z',
          type: 'system',
          subtype: 'managed_session_header_v1',
          cwd: '/workspace',
          version: 'test',
          managedSession: {
            formatVersion: 1,
            minimumReader: 'managed-session/1',
            sessionKey: SESSION_KEY,
            engine: 'managed',
            definitionRef,
            rootSnapshotRef,
            createdBy: 'test',
            baseTranscriptProof: proofRef,
          },
        },
      ]);
      expect(server.commits).toHaveLength(1);
      expect(server.commits[0]).toMatchObject({ operation: 'session.create' });
      const resources = server.commits[0]?.['resources'] as Array<
        Record<string, unknown>
      >;
      expect(resources).toHaveLength(3);
      expect(resources.map((resource) => resource['resourceId'])).toEqual(
        expect.arrayContaining([
          definitionRef.resourceId,
          rootSnapshotRef.resourceId,
          proofRef.resourceId,
        ]),
      );
    } finally {
      await stores.close();
    }
  });

  it('commits the manifest a blocked tool receipt carries only in its resources', async () => {
    const server = new FakeManagedSessionStore();
    const { session } = await bootStoresAndSession(server);
    try {
      // A blocked Shell capture commits its receipt with resultRef null, so
      // the manifest reaches the store only through the receipt's resources.
      const outcomeRef = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}', 'utf8'),
      );
      const manifestRef = await session.resources.publish(
        MANAGED_TOOL_RESULT_KINDS.manifest,
        Buffer.from('{}', 'utf8'),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'recordToolResult',
          commandId: 'receipt-blocked',
          sessionKey: SESSION_KEY,
          contentDigest: 'a'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'receipt:blocked',
          sessionKey: SESSION_KEY,
          kind: 'tool.receipt',
          occurredAt: 1,
          payload: {
            executionCallId: 'execution-blocked',
            toolOutcomeRef: outcomeRef,
            resultRef: null,
            resources: [manifestRef],
            historyRevision: sequence,
          },
        }),
        { class: 'trusted_entry' },
      );
      const commit = server.commits.at(-1);
      expect(commit).toMatchObject({ operation: 'recordToolResult' });
      expect(
        (commit?.['resources'] as Array<Record<string, unknown>>).map(
          (resource) => resource['resourceId'],
        ),
      ).toContain(manifestRef.resourceId);
    } finally {
      await session.close();
    }
  });

  it('still inspects a snapshot whose manifest names an unstaged page (#13930 R1-43)', async () => {
    // A manifest committed before the closure edge shipped names page
    // envelopes the store never uploaded. The read-side walk drops the
    // dangling page ref instead of ruling the whole snapshot corrupt —
    // remove the tolerance and the construction below throws.
    const server = new FakeManagedSessionStore();
    const { session } = await bootStoresAndSession(server);
    try {
      const pageRef = await session.resources.publish(
        MANAGED_TOOL_RESULT_KINDS.page,
        Buffer.from('abc', 'utf8'),
      );
      const manifest = Buffer.from(
        JSON.stringify({
          toolResult: 'managed-tool-result/1',
          type: 'manifest',
          tenantId: 'tenant',
          sessionId: 'session',
          turnId: 'turn',
          executionCallId: 'execution',
          callId: 'call',
          invocationDigest: `sha256:${'a'.repeat(64)}`,
          bindingGeneration: '1',
          captureId: 'capture',
          revision: 1,
          executionStatus: 'success',
          exitCode: 0,
          signal: null,
          captureScope: 'process_pipes',
          capturePolicy: 'complete_required',
          captureStatus: 'complete',
          captureReason: null,
          upstreamTruncated: false,
          contents: [
            {
              streamId: 'stdout',
              role: 'stdout',
              mimeType: 'application/octet-stream',
              state: 'sealed',
              byteLength: 3,
              digest: 'b'.repeat(64),
              missingRanges: [],
              body: {
                pages: [{ ref: pageRef, segmentCount: 1, byteLength: 3 }],
              },
            },
            {
              streamId: 'stderr',
              role: 'stderr',
              mimeType: 'application/octet-stream',
              state: 'sealed',
              byteLength: 0,
              digest: 'c'.repeat(64),
              missingRanges: [],
              body: { pages: [] },
            },
          ],
        }),
        'utf8',
      );
      const manifestRef = await session.resources.publish(
        MANAGED_TOOL_RESULT_KINDS.manifest,
        manifest,
      );
      const outcomeRef = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}', 'utf8'),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'recordToolResult',
          commandId: 'receipt-paged',
          sessionKey: SESSION_KEY,
          contentDigest: 'a'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'receipt:paged',
          sessionKey: SESSION_KEY,
          kind: 'tool.receipt',
          occurredAt: 1,
          payload: {
            executionCallId: 'execution-paged',
            toolOutcomeRef: outcomeRef,
            resultRef: null,
            resources: [manifestRef],
            historyRevision: sequence,
          },
        }),
        { class: 'trusted_entry' },
      );
      // Build the snapshot rows exactly the way the writer shipped them,
      // then drop the page body — the pre-closure-edge shape.
      const transactions = server.commits.map((commit, index) => ({
        ...commit,
        journalRevision: index + 1,
        recordEncoding: 'identity',
        byteLength: Buffer.from(String(commit['recordBytesBase64']), 'base64')
          .length,
      }));
      const resources = [] as Array<{
        ref: ManagedSessionDurableRef;
        bytesBase64: string;
        referencedRevisions: number[];
      }>;
      for (const [index, commit] of server.commits.entries()) {
        for (const raw of commit['resources'] as ManagedSessionDurableRef[]) {
          const ref = {
            resourceId: raw.resourceId,
            kind: raw.kind,
            schemaVersion: raw.schemaVersion,
            byteLength: raw.byteLength,
            digest: raw.digest,
          };
          resources.push({
            ref,
            bytesBase64: (await session.resources.read(ref)).toString('base64'),
            referencedRevisions: [index + 1],
          });
        }
      }
      const snapshotInput = {
        format: 'qwen-csi-receipt-checkpoint-snapshot/1',
        sessionKey: SESSION_KEY,
        head: {
          state: 'ACTIVE',
          writerGeneration: 1,
          journalRevision: transactions.length,
          committedSequence: session.authority.committedSequence,
          lastCommitDigest: session.authority.commitProof.committedPrefixHash,
          activationEpoch: session.activation.epoch,
          latestCheckpointResourceId: null,
          compactedThroughRevision: 0,
          recoveryStatus: 'READY',
          recoveryDetailCode: null,
        },
        transactions,
        resources,
      };
      const snapshot = readOnlyManagedSessionSnapshot({
        ...snapshotInput,
        resources: snapshotInput.resources.filter(
          ({ ref }) => ref.resourceId !== pageRef.resourceId,
        ),
      });
      expect(await snapshot.resources.read(manifestRef)).toEqual(
        await session.resources.read(manifestRef),
      );
      // Reading the absent page honestly reports its absence; the load
      // just no longer condemns the entire snapshot for it.
      await expect(snapshot.resources.read(pageRef)).rejects.toThrow(
        'snapshot resource is missing.',
      );
      // The tolerance is page-scoped: the manifest itself is a direct
      // reference of the receipt event, so dropping it is condemned by the
      // direct-reference guard before the walk ever runs.
      expect(() =>
        readOnlyManagedSessionSnapshot({
          ...snapshotInput,
          resources: snapshotInput.resources.filter(
            ({ ref }) => ref.resourceId !== manifestRef.resourceId,
          ),
        }),
      ).toThrow('snapshot direct resource reference is missing.');
    } finally {
      await session.close();
    }
  });

  it('still inspects a snapshot whose bundle names an unstaged contributions child (R3-1)', async () => {
    // A bundle committed before the contributions closure edge shipped names
    // a contributions child the store never uploaded. The read-side walk drops
    // the dangling contributions ref instead of ruling the whole snapshot
    // corrupt — remove the tolerance and the construction below throws.
    const server = new FakeManagedSessionStore();
    const { session } = await bootStoresAndSession(server);
    try {
      const contributionsRef = await session.resources.publish(
        'managed-extension-contributions',
        Buffer.from(JSON.stringify({ parts: [] }), 'utf8'),
      );
      const bundleRef = await session.resources.publish(
        'managed-extension-config-bundle',
        Buffer.from(
          JSON.stringify({ packages: [{ contributionsRef }] }),
          'utf8',
        ),
      );
      const outcomeRef = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}', 'utf8'),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'recordToolResult',
          commandId: 'receipt-bundle',
          sessionKey: SESSION_KEY,
          contentDigest: 'a'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'receipt:bundle',
          sessionKey: SESSION_KEY,
          kind: 'tool.receipt',
          occurredAt: 1,
          payload: {
            executionCallId: 'execution-bundle',
            toolOutcomeRef: outcomeRef,
            resultRef: null,
            resources: [bundleRef],
            historyRevision: sequence,
          },
        }),
        { class: 'trusted_entry' },
      );
      // Build the snapshot rows exactly the way the writer shipped them,
      // then drop the contributions body — the pre-closure-edge shape.
      const transactions = server.commits.map((commit, index) => ({
        ...commit,
        journalRevision: index + 1,
        recordEncoding: 'identity',
        byteLength: Buffer.from(String(commit['recordBytesBase64']), 'base64')
          .length,
      }));
      const resources = [] as Array<{
        ref: ManagedSessionDurableRef;
        bytesBase64: string;
        referencedRevisions: number[];
      }>;
      for (const [index, commit] of server.commits.entries()) {
        for (const raw of commit['resources'] as ManagedSessionDurableRef[]) {
          const ref = {
            resourceId: raw.resourceId,
            kind: raw.kind,
            schemaVersion: raw.schemaVersion,
            byteLength: raw.byteLength,
            digest: raw.digest,
          };
          resources.push({
            ref,
            bytesBase64: (await session.resources.read(ref)).toString('base64'),
            referencedRevisions: [index + 1],
          });
        }
      }
      const snapshotInput = {
        format: 'qwen-csi-receipt-checkpoint-snapshot/1',
        sessionKey: SESSION_KEY,
        head: {
          state: 'ACTIVE',
          writerGeneration: 1,
          journalRevision: transactions.length,
          committedSequence: session.authority.committedSequence,
          lastCommitDigest: session.authority.commitProof.committedPrefixHash,
          activationEpoch: session.activation.epoch,
          latestCheckpointResourceId: null,
          compactedThroughRevision: 0,
          recoveryStatus: 'READY',
          recoveryDetailCode: null,
        },
        transactions,
        resources,
      };
      const snapshot = readOnlyManagedSessionSnapshot({
        ...snapshotInput,
        resources: snapshotInput.resources.filter(
          ({ ref }) => ref.resourceId !== contributionsRef.resourceId,
        ),
      });
      expect(await snapshot.resources.read(bundleRef)).toEqual(
        await session.resources.read(bundleRef),
      );
      // Reading the absent contributions honestly reports its absence; the
      // load just no longer condemns the entire snapshot for it.
      await expect(snapshot.resources.read(contributionsRef)).rejects.toThrow(
        'snapshot resource is missing.',
      );
      // The tolerance is contributions-scoped: the bundle itself is a direct
      // reference of the receipt event, so dropping it is condemned by the
      // direct-reference guard before the walk ever runs.
      expect(() =>
        readOnlyManagedSessionSnapshot({
          ...snapshotInput,
          resources: snapshotInput.resources.filter(
            ({ ref }) => ref.resourceId !== bundleRef.resourceId,
          ),
        }),
      ).toThrow('snapshot direct resource reference is missing.');
    } finally {
      await session.close();
    }
  });

  it('commits a closure reaching a persisted legacy bundle whose contributions child was never staged (R6-1)', async () => {
    // The commit-side counterpart of the read-side tolerance: a later commit
    // whose closure reaches a legacy bundle must not abort on the bundle's
    // never-uploaded contributions child. Remove the skip and this throws
    // 'Resource not found.' instead of resolving.
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const contributionsRef = await session.resources.publish(
        'managed-extension-contributions',
        Buffer.from(JSON.stringify({ parts: [] }), 'utf8'),
      );
      const bundleRef = await session.resources.publish(
        'managed-extension-config-bundle',
        Buffer.from(
          JSON.stringify({ packages: [{ contributionsRef }] }),
          'utf8',
        ),
      );
      const outcomeRef = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}', 'utf8'),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'recordToolResult',
          commandId: 'receipt-legacy-bundle',
          sessionKey: SESSION_KEY,
          contentDigest: 'a'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'receipt:legacy-bundle',
          sessionKey: SESSION_KEY,
          kind: 'tool.receipt',
          occurredAt: 1,
          payload: {
            executionCallId: 'execution-legacy-bundle',
            toolOutcomeRef: outcomeRef,
            resultRef: null,
            resources: [bundleRef],
            historyRevision: sequence,
          },
        }),
        { class: 'trusted_entry' },
      );
      // Simulate the pre-closure-edge shape: the persisted bundle names a
      // contributions child the store never uploaded, observed from a cold
      // resource cache.
      (
        server as unknown as { resources: Map<string, unknown> }
      ).resources.delete(contributionsRef.resourceId);
      (stores.resourceStore as unknown as { clear(): void }).clear();
      // A later commit whose closure reaches the legacy bundle resolves and
      // keeps the bundle in the census; the absent child is dropped, not fatal.
      const census = await (
        stores.resourceStore as unknown as {
          commitResources(
            refs: readonly ManagedSessionDurableRef[],
          ): Promise<Array<{ resourceId: string }>>;
        }
      ).commitResources([bundleRef]);
      const ids = census.map((resource) => resource.resourceId);
      expect(ids).toContain(bundleRef.resourceId);
      expect(ids).not.toContain(contributionsRef.resourceId);
    } finally {
      await session.close();
    }
  });

  it('inspects a snapshot whose contributions manifest names an unstaged part (R7-1)', async () => {
    // Entrance 1: pre-edge snapshots hold the contributions manifest but never
    // its part rows. The inspection walk must degrade the absent part, not
    // condemn the snapshot; a directly declared missing ref stays fatal.
    const server = new FakeManagedSessionStore();
    const { session } = await bootStoresAndSession(server);
    try {
      const partRef = await session.resources.publish(
        'managed-extension-contributions-part',
        Buffer.from('{}', 'utf8'),
      );
      const contributionsRef = await session.resources.publish(
        'managed-extension-contributions',
        Buffer.from(JSON.stringify({ parts: [partRef] }), 'utf8'),
      );
      const bundleRef = await session.resources.publish(
        'managed-extension-config-bundle',
        Buffer.from(
          JSON.stringify({ packages: [{ contributionsRef }] }),
          'utf8',
        ),
      );
      const outcomeRef = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}', 'utf8'),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'recordToolResult',
          commandId: 'receipt-legacy-part',
          sessionKey: SESSION_KEY,
          contentDigest: 'a'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'receipt:legacy-part',
          sessionKey: SESSION_KEY,
          kind: 'tool.receipt',
          occurredAt: 1,
          payload: {
            executionCallId: 'execution-legacy-part',
            toolOutcomeRef: outcomeRef,
            resultRef: null,
            resources: [bundleRef],
            historyRevision: sequence,
          },
        }),
        { class: 'trusted_entry' },
      );
      const transactions = server.commits.map((commit, index) => ({
        ...commit,
        journalRevision: index + 1,
        recordEncoding: 'identity',
        byteLength: Buffer.from(String(commit['recordBytesBase64']), 'base64')
          .length,
      }));
      const resources = [] as Array<{
        ref: ManagedSessionDurableRef;
        bytesBase64: string;
        referencedRevisions: number[];
      }>;
      for (const [index, commit] of server.commits.entries()) {
        for (const raw of commit['resources'] as ManagedSessionDurableRef[]) {
          const ref = {
            resourceId: raw.resourceId,
            kind: raw.kind,
            schemaVersion: raw.schemaVersion,
            byteLength: raw.byteLength,
            digest: raw.digest,
          };
          resources.push({
            ref,
            bytesBase64: (await session.resources.read(ref)).toString('base64'),
            referencedRevisions: [index + 1],
          });
        }
      }
      const snapshotInput = {
        format: 'qwen-csi-receipt-checkpoint-snapshot/1',
        sessionKey: SESSION_KEY,
        head: {
          state: 'ACTIVE',
          writerGeneration: 1,
          journalRevision: transactions.length,
          committedSequence: session.authority.committedSequence,
          lastCommitDigest: session.authority.commitProof.committedPrefixHash,
          activationEpoch: session.activation.epoch,
          latestCheckpointResourceId: null,
          compactedThroughRevision: 0,
          recoveryStatus: 'READY',
          recoveryDetailCode: null,
        },
        transactions,
        resources,
      };
      // Drop only the part body — the manifest and bundle remain.
      const snapshot = readOnlyManagedSessionSnapshot({
        ...snapshotInput,
        resources: snapshotInput.resources.filter(
          ({ ref }) => ref.resourceId !== partRef.resourceId,
        ),
      });
      expect(await snapshot.resources.read(contributionsRef)).toEqual(
        await session.resources.read(contributionsRef),
      );
      await expect(snapshot.resources.read(partRef)).rejects.toThrow(
        'snapshot resource is missing.',
      );
    } finally {
      await session.close();
    }
  });

  it('commits a staged legacy bundle whose contributions child was never uploaded (R7-1)', async () => {
    // Entrance 2: hosted-extension-session re-publishes the active bundle on
    // every apply, so the bundle is STAGED while its legacy contributions child
    // was never uploaded. The staged arm must degrade the absent child too.
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const absentChild: ManagedSessionDurableRef = {
        resourceId: 'legacy-contributions-never-uploaded',
        kind: 'managed-extension-contributions',
        schemaVersion: 1,
        byteLength: 2,
        digest: 'a'.repeat(64),
      };
      // Stage the bundle naming the absent child; do not commit it first.
      const bundleRef = await stores.resourceStore.publish(
        'managed-extension-config-bundle',
        Buffer.from(
          JSON.stringify({ packages: [{ contributionsRef: absentChild }] }),
          'utf8',
        ),
      );
      const census = await (
        stores.resourceStore as unknown as {
          commitResources(
            refs: readonly ManagedSessionDurableRef[],
          ): Promise<Array<{ resourceId: string }>>;
        }
      ).commitResources([bundleRef]);
      const ids = census.map((resource) => resource.resourceId);
      expect(ids).toContain(bundleRef.resourceId);
      expect(ids).not.toContain(absentChild.resourceId);
    } finally {
      await session.close();
    }
  });

  it('keeps pre-fix config_install snapshots readable and commits a persisted record closure', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    let recovered: HttpManagedSessionStores | undefined;
    try {
      const bundleRef = await session.resources.publish(
        'managed-extension-config-bundle',
        Buffer.from('{}', 'utf8'),
      );
      const rootSnapshotRef = await session.resources.publish(
        'managed-extension-root',
        Buffer.from('{}', 'utf8'),
      );
      const stageAckRefs = await Promise.all([
        session.resources.publish(
          'managed-extension-stage-ack',
          Buffer.from('{"stage":"host"}', 'utf8'),
        ),
        session.resources.publish(
          'managed-extension-stage-ack',
          Buffer.from('{"stage":"runtime"}', 'utf8'),
        ),
      ]);
      const operationId = randomUUID();
      const content = {
        kind: 'hosted-extension-config',
        formatVersion: 1,
        command: {
          operationId,
          actorKey: 'b'.repeat(64),
          expectedRevision: 0,
          extensions: [],
        },
        mode: 'apply',
        phaseOperationId: operationId,
        configRevision: 1,
        previousConfigRevision: 0,
        phase: 'preparing',
        previousBundleRef: null,
        restoresBundleRef: null,
        bundleRef,
        rootSnapshotRef,
        stageAckRefs: [],
        enableAckRefs: [],
        error: null,
      } as const;
      const preparingReceipt = await session.authority.commitDomainRecord(
        {
          operation: 'extensionConfig.apply.preparing',
          commandId: operationId,
          sessionKey: SESSION_KEY,
          contentDigest: 'c'.repeat(64),
        },
        { domain: 'config_install', content },
        { class: 'trusted_entry' },
      );
      const receipt = await session.authority.commitDomainRecord(
        {
          operation: 'extensionConfig.apply.prepared',
          commandId: operationId,
          sessionKey: SESSION_KEY,
          contentDigest: 'c'.repeat(64),
        },
        {
          domain: 'config_install',
          content: {
            ...content,
            phase: 'prepared',
            stageAckRefs,
          },
        },
        { class: 'trusted_entry' },
      );
      expect(receipt.recordRef.kind).toBe('managed-config_install');

      // After the domain commit releases its staged rows, this call exercises
      // the persisted arm gated by isReferenceContainer.
      interface CommittingResourceStore {
        commitResources(
          refs: readonly ManagedSessionDurableRef[],
        ): Promise<Array<{ resourceId: string }>>;
      }
      // The public fixture type exposes publish/read only; this test pins the
      // store's private commit walk through its checked-in contract.
      const committingStore =
        stores.resourceStore as unknown as CommittingResourceStore;
      const census = await committingStore.commitResources([receipt.recordRef]);
      expect(census.map((resource) => resource.resourceId)).toEqual(
        expect.arrayContaining([
          receipt.recordRef.resourceId,
          bundleRef.resourceId,
          rootSnapshotRef.resourceId,
          ...stageAckRefs.map((ref) => ref.resourceId),
        ]),
      );

      // A later transaction directly carries one child, proving a child first
      // committed after the record's revision does not condemn the old edge.
      const outcomeRef = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}', 'utf8'),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'recordToolResult',
          commandId: 'config-install-late-child',
          sessionKey: SESSION_KEY,
          contentDigest: 'd'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'receipt:config-install-late-child',
          sessionKey: SESSION_KEY,
          kind: 'tool.receipt',
          occurredAt: 1,
          payload: {
            executionCallId: 'execution-config-install-late-child',
            toolOutcomeRef: outcomeRef,
            resultRef: null,
            resources: [stageAckRefs[0]],
            historyRevision: sequence,
          },
        }),
        { class: 'trusted_entry' },
      );

      const configRecordByOperation = new Map([
        ['extensionConfig.apply.preparing', preparingReceipt.recordRef],
        ['extensionConfig.apply.prepared', receipt.recordRef],
      ]);
      for (const commit of server.commits) {
        const recordRef = configRecordByOperation.get(
          String(commit['operation']),
        );
        if (recordRef === undefined) continue;
        commit['resources'] = (
          commit['resources'] as Array<Record<string, unknown>>
        ).filter((resource) => resource['resourceId'] === recordRef.resourceId);
      }
      for (const ref of [bundleRef, rootSnapshotRef, stageAckRefs[1]!]) {
        server.deleteResource(ref);
      }

      const transactions = server.commits.map((commit, index) => ({
        ...commit,
        journalRevision: index + 1,
        recordEncoding: 'identity',
        byteLength: Buffer.from(String(commit['recordBytesBase64']), 'base64')
          .length,
      }));
      const resourcesById = new Map<
        string,
        {
          ref: ManagedSessionDurableRef;
          bytesBase64: string;
          referencedRevisions: number[];
        }
      >();
      for (const [index, commit] of server.commits.entries()) {
        for (const raw of commit['resources'] as Array<
          Record<string, unknown>
        >) {
          const ref = {
            resourceId: String(raw['resourceId']),
            kind: String(raw['kind']),
            schemaVersion: Number(raw['schemaVersion']),
            byteLength: Number(raw['byteLength']),
            digest: String(raw['digest']),
          };
          const bytesBase64 = (await session.resources.read(ref)).toString(
            'base64',
          );
          const row = resourcesById.get(ref.resourceId);
          if (row === undefined) {
            resourcesById.set(ref.resourceId, {
              ref,
              bytesBase64,
              referencedRevisions: [index + 1],
            });
          } else {
            row.referencedRevisions.push(index + 1);
          }
        }
      }
      const snapshotInput = {
        format: 'qwen-csi-receipt-checkpoint-snapshot/1',
        sessionKey: SESSION_KEY,
        head: {
          state: 'ACTIVE',
          writerGeneration: 1,
          journalRevision: transactions.length,
          committedSequence: session.authority.committedSequence,
          lastCommitDigest: session.authority.commitProof.committedPrefixHash,
          activationEpoch: session.activation.epoch,
          latestCheckpointResourceId: null,
          compactedThroughRevision: 0,
          recoveryStatus: 'READY',
          recoveryDetailCode: null,
        },
        transactions,
        resources: [...resourcesById.values()],
      };
      const snapshot = readOnlyManagedSessionSnapshot(snapshotInput);
      expect(await snapshot.resources.read(receipt.recordRef)).toEqual(
        await session.resources.read(receipt.recordRef),
      );
      expect(await snapshot.resources.read(stageAckRefs[0]!)).toEqual(
        await session.resources.read(stageAckRefs[0]!),
      );
      await expect(snapshot.resources.read(stageAckRefs[1]!)).rejects.toThrow(
        'snapshot resource is missing.',
      );

      const expected = await (
        await stores.journalStore.open({ sessionKey: SESSION_KEY })
      ).read();
      const fixture = nativeSnapshotFixture(
        server,
        server.storedTransactions.length,
      );
      await stores.stopLocal();
      recovered = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-b',
        writerToken: TOKEN_B,
        fetchFn: fixture.fetchFn,
      });
      const journal = await recovered.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      expect(await journal.read()).toEqual(expected);
    } finally {
      await recovered?.stopLocal().catch(() => undefined);
      await session.close().catch(() => undefined);
      await stores.close().catch(() => undefined);
    }
  });

  function nativeSnapshotFixture(
    server: FakeManagedSessionStore,
    coverage: number,
    snapshotId = 'snapshot-a',
  ) {
    const pages: Array<{
      journalRevision: number;
      resource: ManagedSessionDurableRef;
      bytesBase64: string;
    }> = [];
    const resources = new Set<string>();
    let previous: string | null = null;
    let checkpoint: string | null = null;
    for (const transaction of server.storedTransactions.slice(0, coverage)) {
      const commit = server.commits.find(
        (value) => value['transactionId'] === transaction['transactionId'],
      )!;
      const census: Array<Record<string, unknown>> = (
        commit['resources'] as Array<Record<string, unknown>>
      ).map(({ bytesBase64: _bytes, ...ref }) => ({
        ...ref,
        bytesBase64: null,
      }));
      for (const ref of census) resources.add(String(ref['resourceId']));
      const bytes: Buffer = Buffer.from(
        JSON.stringify({
          journalRevision: transaction['journalRevision'],
          previousPageDigest: previous,
          transaction,
          resources: census,
        }),
      );
      previous = createHash('sha256').update(bytes).digest('hex');
      checkpoint =
        (transaction['latestCheckpointResourceId'] as string) ?? checkpoint;
      pages.push({
        journalRevision: Number(transaction['journalRevision']),
        bytesBase64: bytes.toString('base64'),
        resource: {
          resourceId: `native-page-${pages.length}`,
          kind: 'managed-native-journal-snapshot-page',
          schemaVersion: 1,
          byteLength: bytes.length,
          digest: previous,
        },
      });
    }
    const last = server.storedTransactions[coverage - 1]!;
    const snapshot: Record<string, unknown> = {
      format: 'qwen-managed-native-session-snapshot/1',
      payloadFormat: 'committed-prefix-v1',
      ...SESSION_KEY,
      snapshotId,
      coveredJournalRevision: coverage,
      committedSequence: last['lastSequence'],
      lastCommitDigest: last['commitDigest'] ?? null,
      activationEpoch: last['activationEpoch'],
      latestCheckpointResourceId: checkpoint,
      pageCount: coverage,
      resourceCount: resources.size,
      lastPageDigest: previous,
    };
    const manifestBytes = Buffer.from(JSON.stringify(snapshot));
    const descriptor = {
      snapshot,
      manifest: {
        resourceId: 'native-manifest',
        kind: 'managed-native-journal-snapshot',
        schemaVersion: 1,
        byteLength: manifestBytes.length,
        digest: createHash('sha256').update(manifestBytes).digest('hex'),
      },
      replayed: false,
    };
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(requestUrl(input));
      if (url.pathname.endsWith('/restore')) {
        const response = await server.fetch(input, init);
        return jsonResponse({
          ...(await response.json()),
          latestCheckpointResourceId: checkpoint,
          ...(url.searchParams.get('includeNativeSnapshot') === 'true'
            ? { nativeSnapshot: descriptor }
            : {}),
        });
      }
      if (url.pathname.includes('/journal-snapshots/')) {
        expect(url.pathname).toContain(
          `/journal-snapshots/${encodeURIComponent(snapshotId)}/pages`,
        );
        const after = Number(url.searchParams.get('afterRevision'));
        const selected = pages.slice(after, after + 1);
        return jsonResponse({
          pages: selected,
          nextRevision: after + selected.length,
          hasMore: after + selected.length < pages.length,
        });
      }
      if (
        url.pathname.endsWith('/transactions') &&
        Number(url.searchParams.get('afterRevision')) < coverage
      ) {
        throw new Error('snapshot prefix transactions must not be read');
      }
      return server.fetch(input, init);
    });
    function rewritePage(
      index: number,
      change: (page: Record<string, unknown>) => void,
    ) {
      const page = JSON.parse(
        Buffer.from(pages[index]!.bytesBase64, 'base64').toString('utf8'),
      ) as Record<string, unknown>;
      change(page);
      for (let at = index; at < pages.length; at++) {
        const body =
          at === index
            ? page
            : (JSON.parse(
                Buffer.from(pages[at]!.bytesBase64, 'base64').toString('utf8'),
              ) as Record<string, unknown>);
        if (at > index)
          body['previousPageDigest'] = pages[at - 1]!.resource.digest;
        const bytes = Buffer.from(JSON.stringify(body));
        pages[at]!.bytesBase64 = bytes.toString('base64');
        pages[at]!.resource = {
          ...pages[at]!.resource,
          byteLength: bytes.length,
          digest: createHash('sha256').update(bytes).digest('hex'),
        };
      }
      snapshot['lastPageDigest'] = pages.at(-1)!.resource.digest;
    }
    return { descriptor, pages, fetchFn, rewritePage };
  }

  it.each([
    [1, 'snapshot-a'],
    [2, 'snapshot-a'],
    [2, 'cafe\u0301'],
  ] as const)(
    'restores a native prefix of %s revisions using snapshot %s and the contiguous tail',
    async (coverage, snapshotId) => {
      const server = new FakeManagedSessionStore();
      const { stores, session } = await bootStoresAndSession(server);
      const legacy = await (
        await stores.journalStore.open({ sessionKey: SESSION_KEY })
      ).read();
      const fixture = nativeSnapshotFixture(server, coverage, snapshotId);
      await stores.stopLocal();
      const recovered = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-b',
        writerToken: TOKEN_B,
        fetchFn: fixture.fetchFn,
      });
      try {
        const journal = await recovered.journalStore.open({
          sessionKey: SESSION_KEY,
        });
        expect(await journal.read()).toEqual(legacy);
        const reads = fixture.fetchFn.mock.calls.map(([url]) =>
          requestUrl(url),
        );
        const restores = reads.filter((url) => url.includes('/restore?'));
        expect(
          new URL(restores[0]!).searchParams.get('includeNativeSnapshot'),
        ).toBe('true');
        expect(
          new URL(restores.at(-1)!).searchParams.has('includeNativeSnapshot'),
        ).toBe(false);
        expect(reads.some((url) => url.includes('/journal-snapshots/'))).toBe(
          true,
        );
        expect(
          reads.filter((url) => url.includes('/transactions?')),
        ).toHaveLength(coverage === server.storedTransactions.length ? 0 : 1);
      } finally {
        await recovered.stopLocal();
        await session.close().catch(() => undefined);
      }
    },
  );

  it('refuses a writer takeover after the last snapshot page was read', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const fixture = nativeSnapshotFixture(
      server,
      server.storedTransactions.length,
    );
    await stores.stopLocal();
    let restores = 0;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const response = await fixture.fetchFn(input, init);
      if (requestUrl(input).includes('/restore') && ++restores === 2) {
        const head = await response.json();
        return jsonResponse({
          ...head,
          writerGeneration: head.writerGeneration + 1,
        });
      }
      return response;
    });
    const recovered = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-b',
      writerToken: TOKEN_B,
      fetchFn,
    });
    try {
      const journal = await recovered.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await expect(journal.read()).rejects.toThrow(
        'restore head is not readable by this writer',
      );
      expect(restores).toBe(2);
      expect(server.storedTransactions).toHaveLength(2);
    } finally {
      await recovered.stopLocal();
      await session.close().catch(() => undefined);
    }
  });

  it.each([
    'format',
    'scope',
    'coverage',
    'page-count',
    'final-digest',
    'resource-count',
    'page-digest',
    'page-kind',
    'page-chain',
    'resource-census',
    'transaction-revision',
    'cursor',
    'resource-missing',
  ])(
    'refuses native snapshot %s corruption without fallback, including maxBytes reads',
    async (damage) => {
      const server = new FakeManagedSessionStore();
      const { stores, session } = await bootStoresAndSession(server);
      const fixture = nativeSnapshotFixture(
        server,
        server.storedTransactions.length,
      );
      const manifest = fixture.descriptor.snapshot;
      if (damage === 'format') manifest['payloadFormat'] = 'unknown';
      if (damage === 'scope') manifest['tenantId'] = 'another-tenant';
      if (damage === 'coverage')
        manifest['coveredJournalRevision'] =
          Number(manifest['coveredJournalRevision']) + 1;
      if (damage === 'page-count') manifest['pageCount'] = 0;
      if (damage === 'final-digest')
        manifest['lastPageDigest'] = '0'.repeat(64);
      if (damage === 'resource-count') manifest['resourceCount'] = 0;
      if (damage === 'page-digest')
        fixture.pages[0]!.resource = {
          ...fixture.pages[0]!.resource,
          digest: '0'.repeat(64),
        };
      if (damage === 'page-kind')
        fixture.pages[0]!.resource = {
          ...fixture.pages[0]!.resource,
          kind: 'ordinary',
        };
      if (damage === 'page-chain')
        fixture.rewritePage(1, (page) => {
          page['previousPageDigest'] = '0'.repeat(64);
        });
      if (damage === 'resource-census')
        fixture.rewritePage(0, (page) => {
          page['resources'] = [];
        });
      if (damage === 'transaction-revision')
        fixture.rewritePage(0, (page) => {
          (page['transaction'] as Record<string, unknown>)['journalRevision'] =
            99;
        });
      await stores.stopLocal();
      const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
        if (
          damage === 'resource-missing' &&
          requestUrl(input).includes('/resources/')
        )
          return jsonResponse(
            { error: { code: 'missing', message: 'missing' } },
            404,
          );
        const response = await fixture.fetchFn(input, init);
        if (
          damage === 'cursor' &&
          requestUrl(input).includes('/journal-snapshots/')
        )
          return jsonResponse({ ...(await response.json()), nextRevision: 0 });
        return response;
      });
      const recovered = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-b',
        writerToken: TOKEN_B,
        fetchFn,
      });
      try {
        const journal = await recovered.journalStore.open({
          sessionKey: SESSION_KEY,
        });
        const commits = server.commits.length;
        await expect(journal.read({ maxBytes: 1 })).rejects.toThrow();
        expect(server.commits).toHaveLength(commits);
        expect(
          fetchFn.mock.calls.some(([url]) =>
            requestUrl(url).includes('/transactions?'),
          ),
        ).toBe(false);
      } finally {
        await recovered.stopLocal();
        await session.close().catch(() => undefined);
      }
    },
  );

  it("rejects a restore head regressed below the writer's committed position", async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      // The honest head reads fine, then the server forgets a commit.
      await expect(journal.read()).resolves.toBeDefined();
      server.headOverrides['journalRevision'] = 0;
      server.headOverrides['committedSequence'] = 0;
      await expect(journal.read()).rejects.toThrow(/restore head regressed/);
      // The grant is not re-baselined onto a regressed head.
      await expect(journal.read()).rejects.toThrow(/restore head regressed/);
      expect(server.transactionReads).toBe(1);
    } finally {
      await session.close();
    }
  });

  it.each(['journalRevision', 'committedSequence'] as const)(
    'rejects a restore head regressed only in %s',
    async (override) => {
      const server = new FakeManagedSessionStore();
      const { stores, session } = await bootStoresAndSession(server);
      try {
        const journal = await stores.journalStore.open({
          sessionKey: SESSION_KEY,
        });
        // The honest head reads fine, then the server regresses one counter.
        await expect(journal.read()).resolves.toBeDefined();
        server.headOverrides[override] = 0;
        await expect(journal.read()).rejects.toThrow(/restore head regressed/);
      } finally {
        await session.close();
      }
    },
  );

  it('does not re-baseline the grant onto a self-consistent regressed head', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const messageRef = await stores.resourceStore.publish(
        'managed-message',
        MESSAGE_BODY,
      );
      await appendMessage(session, 1, messageRef);
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await expect(journal.read()).resolves.toBeDefined();

      // Roll the server back to the create commit, consistently: page and
      // head agree on the prefix, so no digest or contiguity check can
      // refuse it — only the writer's own committed position can.
      const first = server.storedTransactions[0]!;
      server.pageOverrides['transactions'] = [first];
      server.pageOverrides['nextRevision'] = 1;
      server.pageOverrides['hasMore'] = false;
      server.headOverrides['journalRevision'] = first['journalRevision'];
      server.headOverrides['committedSequence'] = first['lastSequence'];
      server.headOverrides['lastCommitDigest'] = first['commitDigest'];
      server.headOverrides['activationEpoch'] = first['activationEpoch'];

      await expect(journal.read()).rejects.toThrow(/restore head regressed/);
      // A refusal that re-baselined the grant anyway would let the same
      // consistent head read through on the retry; the position must hold.
      await expect(journal.read()).rejects.toThrow(/restore head regressed/);
      expect(server.transactionReads).toBe(1);

      delete server.pageOverrides['transactions'];
      delete server.pageOverrides['nextRevision'];
      delete server.pageOverrides['hasMore'];
      delete server.headOverrides['journalRevision'];
      delete server.headOverrides['committedSequence'];
      delete server.headOverrides['lastCommitDigest'];
      delete server.headOverrides['activationEpoch'];
      await expect(journal.read()).resolves.toBeDefined();
    } finally {
      await session.close();
    }
  });

  it('restores a journal spanning more than one transaction page', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const messageRef = await stores.resourceStore.publish(
      'managed-message',
      MESSAGE_BODY,
    );
    for (let index = 1; index <= 105; index++) {
      await appendMessage(session, index, messageRef);
    }
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    const scan = await journal.read();
    expect(scan.committed).toBe(session.authority.committedSequence);
    // One page asks for more than these 107 transactions.
    expect(server.transactionReads).toBe(1);
    // The store may cut a page short, as it does at its byte limit.
    server.transactionPageSize = 100;
    await journal.read();
    expect(server.transactionReads).toBe(3);
    await session.close();
  });

  it('restores from parsed transaction records the scan the journal bytes give', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const messageRef = await stores.resourceStore.publish(
      'managed-message',
      MESSAGE_BODY,
    );
    for (let index = 1; index <= 3; index++) {
      await appendMessage(session, index, messageRef);
    }
    server.transactionPageSize = 2;
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    const restored = await journal.read();
    const committed = session.authority.committedSequence;
    const expected = scanManagedSessionJournal(
      Buffer.concat(
        server.storedTransactions.map((transaction) =>
          Buffer.from(String(transaction['recordBytesBase64']), 'base64'),
        ),
      ),
      SESSION_KEY,
    );
    await session.close();
    expect(restored.committed).toBe(committed);
    expect(server.transactionReads).toBeGreaterThan(1);
    // The read lays the store's activation lease over the scanned activation.
    expect({ ...restored, activation: undefined }).toEqual({
      ...expected,
      activation: undefined,
    });
  });

  it('rejects a journal whose stored revisions are not contiguous', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    await expect(journal.read()).resolves.toBeDefined();
    server.editStoredTransaction(1, { journalRevision: 42 });
    await expect(journal.read()).rejects.toThrow(/not contiguous/);
    await session.close();
  });

  it('rejects a journal whose transaction bytes do not match their metadata', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    await expect(journal.read()).resolves.toBeDefined();
    server.editStoredTransaction(0, { recordDigest: '0'.repeat(64) });
    await expect(journal.read()).rejects.toThrow(/do not match their metadata/);
    await session.close();
  });

  it.each([
    ['committedSequence', 99],
    ['lastCommitDigest', 'a'.repeat(64)],
    ['activationEpoch', 7],
  ])(
    'rejects a journal that does not match the durable head (%s=%s)',
    async (key, value) => {
      const server = new FakeManagedSessionStore();
      const { stores, session } = await bootStoresAndSession(server);
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await expect(journal.read()).resolves.toBeDefined();
      server.headOverrides[key] = value;
      await expect(journal.read()).rejects.toThrow(
        /do not match the durable head/,
      );
      await session.close();
    },
  );

  it.each([
    ['recoveryStatus', 'BLOCKED_RESOURCE'],
    ['state', 'SEALED'],
    ['writerGeneration', 2],
    ['compactedThroughRevision', 1],
  ])(
    'rejects a restore head not addressable by this writer (%s=%s)',
    async (key, value) => {
      const server = new FakeManagedSessionStore();
      const { stores, session } = await bootStoresAndSession(server);
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await expect(journal.read()).resolves.toBeDefined();
      server.headOverrides[key] = value;
      await expect(journal.read()).rejects.toThrow(
        /not readable by this writer/,
      );
      await session.close();
    },
  );

  it('rejects stored transaction metadata that disagrees with its records', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    await expect(journal.read()).resolves.toBeDefined();
    // The metadata/records equality runs after the byte/digest check, so a
    // eventsDigest tamper — not a byte tamper — is what reaches it.
    server.editStoredTransaction(0, { eventsDigest: '1'.repeat(64) });
    await expect(journal.read()).rejects.toThrow(
      /metadata does not match its records/,
    );
    await session.close();
  });

  // Each edit leaves the transaction consistent with its stored metadata, so
  // only the scan over the decoded lines can refuse it.
  it.each([
    [
      'an event out of sequence',
      (records: StoredRecord[]) => {
        const event = records[0]!.managedSession;
        event['sequence'] = (event['sequence'] as number) + 1;
        return records;
      },
      /has sequence \d+ where \d+ was expected/,
    ],
    [
      'a commit marker off the chain',
      (records: StoredRecord[]) => {
        records.at(-1)!.managedSession['previousCommitDigest'] = 'a'.repeat(64);
        return records;
      },
      /does not chain to the previous commit/,
    ],
    [
      'a commit marker past its events',
      (records: StoredRecord[]) => {
        const marker = records.at(-1)!.managedSession;
        marker['lastSequence'] = (marker['lastSequence'] as number) + 1;
        marker['eventCount'] = (marker['eventCount'] as number) + 1;
        return records;
      },
      /does not cover the preceding events/,
    ],
    [
      'a commit marker over other event content',
      (records: StoredRecord[]) => {
        records.at(-1)!.managedSession['eventsDigest'] = 'b'.repeat(64);
        return records;
      },
      /does not match the preceding event content/,
    ],
    [
      'a second genesis after the header',
      (_records: StoredRecord[], genesis: StoredRecord[]) => genesis,
      /unknown subtype session_execution_engine after the Managed header/,
    ],
  ])('rejects a restored journal with %s', async (_name, edit, message) => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    await expect(journal.read()).resolves.toBeDefined();
    rewriteStoredRecords(
      server,
      server.storedTransactions.length - 1,
      (records) => edit(records, storedRecords(server, 0)),
    );
    await expect(journal.read()).rejects.toThrow(message);
    await session.close();
  });

  // The Hosted reader refuses this per transaction; a local journal file
  // reaches the scan's own check.
  it('scans a journal file with an event of another session as corrupt', async () => {
    const server = new FakeManagedSessionStore();
    const { session } = await bootStoresAndSession(server);
    const lines = server.storedTransactions.flatMap((_, index) =>
      storedRecords(server, index),
    );
    const event = lines.find(
      (record) => record['subtype'] === MANAGED_SESSION_EVENT_SUBTYPE,
    )!;
    event.managedSession['sessionKey'] = {
      ...SESSION_KEY,
      workspaceId: 'other-workspace',
    };
    const bytes = Buffer.from(
      lines.map((record) => JSON.stringify(record)).join('\n') + '\n',
      'utf8',
    );
    expect(() => scanManagedSessionJournal(bytes, SESSION_KEY)).toThrow(
      /line \d+ belongs to a different session/,
    );
    await session.close();
  });

  it('rejects when a page reports no more while the head is still ahead', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    await appendMessage(
      session,
      1,
      await stores.resourceStore.publish('managed-message', MESSAGE_BODY),
    );
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    // A real (non-empty) page that claims to end the journal while the head
    // says otherwise must fail the read, not silently truncate history.
    server.pageOverrides['hasMore'] = false;
    server.headOverrides['journalRevision'] = 99;
    await expect(journal.read()).rejects.toThrow(
      /ended before the journal head/,
    );
    await session.close();
  });

  it('rejects an empty transaction page while the journal head is ahead', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    server.pageOverrides['transactions'] = [];
    await expect(journal.read()).rejects.toThrow(/did not advance the journal/);
    await session.close();
  });

  it('rejects a transaction page whose nextRevision disagrees with itself', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    server.pageOverrides['nextRevision'] = 0;
    await expect(journal.read()).rejects.toThrow(
      /nextRevision is inconsistent/,
    );
    await session.close();
  });

  it('rejects a commit receipt that does not echo the submitted transaction', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    server.receiptOverrides['journalRevision'] = 42;
    const messageRef = await stores.resourceStore.publish(
      'managed-message',
      MESSAGE_BODY,
    );
    await expect(appendMessage(session, 1, messageRef)).rejects.toThrow(
      /receipt does not match/,
    );
    // The write-failure latch stops every later write through this authority,
    // including the release close() would commit.
    expect(session.authority.writesStopped).toBe(true);
    await session.close().catch(() => undefined);
  });

  it.each([
    // The verdict/mint gate (R24).
    'child_run_lineage_minted',
    // A session message the store's lineage refuses (H4d).
    'session_message_lineage_refused',
  ])(
    'treats the %s refusal as rollbackable and commits the corrected retry',
    async (code) => {
      const server = new FakeManagedSessionStore();
      const { stores, session } = await bootStoresAndSession(server);
      const defaultImpl = server.fetch.getMockImplementation()!;
      let armed = true;
      let attempts = 0;
      server.fetch.mockImplementation(async (input, init) => {
        if (requestUrl(input).endsWith('/transactions:commit')) {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          if (body['operation'] === 'message.commit') {
            attempts++;
            if (armed) {
              armed = false;
              return jsonResponse(
                {
                  error: {
                    code,
                    message: 'the store refused the revision',
                  },
                },
                409,
              );
            }
          }
        }
        return defaultImpl(input, init);
      });
      const messageRef = await stores.resourceStore.publish(
        'managed-message',
        MESSAGE_BODY,
      );
      // The refusal is a rollbackable non-commit, never the write failure
      // that latches the authority's log shut behind it.
      await expect(appendMessage(session, 1, messageRef)).rejects.toThrow(
        ManagedSessionCommitRejectedError,
      );
      expect(session.authority.writesStopped).toBe(false);
      // The corrected retry commits on the same resident authority.
      await appendMessage(session, 2, messageRef);
      expect(session.authority.writesStopped).toBe(false);
      expect(attempts).toBe(2);
      const landed = server.commits.filter(
        (body) => body['operation'] === 'message.commit',
      ).length;
      expect(landed).toBe(1);
      await session.close();
    },
  );

  it.each(
    ['unsupported_feature', 'turn_active', 'session_context_busy'].flatMap(
      (code) =>
        [0, 1].map((uncertainAttempts) => [code, uncertainAttempts] as const),
    ),
  )(
    'keeps the MCP settings writer usable after atomic %s refusal following %i uncertain attempts',
    async (code, uncertainAttempts) => {
      const server = new FakeManagedSessionStore();
      const { session } = await bootStoresAndSession(server);
      const originalFetch = server.fetch.getMockImplementation()!;
      let refused = false;
      let attempts = 0;
      server.fetch.mockImplementation(async (input, init) => {
        if (/\/transactions:commit(?:-v2)?$/.test(requestUrl(input))) {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          if (body['operation'] === 'manageMcp' && !refused) {
            if (attempts++ < uncertainAttempts)
              return jsonResponse(
                { error: { code: 'unavailable', message: 'Not committed' } },
                503,
              );
            refused = true;
            return jsonResponse(
              { error: { code, message: 'Session admission changed' } },
              409,
            );
          }
        }
        return originalFetch(input, init);
      });
      const commit = () => {
        const operationId = randomUUID();
        const pin = {
          serverId: 'docs',
          serverRevision: 1,
          definitionDigest: 'a'.repeat(64),
        };
        return session.authority.commitDomainRecord(
          {
            operation: 'manageMcp',
            commandId: operationId,
            sessionKey: SESSION_KEY,
            contentDigest: 'c'.repeat(64),
          },
          {
            domain: 'config_install',
            content: {
              kind: 'hosted-mcp-settings',
              schemaVersion: 1,
              servers: [{ ...pin, state: 'enabled' }],
              command: {
                operationId,
                actorKey: 'b'.repeat(64),
                action: 'add',
                serverId: 'docs',
                expectedRevision: 0,
                server: pin,
              },
            },
          },
          { class: 'trusted_entry' },
        );
      };
      try {
        await expect(commit()).rejects.toThrow(
          ManagedSessionCommitRejectedError,
        );
        expect(refused).toBe(true);
        expect(attempts).toBe(uncertainAttempts + 1);
        expect(session.authority.writesStopped).toBe(false);
        expect(
          session.authority.domainRecord('config_install'),
        ).toBeUndefined();
        await expect(commit()).resolves.toMatchObject({ revision: 1 });
        expect(session.authority.writesStopped).toBe(false);
      } finally {
        await session.close().catch(() => undefined);
      }
    },
  );

  it('keeps the permanent refusal behavior for non-MCP commits with the same guard code', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const originalFetch = server.fetch.getMockImplementation()!;
    server.fetch.mockImplementation(async (input, init) => {
      if (
        /\/transactions:commit(?:-v2)?$/.test(requestUrl(input)) &&
        JSON.parse(String(init?.body)).operation === 'message.commit'
      )
        return jsonResponse(
          { error: { code: 'unsupported_feature', message: 'Refused' } },
          409,
        );
      return originalFetch(input, init);
    });
    try {
      const messageRef = await stores.resourceStore.publish(
        'managed-message',
        MESSAGE_BODY,
      );
      await expect(appendMessage(session, 1, messageRef)).rejects.toThrow(
        ManagedSessionStoreHttpError,
      );
      expect(session.authority.writesStopped).toBe(true);
    } finally {
      await session.close().catch(() => undefined);
    }
  });

  it('spends one contention budget across the commit retries', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server, 1_200);
    const defaultImpl = server.fetch.getMockImplementation()!;
    let attempts = 0;
    server.fetch.mockImplementation(async (input, init) => {
      if (requestUrl(input).endsWith('/transactions:commit')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body['operation'] === 'message.commit') {
          attempts++;
          return jsonResponse(
            {
              error: {
                code: 'tenant_guard_contended',
                message: 'held',
                request_id: 'r-4',
              },
            },
            503,
          );
        }
      }
      return defaultImpl(input, init);
    });
    const messageRef = await stores.resourceStore.publish(
      'managed-message',
      MESSAGE_BODY,
    );
    const started = Date.now();
    // A contended refusal past the shared budget is a definite non-commit,
    // not an unknown outcome: the type must stay the store's own error.
    const failed = await appendMessage(session, 1, messageRef).catch(
      (cause: unknown) => cause,
    );
    expect(failed).toBeInstanceOf(ManagedSessionStoreHttpError);
    expect(failed).toMatchObject({
      status: 503,
      remoteCode: 'tenant_guard_contended',
    });
    expect(failed).not.toBeInstanceOf(ManagedSessionAppendUnsettledError);
    // main's scalar-envelope assertion stays: the error still carries the
    // store's request id.
    expect((failed as ManagedSessionStoreHttpError).details).toEqual({
      request_id: 'r-4',
    });
    // Each of the commit's three attempts restarting its own 1 200 ms of
    // guard retries would take ~3.6 s and ~15 fetches.
    expect(Date.now() - started).toBeLessThan(1_200 + 1_000);
    expect(attempts).toBeLessThanOrEqual(6);
    // The failed commit latched the log shut, so closing cannot settle.
    await session.close().catch(() => undefined);
  });

  it('lets a deadline abort after a slow guard answer close the shared commit budget', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server, 1_200);
    const defaultImpl = server.fetch.getMockImplementation()!;
    let attempts = 0;
    // The guard holds its answer for 500 ms, slower than an instant 503:
    // the second attempt aborts at the shared deadline instead of
    // returning a contended refusal the outer loop would recognize.
    server.fetch.mockImplementation(async (input, init) => {
      if (requestUrl(input).endsWith('/transactions:commit')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body['operation'] === 'message.commit') {
          attempts++;
          return new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(() => {
              resolve(
                jsonResponse(
                  {
                    error: { code: 'tenant_guard_contended', message: 'held' },
                  },
                  503,
                ),
              );
            }, 500);
            const signal = init?.signal;
            signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(signal.reason as Error);
            });
          });
        }
      }
      return defaultImpl(input, init);
    });
    const messageRef = await stores.resourceStore.publish(
      'managed-message',
      MESSAGE_BODY,
    );
    const started = Date.now();
    await expect(appendMessage(session, 1, messageRef)).rejects.toThrow(
      /POST \/transactions:commit failed after \d+ attempts/,
    );
    const elapsedMs = Date.now() - started;
    // The deadline abort arrives as a transport error, so the outer commit
    // loop used to restart a fresh 1 200 ms attempt behind the spent budget
    // (a third fetch at ~1 450 ms and the settle at ~1 950 ms). Once the
    // shared deadline governs restarts, the loop stops at the first abort.
    expect(elapsedMs).toBeGreaterThanOrEqual(1_000);
    expect(elapsedMs).toBeLessThan(1_600);
    expect(attempts).toBe(2);
    await session.close().catch(() => undefined);
  });

  it('names a budget-closing slow guard after its earlier contended refusal', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server, 1_200);
    const defaultImpl = server.fetch.getMockImplementation()!;
    let attempts = 0;
    // The first attempt answers contended inside the window; the second
    // outlives the shared deadline and is aborted, so the terminal error
    // used to arrive as a transport failure that renamed the guard
    // contention an unavailable store (#13800 R1-7).
    server.fetch.mockImplementation(async (input, init) => {
      if (requestUrl(input).endsWith('/transactions:commit')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body['operation'] === 'message.commit') {
          attempts++;
          return new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(() => {
              resolve(
                jsonResponse(
                  {
                    error: { code: 'tenant_guard_contended', message: 'held' },
                  },
                  503,
                ),
              );
            }, 500);
            const signal = init?.signal;
            signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(signal.reason as Error);
            });
          });
        }
      }
      return defaultImpl(input, init);
    });
    const messageRef = await stores.resourceStore.publish(
      'managed-message',
      MESSAGE_BODY,
    );
    const started = Date.now();
    const rejection = appendMessage(session, 1, messageRef);
    await expect(rejection).rejects.toMatchObject({
      status: 503,
      remoteCode: 'tenant_guard_contended',
      contentionExhausted: true,
    });
    await expect(rejection).rejects.not.toThrow(
      ManagedSessionStoreTransportError,
    );
    // Named at the deadline abort itself: the commit stops there instead
    // of the outer loop restarting until a later attempt happens to end
    // in the store's own refusal (four fetches, ~2.7 s).
    expect(attempts).toBe(2);
    expect(Date.now() - started).toBeLessThan(1_600);
    await session.close().catch(() => undefined);
  });

  it('surfaces a typed 409 for a resource missing server-side and keeps staged bytes for retry', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });

    // A staged-but-never-committed body must survive the failed append.
    const retryRef = await stores.resourceStore.publish(
      'managed-message',
      Buffer.from('{"retry":true}', 'utf8'),
    );
    // A staged ref the failed transaction actually carries, so the retry
    // assertion below measures bytes the commit body posts, not just
    // clear() not running.
    const stagedRef = await stores.resourceStore.publish(
      'managed-session_metadata',
      Buffer.from('{"title":"t"}', 'utf8'),
    );
    const missingRef: ManagedSessionDurableRef = {
      resourceId: 'res-never-staged',
      kind: 'managed-session_metadata',
      schemaVersion: 1,
      byteLength: 2,
      digest: createHash('sha256').update('{}').digest('hex'),
    };
    const committedSoFar = session.authority.committedSequence;
    const events = [
      {
        v: 1,
        sequence: committedSoFar + 1,
        eventId: 'domain:missing:1',
        sessionKey: SESSION_KEY,
        kind: 'domain.committed' as const,
        occurredAt: 1,
        payload: {
          domain: 'session_metadata',
          version: 1,
          operationId: 'op-missing',
          recordRef: missingRef,
        },
      },
      {
        v: 1,
        sequence: committedSoFar + 2,
        eventId: 'domain:staged:2',
        sessionKey: SESSION_KEY,
        kind: 'domain.committed' as const,
        occurredAt: 2,
        payload: {
          domain: 'session_metadata',
          version: 1,
          operationId: 'op-staged',
          recordRef: stagedRef,
        },
      },
    ];
    const marker = {
      transactionId: 'txn-missing',
      commandId: 'op-missing',
      operation: 'commitDomainRecord',
      contentDigest: 'f'.repeat(64),
      firstSequence: events[0].sequence,
      lastSequence: events[1].sequence,
      eventCount: 2,
      eventsDigest: managedSessionEventsDigest(
        events.map((event) => parseManagedSessionEvent(event)),
      ),
      previousCommitDigest: session.authority.commitProof.committedPrefixHash,
    };
    const envelope = (
      subtype: string,
      managedSession: unknown,
      uuid: string,
    ) => ({
      uuid,
      parentUuid: null,
      sessionId: SESSION_KEY.sessionId,
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'system',
      subtype,
      cwd: '/workspace',
      version: 'test',
      managedSession,
    });
    await expect(
      journal.appendTransaction([
        envelope('managed_session_event_v1', events[0], 'rec-missing-event'),
        envelope('managed_session_event_v1', events[1], 'rec-staged-event'),
        envelope('managed_session_commit_v1', marker, 'rec-missing-marker'),
      ]),
    ).rejects.toMatchObject({
      status: 409,
      remoteCode: 'managed_session_resource_missing',
    } satisfies Partial<ManagedSessionStoreHttpError>);

    // Re-post the same transaction: a failed commit must not release the
    // bytes it carries, or the retry loses them to the same 409 forever.
    await expect(
      journal.appendTransaction([
        envelope('managed_session_event_v1', events[0], 'rec-retry-event'),
        envelope('managed_session_event_v1', events[1], 'rec-retry-event-2'),
        envelope('managed_session_commit_v1', marker, 'rec-retry-marker'),
      ]),
    ).rejects.toMatchObject({ status: 409 });
    const retried = server.commits.at(-1);
    const stagedInRetry = (
      retried?.['resources'] as Array<Record<string, unknown>>
    ).find(
      (resource) => String(resource['resourceId']) === stagedRef.resourceId,
    );
    expect(stagedInRetry?.['bytesBase64']).toBeDefined();

    // The 409 landed before anything committed, so the failed commit released
    // nothing: the head is unmoved and the previously staged body is still
    // readable.
    await expect(journal.read()).resolves.toMatchObject({
      committed: session.authority.committedSequence,
    });
    await expect(stores.resourceStore.read(retryRef)).resolves.toEqual(
      Buffer.from('{"retry":true}', 'utf8'),
    );
    await session.close();
  });

  it('externalizes resources that exceed the inline limit over the OSS routes', async () => {
    const server = new FakeManagedSessionStore();
    const routes: string[] = [];
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: vi.fn<typeof fetch>(async (input, init) => {
        const pathname = new URL(requestUrl(input)).pathname;
        if (
          pathname.endsWith('/resources:allocate') ||
          pathname.endsWith(':upload') ||
          pathname.endsWith(':finalize')
        )
          routes.push(pathname);
        return server.fetch(input, init);
      }),
    });
    await stores.journalStore.open({ sessionKey: SESSION_KEY });
    try {
      const bytes = Buffer.alloc(64 * 1024 + 1, 0x5a);
      const ref = await stores.resourceStore.publish('managed-context', bytes);
      expect(ref.byteLength).toBe(bytes.byteLength);
      expect(routes).toHaveLength(3);
      expect(routes[0]!.endsWith('/resources:allocate')).toBe(true);
      expect(routes[1]!.endsWith(`/resources/${ref.resourceId}:upload`)).toBe(
        true,
      );
      expect(routes[2]!.endsWith(`/resources/${ref.resourceId}:finalize`)).toBe(
        true,
      );
      await expect(stores.resourceStore.read(ref)).resolves.toEqual(bytes);
      expect(server.commits).toHaveLength(0);
    } finally {
      await stores.close();
    }
  });

  it('externalizes an oversized resource through allocate, upload and finalize in order', async () => {
    const server = new FakeManagedSessionStore();
    const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: vi.fn<typeof fetch>(async (input, init) => {
        const pathname = new URL(requestUrl(input)).pathname;
        if (
          pathname.endsWith('/resources:allocate') ||
          pathname.endsWith(':upload') ||
          pathname.endsWith(':finalize')
        )
          requests.push({
            url: requestUrl(input),
            ...(init?.body === undefined
              ? {}
              : {
                  body: JSON.parse(String(init.body)) as Record<
                    string,
                    unknown
                  >,
                }),
          });
        return server.fetch(input, init);
      }),
    });
    await stores.journalStore.open({ sessionKey: SESSION_KEY });
    try {
      const bytes = Buffer.alloc(64 * 1024 + 1, 0x5a);
      const ref = await stores.resourceStore.publish('managed-context', bytes);
      expect(ref).toMatchObject({
        kind: 'managed-context',
        schemaVersion: 1,
        byteLength: bytes.byteLength,
        digest: createHash('sha256').update(bytes).digest('hex'),
      });
      expect(requests).toHaveLength(3);
      const [allocate, upload, finalize] = requests;
      expect(
        new URL(allocate!.url).pathname.endsWith('/resources:allocate'),
      ).toBe(true);
      expect(allocate!.body).toEqual({
        workspaceId: SESSION_KEY.workspaceId,
        writerId: 'harness-a',
        writerGeneration: 1,
        resourceId: ref.resourceId,
        kind: 'managed-context',
        schemaVersion: 1,
        byteLength: bytes.byteLength,
        digest: ref.digest,
      });
      const uploadUrl = new URL(upload!.url);
      expect(
        uploadUrl.pathname.endsWith(`/resources/${ref.resourceId}:upload`),
      ).toBe(true);
      expect(Object.fromEntries(uploadUrl.searchParams)).toEqual({
        workspaceId: SESSION_KEY.workspaceId,
        writerId: 'harness-a',
        writerGeneration: '1',
      });
      expect(upload!.body).toEqual({ bytesBase64: bytes.toString('base64') });
      const finalizeUrl = new URL(finalize!.url);
      expect(
        finalizeUrl.pathname.endsWith(`/resources/${ref.resourceId}:finalize`),
      ).toBe(true);
      expect(Object.fromEntries(finalizeUrl.searchParams)).toEqual({
        workspaceId: SESSION_KEY.workspaceId,
        writerId: 'harness-a',
        writerGeneration: '1',
      });
      expect(finalize!.body).toBeUndefined();
      // The staged ref reads back locally, and a cold read proves the bytes
      // landed server-side without a journal commit.
      await expect(stores.resourceStore.read(ref)).resolves.toEqual(bytes);
      await expect(stores.toolResultResources.read(ref)).resolves.toEqual(
        bytes,
      );
      expect(server.commits).toHaveLength(0);
    } finally {
      await stores.close();
    }
  });

  it.each(['allocate', 'upload', 'finalize'])(
    'retries a transient %s failure while externalizing a resource',
    async (stage) => {
      const server = new FakeManagedSessionStore();
      let failuresRemaining = 1;
      let attempts = 0;
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn: vi.fn<typeof fetch>(async (input, init) => {
          const pathname = new URL(requestUrl(input)).pathname;
          const hit =
            stage === 'allocate'
              ? pathname.endsWith('/resources:allocate')
              : pathname.endsWith(`:${stage}`);
          if (hit) {
            attempts++;
            if (failuresRemaining > 0) {
              failuresRemaining--;
              return jsonResponse(
                {
                  error: {
                    code: 'store_unavailable',
                    message: 'backend down',
                  },
                },
                500,
              );
            }
          }
          return server.fetch(input, init);
        }),
      });
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      try {
        const bytes = Buffer.alloc(64 * 1024 + 1, 0x77);
        const ref = await stores.resourceStore.publish(
          'managed-context',
          bytes,
        );
        expect(attempts).toBe(2);
        await expect(stores.toolResultResources.read(ref)).resolves.toEqual(
          bytes,
        );
      } finally {
        await stores.close();
      }
    },
  );

  it('surfaces a 400 invalid_request from the upload route without finalizing', async () => {
    const server = new FakeManagedSessionStore();
    const routes: string[] = [];
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: vi.fn<typeof fetch>(async (input, init) => {
        const pathname = new URL(requestUrl(input)).pathname;
        if (pathname.endsWith(':upload')) {
          routes.push('upload');
          // Strip the payload so the store's base64 bounds refuse it.
          return server.fetch(input, { ...init, body: JSON.stringify({}) });
        }
        if (pathname.endsWith(':finalize')) routes.push('finalize');
        return server.fetch(input, init);
      }),
    });
    await stores.journalStore.open({ sessionKey: SESSION_KEY });
    try {
      await expect(
        stores.resourceStore.publish(
          'managed-context',
          Buffer.alloc(64 * 1024 + 1, 0x5a),
        ),
      ).rejects.toMatchObject({
        status: 400,
        remoteCode: 'invalid_request',
      } satisfies Partial<ManagedSessionStoreHttpError>);
      // A 400 is terminal: one upload attempt, no finalize behind it.
      expect(routes).toEqual(['upload']);
    } finally {
      await stores.close();
    }
  });

  it('commits and reuses every part of a private outcome manifest after reopen', async () => {
    const server = new FakeManagedSessionStore();
    const open = await createSessionOpener(server);
    const first = await open('harness-a', TOKEN_A);
    const parts = [
      await first.resources.publish(
        'managed-tool-outcome-part',
        Buffer.alloc(60 * 1024, 0x61),
      ),
      await first.resources.publish(
        'managed-tool-outcome-part',
        Buffer.alloc(20 * 1024, 0x62),
      ),
    ];
    const ref = await first.resources.publish(
      'managed-tool-outcome-chunks',
      Buffer.from(JSON.stringify({ parts })),
    );
    async function receipt(session: typeof first, call: string) {
      await session.authority.appendExecutionEvent(
        {
          operation: 'recordToolResult',
          commandId: call,
          sessionKey: SESSION_KEY,
          contentDigest: ref.digest,
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: `tool-receipt:${call}`,
          sessionKey: SESSION_KEY,
          kind: 'tool.receipt',
          occurredAt: 1,
          payload: {
            executionCallId: call,
            toolOutcomeRef: ref,
            resultRef: null,
            resources: [],
            historyRevision: sequence,
          },
        }),
        { class: 'trusted_entry' },
      );
    }
    try {
      await receipt(first, 'first-call');
      const uploaded = server.commits.at(-1)?.['resources'] as Array<
        ManagedSessionDurableRef & { bytesBase64?: string }
      >;
      expect(uploaded.map((item) => item.resourceId).sort()).toEqual(
        [ref, ...parts].map((item) => item.resourceId).sort(),
      );
      expect(
        uploaded.every(
          (item) =>
            item.bytesBase64 !== undefined && item.byteLength <= 64 * 1024,
        ),
      ).toBe(true);
    } finally {
      await first.close();
    }
    const reopened = await open('harness-b', TOKEN_B);
    try {
      await receipt(reopened, 'second-call');
      const reused = server.commits.at(-1)?.['resources'] as Array<
        ManagedSessionDurableRef & { bytesBase64?: string }
      >;
      expect(reused.map((item) => item.resourceId).sort()).toEqual(
        [ref, ...parts].map((item) => item.resourceId).sort(),
      );
      expect(reused.every((item) => item.bytesBase64 === undefined)).toBe(true);
      for (const part of parts) {
        expect((await reopened.resources.read(part)).byteLength).toBe(
          part.byteLength,
        );
      }
    } finally {
      await reopened.close();
    }
  });

  it('commits an oversized message as chunks and projects it after a cold reopen', async () => {
    const server = new FakeManagedSessionStore();
    const open = await createSessionOpener(server);
    const first = await open('harness-a', TOKEN_A);
    const record = {
      uuid: 'record-assistant-big',
      parentUuid: null,
      sessionId: SESSION_KEY.sessionId,
      timestamp: '2026-09-22T00:00:00.000Z',
      type: 'assistant' as const,
      cwd: '/workspace',
      version: 'test',
      message: {
        role: 'model' as const,
        parts: [{ text: '长回答'.repeat(25_000) }],
      },
    };
    await new ManagedSessionMessageProjection(
      first.authority,
      first.resources,
    ).commit(
      {
        operation: 'message.commit',
        commandId: 'message-big',
        sessionKey: SESSION_KEY,
        contentDigest: 'c'.repeat(64),
      },
      { record },
      { class: 'harness', activation: first.activation },
    );
    const uploaded = server.commits.at(-1)?.['resources'] as Array<{
      resourceId: string;
      kind: string;
      bytesBase64?: string;
    }>;
    const manifests = uploaded.filter(
      (resource) => resource.kind === 'managed-message-chunks',
    );
    const parts = uploaded.filter(
      (resource) => resource.kind === 'managed-message-part',
    );
    expect(manifests).toHaveLength(1);
    expect(parts.length).toBeGreaterThan(1);
    // Every part travels with the transaction, each under the inline limit.
    for (const part of parts) {
      expect(
        Buffer.from(String(part.bytesBase64), 'base64').byteLength,
      ).toBeLessThanOrEqual(64 * 1024);
    }
    const snapshotResources = new Map<
      string,
      {
        ref: ManagedSessionDurableRef;
        bytesBase64: string;
        referencedRevisions: number[];
      }
    >();
    for (const [index, commit] of server.commits.entries()) {
      for (const raw of commit['resources'] as ManagedSessionDurableRef[]) {
        const { resourceId, kind, schemaVersion, byteLength, digest } = raw;
        const ref = { resourceId, kind, schemaVersion, byteLength, digest };
        const resource = snapshotResources.get(resourceId) ?? {
          ref,
          bytesBase64: (await first.resources.read(ref)).toString('base64'),
          referencedRevisions: [],
        };
        resource.referencedRevisions.push(index + 1);
        snapshotResources.set(resourceId, resource);
      }
    }
    const transactions = server.commits.map((commit, index) => ({
      ...commit,
      journalRevision: index + 1,
      recordEncoding: 'identity',
      byteLength: Buffer.from(String(commit['recordBytesBase64']), 'base64')
        .length,
    }));
    const snapshotInput = {
      format: 'qwen-csi-receipt-checkpoint-snapshot/1',
      sessionKey: SESSION_KEY,
      head: {
        state: 'ACTIVE',
        writerGeneration: 1,
        journalRevision: transactions.length,
        committedSequence: first.authority.committedSequence,
        lastCommitDigest: first.authority.commitProof.committedPrefixHash,
        activationEpoch: first.activation.epoch,
        latestCheckpointResourceId: null,
        compactedThroughRevision: 0,
        recoveryStatus: 'READY',
        recoveryDetailCode: null,
      },
      transactions,
      resources: [...snapshotResources.values()],
    };
    const fetchCount = server.fetch.mock.calls.length;
    const snapshot = readOnlyManagedSessionSnapshot(snapshotInput);
    await expect(
      projectManagedSessionRecords({
        scan: await snapshot.journal.read(),
        resources: snapshot.resources,
      }),
    ).resolves.toEqual([record]);
    expect(server.fetch.mock.calls.length).toBe(fetchCount);
    const partId = parts[0].resourceId;
    expect(() =>
      readOnlyManagedSessionSnapshot({
        ...snapshotInput,
        resources: snapshotInput.resources.filter(
          ({ ref }) => ref.resourceId !== partId,
        ),
      }),
    ).toThrow('snapshot resource is missing.');
    expect(() =>
      readOnlyManagedSessionSnapshot({
        ...snapshotInput,
        resources: snapshotInput.resources.map((resource) => {
          if (resource.ref.resourceId !== partId) return resource;
          const bytes = Buffer.from(resource.bytesBase64, 'base64');
          bytes[0] ^= 1;
          return { ...resource, bytesBase64: bytes.toString('base64') };
        }),
      }),
    ).toThrow('snapshot resource bytes conflict.');
    await first.close();

    const second = await open('harness-b', TOKEN_B);
    const projected = await new ManagedSessionMessageProjection(
      second.authority,
      second.resources,
    ).project();
    expect(projected).toEqual([record]);
    await second.close();
  });
});

type StoredRecord = Record<string, unknown> & {
  managedSession: Record<string, unknown>;
};

function storedRecords(
  server: FakeManagedSessionStore,
  index: number,
): StoredRecord[] {
  const bytes = Buffer.from(
    String(server.storedTransactions[index]!['recordBytesBase64']),
    'base64',
  );
  return bytes
    .toString('utf8')
    .slice(0, -1)
    .split('\n')
    .map((line) => JSON.parse(line) as StoredRecord);
}

/**
 * Replaces the records of one stored transaction and recomputes its metadata
 * as a writer would.
 */
function rewriteStoredRecords(
  server: FakeManagedSessionStore,
  index: number,
  edit: (records: StoredRecord[]) => StoredRecord[],
): void {
  const records = edit(storedRecords(server, index));
  const bytes = Buffer.from(
    records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    'utf8',
  );
  const { refs: _refs, ...descriptor } = describeTransaction(
    records,
    bytes,
    server.storedTransactions[index - 1]!['activationEpoch'] as number,
    SESSION_KEY,
  );
  server.editStoredTransaction(index, {
    ...descriptor,
    recordBytesBase64: bytes.toString('base64'),
    byteLength: bytes.byteLength,
    recordDigest: createHash('sha256').update(bytes).digest('hex'),
  });
}

class FakeManagedSessionStore {
  activationLeaseRenewal = false;
  wakeDispatch = false;
  actionParking = false;
  actionParkIdleMs?: number;
  backgroundActionParking = false;
  wakeActionParking = false;
  suspensionPlacementRelease = false;
  stepHandOver = false;
  readonly sealBodies: Array<Record<string, unknown>> = [];
  private activationLease?: ManagedSessionActivationLease;
  readonly commits: Array<Record<string, unknown>> = [];
  readonly recoveryBlocks: Array<Record<string, unknown>> = [];
  readonly headOverrides: Record<string, unknown> = {};
  readonly pageOverrides: Record<string, unknown> = {};
  readonly receiptOverrides: Record<string, unknown> = {};
  transactionReads = 0;
  transactionPageSize = 1_000;
  sealCount = 0;
  renewCount = 0;
  sealFailuresRemaining = 0;

  editStoredTransaction(index: number, patch: Record<string, unknown>): void {
    Object.assign(this.transactions[index]!, patch);
  }

  deleteResource(ref: ManagedSessionDurableRef): void {
    this.resources.delete(ref.resourceId);
  }

  /** The stored transaction records, for a test that rebuilds a page. */
  get storedTransactions(): ReadonlyArray<Record<string, unknown>> {
    return this.transactions;
  }

  readonly fetch = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(requestUrl(input));
    const headers = new Headers(init?.headers);
    expect(headers.get('X-Qwen-Tenant-Id')).toBe(SESSION_KEY.tenantId);
    expect(headers.get('X-Qwen-Managed-Writer-Token')).toMatch(/^[ab]{32}$/);
    const suffix = url.pathname.slice(
      url.pathname.indexOf('/internal/managed-session-store/v1/sessions/') +
        `/internal/managed-session-store/v1/sessions/${SESSION_KEY.sessionId}`
          .length,
    );
    const resourceMutation =
      suffix.startsWith('/resources/') &&
      (suffix.endsWith(':upload') || suffix.endsWith(':finalize'));
    expect(headers.get('Accept')).toBe(
      suffix.startsWith('/resources/') && !resourceMutation
        ? 'application/octet-stream, application/json'
        : 'application/json',
    );
    if (suffix === '/writers:acquire') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const token = headers.get('X-Qwen-Managed-Writer-Token');
      // The real backend re-issues the same writer generation to a
      // same-credential acquire while the lease is live
      // (ManagedSessionStore.acquireWriter's replay branch); only a lapsed
      // lease or a sealed head bumps the generation.
      if (
        this.state === 'ACTIVE' &&
        Date.now() < this.leaseUntil &&
        body['writerId'] === this.writerId &&
        token === this.writerToken
      ) {
        this.replayedGrants++;
        this.leaseUntil = Math.max(this.leaseUntil, Date.now() + 300_000);
        return jsonResponse({ ...this.grant(), replayed: true });
      }
      this.writerGeneration++;
      this.state = 'ACTIVE';
      this.leaseUntil = Date.now() + 300_000;
      this.writerId = String(body['writerId']);
      this.writerToken = token;
      return jsonResponse(this.grant());
    }
    if (suffix === '/writers:renew') {
      // The real backend refuses to renew a lapsed lease
      // (ManagedSessionStore.requireWriter with requireUnexpired); the seal
      // endpoint below intentionally keeps accepting one.
      if (Date.now() >= this.leaseUntil) {
        return jsonResponse(
          {
            error: {
              code: 'managed_session_writer_conflict',
              message: 'The writer lease has lapsed.',
            },
          },
          409,
        );
      }
      if (this.state === 'SEALED')
        return jsonResponse(
          {
            error: {
              code: 'managed_session_writer_conflict',
              message:
                'The Managed Session writer grant is stale or unavailable.',
            },
          },
          409,
        );
      this.renewCount++;
      this.leaseUntil = Date.now() + 300_000;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (body['activation']) {
        const request = body['activation'] as {
          activationId: string;
          epoch: number;
          renewalSeq: number;
          leaseDurationMs: number;
        };
        const scan = scanManagedSessionJournal(
          Buffer.concat(
            this.transactions.map((transaction) =>
              Buffer.from(String(transaction['recordBytesBase64']), 'base64'),
            ),
          ),
          SESSION_KEY,
        );
        const current = this.activationLease ?? scan.activation;
        if (
          !this.activationLeaseRenewal ||
          !current ||
          scan.activation?.phase !== 'active' ||
          current.activationId !== request.activationId ||
          current.epoch !== request.epoch ||
          request.renewalSeq < current.renewalSeq ||
          request.renewalSeq > current.renewalSeq + 1
        )
          return jsonResponse(
            {
              error: {
                code: 'managed_session_activation_conflict',
                message: 'Activation changed.',
              },
            },
            409,
          );
        if (request.renewalSeq !== current.renewalSeq)
          this.activationLease = {
            activationId: request.activationId,
            epoch: request.epoch,
            renewalSeq: request.renewalSeq,
            expiresAt: Math.max(
              current.expiresAt,
              Date.now() + request.leaseDurationMs,
            ),
          };
      }
      return jsonResponse(this.grant());
    }
    if (suffix === '/writers:seal') {
      this.sealCount++;
      this.sealBodies.push(
        JSON.parse(String(init?.body)) as Record<string, unknown>,
      );
      if (this.sealFailuresRemaining > 0) {
        this.sealFailuresRemaining--;
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'backend down' } },
          500,
        );
      }
      this.state = 'SEALED';
      return jsonResponse({
        writerGeneration: this.writerGeneration,
        state: 'SEALED',
        replayed: false,
      });
    }
    if (suffix === '/restore') {
      return jsonResponse({
        ...(this.activationLease
          ? { activationLease: this.activationLease }
          : {}),
        state: this.state,
        activityDiagnostics: false,
        writerGeneration: this.writerGeneration,
        journalRevision: this.transactions.length,
        committedSequence: this.committedSequence,
        ...(this.lastCommitDigest === null
          ? {}
          : { lastCommitDigest: this.lastCommitDigest }),
        activationEpoch: this.activationEpoch,
        compactedThroughRevision: 0,
        recoveryStatus: this.recoveryStatus,
        ...(this.recoveryDetailCode === null
          ? {}
          : { recoveryDetailCode: this.recoveryDetailCode }),
        ...this.headOverrides,
      });
    }
    if (suffix === '/recovery:block') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      this.recoveryBlocks.push(body);
      this.recoveryStatus = String(body['recoveryStatus']);
      this.recoveryDetailCode = String(body['recoveryDetailCode']);
      return jsonResponse({
        writerGeneration: this.writerGeneration,
        recoveryStatus: this.recoveryStatus,
        recoveryDetailCode: this.recoveryDetailCode,
        replayed: false,
      });
    }
    if (suffix === '/transactions') {
      this.transactionReads++;
      const after = Number(url.searchParams.get('afterRevision') ?? 0);
      const limit = Math.min(
        Number(url.searchParams.get('limit') ?? 100),
        this.transactionPageSize,
      );
      const transactions = this.transactions.slice(after, after + limit);
      return jsonResponse({
        transactions,
        nextRevision: after + transactions.length,
        hasMore: after + transactions.length < this.transactions.length,
        ...this.pageOverrides,
      });
    }
    if (
      suffix === '/transactions:commit' ||
      suffix === '/transactions:commit-v2'
    ) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      this.commits.push(body);
      const resources = body['resources'] as Array<Record<string, unknown>>;
      for (const resource of resources) {
        const resourceId = String(resource['resourceId']);
        const encoded = resource['bytesBase64'];
        if (typeof encoded === 'string') {
          this.resources.set(resourceId, {
            bytes: Buffer.from(encoded, 'base64'),
            kind: String(resource['kind']),
            schemaVersion: Number(resource['schemaVersion']),
            digest: String(resource['digest']),
          });
        } else if (!this.resources.has(resourceId)) {
          return jsonResponse(
            {
              error: {
                code: 'managed_session_resource_missing',
                message: 'A referenced resource is missing.',
              },
            },
            409,
          );
        }
      }
      const journalRevision = this.transactions.length + 1;
      const recordBytes = Buffer.from(
        String(body['recordBytesBase64']),
        'base64',
      );
      this.transactions.push({
        journalRevision,
        transactionId: body['transactionId'],
        operation: body['operation'],
        commandId: body['commandId'],
        contentDigest: body['contentDigest'],
        firstSequence: body['firstSequence'],
        lastSequence: body['lastSequence'],
        eventCount: body['eventCount'],
        eventsDigest: body['eventsDigest'],
        previousCommitDigest: body['previousCommitDigest'],
        commitDigest: body['commitDigest'],
        writerGeneration: body['writerGeneration'],
        activationEpoch: body['activationEpoch'],
        latestCheckpointResourceId: body['latestCheckpointResourceId'],
        recordEncoding: 'identity',
        recordBytesBase64: body['recordBytesBase64'],
        byteLength: recordBytes.byteLength,
        recordDigest: body['recordDigest'],
      });
      this.committedSequence = Number(body['lastSequence']);
      this.lastCommitDigest = (body['commitDigest'] as string | null) ?? null;
      this.activationEpoch = Number(body['activationEpoch']);
      if (
        ['installActivation', 'renewActivation', 'releaseActivation'].includes(
          String(body['operation']),
        )
      )
        this.activationLease = undefined;
      return jsonResponse({
        journalRevision,
        transactionId: body['transactionId'],
        commandId: body['commandId'],
        operation: body['operation'],
        firstSequence: body['firstSequence'],
        lastSequence: body['lastSequence'],
        committedSequence: body['lastSequence'],
        commitDigest: body['commitDigest'],
        replayed: false,
        ...this.receiptOverrides,
      });
    }
    if (suffix === '/resources:allocate') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (!this.externalizeGrant(url, body))
        return jsonResponse(
          {
            error: {
              code: 'managed_session_writer_conflict',
              message: 'The writer grant is stale or unavailable.',
            },
          },
          409,
        );
      const resourceId = String(body['resourceId']);
      this.resourceAllocations.set(resourceId, {
        kind: String(body['kind']),
        schemaVersion: Number(body['schemaVersion']),
        byteLength: Number(body['byteLength']),
        digest: String(body['digest']),
      });
      return jsonResponse({ resourceId });
    }
    if (suffix.startsWith('/resources/') && suffix.endsWith(':upload')) {
      const resourceId = decodeURIComponent(
        suffix.slice('/resources/'.length, -':upload'.length),
      );
      const allocation = this.resourceAllocations.get(resourceId);
      if (allocation === undefined || !this.externalizeGrant(url))
        return jsonResponse(
          {
            error: {
              code: 'managed_session_resource_not_found',
              message: 'Resource not found.',
            },
          },
          404,
        );
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const encoded = body['bytesBase64'];
      const bytes =
        typeof encoded === 'string' && encoded.length > 0
          ? Buffer.from(encoded, 'base64')
          : undefined;
      // The re-encode round trip rejects blank, padded or non-base64 bodies
      // without a regex that could overflow on multi-megabyte payloads.
      if (
        bytes === undefined ||
        bytes.toString('base64') !== encoded ||
        bytes.byteLength !== allocation.byteLength ||
        createHash('sha256').update(bytes).digest('hex') !== allocation.digest
      )
        return jsonResponse(
          {
            error: {
              code: 'invalid_request',
              message: 'bytesBase64 must carry the allocated resource bytes.',
            },
          },
          400,
        );
      this.resourceUploads.set(resourceId, bytes);
      return jsonResponse({ resourceId });
    }
    if (suffix.startsWith('/resources/') && suffix.endsWith(':finalize')) {
      const resourceId = decodeURIComponent(
        suffix.slice('/resources/'.length, -':finalize'.length),
      );
      const allocation = this.resourceAllocations.get(resourceId);
      const bytes = this.resourceUploads.get(resourceId);
      if (
        allocation === undefined ||
        bytes === undefined ||
        !this.externalizeGrant(url)
      )
        return jsonResponse(
          {
            error: {
              code: 'managed_session_resource_not_found',
              message: 'Resource not found.',
            },
          },
          404,
        );
      this.resources.set(resourceId, {
        bytes,
        kind: allocation.kind,
        schemaVersion: allocation.schemaVersion,
        digest: allocation.digest,
      });
      return jsonResponse({ resourceId });
    }
    if (suffix.startsWith('/resources/')) {
      const resourceId = decodeURIComponent(suffix.slice('/resources/'.length));
      const resource = this.resources.get(resourceId);
      if (resource === undefined) {
        return jsonResponse(
          {
            error: {
              code: 'managed_session_resource_not_found',
              message: 'Resource not found.',
            },
          },
          404,
        );
      }
      return new Response(resource.bytes, {
        status: 200,
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'application/octet-stream',
          'X-Qwen-Resource-Kind': resource.kind,
          'X-Qwen-Resource-Schema-Version': String(resource.schemaVersion),
          'X-Qwen-Resource-Digest': resource.digest,
        },
      });
    }
    return jsonResponse(
      { error: { code: 'not_found', message: `Unknown ${suffix}` } },
      404,
    );
  });

  state = 'SEALED';
  replayedGrants = 0;
  private writerGeneration = 0;
  private leaseUntil = 0;
  private writerId: string | undefined;
  private writerToken: string | null = null;
  private committedSequence = 0;
  private lastCommitDigest: string | null = null;
  private activationEpoch = 0;
  private recoveryStatus = 'READY';
  private recoveryDetailCode: string | null = null;
  private readonly transactions: Array<Record<string, unknown>> = [];
  private readonly resources = new Map<
    string,
    {
      bytes: Buffer<ArrayBuffer>;
      kind: string;
      schemaVersion: number;
      digest: string;
    }
  >();
  private readonly resourceAllocations = new Map<
    string,
    {
      kind: string;
      schemaVersion: number;
      byteLength: number;
      digest: string;
    }
  >();
  private readonly resourceUploads = new Map<string, Buffer<ArrayBuffer>>();

  // The externalize routes carry the writer identity in the allocate body
  // and in the upload/finalize query; both must match the live grant.
  private externalizeGrant(url: URL, body?: Record<string, unknown>): boolean {
    const identity = body ?? Object.fromEntries(url.searchParams);
    return (
      this.state === 'ACTIVE' &&
      identity['workspaceId'] === SESSION_KEY.workspaceId &&
      identity['writerId'] === this.writerId &&
      Number(identity['writerGeneration']) === this.writerGeneration
    );
  }

  private grant(): Record<string, unknown> {
    return {
      activationLeaseRenewal: this.activationLeaseRenewal,
      ...(this.wakeDispatch ? { wakeDispatch: true } : {}),
      ...(this.actionParking ? { actionParking: true } : {}),
      ...(this.actionParkIdleMs !== undefined
        ? { actionParkIdleMs: this.actionParkIdleMs }
        : {}),
      ...(this.backgroundActionParking
        ? { backgroundActionParking: true }
        : {}),
      ...(this.wakeActionParking ? { wakeActionParking: true } : {}),
      ...(this.suspensionPlacementRelease
        ? { suspensionPlacementRelease: true }
        : {}),
      ...(this.stepHandOver ? { stepHandOver: true } : {}),
      ...(this.activationLease
        ? { activationLease: this.activationLease }
        : {}),
      writerGeneration: this.writerGeneration,
      leaseUntil: this.leaseUntil,
      journalRevision: this.transactions.length,
      committedSequence: this.committedSequence,
      ...(this.lastCommitDigest === null
        ? {}
        : { lastCommitDigest: this.lastCommitDigest }),
      activationEpoch: this.activationEpoch,
      replayed: false,
    };
  }
}

// Declared refs are the writer's contract, not a shape guess: the header's
// own fields for the genesis commit, and the schema-declared positions of
// each event after it. A ref-shaped value in a free-form json position (like
// a cancel target) is deliberately not declared — a harvester widened to
// collect it changes what the writer ships, and this oracle moves with it.
function refsDeclaredBy(recordBytesBase64: string): ManagedSessionDurableRef[] {
  const refs: ManagedSessionDurableRef[] = [];
  for (const line of Buffer.from(recordBytesBase64, 'base64')
    .toString('utf8')
    .trimEnd()
    .split('\n')) {
    const record = JSON.parse(line) as Record<string, unknown>;
    if (record['subtype'] === MANAGED_SESSION_HEADER_SUBTYPE) {
      const header = parseManagedSessionHeader(record['managedSession']);
      refs.push(header.definitionRef, header.rootSnapshotRef);
      if (header.baseTranscriptProof !== undefined) {
        refs.push(header.baseTranscriptProof);
      }
    } else if (record['subtype'] === MANAGED_SESSION_EVENT_SUBTYPE) {
      refs.push(
        ...managedSessionEventRefs(
          parseManagedSessionEvent(record['managedSession']),
        ),
      );
    }
  }
  return refs;
}

function abortableDelay(
  ms: number,
  signal?: AbortSignal | null,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason as Error);
    });
  });
}

function requestUrl(input: URL | RequestInfo): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json',
    },
  });
}

describe('describeTransaction', () => {
  function describeCancel(targetDepth: number, extra = {}) {
    let target: unknown = 'leaf';
    for (let depth = 0; depth < targetDepth; depth++) target = { a: target };
    const event = parseManagedSessionEvent({
      v: 1,
      sequence: 1,
      eventId: 'cancel-1',
      sessionKey: SESSION_KEY,
      kind: 'cancel.requested',
      occurredAt: 1,
      payload: {
        requestId: 'request-1',
        target,
        reason: 'user',
        requestedBy: 'user',
      },
    });
    const marker = {
      transactionId: 'transaction-1',
      commandId: 'cancel-1',
      operation: 'cancel',
      contentDigest: 'c'.repeat(64),
      firstSequence: 1,
      lastSequence: 1,
      eventCount: 1,
      eventsDigest: managedSessionEventsDigest([event]),
      previousCommitDigest: null,
    };
    const sessionId = SESSION_KEY.sessionId;
    return describeTransaction(
      [
        {
          subtype: MANAGED_SESSION_EVENT_SUBTYPE,
          sessionId,
          managedSession: event,
          ...extra,
        },
        {
          subtype: MANAGED_SESSION_COMMIT_SUBTYPE,
          sessionId,
          managedSession: marker,
        },
      ],
      Buffer.alloc(0),
      1,
      SESSION_KEY,
    );
  }

  // The target sits three levels into its record, so the deeper event is
  // valid on its own but its record line could not be read back.
  it('refuses a record deeper than a reader accepts', () => {
    const deepest = MANAGED_SESSION_LIMITS.maxJsonDepth - 3;
    expect(describeCancel(deepest).commandId).toBe('cancel-1');
    expect(() => describeCancel(deepest + 1)).toThrow(/maximum JSON depth/);
  });

  it('refuses a record larger than a reader accepts', () => {
    const cwd = 'x'.repeat(MANAGED_SESSION_LIMITS.maxEventBytes);
    expect(() => describeCancel(1, { cwd })).toThrow(/UTF-8 bytes/);
  });

  // A reader holds stored text to the record cap without serializing it
  // again. Only a non-canonical number can make the two sizes differ: 1e20
  // is 4 characters stored and 21 once serialized.
  it('reads back a record whose numbers would serialize past the cap', () => {
    const numbers = `[${Array(60_000).fill('1e20').join(',')}]`;
    const sessionId = SESSION_KEY.sessionId;
    const eventLine = JSON.stringify({
      subtype: MANAGED_SESSION_EVENT_SUBTYPE,
      sessionId,
      managedSession: {
        v: 1,
        sequence: 1,
        eventId: 'cancel-1',
        sessionKey: SESSION_KEY,
        kind: 'cancel.requested',
        occurredAt: 1,
        payload: {
          requestId: 'request-1',
          target: 'NUMBERS',
          reason: 'user',
          requestedBy: 'user',
        },
      },
    }).replace('"NUMBERS"', numbers);
    const markerLine = JSON.stringify({
      subtype: MANAGED_SESSION_COMMIT_SUBTYPE,
      sessionId,
      managedSession: {
        transactionId: 'transaction-1',
        commandId: 'cancel-1',
        operation: 'cancel',
        contentDigest: 'c'.repeat(64),
        firstSequence: 1,
        lastSequence: 1,
        eventCount: 1,
        eventsDigest: 'e'.repeat(64),
        previousCommitDigest: null,
      },
    });
    expect(Buffer.byteLength(eventLine, 'utf8')).toBeLessThan(
      MANAGED_SESSION_LIMITS.maxEventBytes,
    );
    const bytes = Buffer.from(`${eventLine}\n${markerLine}\n`, 'utf8');
    const records: unknown[] = [JSON.parse(eventLine), JSON.parse(markerLine)];
    expect(() => describeTransaction(records, bytes, 1, SESSION_KEY)).toThrow(
      /record exceeds 1048576 UTF-8 bytes/,
    );
    const intern = createManagedSessionEventInterner(SESSION_KEY);
    const lines = [eventLine, markerLine].map((line) =>
      decodeManagedSessionJournalLine(line, intern),
    );
    expect(
      describeDecodedTransaction(lines, bytes, 1, SESSION_KEY).commandId,
    ).toBe('cancel-1');
    // @ts-expect-error raw records must be decoded before this check.
    assertType<Parameters<typeof describeDecodedTransaction>[0]>(records);
  });
});

describe('collectNestedResourceRefs', () => {
  function closureRef(kind: string, seed: string): ManagedSessionDurableRef {
    const bytes = Buffer.from(seed, 'utf8');
    return {
      kind,
      resourceId: crypto.randomUUID(),
      schemaVersion: 1,
      byteLength: bytes.byteLength,
      digest: createHash('sha256').update(bytes).digest('hex'),
    };
  }

  it('includes private file history admission refs by walking only preparation', () => {
    const ref = closureRef('managed-file_history', 'prepared');
    const inputRef = closureRef('managed-tool-input', 'input');
    const toolDefinitionRef = closureRef(
      'managed-tool-definition',
      'definition',
    );
    // A prepared record's previousRecordRef and preparation.intentRef denote
    // one resource: SQL admission requires both to equal the predecessor's
    // file-history ref, and reads that ref from this transaction.
    const predecessorRef = closureRef('managed-file_history', 'predecessor');
    const body = {
      schemaVersion: 2,
      profile: 'csi-files-retirement/1',
      previousRecordRef: predecessorRef,
      preparation: {
        stage: 'prepared',
        intentRef: predecessorRef,
        invocations: [
          { inputRef, toolDefinitionRef },
          { inputRef, toolDefinitionRef },
        ],
      },
    };
    const nested = collectNestedResourceRefs(
      ref,
      Buffer.from(JSON.stringify(body)),
    );
    expect(nested).toHaveLength(3);
    expect(nested).toEqual(
      expect.arrayContaining([inputRef, toolDefinitionRef, predecessorRef]),
    );
    for (const ordinary of [
      { snapshots: [] },
      { ...body, preparation: null },
      { ...body, schemaVersion: 1 },
      { ...body, profile: 'ordinary' },
    ]) {
      expect(
        collectNestedResourceRefs(ref, Buffer.from(JSON.stringify(ordinary))),
      ).toEqual([]);
    }
  });

  it('closes over extension package contributions and their parts', () => {
    const partRef = closureRef('managed-extension-contributions-part', 'part');
    const contributionsRef = closureRef(
      'managed-extension-contributions',
      'manifest',
    );
    expect(
      collectNestedResourceRefs(
        contributionsRef,
        Buffer.from(JSON.stringify({ parts: [partRef] })),
      ),
    ).toEqual([partRef]);

    const bundleRef = closureRef('managed-extension-config-bundle', 'bundle');
    expect(
      collectNestedResourceRefs(
        bundleRef,
        Buffer.from(
          JSON.stringify({
            packages: [{ contributionsRef }],
          }),
        ),
      ),
    ).toEqual([contributionsRef]);
  });

  it('closes over a config_install record and every resource it names', () => {
    // The leak: RESOURCE_REF_PATHS declares six edges for this kind and the
    // cold-load RESTORE_CONTAINER_KINDS queue descends into it, but this walk
    // answered [] — so the commit shipped the record without the bundle,
    // root snapshot and acknowledgements it names, and a reopened reader
    // found the record and 404'd on the hop the MCP settings history and the
    // package selection both walk.
    const ref = closureRef('managed-config_install', 'record');
    const predecessorRef = closureRef('managed-config_install', 'predecessor');
    const bundleRef = closureRef('managed-extension-config-bundle', 'bundle');
    const previousBundleRef = closureRef(
      'managed-extension-config-bundle',
      'previous-bundle',
    );
    const restoresBundleRef = closureRef(
      'managed-extension-config-bundle',
      'restores-bundle',
    );
    const rootSnapshotRef = closureRef('managed-extension-root', 'root');
    const stageAckRef = closureRef('managed-extension-stage-ack', 'stage');
    const enableAckRef = closureRef('managed-extension-enable-ack', 'enable');
    const nested = collectNestedResourceRefs(
      ref,
      Buffer.from(
        JSON.stringify({
          kind: 'hosted-extension-config',
          revision: 2,
          previousRecordRef: predecessorRef,
          bundleRef,
          previousBundleRef,
          restoresBundleRef,
          rootSnapshotRef,
          stageAckRefs: [stageAckRef],
          enableAckRefs: [enableAckRef],
        }),
      ),
    );
    // previousRecordRef is excluded: re-closing the chain would grow linearly
    // (R1-2), and a pre-fix predecessor's children were never persisted (R1-1).
    expect(nested).toHaveLength(6);
    expect(nested).toEqual(
      expect.arrayContaining([
        bundleRef,
        previousBundleRef,
        restoresBundleRef,
        rootSnapshotRef,
        stageAckRef,
        enableAckRef,
      ]),
    );
    expect(nested).not.toEqual(expect.arrayContaining([predecessorRef]));
    // The first revision names no predecessor and no restore target; its own
    // edges still ship.
    const first = collectNestedResourceRefs(
      closureRef('managed-config_install', 'first'),
      Buffer.from(
        JSON.stringify({
          kind: 'hosted-extension-config',
          revision: 1,
          previousRecordRef: null,
          bundleRef,
          rootSnapshotRef,
          stageAckRefs: [],
          enableAckRefs: [],
        }),
      ),
    );
    expect(first).toEqual(expect.arrayContaining([bundleRef, rootSnapshotRef]));
    expect(first).toHaveLength(2);
  });

  it('labels a malformed config_install record instead of throwing a TypeError', () => {
    expect(() =>
      collectNestedResourceRefs(
        closureRef('managed-config_install', 'malformed'),
        Buffer.from('null', 'utf8'),
      ),
    ).toThrow(/config install record must be an object/);
  });

  it('refuses a malformed file history record instead of collapsing its closure', () => {
    const ref = closureRef('managed-file_history', 'malformed');
    expect(() =>
      collectNestedResourceRefs(ref, Buffer.from('null', 'utf8')),
    ).toThrow(/file history must be an object/);
    expect(() =>
      collectNestedResourceRefs(ref, Buffer.from('{', 'utf8')),
    ).toThrow(/record is not valid JSON/);
  });

  it('closes over every private outcome part and rejects malformed manifests', () => {
    const ref = closureRef('managed-tool-outcome-chunks', 'manifest');
    const parts = [
      closureRef('managed-tool-outcome-part', 'first'),
      closureRef('managed-tool-outcome-part', 'second'),
    ];
    expect(
      collectNestedResourceRefs(ref, Buffer.from(JSON.stringify({ parts }))),
    ).toEqual(parts);
    for (const manifest of [
      { parts: [] },
      { parts: [parts[0]] },
      { parts: Array(70).fill(parts[0]) },
      { parts, foreign: true },
      { parts: [parts[0], { ...parts[1], kind: 'managed-message-part' }] },
    ]) {
      expect(() =>
        collectNestedResourceRefs(ref, Buffer.from(JSON.stringify(manifest))),
      ).toThrow();
    }
  });

  it('closes over attachment refs embedded in a managed-input envelope (R8 P1)', () => {
    // The leak: the commit uploaded the envelope but never the attachment
    // bytes it admits — a reopened reader found the envelope and 404'd on
    // its attachments.
    const envelopeRef = closureRef('managed-input', 'envelope');
    const attachmentRef = closureRef('managed-channel-attachment', 'bytes-1');
    const secondAttachmentRef = closureRef(
      'managed-channel-attachment',
      'bytes-2',
    );
    const envelope = Buffer.from(
      JSON.stringify({
        v: 1,
        inputId: 'chin-a',
        attachments: [
          {
            fileName: 'a.txt',
            mimeType: 'text/plain',
            byteLength: 7,
            ref: attachmentRef,
          },
          {
            fileName: 'b.png',
            mimeType: 'image/png',
            byteLength: 9,
            digest: 'x'.repeat(64),
            ref: secondAttachmentRef,
          },
          { fileName: 'huge.mov', omitted: 'too_large' },
        ],
      }),
      'utf8',
    );
    const nested = collectNestedResourceRefs(envelopeRef, envelope);
    expect(nested.map((ref) => ref.resourceId).sort()).toEqual(
      [attachmentRef.resourceId, secondAttachmentRef.resourceId].sort(),
    );
    expect(
      nested.every((ref) => ref.kind === 'managed-channel-attachment'),
    ).toBe(true);
  });

  it('keeps a managed-input body it cannot represent out of the closure', () => {
    const envelopeRef = closureRef('managed-input', 'plain-string-body');
    expect(
      collectNestedResourceRefs(
        envelopeRef,
        Buffer.from('{"text":"<task-notification />"}', 'utf8'),
      ),
    ).toEqual([]);
  });

  it('closes over the page envelopes a result manifest names (#13856)', () => {
    // The gap the B2 rig arm proved: the walker traversed checkpoints and
    // records but never the manifest → page hop, so a staged page envelope
    // never reached the commit's resource closure and the Artifact's read
    // chain 404'd on it.
    const pageRef = closureRef('managed-tool-result-page', 'page-envelope');
    const manifestRef = closureRef('managed-tool-result-manifest', 'manifest');
    const manifest = Buffer.from(
      JSON.stringify({
        toolResult: 'managed-tool-result/1',
        type: 'manifest',
        tenantId: 'tenant',
        sessionId: 'session',
        turnId: 'turn',
        executionCallId: 'execution',
        callId: 'call',
        invocationDigest: `sha256:${'a'.repeat(64)}`,
        bindingGeneration: '1',
        captureId: 'capture',
        revision: 1,
        executionStatus: 'success',
        exitCode: 0,
        signal: null,
        captureScope: 'process_pipes',
        capturePolicy: 'complete_required',
        captureStatus: 'complete',
        captureReason: null,
        upstreamTruncated: false,
        contents: [
          {
            streamId: 'stdout',
            role: 'stdout',
            mimeType: 'application/octet-stream',
            state: 'sealed',
            byteLength: 3,
            digest: 'b'.repeat(64),
            missingRanges: [],
            body: {
              pages: [{ ref: pageRef, segmentCount: 1, byteLength: 3 }],
            },
          },
          {
            streamId: 'stderr',
            role: 'stderr',
            mimeType: 'application/octet-stream',
            state: 'sealed',
            byteLength: 0,
            digest: 'c'.repeat(64),
            missingRanges: [],
            body: { pages: [] },
          },
        ],
      }),
      'utf8',
    );
    const nested = collectNestedResourceRefs(manifestRef, manifest);
    expect(nested).toEqual([pageRef]);
  });
});

it('allows up to 1 MiB inline for managed-hook-plan and managed-hook-input without externalizing', async () => {
  expect(managedSessionInlineResourceBytes('managed-hook-plan')).toBe(
    MANAGED_SESSION_LIMITS.maxEventBytes,
  );
  expect(managedSessionInlineResourceBytes('managed-hook-input')).toBe(
    MANAGED_SESSION_LIMITS.maxEventBytes,
  );
  expect(managedSessionInlineResourceBytes('managed-workspace-rules')).toBe(
    1024 * 1024,
  );
  expect(managedSessionInlineResourceBytes('managed-hook-result')).toBe(
    HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes,
  );
  const stores = createHttpManagedSessionStores({
    baseUrl: 'http://127.0.0.1:1',
    sessionKey: {
      tenantId: 'tenant-1',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
    },
    writerId: 'writer-1',
  });
  for (const kind of ['managed-hook-plan', 'managed-hook-input']) {
    const ref = await stores.resourceStore.publish(
      kind,
      Buffer.alloc(70 * 1024, 0x61),
    );
    expect(ref.byteLength).toBe(70 * 1024);
    await expect(
      stores.resourceStore.publish(
        kind,
        Buffer.alloc(MANAGED_SESSION_LIMITS.maxEventBytes + 1, 0x61),
      ),
    ).rejects.toThrow(/writer is not active/);
  }
});
