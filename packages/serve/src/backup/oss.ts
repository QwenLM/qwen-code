/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, createHmac } from 'node:crypto';
import { SaxesParser } from 'saxes';

interface OssOptions {
  bucket: string;
  region: string;
  prefix: string;
  repositoryId: string;
  credentials: {
    accessKeyId: string;
    accessKeySecret: string;
    securityToken: string;
  };
}

const snapshot = /^snapshots\/[a-f0-9]{32}\.enc$/;
const object = /^objects\/[a-f0-9]{32}\/[a-f0-9]{32}$/;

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
      root === 'ListBucketResult' &&
      (path[1] === 'KeyCount' || (path[1] === 'Contents' && path[2] === 'Key'))
    ) {
      throw new Error('Invalid OSS list field');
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

function hmac(key: string | Buffer, value: string) {
  return createHmac('sha256', key).update(value).digest();
}

/**
 * Requires a private, never-versioned bucket with stable configuration and
 * scoped STS permissions (including GetBucketVersioning, never DeleteObject).
 * Enabled and suspended versioning can disable x-oss-forbid-overwrite.
 */
export class OssBackupStorage {
  private readonly root: string;
  private readonly origin: string;
  readonly #credentials: OssOptions['credentials'];
  private readonly region: string;
  private readonly bucket: string;
  private readonly transport: typeof fetch;

  constructor(options: OssOptions, transport: typeof fetch = fetch) {
    const { bucket, region, prefix, repositoryId, credentials } = options;
    if (
      !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(region) ||
      !/^[a-f0-9]{32}$/.test(repositoryId) ||
      (prefix &&
        prefix
          .split('/')
          .some((part) => !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part)))
    ) {
      throw new Error('Invalid OSS backup location');
    }
    if (
      !credentials.accessKeyId?.trim() ||
      !credentials.accessKeySecret?.trim() ||
      !credentials.securityToken?.trim()
    ) {
      throw new Error('OSS STS credentials required');
    }
    this.#credentials = { ...credentials };
    this.region = region;
    this.bucket = bucket;
    this.origin = `https://${bucket}.oss-${region}.aliyuncs.com`;
    this.root = `${prefix ? `${prefix}/` : ''}qwen-code/${repositoryId}/`;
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
    if (key && response.status === (data ? 409 : 404)) {
      const error = parseXml(await response.text(), 'Error');
      if (error.one('Code') === (data ? 'FileAlreadyExists' : 'NoSuchKey')) {
        return undefined;
      }
    } else {
      await response.body?.cancel();
    }
    throw new Error(`OSS ${method} failed: ${response.status}`);
  }

  async putIfAbsent(key: string, data: Uint8Array): Promise<boolean> {
    const path = this.keyPath(key);
    const versioning = await this.request('', 'versioning');
    parseXml(await versioning!.text(), 'VersioningConfiguration');
    const response = await this.request(path, '', data);
    if (!response) return false;
    await response.body?.cancel();
    if (response.headers.has('x-oss-version-id')) {
      throw new Error('Unexpected OSS object version');
    }
    return true;
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    const response = await this.request(this.keyPath(key), '');
    return response && new Uint8Array(await response.arrayBuffer());
  }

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
    const response = await this.request('', query);
    const page = parseXml(await response!.text(), 'ListBucketResult');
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
