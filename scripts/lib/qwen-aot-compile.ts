/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Compiles packages/qwen into one executable. scripts/build-qwen-aot.ts runs
// this file with the pinned Bun:
// `bun qwen-aot-compile.ts <version> <outfile> [<notices>]`.

import { createHash } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { thirdPartyNotices } from './qwen-aot-notices.ts';

interface LoadArgs {
  path: string;
}
interface ResolveArgs extends LoadArgs {
  resolveDir: string;
}
interface PluginBuild {
  onResolve(
    options: { filter: RegExp },
    callback: (
      args: ResolveArgs,
    ) => { path: string; namespace?: string } | undefined,
  ): void;
  onLoad(
    options: { filter: RegExp; namespace?: string },
    callback: (
      args: LoadArgs,
    ) => { contents: string; loader: 'js' | 'ts' } | undefined,
  ): void;
}
declare const Bun: {
  build(options: Record<string, unknown>): Promise<{
    success: boolean;
    logs: Array<{ level: string; message: string }>;
  }>;
};

const root = fileURLToPath(new URL('../../', import.meta.url));
const harness = path.join(root, 'packages', 'harness');
const core = path.join(harness, 'core');
const cli = path.join(harness, 'cli');
const coreDist = path.join(core, 'dist', 'src');
const cliDist = path.join(cli, 'dist', 'src');
const legacyCore = path.join(root, 'packages', 'core');
const qwenDist = path.join(root, 'packages', 'qwen', 'dist');
// scripts/build-qwen-aot.ts builds it there.
const webShellDist = path.join(qwenDist, 'web-shell');
const WORKER = path.join(coreDist, 'codemode', 'worker.js');

/** Finds an installed package as Node would from `from`, whatever its exports. */
export function findPackage(name: string, from: string): string {
  for (let dir = realpathSync(from); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name);
    if (existsSync(path.join(candidate, 'package.json'))) {
      return realpathSync(candidate);
    }
    if (dir === path.dirname(dir)) {
      throw new Error(`${name} is not installed (looked up from ${from}).`);
    }
  }
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((file) => path.join(dir, file))
    .filter((file) => statSync(file).isFile())
    .sort();
}

interface NativeFile {
  source: string;
  mode: number;
}

/**
 * The files the kernel's bootstrap unpacks at startup, by their path in the
 * directory it unpacks them to. A missing package fails the build.
 */
export function collectNatives(target: string): Map<string, NativeFile> {
  const [platform, arch] = target.split('-');
  const sharp = findPackage('sharp', core);
  const packages = new Map([
    // For the Web Shell terminal of the daemon, which needs the version of the
    // 0.x core; the kernel's own terminal is replaced below.
    [
      `@lydell/node-pty-${target}`,
      findPackage(`@lydell/node-pty-${target}`, legacyCore),
    ],
    [`@img/sharp-${target}`, findPackage(`@img/sharp-${target}`, sharp)],
    [
      `@img/sharp-libvips-${target}`,
      findPackage(`@img/sharp-libvips-${target}`, sharp),
    ],
    [
      '@silvia-odwyer/photon-node',
      findPackage('@silvia-odwyer/photon-node', core),
    ],
  ]);
  // The kernel reads the clipboard and the modifier keys natively on macOS only.
  if (platform === 'darwin') {
    const clipboard = findPackage('@crosscopy/clipboard', cli);
    packages.set('@crosscopy/clipboard', clipboard);
    packages.set(
      `@crosscopy/clipboard-${target}`,
      findPackage(`@crosscopy/clipboard-${target}`, clipboard),
    );
    packages.set(
      `@qwen-code/native-modifiers/prebuilds/${target}`,
      path.join(cli, 'src', 'native-modifiers', 'prebuilds', target),
    );
  }

  const natives = new Map<string, NativeFile>();
  for (const [name, dir] of packages) {
    for (const source of filesUnder(dir)) {
      const file = path.relative(dir, source);
      // Documentation, types and C headers are never loaded.
      if (/\.(md|txt|map|d\.ts)$|(^|\/)(include|LICENSE)(\/|$)/.test(file)) {
        continue;
      }
      natives.set(`node_modules/${name}/${file}`, {
        source,
        mode: statSync(source).mode & 0o777,
      });
    }
  }
  const rg = `vendor/ripgrep/${arch}-${platform}/rg`;
  natives.set(rg, {
    source: path.join(legacyCore, rg),
    mode: 0o755,
  });
  return natives;
}

