import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

export function externalWorkspaceText(fileName, service = 'external-worker') {
  return execFileSync(
    'docker',
    [
      'exec',
      `${process.env.EXAMPLE_COMPOSE_PROJECT}-${service}-1`,
      'cat',
      `/var/lib/qwen-managed-agent/workspace/${fileName}`,
    ],
    { encoding: 'utf8', timeout: 15_000 },
  );
}

export async function externalWorkerEvidence() {
  const response = await fetch(
    `${process.env.EXAMPLE_EXTERNAL_PROVIDER_URL ?? 'http://127.0.0.1:43191'}/example/v1/workers`,
    { signal: AbortSignal.timeout(5_000) },
  );
  assert.equal(response.status, 200);
  return response.json();
}
