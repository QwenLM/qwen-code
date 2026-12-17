/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { bootValidateServingCert } from './worker-tls-cert-chain.js';

export interface ServingTlsFiles {
  cert: Buffer;
  key: Buffer;
  certPath: string;
}

export function loadServingTlsFiles(
  tlsCert: string | undefined,
  tlsKey: string | undefined,
): ServingTlsFiles | undefined {
  if ((tlsCert && !tlsKey) || (!tlsCert && tlsKey)) {
    throw new Error(
      `--tls-cert and --tls-key must be provided together (got only ` +
        `--tls-${tlsCert ? 'cert' : 'key'}).`,
    );
  }
  if (!tlsCert || !tlsKey) return undefined;
  let cert: Buffer;
  let key: Buffer;
  try {
    cert = fs.readFileSync(tlsCert);
  } catch (err) {
    throw new Error(
      `Failed to read --tls-cert "${tlsCert}": ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    key = fs.readFileSync(tlsKey);
  } catch (err) {
    throw new Error(
      `Failed to read --tls-key "${tlsKey}": ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
  bootValidateServingCert(cert, tlsCert);
  return { cert, key, certPath: path.resolve(tlsCert) };
}