/**
 * Built-in skills and PDFium, by the path the kernel looks them up with. Those
 * paths are the ones of the upstream repository, not of this one.
 */
export function collectAssets(): Map<string, string> {
  const assets = new Map<string, string>();
  const skills = path.join(core, 'src', 'skills', 'builtin');
  for (const source of filesUnder(skills)) {
    const file = path.relative(skills, source).split(path.sep).join('/');
    assets.set(`packages/core/src/skills/builtin/${file}`, source);
  }
  assets.set(
    'packages/core/src/utils/pdfium/pdfium.esm.wasm',
    path.join(core, 'src', 'utils', 'pdfium', 'pdfium.esm.wasm'),
  );
  return assets;
}

/** Replaces `from`, which must occur once: an upstream sync may change it. */
export function patchOnce(source: string, from: string, to: string): string {
  if (source.split(from).length !== 2) {
    throw new Error(`Expected exactly one ${JSON.stringify(from)}.`);
  }
  return source.replace(from, () => to);
}

/** Changes when the contents of an embedded file do. */
export function digestFiles(files: Iterable<[string, string]>): string {
  const hash = createHash('sha256');
  for (const [key, source] of files) {
    const contents = createHash('sha256').update(readFileSync(source));
    hash.update(`${key}\0${contents.digest('hex')}\n`);
  }
  return hash.digest('hex');
}

type Edit = [from: string, to: string];

const BOOTSTRAP = path.join(coreDist, 'bootstrap', 'bunNativesBootstrap.js');
const importRepair = `import { repairBunNativesRuntime } from ${JSON.stringify(BOOTSTRAP)};`;

/**
 * The daemon gets the unpacked terminal addon and ripgrep, too. The resolver of
 * the kernel cannot read the package of the addon, whose `exports` is a string,
 * and the daemon looks for ripgrep beside the executable and above it. The
 * tsconfig paths of packages/serve lead to the sources of the 0.x core.
 */
export const LEGACY_CORE_PATCHES: Array<[file: string, ...edits: Edit[]]> = [
  [
    path.join(legacyCore, 'src', 'utils', 'bun-pty.ts'),
    [
      "import { aotBundleDir } from './bundlePaths.js';",
      `import { aotBundleDir } from './bundlePaths.js';
${importRepair}
function unpackedNatives(): string {
  const dir = repairBunNativesRuntime();
  if (!dir) throw new Error('the native modules could not be unpacked to the temporary directory');
  return dir;
}`,
    ],
    [
      'require.resolve(platformPackage);',
      "path.join(unpackedNatives(), 'node_modules', platformPackage, 'lib/index.js');",
    ],
    // The system may empty the temporary directory while a daemon runs; every
    // terminal on macOS starts through the helper there.
    [
      'if (cachedNative) return cachedNative;',
      "if (cachedNative && (process.platform !== 'darwin' || fs.existsSync(cachedNative.helperPath))) return cachedNative;",
    ],
    // Only the helper is needed again; the addon stays loaded.
    ['const addon = require(', 'const addon = cachedNative?.addon ?? require('],
  ],
  [
    path.join(legacyCore, 'src', 'utils', 'ripgrepUtils.ts'),
    ['const __filename = ', `${importRepair}\nconst __filename = `],
    [
      "const binaryName = platform === 'win32' ? 'rg.exe' : 'rg';",
      "const dir = repairBunNativesRuntime();\n    return dir && path.join(dir, 'vendor', 'ripgrep', `${arch}-${platform}`, 'rg');\n    const binaryName = 'rg';",
    ],
    [
      'if (cachedSelection) return cachedSelection;',
      "if (cachedSelection && (cachedSelection.mode === 'system' || (await fileExists(cachedSelection.command)))) return cachedSelection;",
    ],
  ],
];

