/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, createHmac } from 'node:crypto';
import { SaxesParser } from 'saxes';
import { z } from 'zod';
import type { BackupStorage } from './storage.js';

export const ossCredentialsSchema = z.object({
  accessKeyId: z.string().trim().min(1),
  accessKeySecret: z.string().trim().min(1),
  securityToken: z.string().trim().min(1),
});

export type OssCredentials = z.infer<typeof ossCredentialsSchema>;

interface OssOptions {
  bucket: string;
  region: string;
  prefix: string;
  repositoryId: string;
  endpoint?: string;
  credentials: OssCredentials;
}

const snapshot = /^snapshots\/[a-f0-9]{32}\.enc$/;
const object = /^objects\/[a-f0-9]{32}\/[a-f0-9]{32}$/;
const maxXmlBytes = 4 * 1024 * 1024;

function parseXml(xml: string, root: string) {
  const fields = new Map<string, string[]>();
  const path: string[] = [];
  const parser = new SaxesParser();
  parser.on('doctype', () => {
    throw new Error('Unexpected OSS doctype');
  });
  let keysInEntry = 0;
  let text = '';
  parser.on('opentag', ({ name }) => {
    if (!path.length && name !== root) throw new Error('Unexpected OSS XML');
    if (root === 'VersioningConfiguration' && path.length) {
      throw new Error('Versioned or unknown OSS buckets are unsupported');
    }
    if (
      (root === 'ListBucketResult' &&
        (path[1] === 'KeyCount' ||
          path[1] === 'IsTruncated' ||
          path[1] === 'NextContinuationToken' ||
          (path[1] === 'Contents' && path[2] === 'Key'))) ||
      (root === 'Error' && path.length > 1)
    ) {
      throw new Error('Invalid OSS XML field');
    }
    if (path.length >= 32) throw new Error('Invalid OSS XML');
    path.push(name);
    text = '';
  });
  parser.on('text', (value) => {
    text += value;
  });
  parser.on('cdata', (value) => {
    text += value;
  });
  parser.on('closetag', () => {
    const field = path.join('/');
    if (field === 'ListBucketResult/Contents/Key') keysInEntry++;
    if (field === 'ListBucketResult/Contents') {
      if (keysInEntry !== 1) throw new Error('Invalid OSS list contents');
      keysInEntry = 0;
    }
    const values = fields.get(field) ?? [];
    values.push(text);
    fields.set(field, values);
    path.pop();
    text = '';
  });
  parser.write(xml).close();
  if (root === 'VersioningConfiguration' && fields.get(root)?.[0].trim()) {
    throw new Error('Invalid OSS versioning configuration');
  }
  return {
    all: (name: string) => fields.get(`${root}/${name}`) ?? [],
    one(name: string) {
      const values = this.all(name);
      if (values.length > 1) throw new Error('Duplicate OSS field');
      return values[0];
    },
  };
}

async function readBounded(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!response.body || maxBytes === 0) {
    await response.body?.cancel();
    return new Uint8Array(0);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const part =
        value.byteLength > maxBytes - size
          ? value.subarray(0, maxBytes - size)
          : value;
      chunks.push(part);
      size += part.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const part of chunks) {
    data.set(part, offset);
    offset += part.byteLength;
  }
  return data;
}

async function parseBoundedXml(response: Response, root: string) {
  const data = await readBounded(response, maxXmlBytes + 1);
  if (data.byteLength > maxXmlBytes) {
    throw new Error('OSS response body too large');
  }
  return parseXml(new TextDecoder().decode(data), root);
}

function hmac(key: string | Buffer, value: string) {
  return createHmac('sha256', key).update(value).digest();
}

function repositoryRoot(prefix: string, repositoryId: string) {
  return `${prefix ? `${prefix}/` : ''}qwen-code/${repositoryId}/`;
}

const sampleId = '0'.repeat(32);
export const MAX_OSS_PREFIX_BYTES =
  1023 -
  Buffer.byteLength(
    `/${repositoryRoot('', sampleId)}objects/${sampleId}/${sampleId}`,
  );

