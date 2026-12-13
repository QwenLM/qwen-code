#!/usr/bin/env node

import { createHash, createPublicKey, verify } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const updater = /(?:\.rpm|\.AppImage|\.deb|\.app\.tar\.gz|-setup\.exe)$/i;

function decode(text) {
  const bytes = Buffer.from(text, 'base64');
  if (bytes.toString('base64') !== text) {
    throw new Error('Invalid updater Base64.');
  }
  return bytes;
}

function lines(text) {
  return new TextDecoder('utf-8', { fatal: true })
    .decode(decode(text))
    .replace(/\r?\n$/, '')
    .split(/\r?\n/);
}

function verifyFile(file, encodedSignature, pub, key) {
  const fields = lines(encodedSignature);
  const [comment, data, trusted, global] = fields;
  // The first comment is unsigned. Accept only Tauri's fixed header.
  if (
    fields.length !== 4 ||
    comment !== 'untrusted comment: signature from tauri secret key' ||
    !trusted.startsWith('trusted comment: ')
  ) {
    throw new Error('Invalid updater signature envelope.');
  }
  const packet = decode(data);
  const algorithm = packet.toString('latin1', 0, 2);
  if (
    packet.length !== 74 ||
    !['Ed', 'ED'].includes(algorithm) ||
    !packet.subarray(2, 10).equals(pub.subarray(2, 10))
  ) {
    throw new Error('Unexpected updater signing key or algorithm.');
  }
  const bytes = readFileSync(file);
  const message =
    algorithm === 'ED'
      ? createHash('blake2b512').update(bytes).digest()
      : bytes;
  const signature = packet.subarray(10);
  const commentSignature = decode(global);
  const signedComment = Buffer.concat([
    signature,
    Buffer.from(trusted.slice('trusted comment: '.length)),
  ]);
  if (
    commentSignature.length !== 64 ||
    !verify(null, message, key, signature) ||
    !verify(null, signedComment, key, commentSignature)
  ) {
    throw new Error('Invalid updater signature or trusted comment.');
  }
}

export function verifyDesktopUpdater(input, output, publicKey) {
  const pub = decode(lines(publicKey)[1]);
  const algorithm = pub.toString('latin1', 0, 2);
  if (pub.length !== 42 || !['Ed', 'ED'].includes(algorithm)) {
    throw new Error('Invalid updater public key.');
  }
  const key = createPublicKey({
    format: 'jwk',
    key: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: pub.subarray(10).toString('base64url'),
    },
  });
  const files = readdirSync(input, { withFileTypes: true });
  const verified = new Map();
  for (const file of files) {
    if (!updater.test(file.name)) continue;
    const sidecar = `${file.name}.sig`;
    if (
      !file.isFile() ||
      !/^[\w.+-]+$/.test(file.name) ||
      !files.some((entry) => entry.name === sidecar && entry.isFile())
    ) {
      throw new Error('Missing updater signature or invalid artifact name.');
    }
    const signature = readFileSync(join(input, sidecar), 'utf8');
    const encoded = signature.replace(/\r?\n$/, '');
    verifyFile(join(input, file.name), encoded, pub, key);
    // Keep the signature and any paths in its comments on this runner.
    verified.set(file.name, createHash('sha256').update(encoded).digest('hex'));
  }
  if (!verified.size) throw new Error('No updater artifacts to verify.');
  mkdirSync(output, { recursive: true });
  if (readdirSync(output).length) {
    throw new Error('Expected an empty directory.');
  }
  for (const [name, digest] of verified) {
    writeFileSync(join(output, name), '', { flag: 'wx' });
    writeFileSync(join(output, `${name}.sig`), digest, { flag: 'wx' });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const config = new URL(
      '../../packages/desktop/src-tauri/tauri.conf.json',
      import.meta.url,
    );
    const { plugins } = JSON.parse(readFileSync(config, 'utf8'));
    const [input, output] = process.argv.slice(2);
    verifyDesktopUpdater(input, output, plugins.updater.pubkey);
  } catch (error) {
    console.error(
      'Desktop updater signature verification failed.',
      error.message,
    );
    process.exitCode = 1;
  }
}
