/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterAll, afterEach, expect, expectTypeOf, it, vi } from 'vitest';
import {
  createInboxLearningClient,
  DaemonClient,
  type DaemonInboxKnowledgeDraft,
  type DaemonInboxKnowledgePreviewRequest,
  type DaemonInboxKnowledgePreviewResponse,
} from '../../src/daemon/index.js';

const scope = {
  workspaceId: 'ws:1',
  eventKind: 'pr_attention',
  prSignal: 'failingCi',
  source: 'user_correction',
} as const;
const request = { ...scope, text: '维护用 Flash' };
const draft: DaemonInboxKnowledgeDraft = {
  ...scope,
  status: 'draft',
  untrusted: true,
  grantsAuthority: false,
  supportCount: 0,
  evidenceFingerprints: [],
  fingerprint: 'a'.repeat(64),
  routine: 'maintenance',
  preference: 'flash',
  reviewReason: null,
  confidence: 'explicit',
};
const baseUrl = 'https://daemon.invalid/prefix';
const fetch = vi.fn<Parameters<typeof globalThis.fetch>, Promise<Response>>();
const client = new DaemonClient({ baseUrl, token: 'test', fetch });
const {
  previewInboxKnowledge: preview,
  saveInboxKnowledge: save,
  listInboxKnowledge: list,
  revokeInboxKnowledge: revoke,
} = createInboxLearningClient(client);
const token = 'c'.repeat(64);
const revision = 'e196218a-b20a-47ca-928e-6cbeef6a3170';
const query = { workspaceId: scope.workspaceId };
const item = {
  ...query,
  eventKind: scope.eventKind,
  prSignal: scope.prSignal,
  routine: 'maintenance',
  preference: 'flash',
} as const;
const confirmation = { preview: request, token, confirmed: true } as const;
const removal = { item, revision, confirmed: true } as const;
afterAll(() => client.dispose());
afterEach(() => {
  fetch.mockReset();
});

it('posts only to preview and binds drafts to the original request', async () => {
  expectTypeOf(preview).toEqualTypeOf<
    (
      request: DaemonInboxKnowledgePreviewRequest,
      signal?: AbortSignal,
    ) => Promise<DaemonInboxKnowledgePreviewResponse>
  >();
  const input = { ...request, workspaceId: scope.workspaceId as string };
  fetch.mockResolvedValueOnce(Response.json({ drafts: [draft] }));
  const result = preview(input);
  input.workspaceId = 'other';
  await expect(result).resolves.toEqual({ drafts: [draft] });
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0]!;
  expect(String(url)).toBe(
    `${baseUrl}/daemon/inbox/agent/manage/knowledge/preview`,
  );
  expect(init?.method).toBe('POST');
  expect(JSON.parse(String(init?.body))).toEqual(request);
  expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test');
});

it('allows empty, ambiguous, and distinct routine results at the limits', async () => {
  const input = {
    workspaceId: 'w'.repeat(128),
    source: 'user_preference',
    eventKind: 'turn_completed',
  } as const;
  const review = {
    ...draft,
    ...input,
    prSignal: undefined,
    preference: null,
    confidence: 'low',
  };
  const ambiguous = { ...review, routine: null, reviewReason: 'ambiguous' };
  const conflict = { ...review, reviewReason: 'conflict' };
  const explicit = {
    ...draft,
    ...input,
    prSignal: undefined,
    routine: 'development',
    preference: 'high_capability',
    fingerprint: 'b'.repeat(64),
  };
  for (const [text, drafts] of [
    [';', []],
    ['?'.repeat(4096), [ambiguous]],
    ['开发用高能力模型，维护用 Flash，维护用低成本模型', [explicit, conflict]],
  ] as const) {
    fetch.mockResolvedValueOnce(Response.json({ drafts }));
    await expect(preview({ ...input, text })).resolves.toEqual({ drafts });
  }
});