const bucketPattern = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const regionPattern = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;
const prefixSegmentPattern = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/;

export function isValidOssBucket(bucket: string) {
  return bucketPattern.test(bucket);
}

export function isValidOssRegion(region: string) {
  return regionPattern.test(region);
}

export function isValidOssPrefix(prefix: string) {
  return (
    Buffer.byteLength(prefix) <= MAX_OSS_PREFIX_BYTES &&
    (prefix === '' ||
      prefix.split('/').every((part) => prefixSegmentPattern.test(part)))
  );
}

/**
 * Requires a private, never-versioned bucket with stable configuration and
 * scoped STS permissions (including GetBucketVersioning, never DeleteObject).
 * Enabled and suspended versioning can disable x-oss-forbid-overwrite.
 */
export class OssBackupStorage implements BackupStorage {
  private readonly root: string;
  private readonly origin: string;
  readonly #credentials: OssOptions['credentials'];
  private readonly region: string;
  private readonly bucket: string;
  private readonly transport: typeof fetch;

  constructor(options: OssOptions, transport: typeof fetch = fetch) {
    const { bucket, region, prefix, repositoryId, credentials } = options;
    if (
      !isValidOssBucket(bucket) ||
      !isValidOssRegion(region) ||
      !/^[a-f0-9]{32}$/.test(repositoryId) ||
      !isValidOssPrefix(prefix)
    ) {
      throw new Error('Invalid OSS backup location');
    }
    const parsedCredentials = ossCredentialsSchema.safeParse(credentials);
    if (!parsedCredentials.success) {
      throw new Error('OSS STS credentials required');
    }
    let origin = `https://${bucket}.oss-${region}.aliyuncs.com`;
    if (options.endpoint !== undefined) {
      let endpoint: URL;
      try {
        endpoint = new URL(options.endpoint);
      } catch {
        throw new Error('Invalid OSS endpoint');
      }
      if (
        endpoint.protocol !== 'https:' ||
        endpoint.username ||
        endpoint.password ||
        endpoint.origin === 'null' ||
        (endpoint.pathname !== '/' && endpoint.pathname !== '') ||
        endpoint.search ||
        endpoint.hash
      ) {
        throw new Error('Invalid OSS endpoint');
      }
      origin = endpoint.origin;
    }
    this.#credentials = parsedCredentials.data;
    this.region = region;
    this.bucket = bucket;
    this.origin = origin;
    this.root = repositoryRoot(prefix, repositoryId);
    this.transport = transport;
  }

  private keyPath(key: string) {
    if (key !== 'repository.json' && !object.test(key) && !snapshot.test(key)) {
      throw new Error('Invalid OSS backup key');
    }
    return this.root + key;
  }

