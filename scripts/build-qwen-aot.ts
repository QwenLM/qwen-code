/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Builds the single-file `qwen` executable of packages/qwen for this machine:
//
//   npm run build
//   npx tsx scripts/build-qwen-aot.ts --version 1.0.0-beta.1 --outfile <path>
//
// --notices <path> also writes the licenses of what is inside the executable.
//
// See docs/design/2026-12-25-qwen-next-beta.md.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import semver from 'semver';
import { AOT_INTEGRITY } from './create-standalone-package.js';

const BUN_VERSION = '1.5.0';
const BUN_PACKAGES: Record<string, string> = {
  'darwin-arm64': '@oven/bun-darwin-aarch64',
  'linux-arm64': '@oven/bun-linux-aarch64',
  'linux-x64': '@oven/bun-linux-x64',
};
const root = fileURLToPath(new URL('../', import.meta.url));

export function parseBuildArgs(argv: string[]): {
  version: string;
  outfile: string;
  notices: string | undefined;
} {
  const { version, outfile, notices } = parseArgs({
    args: argv,
    options: {
      version: { type: 'string' },
      outfile: { type: 'string' },
      notices: { type: 'string' },
    },
  }).values;
  if (!version || !outfile) {
    throw new Error(
      'Usage: build-qwen-aot.ts --version <version> --outfile <path> [--notices <path>]',
    );
  }
  if (semver.valid(version) !== version) {
    throw new Error(
      `Not a semantic version without build metadata: ${version}`,
    );
  }
  return {
    version,
    outfile: path.resolve(outfile),
    notices: notices && path.resolve(notices),
  };
}

/** AOT cannot cross-compile, so the target is always this machine. */
export function resolveTarget(
  platform: string,
  arch: string,
  isGlibc: boolean,
): string {
  const target = `${platform}-${arch}`;
  if (!(target in BUN_PACKAGES)) {
    throw new Error(
      `${target} is not supported; build on ${Object.keys(BUN_PACKAGES).join(', ')}.`,
    );
  }
  if (platform === 'linux' && !isGlibc) {
    throw new Error('Linux needs glibc; musl is not supported.');
  }
  return target;
}

function hostTarget(): string {
  const { header } = process.report.getReport() as unknown as {
    header: { glibcVersionRuntime?: string };
  };
  return resolveTarget(
    process.platform,
    process.arch,
    header.glibcVersionRuntime !== undefined,
  );
}

/** Downloads the pinned Bun, checks it and returns its executable in `dir`. */
function installBun(target: string, dir: string): string {
  const name = `${BUN_PACKAGES[target]}@${BUN_VERSION}`;
  const archive = execFileSync(
    'npm',
    ['pack', '--silent', '--ignore-scripts', '--pack-destination', dir, name],
    { cwd: dir, encoding: 'utf8' },
  ).trim();
  const file = path.join(dir, archive);
  const digest = createHash('sha512')
    .update(readFileSync(file))
    .digest('base64');
  if (digest !== AOT_INTEGRITY.get(target)) {
    throw new Error(`${name} does not match the pinned checksum.`);
  }
  execFileSync('tar', ['-xzf', file, '-C', dir]);
  return path.join(dir, 'package', 'bin', 'bun');
}

/**
 * Web Shell asks for a reload when its version is not the one of the daemon, so
 * the executable needs a page built for its own version.
 */
function buildWebShell(version: string): void {
  const outDir = path.join(root, 'packages/qwen/dist/web-shell');
  execFileSync(
    'npx',
    [...['vite', 'build', '--logLevel', 'warn'], ...['--outDir', outDir]],
    {
      cwd: path.join(root, 'packages/web-shell'),
      env: {
        ...process.env,
        NODE_OPTIONS: '--max-old-space-size=4096',
        QWEN_WEB_SHELL_VERSION: version,
        // Set in the environment, these leave out or add files.
        QWEN_CI_TEST_TREE: '0',
        WEB_SHELL_EMPTY_OUT_DIR: '1',
      },
      stdio: 'inherit',
    },
  );
  if (!readFileSync(path.join(outDir, 'sw.js'), 'utf8').includes(version)) {
    throw new Error(`Web Shell was not built for version ${version}.`);
  }
}

function minimalPdf(): string {
  const content = '0 0 1 rg 72 600 200 100 re f';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  return `${pdf}xref\n0 5\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

/**
 * Starts the executable outside the repository. The PDF page needs PDFium from
 * the embedded assets and Photon from the unpacked native modules.
 */
function smokeTest(executable: string, version: string, dir: string): void {
  const home = path.join(dir, 'home');
  mkdirSync(home);
  const run = (args: string[], input = '') =>
    execFileSync(executable, args, {
      cwd: home,
      env: {
        HOME: home,
        TMPDIR: home,
        PATH: '/usr/bin:/bin',
        QWEN_TELEMETRY_DISABLED: '1',
      },
      encoding: 'utf8',
      input,
      timeout: 60_000,
    });
  for (const args of [['--version'], ['serve', '--version']]) {
    const actual = run(args).trim();
    if (actual !== version) {
      throw new Error(`qwen ${args.join(' ')} prints ${actual}`);
    }
  }
  const filePath = path.join(home, 'page.pdf');
  writeFileSync(filePath, minimalPdf());
  run(
    ['--internal-pdf-process'],
    JSON.stringify({ outputDir: home, request: { filePath, mode: 'images' } }),
  );
  if (!existsSync(path.join(home, 'page-00000001.jpg'))) {
    throw new Error('The executable did not render a PDF page.');
  }
}

function main(): void {
  const { version, outfile, notices } = parseBuildArgs(process.argv.slice(2));
  const target = hostTarget();
  if (!existsSync(path.join(root, 'packages/qwen/dist/aot/entry.js'))) {
    throw new Error('packages/qwen is not built; run `npm run build` first.');
  }
  const dir = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'build-qwen-aot-')),
  );
  try {
    const bun = installBun(target, dir);
    buildWebShell(version);
    console.log(`Compiling qwen ${version} for ${target}...`);
    mkdirSync(path.dirname(outfile), { recursive: true });
    if (notices) mkdirSync(path.dirname(notices), { recursive: true });
    execFileSync(
      bun,
      [
        path.join(root, 'scripts/lib/qwen-aot-compile.ts'),
        ...[version, outfile, ...(notices ? [notices] : [])],
      ],
      { cwd: root, stdio: 'inherit' },
    );
    smokeTest(outfile, version, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const megabytes = (statSync(outfile).size / 1e6).toFixed(0);
  console.log(`Built ${outfile} (${megabytes} MB).`);
}

// import.meta.url has symlinks resolved; the path typed on the command line has
// not.
const script = process.argv[1];
if (script && realpathSync(script) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
