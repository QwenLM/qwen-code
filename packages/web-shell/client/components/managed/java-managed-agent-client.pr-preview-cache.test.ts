/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { JavaManagedAgentClient } from './java-managed-agent-client';
import type { components } from './generated/managed-agent-api';

type PreviewRequest = components['schemas']['WebShellPrPreviewRequest'];

const MAX_DATE_MS = 8_640_000_000_000_000;
const baseSummary = {
  kind: 'preview',
  version: 1,
  previewId: 'preview-1',
  remainingMs: 30_000,
  observedAt: 1_710_000_000_000,
  hasMore: false,
  rows: [],
};
const liveNegotiated = { ...baseSummary, fromCache: false };
const cachedNegotiated = {
  ...baseSummary,
  fromCache: true,
  cachedAt: 1_710_000_001_000,
};

function clientFor(body: unknown) {
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(() =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ),
  );
  return {
    client: new JavaManagedAgentClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: fetchMock,
    }),
    fetchMock,
  };
}

function request(mode?: 'prefer' | 'refresh'): PreviewRequest {
  return {
    version: 1,
    workspaceId: 'ws-1',
    cwdRelative: '.',
    clientId: 'client-1',
    ...(mode ? { summaryCacheMode: mode } : {}),
  };
}

describe('JavaManagedAgentClient.previewPrs summary cache decode', () => {
  it.each(['prefer', 'refresh'] as const)(
    'accepts negotiated fromCache true with cachedAt and fromCache false without cachedAt (%s)',
    async (mode) => {
      for (const body of [
        cachedNegotiated,
        { ...cachedNegotiated, cachedAt: 1 },
        { ...cachedNegotiated, cachedAt: MAX_DATE_MS },
        liveNegotiated,
      ]) {
        const { client } = clientFor(body);
        await expect(
          client.previewPrs(request(mode), new AbortController().signal),
        ).resolves.toEqual(body);
      }
    },
  );

  it('accepts boundary remainingMs and observedAt 0 / MAX_DATE_MS values', async () => {
    for (const body of [
      { ...liveNegotiated, remainingMs: 1, observedAt: 0 },
      { ...liveNegotiated, remainingMs: 60_000, observedAt: MAX_DATE_MS },
      { ...cachedNegotiated, remainingMs: 1, observedAt: 0 },
      { ...baseSummary, observedAt: 0 },
    ]) {
      const { client } = clientFor(body);
      const mode = 'fromCache' in body ? 'prefer' : undefined;
      await expect(
        client.previewPrs(request(mode), new AbortController().signal),
      ).resolves.toEqual(body);
    }
  });

  it('accepts unnegotiated responses without cache metadata and ignores explicit summaryCacheMode undefined', async () => {
    const { client, fetchMock } = clientFor(baseSummary);
    await expect(
      client.previewPrs(request(), new AbortController().signal),
    ).resolves.toEqual(baseSummary);
    await expect(
      client.previewPrs(
        { ...request(), summaryCacheMode: undefined },
        new AbortController().signal,
      ),
    ).resolves.toEqual(baseSummary);
    expect(
      JSON.parse(String(fetchMock.mock.calls[0][1]?.body)),
    ).not.toHaveProperty('summaryCacheMode');
  });

  const responseGuardCases = [
    { label: 'kind other', body: { ...liveNegotiated, kind: 'other' } },
    { label: 'version 2', body: { ...liveNegotiated, version: 2 } },
    { label: 'empty previewId', body: { ...liveNegotiated, previewId: '' } },
    {
      label: 'whitespace previewId',
      body: { ...liveNegotiated, previewId: '   ' },
    },
    {
      label: 'non-string previewId',
      body: { ...liveNegotiated, previewId: 7 },
    },
    { label: 'remainingMs 0', body: { ...liveNegotiated, remainingMs: 0 } },
    {
      label: 'remainingMs negative',
      body: { ...liveNegotiated, remainingMs: -1 },
    },
    {
      label: 'remainingMs above 60000',
      body: { ...liveNegotiated, remainingMs: 60_001 },
    },
    {
      label: 'remainingMs non-integer',
      body: { ...liveNegotiated, remainingMs: 10.5 },
    },
    {
      label: 'remainingMs non-number',
      body: { ...liveNegotiated, remainingMs: '30000' },
    },
    {
      label: 'non-boolean hasMore',
      body: { ...liveNegotiated, hasMore: 'false' },
    },
    { label: 'non-array rows', body: { ...liveNegotiated, rows: null } },
    { label: 'null payload', body: null },
  ];

  it.each(responseGuardCases)(
    'rejects single-fault response guard violation: $label',
    async ({ body }) => {
      const { client } = clientFor(body);
      await expect(
        client.previewPrs(request('prefer'), new AbortController().signal),
      ).rejects.toThrow('Invalid PR preview response');
    },
  );

  it.each([
    {
      label: 'observedAt negative',
      body: { ...liveNegotiated, observedAt: -1 },
    },
    {
      label: 'observedAt non-integer',
      body: { ...liveNegotiated, observedAt: 1.5 },
    },
    {
      label: 'observedAt unsafe integer',
      body: { ...liveNegotiated, observedAt: Number.MAX_SAFE_INTEGER + 1 },
    },
    {
      label: 'observedAt above MAX_DATE_MS',
      body: { ...liveNegotiated, observedAt: MAX_DATE_MS + 1 },
    },
    {
      label: 'observedAt non-number',
      body: { ...liveNegotiated, observedAt: '1710000000000' },
    },
    {
      label: 'missing observedAt',
      body: {
        kind: 'preview',
        version: 1,
        previewId: 'preview-1',
        remainingMs: 30_000,
        hasMore: false,
        rows: [],
        fromCache: false,
      },
    },
  ])(
    'rejects single-fault observedAt guard violation: $label',
    async ({ body }) => {
      const { client } = clientFor(body);
      await expect(
        client.previewPrs(request('prefer'), new AbortController().signal),
      ).rejects.toThrow('Invalid PR preview observedAt');
    },
  );

  it.each(['prefer', 'refresh'] as const)(
    'requires negotiated boolean fromCache (%s)',
    async (mode) => {
      for (const bad of [undefined, 'false', 0, null]) {
        const { client } = clientFor({ ...baseSummary, fromCache: bad });
        await expect(
          client.previewPrs(request(mode), new AbortController().signal),
        ).rejects.toThrow('Invalid PR preview cache metadata');
      }
    },
  );

  const cachedAtGuardCases = [
    {
      label: 'missing cachedAt',
      body: { ...baseSummary, fromCache: true },
    },
    { label: 'cachedAt 0', body: { ...cachedNegotiated, cachedAt: 0 } },
    {
      label: 'cachedAt negative',
      body: { ...cachedNegotiated, cachedAt: -10 },
    },
    {
      label: 'cachedAt non-integer',
      body: { ...cachedNegotiated, cachedAt: 1.5 },
    },
    {
      label: 'cachedAt unsafe integer',
      body: { ...cachedNegotiated, cachedAt: Number.MAX_SAFE_INTEGER + 1 },
    },
    {
      label: 'cachedAt above MAX_DATE_MS',
      body: { ...cachedNegotiated, cachedAt: MAX_DATE_MS + 1 },
    },
    {
      label: 'cachedAt non-number string',
      body: { ...cachedNegotiated, cachedAt: '1710000001000' },
    },
    { label: 'cachedAt null', body: { ...cachedNegotiated, cachedAt: null } },
  ];

  it.each(cachedAtGuardCases)(
    'rejects single-fault cachedAt guard violation when fromCache true: $label',
    async ({ body }) => {
      const { client } = clientFor(body);
      await expect(
        client.previewPrs(request('prefer'), new AbortController().signal),
      ).rejects.toThrow('Invalid PR preview cachedAt');
    },
  );

  it.each([
    { ...cachedNegotiated, fromCache: false },
    { ...liveNegotiated, cachedAt: null },
    { ...liveNegotiated, cachedAt: 0 },
  ])('rejects unexpected cachedAt when fromCache false: %j', async (body) => {
    const { client } = clientFor(body);
    await expect(
      client.previewPrs(request('prefer'), new AbortController().signal),
    ).rejects.toThrow('Unexpected PR preview cachedAt');
  });

  it.each([
    {
      label: 'fromCache false leaked',
      body: { ...baseSummary, fromCache: false },
    },
    {
      label: 'fromCache true leaked',
      body: { ...baseSummary, fromCache: true },
    },
    { label: 'cachedAt leaked alone', body: { ...baseSummary, cachedAt: 1 } },
    {
      label: 'full cache hit metadata leaked',
      body: cachedNegotiated,
    },
  ])(
    'rejects unnegotiated cache metadata leakage: $label',
    async ({ body }) => {
      const { client } = clientFor(body);
      await expect(
        client.previewPrs(request(), new AbortController().signal),
      ).rejects.toThrow('Unexpected PR preview cache metadata');
    },
  );
});