/** Modules with other contents in the executable, by path. */
function createReplacements(
  version: string,
  natives: Map<string, NativeFile>,
  assets: Map<string, string>,
): Map<string, string> {
  const generated = path.join(coreDist, 'generated');
  // Embedded files keep their position relative to this module. The paths stay
  // inside a JSON string: as plain strings, the compiler takes the scripts
  // among them for possible Worker entry points and compiles them.
  const manifest = (name: string, entries: object, value: string) => `
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = path.dirname(fileURLToPath(import.meta.url));
export const ${name} = Object.fromEntries(
  Object.entries(JSON.parse(${JSON.stringify(JSON.stringify(entries))}))
    .map(([key, entry]) => [key, ${value}]),
);`;
  const relative = (file: string) => path.relative(generated, file);
  const nativesDigest = digestFiles(
    [...natives].map(([key, { source }]) => [key, source]),
  );
  const patched = (file: string, ...edits: Edit[]) => {
    try {
      const contents = edits.reduce(
        (source, [from, to]) => patchOnce(source, from, to),
        readFileSync(file, 'utf8'),
      );
      return [file, contents] as const;
    } catch (cause) {
      throw new Error(`Cannot patch ${path.relative(root, file)}`, { cause });
    }
  };
  const source = JSON.parse(
    readFileSync(path.join(harness, 'harness-source.json'), 'utf8'),
  ) as { version: string };
  const kernelVersion = (dist: string) =>
    patched(path.join(dist, 'generated', 'git-commit.js'), [
      `CLI_VERSION = '${source.version}'`,
      `CLI_VERSION = ${JSON.stringify(version)}`,
    ]);

  return new Map([
    [
      path.join(generated, 'embedded-natives-bun.js'),
      manifest(
        'EMBEDDED_NATIVES',
        Object.fromEntries(
          [...natives].map(([key, { source, mode }]) => [
            key,
            { path: relative(source), mode },
          ]),
        ),
        '{ ...entry, path: path.join(dir, entry.path) }',
      ),
    ],
    [
      path.join(generated, 'embedded-assets-bun.js'),
      manifest(
        'EMBEDDED_ASSETS',
        Object.fromEntries(
          [...assets].map(([key, source]) => [key, relative(source)]),
        ),
        'path.join(dir, entry)',
      ),
    ],
    kernelVersion(coreDist),
    kernelVersion(cliDist),
    // The kernel names the worker by its path in the upstream build.
    patched(path.join(coreDist, 'codemode', 'runtime.js'), [
      "'./core/src/codemode/worker.js'",
      JSON.stringify(`./${path.relative(root, WORKER)}`),
    ]),
    // Read PDF files without Poppler; the setting and the variable still win.
    patched(path.join(coreDist, 'config-service', 'features', 'pdfWasm.js'), [
      'remoteEnabled : false',
      'remoteEnabled : true',
    ]),
    patched(path.join(coreDist, 'mcp', 'connector', 'stdioOrphanGuard.js'), [
      "'--eval'",
      "'--internal-stdio-guard'",
    ]),
    patched(
      BOOTSTRAP,
      // The kernel's key covers the paths only, so a rebuild of one version
      // would keep using the files an earlier build unpacked.
      [
        "const hash = createHash('sha256');",
        `const hash = createHash('sha256').update('${nativesDigest}');`,
      ],
      // A native package that was not unpacked must not be looked up in the
      // node_modules of the directory qwen is started in.
      [
        'log(`could not resolve ${request} in extracted tree`);',
        "throw Object.assign(new Error(`Cannot find module '${request}'`), { code: 'MODULE_NOT_FOUND' });",
      ],
      [
        'if (!extractedDir)\n        return;\n    activeNativesDir',
        "if (!extractedDir) return hookResolver('/dev/null/node_modules');\n    activeNativesDir",
      ],
    ),
    // Take ripgrep only from the directory the bootstrap checked and uses. The
    // kernel also takes it from one the bootstrap rejected, such as another
    // user's in a shared /tmp, and from the node_modules qwen is started in.
    patched(
      path.join(coreDist, 'utils', 'ripgrep.js'),
      [
        'import { getBunNativesRuntimeDir }',
        'import { repairBunNativesRuntime }',
      ],
      [
        'const runtimeDir = getBunNativesRuntimeDir();',
        'const runtimeDir = repairBunNativesRuntime();',
      ],
      [
        'const npmRipgrepCommand = resolveNpmRipgrepBinary();',
        'const npmRipgrepCommand = null;',
      ],
      // The system may empty the temporary directory during a long session.
      [
        'if (_ripgrepConfig) {',
        "if (_ripgrepConfig && (_ripgrepConfig.mode === 'system' || existsSync(_ripgrepConfig.command))) {",
      ],
    ),
    ...LEGACY_CORE_PATCHES.map(([file, ...edits]) => patched(file, ...edits)),
    [
      path.join(coreDist, 'services', 'terminal', 'terminalPtyProcess.js'),
      `export * from ${JSON.stringify(path.join(qwenDist, 'aot', 'bun-terminal-pty.js'))};`,
    ],
  ]);
}

