import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(
  new URL('./create-desktop-update-manifest.mjs', import.meta.url),
);

const VERSION = '0.29.6';
const REPOSITORY = 'QwenLM/qwen-code';
const DOWNLOAD_BASE = `https://github.com/${REPOSITORY}/releases/download/desktop-v${VERSION}`;

// Asset names as published by desktop-v0.29.6. The AppImage legs use Tauri's
// `_amd64`/`_aarch64` tokens while the .deb legs beside them use Debian's
// `_amd64`/`_arm64`, so matching the extension alone would be ambiguous.
const APP_IMAGE = `Qwen-Code-Desktop_${VERSION}_amd64.AppImage`;
const APP_IMAGE_ARM = `Qwen-Code-Desktop_${VERSION}_aarch64.AppImage`;
const DEB = `Qwen-Code-Desktop_${VERSION}_amd64.deb`;
const DEB_ARM = `Qwen-Code-Desktop_${VERSION}_arm64.deb`;

const FULL_RELEASE = [
  'Qwen-Code-Desktop-aarch64-apple-darwin.app.tar.gz',
  'Qwen-Code-Desktop-x86_64-apple-darwin.app.tar.gz',
  `Qwen-Code-Desktop_${VERSION}_x64-setup.exe`,
  APP_IMAGE,
  APP_IMAGE_ARM,
  DEB,
  DEB_ARM,
];

// Both arm64 Linux legs first shipped in desktop-v0.24.7 (#12806); this is the
// asset set a re-mirror of an older release has to reproduce a feed from.
const PRE_ARM64_RELEASE = FULL_RELEASE.filter(
  (asset) => asset !== APP_IMAGE_ARM && asset !== DEB_ARM,
);

function signed(artifacts) {
  return artifacts.flatMap((artifact) => [artifact, `${artifact}.sig`]);
}

function runManifest(files, extraArgs = []) {
  const directory = mkdtempSync(join(tmpdir(), 'desktop-update-manifest-'));
  try {
    const assets = join(directory, 'assets');
    mkdirSync(assets);
    for (const file of files) {
      writeFileSync(
        join(assets, file),
        file.endsWith('.sig')
          ? `sig:${file.slice(0, -'.sig'.length)}`
          : `payload:${file}`,
      );
    }
    const output = join(directory, 'desktop-latest.json');
    const result = spawnSync(
      process.execPath,
      [
        SCRIPT,
        '--assets',
        assets,
        '--repository',
        REPOSITORY,
        '--tag',
        `desktop-v${VERSION}`,
        '--version',
        VERSION,
        '--output',
        output,
        ...extraArgs,
      ],
      { encoding: 'utf8' },
    );
    return {
      code: result.status,
      stderr: result.stderr ?? '',
      stdout: result.stdout ?? '',
      manifest:
        result.status === 0
          ? JSON.parse(readFileSync(output, 'utf8'))
          : undefined,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('desktop updater manifest platforms', () => {
  it('gives every Linux installer its own updater target', () => {
    const { code, manifest } = runManifest(signed(FULL_RELEASE));

    assert.equal(code, 0);
    assert.deepEqual(Object.keys(manifest.platforms).sort(), [
      'darwin-aarch64',
      'darwin-x86_64',
      'linux-aarch64',
      'linux-aarch64-deb',
      'linux-x86_64',
      'linux-x86_64-deb',
      'windows-x86_64',
    ]);
  });

  // #19551: a .deb install looks up `linux-x86_64-deb` and only then falls back
  // to `linux-x86_64`, whose AppImage payload `install_deb` rejects as
  // `invalid updater binary format`.
  it('points the deb targets at the deb packages, not at the AppImage', () => {
    const { manifest } = runManifest(signed(FULL_RELEASE));

    assert.equal(
      manifest.platforms['linux-x86_64-deb'].url,
      `${DOWNLOAD_BASE}/${DEB}`,
    );
    assert.equal(
      manifest.platforms['linux-x86_64-deb'].signature,
      `sig:${DEB}`,
    );
    assert.equal(
      manifest.platforms['linux-aarch64-deb'].url,
      `${DOWNLOAD_BASE}/${DEB_ARM}`,
    );
    assert.equal(
      manifest.platforms['linux-aarch64-deb'].signature,
      `sig:${DEB_ARM}`,
    );
  });

  it('keeps the AppImage targets on the AppImage packages', () => {
    const { manifest } = runManifest(signed(FULL_RELEASE));

    assert.equal(
      manifest.platforms['linux-x86_64'].url,
      `${DOWNLOAD_BASE}/${APP_IMAGE}`,
    );
    assert.equal(
      manifest.platforms['linux-aarch64'].url,
      `${DOWNLOAD_BASE}/${APP_IMAGE_ARM}`,
    );
  });

  it('refuses to publish a deb target whose updater signature is missing', () => {
    const { code, stderr } = runManifest(
      signed(FULL_RELEASE).filter((file) => file !== `${DEB}.sig`),
    );

    assert.notEqual(code, 0);
    assert.match(stderr, new RegExp(`Missing updater signature for ${DEB}`));
  });

  it('fails a build whose arm64 deb leg did not upload', () => {
    const { code, stderr } = runManifest(
      signed(FULL_RELEASE).filter(
        (file) => file !== DEB_ARM && file !== `${DEB_ARM}.sig`,
      ),
    );

    assert.notEqual(code, 0);
    assert.match(
      stderr,
      /Expected one updater artifact for linux-aarch64-deb, found 0/,
    );
  });

  it('lets a re-mirror of a pre-arm64 release publish without the arm64 legs', () => {
    const { code, stdout, manifest } = runManifest(signed(PRE_ARM64_RELEASE), [
      '--allow-missing-platform',
      'linux-aarch64',
      '--allow-missing-platform',
      'linux-aarch64-deb',
    ]);

    assert.equal(code, 0);
    assert.equal(manifest.platforms['linux-aarch64'], undefined);
    assert.equal(manifest.platforms['linux-aarch64-deb'], undefined);
    assert.equal(
      manifest.platforms['linux-x86_64-deb'].url,
      `${DOWNLOAD_BASE}/${DEB}`,
    );
    assert.match(stdout, /::warning::no updater artifact for linux-aarch64;/);
    assert.match(
      stdout,
      /::warning::no updater artifact for linux-aarch64-deb;/,
    );
  });
});
