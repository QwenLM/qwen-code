/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildQwenNextBundle,
  createHarnessPlugin,
  createHarnessReplacements,
} from '../build-qwen-next-bundle.mjs';
import { copyBundleAssets } from '../copy_bundle_assets.js';
import {
  NPM_OPENTUI_NATIVE_ASSETS,
  OPENTUI_COMMON_ASSETS,
} from '../opentui-package-assets.js';
import {
  DEFAULT_MAX_NEXT_NPM_PACKAGE_UNPACKED_BYTES,
  DEFAULT_MAX_NPM_PACKAGE_UNPACKED_BYTES,
  parsePreparePackageArgs,
  preparePackage,
} from '../prepare-package.js';
import {
  NATIVE_PLATFORM_PACKAGES,
  NATIVE_PLATFORM_SPECS,
  NATIVE_VENDOR_TOOLS,
} from '../release-packages.mjs';

const tempDirs = [];

function writeFile(rootDir, relPath, content) {
  const full = path.join(rootDir, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function createPreparedFixture({
  withNextArtifacts = true,
  withNativeModifiers = true,
  withNpmDistributionAssets = false,
} = {}) {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'qwen-next-pkg-'));
  tempDirs.push(rootDir);

  writeFile(
    rootDir,
    'package.json',
    JSON.stringify({
      name: '@qwen-code/qwen-code',
      version: '0.35.1',
      engines: { node: '>=22.0.0' },
    }),
  );
  writeFile(rootDir, 'README.md', '# Qwen Code\n');
  writeFile(rootDir, 'LICENSE', 'Apache-2.0\n');
  writeFile(
    rootDir,
    'packages/core/package.json',
    JSON.stringify({ dependencies: { sharp: '^0.35.0' } }),
  );
  writeFile(
    rootDir,
    'node_modules/sharp/package.json',
    JSON.stringify({ name: 'sharp', version: '0.35.5' }),
  );
  writeFile(
    rootDir,
    'packages/harness/core/package.json',
    JSON.stringify({
      dependencies: { '@silvia-odwyer/photon-node': '0.3.4' },
      optionalDependencies: { keytar: '7.9.0' },
    }),
  );
  writeFile(
    rootDir,
    'packages/harness/cli/package.json',
    JSON.stringify({
      dependencies: { '@crosscopy/clipboard': '0.3.6' },
    }),
  );
  writeFile(rootDir, 'packages/serve/src/support/i18n/locales/en.json', '{}');

  for (const file of [
    'dist/cli.js',
    'dist/execution-worker.js',
    'dist/managed-workspace-github-identity.mjs',
    'dist/mem0/main.js',
    'dist/mem0/write-confirmation.js',
    'dist/worker-gateway/cli.js',
    'dist/sandboxBwrapRelay.js',
    'dist/sandboxLandlockRelay.js',
    'dist/sandboxFileWorker.js',
    'dist/generated-ui/main.js',
    'dist/generated-ui/app.html',
    'dist/generated-ui/skills/generated-ui/SKILL.md',
    'dist/generated-ui/THIRD_PARTY_NOTICES.txt',
    'dist/web-shell/index.html',
    'dist/web-shell/sw.js',
    'dist/web-shell/manifest.webmanifest',
    'dist/web-shell/assets/index.js',
  ]) {
    writeFile(rootDir, file, 'fixture\n');
  }
  mkdirSync(path.join(rootDir, 'dist/vendor'), { recursive: true });
  mkdirSync(path.join(rootDir, 'dist/bundled/qc-helper/docs'), {
    recursive: true,
  });

  if (withNextArtifacts) {
    writeFile(
      rootDir,
      'dist/qwen-next.js',
      '#!/usr/bin/env node\nexport {};\n',
    );
    writeFile(rootDir, 'dist/codemode-worker.mjs', 'export {};\n');
    writeFile(rootDir, 'dist/pdf-process.mjs', 'export {};\n');
    writeFile(
      rootDir,
      'dist/builtin/skill-creator/SKILL.md',
      '---\nname: skill-creator\ndescription: Create skill\n---\nBody\n',
    );
    writeFile(rootDir, 'dist/pdfium/pdfium.esm.wasm', 'wasm');
    if (withNativeModifiers) {
      writeFile(
        rootDir,
        'dist/native-modifiers/prebuilds/darwin-arm64/modifiers.node',
        'node',
      );
    }
  }

  if (withNpmDistributionAssets) {
    for (const key of [
      ...OPENTUI_COMMON_ASSETS,
      ...Object.entries(NPM_OPENTUI_NATIVE_ASSETS).map(
        ([pkgName, lib]) => `${pkgName}/${lib}`,
      ),
    ]) {
      writeFile(rootDir, path.join('dist', 'opentui-assets', key), 'asset');
    }
    writeFile(rootDir, 'packages/core/vendor/ripgrep/COPYING', 'MIT');
    for (const spec of NATIVE_PLATFORM_SPECS) {
      for (const toolSpec of NATIVE_VENDOR_TOOLS) {
        if (!spec.requiredTools.includes(toolSpec.tool)) continue;
        writeFile(
          rootDir,
          path.join(
            'packages',
            'core',
            'vendor',
            toolSpec.tool,
            spec.vendorDir,
            toolSpec.binaryName(spec.os),
          ),
          'binary',
        );
      }
    }
  }

  return rootDir;
}

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.QWEN_NEXT_VERSION;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('preparePackage for dual-engine @qwen-code/qwen-code next prereleases', () => {
  it('keeps @qwen-code/qwen-code budget constant at 172 MiB and sets next budget to 220 MiB', () => {
    expect(DEFAULT_MAX_NPM_PACKAGE_UNPACKED_BYTES).toBe(172 * 1024 * 1024);
    expect(DEFAULT_MAX_NEXT_NPM_PACKAGE_UNPACKED_BYTES).toBe(220 * 1024 * 1024);
  });

  it('parses --next-package and --package-version CLI flags', () => {
    expect(parsePreparePackageArgs([])).toEqual({
      hostRuntime: false,
      nextPackage: false,
      packageVersion: undefined,
    });
    expect(
      parsePreparePackageArgs([
        '--next-package',
        '--package-version=1.0.0-beta.1',
      ]),
    ).toEqual({
      hostRuntime: false,
      nextPackage: true,
      packageVersion: '1.0.0-beta.1',
    });
    expect(
      parsePreparePackageArgs([
        '--host-runtime',
        '--next-package',
        '--package-version',
        '1.0.0-beta.2',
      ]),
    ).toEqual({
      hostRuntime: true,
      nextPackage: true,
      packageVersion: '1.0.0-beta.2',
    });
  });

  it('keeps @qwen-code/qwen-code package name while pinning audio-capture to root 0.x version', () => {
    const rootDir = createPreparedFixture();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    preparePackage({
      rootDir,
      nextPackage: true,
      packageVersion: '1.0.0-beta.1',
      npmDistribution: false,
      requireNativeAudioCapture: false,
    });

    const manifest = JSON.parse(
      readFileSync(path.join(rootDir, 'dist', 'package.json'), 'utf8'),
    );
    expect(manifest.name).toBe('@qwen-code/qwen-code');
    expect(manifest.version).toBe('1.0.0-beta.1');
    expect(manifest.description).toBe(
      'Qwen Code Next - Dual-engine CLI (1.x default with --engine=legacy fallback)',
    );
    expect(manifest.bin).toEqual({
      qwen: 'cli-entry.js',
      'qwen-next': 'cli-entry.js',
    });
    expect(manifest.files).toEqual(
      expect.arrayContaining([
        'cli-entry.js',
        'cli.js',
        'qwen-next.js',
        'codemode-worker.mjs',
        'pdf-process.mjs',
        'builtin',
        'pdfium',
        'native-modifiers',
      ]),
    );
    expect(manifest.optionalDependencies['@qwen-code/audio-capture']).toBe(
      '0.35.1',
    );
    expect(manifest.optionalDependencies['@silvia-odwyer/photon-node']).toBe(
      '0.3.4',
    );
    expect(manifest.optionalDependencies['@crosscopy/clipboard']).toBe('0.3.6');
    expect(manifest.optionalDependencies['keytar']).toBe('7.9.0');
  });

  it('keeps @qwen-code/native-* and audio-capture pinned to root 0.x version when npmDistribution is true', () => {
    const rootDir = createPreparedFixture({
      withNativeModifiers: false,
      withNpmDistributionAssets: true,
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    preparePackage({
      rootDir,
      nextPackage: true,
      packageVersion: '1.0.0-beta.1',
      npmDistribution: true,
      requireNativeAudioCapture: false,
    });

    const manifest = JSON.parse(
      readFileSync(path.join(rootDir, 'dist', 'package.json'), 'utf8'),
    );
    expect(manifest.name).toBe('@qwen-code/qwen-code');
    expect(manifest.version).toBe('1.0.0-beta.1');
    expect(manifest.files).not.toContain('native-modifiers');
    for (const nativePkg of NATIVE_PLATFORM_PACKAGES) {
      expect(manifest.optionalDependencies[nativePkg]).toBe('0.35.1');
    }
    expect(manifest.optionalDependencies['@qwen-code/audio-capture']).toBe(
      '0.35.1',
    );
    expect(manifest.optionalDependencies['@silvia-odwyer/photon-node']).toBe(
      '0.3.4',
    );
    expect(manifest.optionalDependencies['@crosscopy/clipboard']).toBe('0.3.6');
    expect(manifest.optionalDependencies['keytar']).toBe('7.9.0');
  });

  it.each(['not-a-semver', 'v1.0.0-beta.1'])(
    'rejects noncanonical next version %s',
    (packageVersion) => {
      const rootDir = createPreparedFixture();
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      expect(() =>
        preparePackage({
          rootDir,
          nextPackage: true,
          packageVersion,
          npmDistribution: false,
          requireNativeAudioCapture: false,
        }),
      ).toThrow(/Invalid next package version/);
    },
  );

  it('fails nextPackage when qwen-next.js is missing while nextPackage: false keeps @qwen-code/qwen-code unchanged', () => {
    const rootDir = createPreparedFixture({ withNextArtifacts: false });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(() =>
      preparePackage({
        rootDir,
        nextPackage: true,
        packageVersion: '1.0.0-beta.1',
        npmDistribution: false,
        requireNativeAudioCapture: false,
      }),
    ).toThrow(/qwen-next\.js/);

    preparePackage({
      rootDir,
      nextPackage: false,
      npmDistribution: false,
      requireNativeAudioCapture: false,
    });

    const manifest = JSON.parse(
      readFileSync(path.join(rootDir, 'dist', 'package.json'), 'utf8'),
    );
    expect(manifest.name).toBe('@qwen-code/qwen-code');
    expect(manifest.version).toBe('0.35.1');
    expect(manifest.bin).toEqual({ qwen: 'cli-entry.js' });
    expect(manifest.files).not.toContain('qwen-next.js');
    expect(
      manifest.optionalDependencies['@silvia-odwyer/photon-node'],
    ).toBeUndefined();
    expect(
      manifest.optionalDependencies['@crosscopy/clipboard'],
    ).toBeUndefined();
    expect(manifest.optionalDependencies['keytar']).toBeUndefined();
  });

  it('copies 1.x runtime assets and makes qwen-next.js executable in copyBundleAssets', () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'qwen-copy-next-'));
    tempDirs.push(rootDir);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    writeFile(rootDir, 'dist/qwen-next.js', 'console.log("next");\n');
    writeFile(
      rootDir,
      'packages/harness/core/src/skills/builtin/demo/SKILL.md',
      '---\nname: demo\ndescription: Demo\n---\nBody\n',
    );
    writeFile(
      rootDir,
      'packages/harness/core/src/skills/builtin/demo/DESIGN.md',
      'skip me',
    );
    writeFile(
      rootDir,
      'packages/harness/core/src/skills/builtin/demo/demo.test.ts',
      'skip test',
    );
    const pdfiumFiles = [
      'pdfium.esm.wasm',
      'LICENSE.pdfium',
      'LICENSE.pdfium-lib.md',
      'LICENSE.third-party',
    ];
    for (const file of pdfiumFiles) {
      writeFile(
        rootDir,
        `packages/harness/core/src/utils/pdfium/${file}`,
        file,
      );
    }
    writeFile(
      rootDir,
      'packages/harness/cli/src/native-modifiers/modifiers.c',
      '/* c source */',
    );
    writeFile(
      rootDir,
      'packages/harness/cli/src/native-modifiers/prebuilds/darwin-arm64/modifiers.node',
      'addon',
    );

    copyBundleAssets({ root: rootDir });

    expect(existsSync(path.join(rootDir, 'dist/builtin/demo/SKILL.md'))).toBe(
      true,
    );
    expect(existsSync(path.join(rootDir, 'dist/builtin/demo/DESIGN.md'))).toBe(
      false,
    );
    expect(
      existsSync(path.join(rootDir, 'dist/builtin/demo/demo.test.ts')),
    ).toBe(false);
    for (const file of pdfiumFiles) {
      expect(
        readFileSync(path.join(rootDir, 'dist/pdfium', file), 'utf8'),
      ).toBe(file);
    }
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist/native-modifiers/prebuilds/darwin-arm64/modifiers.node',
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(path.join(rootDir, 'dist/native-modifiers/modifiers.c')),
    ).toBe(false);

    const nextEntry = path.join(rootDir, 'dist/qwen-next.js');
    expect(
      readFileSync(nextEntry, 'utf8').startsWith('#!/usr/bin/env node\n'),
    ).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(nextEntry).mode & 0o111).not.toBe(0);
    }
  });

  it('throws a clear error from buildQwenNextBundle when harness dist is missing', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'qwen-next-bundle-err-'));
    tempDirs.push(rootDir);

    await expect(buildQwenNextBundle({ rootDir })).rejects.toThrow(
      'packages/harness/*/dist not found; run npm run build first',
    );
  });

  it('uses the installation-owned native resolver and the public PTY entry in the next bundle', () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'qwen-next-patches-'));
    tempDirs.push(rootDir);

    writeFile(
      rootDir,
      'packages/harness/harness-source.json',
      JSON.stringify({ version: '1.0.0-rc.0' }),
    );
    writeFile(
      rootDir,
      'packages/harness/core/dist/src/generated/git-commit.js',
      "export const GIT_COMMIT_INFO = 'abc';\nexport const CLI_VERSION = '1.0.0-rc.0';\n",
    );
    writeFile(
      rootDir,
      'packages/harness/cli/dist/src/generated/git-commit.js',
      "export const GIT_COMMIT_INFO = 'abc';\nexport const CLI_VERSION = '1.0.0-rc.0';\n",
    );
    writeFile(
      rootDir,
      'packages/harness/core/dist/src/config-service/features/pdfWasm.js',
      "export function isPdfWasmEnabled() { const remoteEnabled = undefined; return typeof remoteEnabled === 'boolean' ? remoteEnabled : false; }\n",
    );
    const ripgrep = 'packages/harness/core/dist/src/utils/ripgrep.js';
    const pty =
      'packages/harness/core/dist/src/services/terminal/terminalPtyProcess.js';
    writeFile(
      rootDir,
      ripgrep,
      "const packageRoot = path.resolve(__dirname, '../../');\nconst npmRipgrepCommand = resolveNpmRipgrepBinary();",
    );
    writeFile(
      rootDir,
      pty,
      "requireFromHere.resolve('@lydell/node-pty/package.json')",
    );
    writeFile(
      rootDir,
      'packages/harness/cli/dist/src/ui/utils/nativeModifierDetector.js',
      'const u = new URL(`../../native-modifiers/${relativePath}`, import.meta.url);\n',
    );

    const replacements = createHarnessReplacements({
      rootDir,
      version: '1.0.0-beta.1',
    });

    expect(
      replacements.get(
        path.join(
          rootDir,
          'packages/harness/core/dist/src/generated/git-commit.js',
        ),
      ),
    ).toContain('CLI_VERSION = "1.0.0-beta.1"');
    expect(
      replacements.get(
        path.join(
          rootDir,
          'packages/harness/core/dist/src/config-service/features/pdfWasm.js',
        ),
      ),
    ).toContain('remoteEnabled : true');
    expect(
      replacements.get(
        path.join(
          rootDir,
          'packages/harness/cli/dist/src/ui/utils/nativeModifierDetector.js',
        ),
      ),
    ).toContain('./native-modifiers/${relativePath}');

    const patchedRipgrep = replacements.get(path.join(rootDir, ripgrep));
    expect(patchedRipgrep).toContain(
      "resolveNativePlatformBinary(__dirname, 'ripgrep', rgBinaryName)",
    );
    expect(patchedRipgrep).toContain('const packageRoot = __dirname;');
    expect(replacements.get(path.join(rootDir, pty))).toBe(
      "requireFromHere.resolve('@lydell/node-pty')",
    );
  });

  it('redirects harness yoga-layout imports to the TLA-free lazy shim while rejecting other harness src files', () => {
    const repoRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../..',
    );
    const resolvers = [];
    const loaders = [];
    const plugin = createHarnessPlugin({
      rootDir: repoRoot,
      replacements: new Map(),
      unused: new Set(),
    });
    plugin.setup({
      onResolve: (opts, cb) => resolvers.push({ opts, cb }),
      onLoad: (opts, cb) => loaders.push({ opts, cb }),
    });

    const resolve = (specifier, resolveDir) => {
      for (const { opts, cb } of resolvers) {
        if (opts.filter.test(specifier)) {
          const result = cb({ path: specifier, resolveDir });
          if (result) return result;
        }
      }
      return null;
    };

    const harnessInkDir = path.join(
      repoRoot,
      'packages/harness/cli/dist/src/ink/layout',
    );
    const yogaShim = resolve('yoga-layout', harnessInkDir);
    expect(yogaShim?.path).toBe(
      path.normalize(
        path.join(
          repoRoot,
          'packages/harness/cli/src/patches/yoga-layout-lazy.ts',
        ),
      ),
    );
    expect(resolve('yoga-layout', path.join(repoRoot, 'packages/cli'))).toBe(
      null,
    );

    const wasmLoader = resolve(
      '#yoga-wasm-loader',
      path.dirname(yogaShim.path),
    );
    const wrapAssembly = resolve(
      '#yoga-wrap-assembly',
      path.dirname(yogaShim.path),
    );
    const enums = resolve('#yoga-enums', path.dirname(yogaShim.path));
    expect(wasmLoader?.path).toMatch(
      /yoga-layout[/\\]dist[/\\]binaries[/\\]yoga-wasm-base64-esm\.js$/,
    );
    expect(wrapAssembly?.path).toMatch(
      /yoga-layout[/\\]dist[/\\]src[/\\]wrapAssembly\.js$/,
    );
    expect(enums?.path).toMatch(
      /yoga-layout[/\\]dist[/\\]src[/\\]generated[/\\]YGEnums\.js$/,
    );

    const harnessLoader = loaders.find(({ opts }) =>
      opts.filter.test(yogaShim.path),
    );
    expect(harnessLoader.cb({ path: yogaShim.path })).toBeUndefined();
    expect(() =>
      harnessLoader.cb({
        path: path.join(repoRoot, 'packages/harness/cli/src/index.ts'),
      }),
    ).toThrow(/is a source file of harness/);
  });
});
