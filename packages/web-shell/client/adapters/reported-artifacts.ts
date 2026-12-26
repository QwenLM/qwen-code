import type { DaemonSessionArtifactInput } from '@qwen-code/sdk/daemon';
import type { DaemonMessageMeta } from './messageTypes.js';

function record(value: unknown) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function omittedArtifactReason(reason: string) {
  switch (reason) {
    case 'changed':
    case 'skipped':
    case 'missing':
    case 'denied':
    case 'too_large':
    case 'unsupported':
    case 'reference':
      return reason;
    default:
      return 'excluded';
  }
}

export function readOmittedArtifacts(
  value: unknown,
): DaemonMessageMeta['omittedArtifacts'] {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((item: unknown) => {
    const entry = record(item);
    const metadata = record(entry?.['metadata']);
    const artifactId = metadata?.['artifactId'] ?? entry?.['artifactId'];
    const reason = metadata?.['portableStatus'] ?? entry?.['reason'];
    const title = entry?.['title'];
    return typeof artifactId === 'string' &&
      typeof title === 'string' &&
      typeof reason === 'string'
      ? [
          {
            artifactId,
            title,
            reason: omittedArtifactReason(reason),
          },
        ]
      : [];
  });
}

export function readReportedArtifacts(
  meta: Record<string, unknown> | undefined,
): DaemonSessionArtifactInput[] {
  if (
    meta?.['source'] !== 'slash_command' ||
    !Array.isArray(meta['sessionArtifacts'])
  ) {
    return [];
  }
  return meta['sessionArtifacts'].flatMap((value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const artifact = value as Record<string, unknown>;
    const { title, workspacePath, kind, storage, mimeType, sizeBytes } =
      artifact;
    if (
      record(artifact['metadata'])?.['portableStatus'] !== undefined ||
      storage !== 'workspace' ||
      (kind !== 'file' && kind !== 'html') ||
      typeof title !== 'string' ||
      !title ||
      typeof workspacePath !== 'string' ||
      !workspacePath ||
      /^(?:[\\/]|[a-z]:)/i.test(workspacePath) ||
      workspacePath.split(/[\\/]/).includes('..') ||
      artifact['url'] !== undefined ||
      artifact['managedId'] !== undefined
    )
      return [];
    return [
      {
        title,
        workspacePath,
        kind,
        storage,
        ...(typeof mimeType === 'string' ? { mimeType } : {}),
        ...(typeof sizeBytes === 'number' &&
        Number.isSafeInteger(sizeBytes) &&
        sizeBytes >= 0
          ? { sizeBytes }
          : {}),
      },
    ];
  });
}
