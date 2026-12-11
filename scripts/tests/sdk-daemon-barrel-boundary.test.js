import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkServeFastPathBundle } from '../check-serve-fast-path-bundle.js';

const temporaryFiles = new Set();
afterEach(() => {
  for (const file of temporaryFiles)
    fs.rmSync(file, { recursive: true, force: true });
  temporaryFiles.clear();
});

function metadataWithSdkRoot(included) {
  const inputs = {
    'packages/cli/src/serve/fast-path.ts': { bytesInOutput: 1 },
    'packages/cli/src/serve/fast-path-settings.ts': { bytesInOutput: 1 },
    'packages/cli/src/serve/run-qwen-serve.ts': { bytesInOutput: 1 },
  };
  if (included) inputs[included] = { bytesInOutput: 1 };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-sdk-root-guard-'));
  const metafilePath = path.join(dir, 'esbuild.json');
  temporaryFiles.add(dir);
  fs.writeFileSync(
    metafilePath,
    JSON.stringify({
      outputs: {
        'dist/chunks/entry.js': { bytes: 1, inputs: inputs, imports: [] },
      },
    }),
  );
  return metafilePath;
}

describe('SDK daemon barrel boundary', () => {
  it('passes the minimal pre-listen fixture without the daemon root', () => {
    expect(
      checkServeFastPathBundle({ metafilePath: metadataWithSdkRoot(false) }).ok,
    ).toBe(true);
  });

  it.each([
    'packages/sdk-typescript/src/daemon/index.ts',
    'packages/sdk-typescript/dist/daemon/index.js',
  ])('rejects a static closure including SDK daemon root %s', (sdkRoot) => {
    const result = checkServeFastPathBundle({
      metafilePath: metadataWithSdkRoot(sdkRoot),
    });
    expect(result.ok).toBe(false);
    expect(result.offenders).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: 'SDK daemon root barrel',
          matchedInput: sdkRoot,
        }),
      ]),
    );
  });
});