it('rejects invalid requests without sending or echoing text', async () => {
  for (const patch of [
    { workspaceId: '' },
    { workspaceId: '../ws' },
    { workspaceId: 'w'.repeat(129) },
    { text: ' \t' },
    { text: 'x'.repeat(4096) + ' ' },
    { text: 1 },
    { eventKind: 'turn_completed' },
    { eventKind: 'other', prSignal: undefined },
    { prSignal: 'other' },
    { source: 'episode' },
    { evidence: [] },
  ]) {
    await expect(
      preview({ ...request, ...patch } as DaemonInboxKnowledgePreviewRequest),
    ).rejects.toThrow(/^Invalid Inbox knowledge preview request$/);
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('rejects a whole response on any invalid draft or extra field', async () => {
  for (const patch of [
    { workspaceId: 'other' },
    { eventKind: 'daemon_issue' },
    { prSignal: undefined },
    { prSignal: 'behind' },
    { source: 'user_preference' },
    { status: 'active' },
    { grantsAuthority: true },
    { untrusted: false },
    { untrusted: undefined },
    { supportCount: 1 },
    { evidenceFingerprints: ['b'.repeat(64)] },
    { fingerprint: 'xyz' },
    { routine: 'other' },
    { preference: null },
    { preference: 'other' },
    { reviewReason: 'conflict' },
    { confidence: 'low' },
    { text: request.text },
  ]) {
    fetch.mockResolvedValueOnce(
      Response.json({ drafts: [{ ...draft, ...patch }] }),
    );
    await expect(preview(request)).rejects.toThrow(
      /^Invalid Inbox knowledge preview response$/,
    );
  }
  for (const value of [
    { drafts: [draft, draft] },
    { drafts: [], text: request.text },
    { drafts: null },
    { kind: 'answer' },
  ]) {
    fetch.mockResolvedValueOnce(Response.json(value));
    await expect(preview(request)).rejects.toThrow(
      /Invalid Inbox knowledge preview response/,
    );
  }
});

it.each([404, 405, 403])('does not fall back on HTTP %i', async (status) => {
  fetch.mockResolvedValueOnce(Response.json({}, { status }));
  await expect(preview(request)).rejects.toMatchObject({ status });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('keeps preview read-only and posts exactly the explicitly requested operations', async () => {
  const snapshot = { revision, items: [item] };
  fetch
    .mockResolvedValueOnce(Response.json({ drafts: [draft], token }))
    .mockResolvedValueOnce(Response.json({ saved: true }))
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockResolvedValueOnce(Response.json({ revoked: true }));
  const result = await preview(request);
  expect(result.token).toBe(token);
  expect(fetch).toHaveBeenCalledTimes(1);
  await expect(save(confirmation)).resolves.toEqual({ saved: true });
  const input = { workspaceId: String(query.workspaceId) };
  const pending = list(input);
  input.workspaceId = 'other';
  await expect(pending).resolves.toEqual(snapshot);
  await expect(revoke(removal)).resolves.toEqual({ revoked: true });
  const path = `${baseUrl}/daemon/inbox/agent/manage/knowledge`;
  expect(
    fetch.mock.calls.map(([url, init]) => [
      String(url),
      init?.method,
      JSON.parse(String(init?.body)),
    ]),
  ).toEqual([
    [`${path}/preview`, 'POST', request],
    [`${path}/save`, 'POST', confirmation],
    [`${path}/list`, 'POST', query],
    [`${path}/revoke`, 'POST', removal],
  ]);
});

it('only accepts a token for a nonempty fully explicit preview', async () => {
  const conflict = {
    ...draft,
    routine: 'development',
    fingerprint: 'd'.repeat(64),
    reviewReason: 'conflict',
    confidence: 'low',
    preference: null,
  };
  for (const response of [
    ...[null, '', token.toUpperCase(), token.slice(1), 1].map((token) => ({
      drafts: [draft],
      token,
    })),
    { drafts: [], token },
    { drafts: [draft, conflict], token },
    {
      drafts: [{ ...conflict, routine: null, reviewReason: 'ambiguous' }],
      token,
    },
  ]) {
    fetch.mockResolvedValueOnce(Response.json(response));
    await expect(preview(request)).rejects.toThrow(
      /^Invalid Inbox knowledge preview response$/,
    );
  }
});

it('never manufactures confirmation, a token, a revision or a workspace', async () => {
  for (const patch of [
    { confirmed: undefined },
    { confirmed: false },
    { confirmed: 1 },
    { text: request.text },
  ]) {
    await expect(
      save({ ...confirmation, ...patch } as typeof confirmation),
    ).rejects.toThrow(/^Invalid Inbox knowledge save request$/);
    await expect(
      revoke({ ...removal, ...patch } as typeof removal),
    ).rejects.toThrow(/^Invalid Inbox knowledge revoke request$/);
  }
  for (const patch of [
    { token: undefined },
    { token: 'bad' },
    { preview: { ...request, eventKind: 'turn_completed' } },
    { preview: { ...request, text: ' ' } },
    { preview: { ...request, token } },
  ]) {
    await expect(
      save({ ...confirmation, ...patch } as Parameters<typeof save>[0]),
    ).rejects.toThrow(/^Invalid Inbox knowledge save request$/);
  }
  for (const patch of [
    { revision: 'empty' },
    { revision: 'bad' },
    { item: draft },
    { item: { ...item, eventKind: 'turn_completed' } },
    { item: { ...item, preference: null } },
  ]) {
    await expect(
      revoke({ ...removal, ...patch } as Parameters<typeof revoke>[0]),
    ).rejects.toThrow(/^Invalid Inbox knowledge revoke request$/);
  }
  for (const input of [{ workspaceId: '' }, { workspaceId: '../w' }, request]) {
    await expect(list(input)).rejects.toThrow(
      /^Invalid Inbox knowledge list request$/,
    );
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('checks revision, workspace, signal and uniqueness across the entire list', async () => {
  for (const snapshot of [
    { revision: 'empty', items: [] },
    { revision, items: [] },
    { revision, items: [item, { ...item, prSignal: 'behind' }] },
  ]) {
    fetch.mockResolvedValueOnce(Response.json(snapshot));
    await expect(list(query)).resolves.toEqual(snapshot);
  }
  for (const snapshot of [
    { revision: 'empty', items: [item] },
    { revision: 'bad', items: [] },
    { revision, items: [], token },
    ...[
      { ...item, workspaceId: 'other', routine: 'development' },
      { ...item, eventKind: 'turn_completed' },
      { ...item, preference: 'low_cost' },
      { ...item, token },
      draft,
    ].map((row) => ({ revision, items: [item, row] })),
  ]) {
    fetch.mockResolvedValueOnce(Response.json(snapshot));
    await expect(list(query)).rejects.toThrow(
      /^Invalid Inbox knowledge list response$/,
    );
  }
});

it('requires exact acknowledgements', async () => {
  for (const response of [
    { saved: false },
    { saved: true, token },
    { revoked: true },
  ]) {
    fetch.mockResolvedValueOnce(Response.json(response));
    await expect(save(confirmation)).rejects.toThrow(
      /^Invalid Inbox knowledge save response$/,
    );
  }
  for (const response of [
    { revoked: false },
    { revoked: true, token },
    { saved: true },
  ]) {
    fetch.mockResolvedValueOnce(Response.json(response));
    await expect(revoke(removal)).rejects.toThrow(
      /^Invalid Inbox knowledge revoke response$/,
    );
  }
});

it('removes echoed text and tokens from HTTP and transport errors without retry or fallback', async () => {
  const secret = request.text + token;
  for (const call of [
    () => preview(request),
    () => save(confirmation),
    () => list(query),
    () => revoke(removal),
  ]) {
    fetch.mockResolvedValueOnce(
      Response.json(
        { error: secret },
        { status: 409, headers: { 'Retry-After': token } },
      ),
    );
    await expect(call()).rejects.toMatchObject({
      name: 'DaemonHttpError',
      status: 409,
      body: undefined,
      message: 'Inbox knowledge request failed',
      retryAfter: undefined,
    });
    fetch.mockRejectedValueOnce(new Error(secret));
    await expect(call()).rejects.toThrow(/^Inbox knowledge request failed$/);
  }
  expect(fetch).toHaveBeenCalledTimes(8);
});

it('cancels an in-flight preview without retry', async () => {
  const controller = new AbortController();
  fetch.mockImplementationOnce(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () =>
          reject(init!.signal!.reason),
        );
        controller.abort();
      }),
  );
  await expect(preview(request, controller.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});
