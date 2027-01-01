/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseArgs } from 'node:util';
import { parseManagedExtensionPassthroughEnv } from './managed-extension-environment.js';

export const DEFAULT_MANAGED_WORKER_CONTAINER_PORT = 43190;

export interface ManagedRuntimeWorkerOptions {
  readonly bootPath?: string;
  readonly containerPort?: number;
  readonly publicationPort?: number;
  readonly standby?: boolean;
  readonly passthroughEnv?: readonly string[];
}

export function parseManagedRuntimeWorkerOptions(
  args: string[],
): ManagedRuntimeWorkerOptions | undefined {
  if (args.length === 0) return {};
  try {
    const { values } = parseArgs({
      args,
      options: {
        'container-boot': { type: 'string', multiple: true },
        port: { type: 'string', multiple: true },
        'publication-port': { type: 'string', multiple: true },
        standby: { type: 'boolean', multiple: true },
        'passthrough-env': { type: 'string', multiple: true },
      },
    });
    const rawPassthroughEnv = values['passthrough-env'];
    let passthroughEnv: readonly string[] | undefined;
    if (rawPassthroughEnv !== undefined) {
      passthroughEnv = parseManagedExtensionPassthroughEnv(rawPassthroughEnv);
      if (!passthroughEnv || passthroughEnv.length === 0) {
        return undefined;
      }
    }
    const withPassthrough = <T extends ManagedRuntimeWorkerOptions>(
      result: T,
    ): ManagedRuntimeWorkerOptions =>
      passthroughEnv ? { ...result, passthroughEnv } : result;
    const standbyFlags = values.standby;
    const paths = values['container-boot'];
    if (standbyFlags !== undefined) {
      if (
        standbyFlags.length !== 1 ||
        paths !== undefined ||
        values.port !== undefined ||
        values['publication-port'] !== undefined
      ) {
        return undefined;
      }
      return withPassthrough({ standby: true });
    }
    if (paths === undefined) {
      if (
        values.port !== undefined ||
        values['publication-port'] !== undefined ||
        passthroughEnv === undefined
      ) {
        return undefined;
      }
      return { passthroughEnv };
    }
    if (paths.length !== 1 || !paths[0] || (values.port?.length ?? 0) > 1) {
      return undefined;
    }
    const rawPort = values.port?.[0];
    let containerPort: number | undefined;
    if (rawPort !== undefined) {
      if (!/^[1-9]\d{0,4}$/.test(rawPort) || Number(rawPort) > 65535)
        return undefined;
      containerPort = Number(rawPort);
    }
    const rawPublicationPorts = values['publication-port'];
    let publicationPort: number | undefined;
    if (rawPublicationPorts !== undefined) {
      if (rawPublicationPorts.length !== 1) return undefined;
      const rawPublicationPort = rawPublicationPorts[0];
      if (
        rawPublicationPort === undefined ||
        !/^[1-9]\d{0,4}$/.test(rawPublicationPort) ||
        Number(rawPublicationPort) > 65535
      ) {
        return undefined;
      }
      publicationPort = Number(rawPublicationPort);
    }
    if (
      publicationPort !== undefined &&
      containerPort !== undefined &&
      publicationPort === containerPort
    ) {
      return undefined;
    }
    return withPassthrough({
      bootPath: paths[0],
      ...(containerPort === undefined ? {} : { containerPort }),
      ...(publicationPort === undefined ? {} : { publicationPort }),
    });
  } catch {
    return undefined;
  }
}