/** Whether the path is a harness source file that its build compiles to dist. */
export function isHarnessSource(file: string): boolean {
  const [name, dir] = path.relative(harness, file).split(path.sep);
  return name !== '..' && dir !== 'dist' && dir !== 'node_modules';
}

export function createPlugin(
  replacements: Map<string, string>,
  loaded: Set<string>,
) {
  return {
    name: 'qwen-aot',
    setup(build: PluginBuild) {
      // The tsconfig paths of harness lead to its sources. Every importer must
      // get the compiled files, or the kernel's singletons exist twice.
      build.onResolve(
        { filter: /^@qwen-code\/(core|cli|resource)(\/|$)/ },
        (args) => {
          const [, name, subpath] = /^@qwen-code\/(\w+)(?:\/(.*))?$/.exec(
            args.path,
          )!;
          const dir = path.join(harness, name!);
          const { exports } = JSON.parse(
            readFileSync(path.join(dir, 'package.json'), 'utf8'),
          ) as { exports: Record<string, { default: string }> };
          const entry = exports[subpath ? `./${subpath}` : '.']?.default;
          return { path: path.join(dir, entry ?? subpath!) };
        },
      );
      // runCli.js imports the PDF process by a path that holds in the sources
      // only.
      build.onResolve({ filter: /^(\.\.\/)+core\/src\// }, (args) => ({
        path: path.join(
          core,
          'dist',
          args.path.replace(/^(\.\.\/)+core\//, ''),
        ),
      }));
      // Not embedded, and each has a fallback. Left external, they would be
      // looked up in the node_modules of the directory qwen is started in.
      build.onResolve(
        {
          filter:
            /^(keytar|node-pty|@teddyzhu\/clipboard.*|@qwen-code\/audio-capture)$/,
        },
        (args) => ({ path: args.path, namespace: 'not-embedded' }),
      );
      build.onLoad({ filter: /.*/, namespace: 'not-embedded' }, (args) => ({
        contents: `throw Object.assign(new Error(${JSON.stringify(
          `Cannot find module '${args.path}': it is not part of this executable`,
        )}), { code: 'MODULE_NOT_FOUND' });`,
        loader: 'js',
      }));
      build.onResolve({ filter: /\.wasm\?binary$/ }, (args) => ({
        path: createRequire(path.join(args.resolveDir, 'index.js')).resolve(
          args.path.replace(/\?binary$/, ''),
        ),
        namespace: 'wasm-binary',
      }));
      build.onLoad({ filter: /.*/, namespace: 'wasm-binary' }, (args) => {
        loaded.add(args.path);
        return {
          contents: `export default new Uint8Array(Buffer.from("${readFileSync(
            args.path,
            'base64',
          )}", "base64"));`,
          loader: 'js',
        };
      });
      build.onLoad({ filter: /[\\/]node_modules[\\/]/ }, (args) => {
        loaded.add(args.path);
        return undefined;
      });
      const patchable = /[\\/]packages[\\/](harness|core[\\/]src)[\\/]/;
      build.onLoad({ filter: patchable }, (args) => {
        if (isHarnessSource(args.path)) {
          throw new Error(
            `${args.path} is a source file of harness; only its dist may be bundled.`,
          );
        }
        loaded.add(args.path);
        const contents = replacements.get(args.path);
        return contents === undefined
          ? undefined
          : { contents, loader: args.path.endsWith('.ts') ? 'ts' : 'js' };
      });
    },
  };
}

