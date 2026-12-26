/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Compiles packages/qwen into one executable. scripts/build-qwen-aot.ts runs
// this file with the pinned Bun: `bun qwen-aot-compile.ts <version> <outfile>`.

import { createHash } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
    ) => { contents: string; loader: 'js' } | undefined,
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
const qwenDist = path.join(root, 'packages', 'qwen', 'dist');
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
  const nodePty = findPackage('@lydell/node-pty', core);
  const sharp = findPackage('sharp', core);
  const packages = new Map([
    ['@lydell/node-pty', nodePty],
    [
      `@lydell/node-pty-${target}`,
      findPackage(`@lydell/node-pty-${target}`, nodePty),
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
    source: path.join(root, 'packages', 'core', rg),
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

/** Changes when the contents of an embedded native file do. */
export function digestNatives(natives: Map<string, NativeFile>): string {
  const hash = createHash('sha256');
  for (const [key, { source }] of natives) {
    const contents = createHash('sha256').update(readFileSync(source));
    hash.update(`${key}\0${contents.digest('hex')}\n`);
  }
  return hash.digest('hex');
}

/** Harness modules with other contents in the executable, by path. */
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
  const patched = (
    file: string,
    ...edits: Array<[from: string, to: string]>
  ) => {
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
      path.join(coreDist, 'bootstrap', 'bunNativesBootstrap.js'),
      // The kernel's key covers the paths only, so a rebuild of one version
      // would keep using the files an earlier build unpacked.
      [
        "const hash = createHash('sha256');",
        `const hash = createHash('sha256').update('${digestNatives(natives)}');`,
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
    ),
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

function createPlugin(replacements: Map<string, string>, loaded: Set<string>) {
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
      build.onLoad({ filter: /.*/, namespace: 'wasm-binary' }, (args) => ({
        contents: `export default new Uint8Array(Buffer.from("${readFileSync(
          args.path,
          'base64',
        )}", "base64"));`,
        loader: 'js',
      }));
      build.onLoad({ filter: /[\\/]packages[\\/]harness[\\/]/ }, (args) => {
        if (isHarnessSource(args.path)) {
          throw new Error(
            `${args.path} is a source file of harness; only its dist may be bundled.`,
          );
        }
        loaded.add(args.path);
        const contents = replacements.get(args.path);
        return contents === undefined ? undefined : { contents, loader: 'js' };
      });
    },
  };
}

async function compile(version: string, outfile: string): Promise<void> {
  const natives = collectNatives(`${process.platform}-${process.arch}`);
  const assets = collectAssets();
  const replacements = createReplacements(version, natives, assets);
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
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [version, outfile] = process.argv.slice(2);
  await compile(version!, outfile!);
}
