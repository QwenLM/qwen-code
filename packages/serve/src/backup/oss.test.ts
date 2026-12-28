/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { OssBackupStorage } from './oss.js';

const options = {
  bucket: 'fake-bucket',
  region: 'cn-hangzhou',
  prefix: 'archive',
  repositoryId: 'a'.repeat(32),
  credentials: {
    accessKeyId: 'fake-id',
    accessKeySecret: 'fake-secret',
    securityToken: 'fake-token',
  },
};
const origin = 'https://fake-bucket.oss-cn-hangzhou.aliyuncs.com/';
const root = `archive/qwen-code/${options.repositoryId}/`;
const manifest = `snapshots/${'b'.repeat(32)}.enc`;
const object = `objects/${'b'.repeat(32)}/${'c'.repeat(32)}`;
const unversioned = () => new Response('<VersioningConfiguration/>');
const error = (status: number, code: string) =>
  new Response(`<Error><Code>${code}</Code></Error>`, { status });
const page = (fields: string) =>
  new Response(`<ListBucketResult>${fields}</ListBucketResult>`);

afterEach(() => vi.useRealTimers());

describe('OssBackupStorage', () => {
  it('reserves room for a complete block name', () => {
    expect(
      () => new OssBackupStorage({ ...options, prefix: 'a'.repeat(907) }),
    ).toThrow('Invalid OSS backup location');
  });

  it('signs STS, the payload checksum and the atomic write condition with OSS V4', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-02T03:04:05Z'));
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(unversioned())
      .mockResolvedValueOnce(new Response());
    const store = new OssBackupStorage(options, transport);
    expect(await store.putIfAbsent('repository.json', Buffer.from('abc'))).toBe(
      true,
    );
    const auth =
      'OSS4-HMAC-SHA256 Credential=fake-id/20260102/cn-hangzhou/oss/aliyun_v4_request,Signature=';
    expect(transport.mock.calls.map(([url]) => url)).toEqual([
      `${origin}?versioning`,
      `${origin}${root}repository.json`,
    ]);
    expect(
      new Headers(transport.mock.calls[0][1]?.headers).get('authorization'),
    ).toBe(
      auth + 'cca04aba9f613d2b278256e713636fdfdf1809ad1a15ee77f8b0f70c6afbdf44',
    );
    expect(transport.mock.calls[1][1]).toMatchObject({
      method: 'PUT',
      redirect: 'error',
      headers: {
        'x-oss-security-token': 'fake-token',
        'x-oss-forbid-overwrite': 'true',
        'content-md5': 'kAFQmDzST7DWlj99KOF/cg==',
        authorization:
          auth +
          'cddffed160049f42686a6934492831049e5fb8ea5f1d57d389fedb9a9f505e0a',
      },
    });
  });

  it('allows one concurrent create and reads the winning bytes without a preflight object lookup', async () => {
    let saved: Buffer<ArrayBuffer> | undefined;
    const store = new OssBackupStorage(options, async (url, init) => {
      expect(init?.redirect).toBe('error');
      if (url === `${origin}?versioning`) return unversioned();
      expect(url).toBe(origin + root + object);
      if (init?.method === 'GET') {
        expect(saved).toBeDefined();
        return new Response(saved);
      }
      expect(init?.method).toBe('PUT');
      expect(new Headers(init?.headers).get('x-oss-forbid-overwrite')).toBe(
        'true',
      );
      const bytes = Buffer.from(await new Response(init?.body).arrayBuffer());
      if (saved) return error(409, 'FileAlreadyExists');
      saved = bytes;
      return new Response();
    });
    const values = [Uint8Array.of(255, 0), Uint8Array.of(1)];
    const results = await Promise.all(
      values.map((bytes) => store.putIfAbsent(object, bytes)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await store.get(object, 10)).toEqual(values[results.indexOf(true)]);
  });

  it.each(['Enabled', 'Suspended', 'Unknown'])(
    'refuses %s versioning before PUT',
    async (status) => {
      const transport = vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(
            `<VersioningConfiguration><Status>${status}</Status></VersioningConfiguration>`,
          ),
        );
      await expect(
        new OssBackupStorage(options, transport).putIfAbsent(
          manifest,
          new Uint8Array(),
        ),
      ).rejects.toThrow(/unsupported/);
      expect(transport).toHaveBeenCalledTimes(1);
    },
  );

  it('never writes if bucket configuration cannot be confirmed', async () => {
    for (const response of [
      error(403, 'AccessDenied'),
      new Response(
        '<VersioningConfiguration><Unexpected/></VersioningConfiguration>',
      ),
      new Response(
        '<VersioningConfiguration>Enabled</VersioningConfiguration>',
      ),
    ]) {
      const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(response);
      const store = new OssBackupStorage(options, transport);
      await expect(
        store.putIfAbsent(manifest, new Uint8Array()),
      ).rejects.toThrow();
      expect(transport).toHaveBeenCalledTimes(1);
    }
  });

  it('distinguishes missing objects from empty objects and other failures', async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(error(404, 'NoSuchKey'))
      .mockResolvedValueOnce(new Response());
    const store = new OssBackupStorage(options, transport);
    expect(await store.get(manifest, 1024)).toBeUndefined();
    expect(await store.get(manifest, 1024)).toEqual(new Uint8Array());
    for (const response of [
      error(404, 'NoSuchBucket'),
      error(403, 'NoSuchKey'),
      new Response(null, { status: 302 }),
      new Response(null, { status: 206 }),
      new Response('invalid', { status: 404 }),
    ]) {
      transport.mockResolvedValueOnce(response);
      await expect(store.get(manifest, 1024)).rejects.toThrow();
    }
    for (const response of [
      error(409, 'OperationAborted'),
      error(500, 'FileAlreadyExists'),
      new Response(null, { headers: { 'x-oss-version-id': 'null' } }),
    ]) {
      transport
        .mockResolvedValueOnce(unversioned())
        .mockResolvedValueOnce(response);
      await expect(
        store.putIfAbsent(manifest, new Uint8Array()),
      ).rejects.toThrow();
    }
    transport.mockRejectedValueOnce(new Error('offline'));
    await expect(store.get(manifest, 1024)).rejects.toThrow('offline');
  });

  it('reads at most maxBytes and rejects invalid limits before transport', async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(Buffer.from('abcdef')))
      .mockResolvedValueOnce(new Response(Buffer.from('abcdef')))
      .mockResolvedValueOnce(new Response(Buffer.from('abcdef')));
    const store = new OssBackupStorage(options, transport);
    expect(await store.get(object, 3)).toEqual(Uint8Array.of(97, 98, 99));
    expect(Buffer.from((await store.get(object, 100))!)).toEqual(
      Buffer.from('abcdef'),
    );
    expect(await store.get(object, 0)).toEqual(new Uint8Array(0));
    for (const invalid of [-1, 1.5, NaN, Infinity]) {
      await expect(store.get(object, invalid)).rejects.toThrow(
        'Invalid maxBytes',
      );
    }
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('supports a VPC internal or custom HTTPS endpoint with the signing region', async () => {
    for (const base of [
      'https://fake-bucket.oss-cn-hangzhou-internal.aliyuncs.com',
      'https://backup.example.com',
    ]) {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-01-02T03:04:05Z'));
      const transport = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(unversioned())
        .mockResolvedValueOnce(new Response());
      const store = new OssBackupStorage(
        { ...options, endpoint: `${base}/` },
        transport,
      );
      expect(
        await store.putIfAbsent('repository.json', Buffer.from('abc')),
      ).toBe(true);
      expect(transport.mock.calls.map(([url]) => url)).toEqual([
        `${base}/?versioning`,
        `${base}/${root}repository.json`,
      ]);
      const auth = new Headers(transport.mock.calls[1][1]?.headers).get(
        'authorization',
      );
      expect(auth).toBe(
        'OSS4-HMAC-SHA256 Credential=fake-id/20260102/cn-hangzhou/oss/aliyun_v4_request,Signature=cddffed160049f42686a6934492831049e5fb8ea5f1d57d389fedb9a9f505e0a',
      );
      vi.useRealTimers();
    }
  });

  it('surfaces PublicEndpointForbidden with endpoint guidance', async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => error(400, 'PublicEndpointForbidden'));
    const store = new OssBackupStorage(options, transport);
    await expect(store.get(object, 100)).rejects.toThrow(
      /PublicEndpointForbidden.*endpoint/,
    );
    await expect(store.putIfAbsent(manifest, new Uint8Array())).rejects.toThrow(
      /PublicEndpointForbidden/,
    );
  });

  it('keeps opaque ListObjectsV2 cursors and returns only relative keys', async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        page(
          `\n  <KeyCount>1</KeyCount><Contents>\n<Key>${root}${manifest}</Key></Contents><IsTruncated>true</IsTruncated><NextContinuationToken>a+/=&amp;</NextContinuationToken>`,
        ),
      )
      .mockResolvedValueOnce(page('<IsTruncated>false</IsTruncated>'));
    const store = new OssBackupStorage(options, transport);
    const first = await store.list('snapshots/');
    expect(first).toEqual({ keys: [manifest], nextCursor: 'a+/=&' });
    expect(await store.list('snapshots/', first.nextCursor)).toEqual({
      keys: [],
    });
    const query = `list-type=2&prefix=${encodeURIComponent(root + 'snapshots/')}`;
    expect(transport.mock.calls.map(([url]) => url)).toEqual([
      `${origin}?${query}`,
      `${origin}?continuation-token=a%2B%2F%3D%26&${query}`,
    ]);
  });

  it.each([
    '<IsTruncated>true</IsTruncated>',
    '<IsTruncated>false</IsTruncated><Contents/>',
    `<IsTruncated>false</IsTruncated><KeyCount>2</KeyCount><Contents><Key>${root}${manifest}</Key><Key>${root}snapshots/${'c'.repeat(32)}.enc</Key></Contents><Contents/>`,
    ...['1', '', '-0', '0.0', '0e0', '<x/>0'].map(
      (count) =>
        `<IsTruncated>false</IsTruncated><KeyCount>${count}</KeyCount>`,
    ),
    '<IsTruncated>false</IsTruncated><KeyCount>0</KeyCount><KeyCount>0</KeyCount>',
    '<IsTruncated>true</IsTruncated><NextContinuationToken>same</NextContinuationToken>',
    ...[manifest, root + object, root + '../' + manifest].map(
      (key) =>
        `<IsTruncated>false</IsTruncated><Contents><Key>${key}</Key></Contents>`,
    ),
    `<IsTruncated>false</IsTruncated><Contents><Key>${'z'.repeat(root.length)}${manifest}</Key></Contents>`,
    `<IsTruncated>false</IsTruncated><Contents><Key>${root}snapshots/${'c'.repeat(31)}.enc</Key></Contents>`,
    `<IsTruncated>false</IsTruncated><Contents><Key>${root}${manifest}.bak</Key></Contents>`,
    `<IsTruncated>false</IsTruncated><Contents><Key>${root}${manifest}</Key><Key>${root}snapshots/${'c'.repeat(32)}.enc</Key></Contents>`,
    '<IsTruncated>true<x/>false</IsTruncated>',
    '<IsTruncated>true</IsTruncated><NextContinuationToken>a<x/>b</NextContinuationToken>',
    `<IsTruncated>false</IsTruncated><Contents><Key>${root}${manifest}<x/>tail</Key></Contents>`,
  ])('rejects invalid pages: %s', async (xml) => {
    const store = new OssBackupStorage(options, async () => page(xml));
    await expect(store.list('snapshots/', 'same')).rejects.toThrow();
  });

  it('rejects nested elements inside error codes instead of treating them as missing keys', async () => {
    for (const code of [
      'NoSuchBucket<x/>NoSuchKey',
      'NoSuchKey<x/>ignored',
      'FileAlreadyExists<x/>NoSuchKey',
    ]) {
      const transport = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(`<Error><Code>${code}</Code></Error>`, { status: 404 }),
        );
      const store = new OssBackupStorage(options, transport);
      await expect(store.get(manifest, 10)).rejects.toThrow();
      expect(transport).toHaveBeenCalledTimes(1);
    }
  });

  it('rejects excessively nested XML and pins the 32-element depth boundary', async () => {
    for (const depth of [31, 32, 50_000]) {
      const body = `${'<a>'.repeat(depth)}${'</a>'.repeat(depth)}`;
      const store = new OssBackupStorage(options, async () => page(body));
      await expect(store.list('snapshots/')).rejects.toThrow(
        depth <= 31 ? 'Invalid OSS pagination' : 'Invalid OSS XML',
      );
    }
  });

  it('rejects invalid namespaces and missing STS before any request', async () => {
    const transport = vi.fn<typeof fetch>();
    for (const invalid of [
      { bucket: 'foo.evil' },
      { region: 'http://foo' },
      { repositoryId: 'A'.repeat(32) },
      { prefix: '../a' },
      { prefix: 'a/%2f' },
      { endpoint: 'http://fake-bucket.oss-cn-hangzhou.aliyuncs.com' },
      { endpoint: 'https://user:pass@fake-bucket.example.com' },
      { endpoint: 'https://fake-bucket.example.com/path' },
      { endpoint: 'https://fake-bucket.example.com/?q=1' },
      { endpoint: 'https://fake-bucket.example.com/#frag' },
      { endpoint: 'not a url' },
      { credentials: { ...options.credentials, securityToken: '' } },
    ]) {
      expect(
        () => new OssBackupStorage({ ...options, ...invalid }, transport),
      ).toThrow();
    }
    const store = new OssBackupStorage(options, transport);
    for (const key of [
      '../repository.json',
      object + '/',
      manifest.toUpperCase(),
      root + manifest,
      'snapshots/',
      'repository.json?x',
    ]) {
      await expect(store.get(key, 1024)).rejects.toThrow();
      await expect(store.putIfAbsent(key, new Uint8Array())).rejects.toThrow();
    }
    await expect(store.list('objects/')).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
  });

  it('assembles multi-chunk streams and cancels once maxBytes is reached', async () => {
    for (const [limit, expected, maxPulls] of [
      [5, 'abcde', 3],
      [6, 'abcdef', 3],
    ] as const) {
      let pulls = 0;
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls++;
            controller.enqueue(Buffer.from(pulls === 1 ? 'abc' : 'def'));
            if (pulls >= 4) controller.close();
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      const store = new OssBackupStorage(
        options,
        async () => new Response(stream),
      );
      const data = await store.get(object, limit);
      expect(Buffer.from(data!).toString()).toBe(expected);
      expect(cancelled).toBe(true);
      expect(pulls).toBeLessThanOrEqual(maxPulls);
    }
  });

  it('surfaces PublicEndpointForbidden from PUT after an unversioned check', async () => {
    const transport = vi.fn<typeof fetch>(async (_url, init) =>
      init?.method === 'PUT'
        ? error(400, 'PublicEndpointForbidden')
        : unversioned(),
    );
    const store = new OssBackupStorage(options, transport);
    await expect(
      store.putIfAbsent(manifest, new Uint8Array([1])),
    ).rejects.toThrow(/PublicEndpointForbidden.*endpoint/);
    expect(
      transport.mock.calls.map(([, init]) => init?.method ?? 'GET'),
    ).toEqual(['GET', 'PUT']);
  });

  it('lists a multi-key page in order with a matching KeyCount and cursor', async () => {
    const keys = [
      manifest,
      `snapshots/${'c'.repeat(32)}.enc`,
      `snapshots/${'d'.repeat(32)}.enc`,
    ];
    const pageXml = `<KeyCount>${keys.length}</KeyCount>${keys.map((k) => `<Contents><Key>${root}${k}</Key></Contents>`).join('')}<IsTruncated>true</IsTruncated><NextContinuationToken>tok-2</NextContinuationToken>`;
    const store = new OssBackupStorage(options, async () => page(pageXml));
    expect(await store.list('snapshots/')).toEqual({
      keys,
      nextCursor: 'tok-2',
    });
  });

  it('bounds XML and error bodies and cancels oversized streams', async () => {
    let cancelled = false;
    const bigChunk = new Uint8Array(64 * 1024);
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(bigChunk);
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const store = new OssBackupStorage(
      options,
      async () => new Response(stream),
    );
    await expect(store.list('snapshots/')).rejects.toThrow(
      'OSS response body too large',
    );
    expect(cancelled).toBe(true);
  });

  it('includes OSS request id and 5xx error codes in error messages', async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('<Error><Code>SlowDown</Code></Error>', {
          status: 503,
          headers: { 'x-oss-request-id': 'req-abc-123' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('<Error><Code>AccessDenied</Code></Error>', {
          status: 403,
          headers: { 'x-oss-request-id': 'req-def-456' },
        }),
      );
    const store = new OssBackupStorage(options, transport);
    await expect(store.get(object, 10)).rejects.toThrow(
      /503 \(SlowDown\).*req-abc-123/,
    );
    await expect(store.get(object, 10)).rejects.toThrow(
      /403 \(AccessDenied\).*req-def-456/,
    );
  });
});