async function compile(
  version: string,
  outfile: string,
  notices?: string,
): Promise<void> {
  const natives = collectNatives(`${process.platform}-${process.arch}`);
  const assets = collectAssets();
  const replacements = createReplacements(version, natives, assets);
  const webShell = new Map(
    filesUnder(webShellDist).map((file) => [
      path.relative(webShellDist, file),
      file,
    ]),
  );
  const embeddedWebShell = JSON.stringify({
    key: `${version}-${digestFiles(webShell).slice(0, 16)}`,
    files: Object.fromEntries(
      [...webShell].map(([file, source]) => [file, statSync(source).size]),
    ),
  });
  const loaded = new Set<string>();
  const result = await Bun.build({
    root,
    entrypoints: [path.join(qwenDist, 'aot', 'entry.js'), WORKER],
    target: 'bun',
    format: 'esm',
    minify: true,
    // Resolved at run time from the files the bootstrap unpacked.
    external: ['@crosscopy/clipboard', '@img/sharp-*', '@lydell/node-pty*'],
    define: {
      'process.env.NODE_ENV': '"production"',
      'process.env.DEV': '"false"',
      'process.env.CLI_VERSION': JSON.stringify(version),
      __QWEN_VERSION__: JSON.stringify(version),
      // A string, so that the compiler does not see the paths in it.
      __QWEN_WEB_SHELL__: JSON.stringify(embeddedWebShell),
      __CODE_MODE_WORKER__: '"embedded"',
      __PDF_PROCESS__: '"embedded"',
    },
    plugins: [createPlugin(replacements, loaded)],
    compile: {
      outfile,
      aot: true,
      // sharp, Photon and the clipboard module load from the unpacked files.
      aotAllowCodeFromDisk: true,
      functionSource: false,
      autoloadDotenv: false,
      autoloadBunfig: false,
      execArgv: ['--use-system-ca', '--no-deprecation'],
      assets: [
        ...[...natives.values()].map(({ source }) => source),
        ...assets.values(),
        ...webShell.values(),
      ],
    },
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error('Bun could not compile the executable.');
  }
  const unused = [...replacements.keys()].filter((file) => !loaded.has(file));
  if (unused.length > 0) {
    throw new Error(`Replaced but not in the executable: ${unused.join(', ')}`);
  }
  if (notices) {
    const embedded = [...natives.values()].map(({ source }) => source);
    writeFileSync(
      notices,
      thirdPartyNotices([...loaded, ...embedded], process.versions['bun']!),
    );
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [version, outfile, notices] = process.argv.slice(2);
  await compile(version!, outfile!, notices);
}