  private async request(key: string, query: string, data?: Uint8Array) {
    const { accessKeyId, accessKeySecret, securityToken } = this.#credentials;
    const method = data ? 'PUT' : 'GET';
    const date = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
    const day = date.slice(0, 8);
    const headers: Record<string, string> = {
      'x-oss-content-sha256': 'UNSIGNED-PAYLOAD',
      'x-oss-date': date,
      'x-oss-security-token': securityToken,
    };
    if (data) {
      headers['content-md5'] = createHash('md5').update(data).digest('base64');
      headers['x-oss-forbid-overwrite'] = 'true';
    }
    const canonicalHeaders = Object.keys(headers)
      .sort()
      .map((name) => `${name}:${headers[name]}\n`)
      .join('');
    const canonical = `${method}\n/${this.bucket}/${key}\n${query}\n${canonicalHeaders}\n\nUNSIGNED-PAYLOAD`;
    const scope = `${day}/${this.region}/oss/aliyun_v4_request`;
    const hash = createHash('sha256').update(canonical).digest('hex');
    let signingKey = hmac(`aliyun_v4${accessKeySecret}`, day);
    for (const part of [this.region, 'oss', 'aliyun_v4_request']) {
      signingKey = hmac(signingKey, part);
    }
    const signature = hmac(
      signingKey,
      `OSS4-HMAC-SHA256\n${date}\n${scope}\n${hash}`,
    ).toString('hex');
    headers['authorization'] =
      `OSS4-HMAC-SHA256 Credential=${accessKeyId}/${scope},Signature=${signature}`;
    const response = await this.transport(
      `${this.origin}/${key}${query ? `?${query}` : ''}`,
      {
        method,
        headers,
        body: data && Buffer.from(data),
        redirect: 'error',
        signal: AbortSignal.timeout(60_000),
      },
    );
    if (response.status === 200) return response;
    if (response.status >= 400 && response.status < 600) {
      const error = await parseBoundedXml(response, 'Error').catch(
        () => undefined,
      );
      const code = error?.one('Code');
      const rawId = response.headers.get('x-oss-request-id');
      const requestId =
        rawId && /^[A-Za-z0-9-]{1,128}$/.test(rawId)
          ? ` [request-id: ${rawId}]`
          : '';
      const tag = code && /^[A-Za-z0-9]{1,64}$/.test(code) ? ` (${code})` : '';
      if (key && response.status === (data ? 409 : 404)) {
        if (code === (data ? 'FileAlreadyExists' : 'NoSuchKey')) {
          return undefined;
        }
      }
      if (code === 'PublicEndpointForbidden') {
        throw new Error(
          `OSS public endpoint is blocked for this account or bucket (PublicEndpointForbidden); configure endpoint with a VPC internal or custom HTTPS origin${requestId}`,
        );
      }
      throw new Error(
        `OSS ${method} failed: ${response.status}${tag}${requestId}`,
      );
    }
    await response.body?.cancel();
    throw new Error(`OSS ${method} failed: ${response.status}`);
  }

  private async bucketGet(query: string): Promise<Response> {
    const response = await this.request('', query);
    if (!response) throw new Error('OSS bucket request failed');
    return response;
  }

  async putIfAbsent(key: string, data: Uint8Array): Promise<boolean> {
    const path = this.keyPath(key);
    const versioning = await this.bucketGet('versioning');
    await parseBoundedXml(versioning, 'VersioningConfiguration');
    const response = await this.request(path, '', data);
    if (!response) return false;
    await response.body?.cancel();
    if (response.headers.has('x-oss-version-id')) {
      throw new Error('Unexpected OSS object version');
    }
    return true;
  }

  async get(key: string, maxBytes: number): Promise<Uint8Array | undefined> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      throw new Error('Invalid maxBytes');
    }
    const response = await this.request(this.keyPath(key), '');
    return response === undefined ? undefined : readBounded(response, maxBytes);
  }

  // No candidatesOnly parameter: an OSS page has no per-entry regular-file
  // proof to skip, so the interface's option is inert for this backend.
  async list(
    prefix: string,
    cursor?: string,
  ): Promise<{ keys: string[]; nextCursor?: string }> {
    if (prefix !== 'snapshots/') throw new Error('Invalid OSS list prefix');
    const token =
      cursor === undefined
        ? ''
        : `continuation-token=${encodeURIComponent(cursor).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}&`;
    const query = `${token}list-type=2&prefix=${encodeURIComponent(this.root + prefix)}`;
    const response = await this.bucketGet(query);
    const page = await parseBoundedXml(response, 'ListBucketResult');
    const keys = page.all('Contents/Key').map((name) => {
      const key = name.slice(this.root.length);
      if (!name.startsWith(this.root) || !snapshot.test(key)) {
        throw new Error('Unexpected OSS snapshot key');
      }
      return key;
    });
    const count = page.one('KeyCount');
    if (count !== undefined && count !== String(keys.length)) {
      throw new Error('Invalid OSS KeyCount');
    }
    const truncated = page.one('IsTruncated');
    const nextCursor = page.one('NextContinuationToken');
    if (truncated === 'false' && !nextCursor) return { keys };
    if (truncated === 'true' && nextCursor && nextCursor !== cursor) {
      return { keys, nextCursor };
    }
    throw new Error('Invalid OSS pagination');
  }
}
