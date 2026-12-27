import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyDesktopUpdater } from './verify-desktop-updater.mjs';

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
const RPM_FEDORA44 = `Qwen-Code-Desktop-${VERSION}-1.x86_64-linux-x64-rpm-fedora44.rpm`;
const RPM_RHEL10 = `Qwen-Code-Desktop-${VERSION}-1.x86_64-linux-x64-rpm-rhel10.rpm`;

const FULL_RELEASE = [
  'Qwen-Code-Desktop-aarch64-apple-darwin.app.tar.gz',
  'Qwen-Code-Desktop-x86_64-apple-darwin.app.tar.gz',
  `Qwen-Code-Desktop_${VERSION}_x64-setup.exe`,
  APP_IMAGE,
  APP_IMAGE_ARM,
  DEB,
  DEB_ARM,
  RPM_FEDORA44,
  RPM_RHEL10,
];

// Both arm64 Linux legs first shipped in desktop-v0.24.7 (#12806) and the RPM
// legs shipped later; this is the asset set a re-mirror of an older release
// has to reproduce a feed from.
const PRE_ARM64_RELEASE = FULL_RELEASE.filter(
  (asset) =>
    asset !== APP_IMAGE_ARM &&
    asset !== DEB_ARM &&
    asset !== RPM_FEDORA44 &&
    asset !== RPM_RHEL10,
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
      'linux-x86_64-rpm-fedora44',
      'linux-x86_64-rpm-rhel10',
      'windows-x86_64',
    ]);
  });

  // #19585: RPM installs link against a root-specific glibc/WebKitGTK, so each
  // RPM root has its own updater target instead of sharing `linux-x86_64-rpm`
  // or falling back to the AppImage.
  it('points each rpm target at its root-specific rpm package', () => {
    const { manifest } = runManifest(signed(FULL_RELEASE));

    assert.equal(
      manifest.platforms['linux-x86_64-rpm-fedora44'].url,
      `${DOWNLOAD_BASE}/${RPM_FEDORA44}`,
    );
    assert.equal(
      manifest.platforms['linux-x86_64-rpm-fedora44'].signature,
      `sig:${RPM_FEDORA44}`,
    );
    assert.equal(
      manifest.platforms['linux-x86_64-rpm-rhel10'].url,
      `${DOWNLOAD_BASE}/${RPM_RHEL10}`,
    );
    assert.equal(
      manifest.platforms['linux-x86_64-rpm-rhel10'].signature,
      `sig:${RPM_RHEL10}`,
    );
    assert.equal(manifest.platforms['linux-x86_64-rpm'], undefined);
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

  it('refuses to publish an rpm target whose updater signature is missing', () => {
    const { code, stderr } = runManifest(
      signed(FULL_RELEASE).filter((file) => file !== `${RPM_FEDORA44}.sig`),
    );

    assert.notEqual(code, 0);
    assert.match(
      stderr,
      new RegExp(`Missing updater signature for ${RPM_FEDORA44}`),
    );
  });

  it('fails a build whose rpm leg did not upload', () => {
    const { code, stderr } = runManifest(
      signed(FULL_RELEASE).filter(
        (file) => file !== RPM_RHEL10 && file !== `${RPM_RHEL10}.sig`,
      ),
    );

    assert.notEqual(code, 0);
    assert.match(
      stderr,
      /Expected one updater artifact for linux-x86_64-rpm-rhel10, found 0/,
    );
  });

  it('lets a re-mirror of a pre-arm64 release publish without the arm64 and rpm legs', () => {
    const { code, stdout, manifest } = runManifest(signed(PRE_ARM64_RELEASE), [
      '--allow-missing-platform',
      'linux-aarch64',
      '--allow-missing-platform',
      'linux-aarch64-deb',
      '--allow-missing-platform',
      'linux-x86_64-rpm-fedora44',
      '--allow-missing-platform',
      'linux-x86_64-rpm-rhel10',
    ]);

    assert.equal(code, 0);
    assert.equal(manifest.platforms['linux-aarch64'], undefined);
    assert.equal(manifest.platforms['linux-aarch64-deb'], undefined);
    assert.equal(manifest.platforms['linux-x86_64-rpm-fedora44'], undefined);
    assert.equal(manifest.platforms['linux-x86_64-rpm-rhel10'], undefined);
    assert.equal(
      manifest.platforms['linux-x86_64-deb'].url,
      `${DOWNLOAD_BASE}/${DEB}`,
    );
    assert.match(stdout, /::warning::no updater artifact for linux-aarch64;/);
    assert.match(
      stdout,
      /::warning::no updater artifact for linux-aarch64-deb;/,
    );
    assert.match(
      stdout,
      /::warning::no updater artifact for linux-x86_64-rpm-fedora44;/,
    );
    assert.match(
      stdout,
      /::warning::no updater artifact for linux-x86_64-rpm-rhel10;/,
    );
  });

  it('lets a re-mirror of a pre-signature rpm release publish without the unsigned rpm legs', () => {
    const unsignedRpmRelease = signed(FULL_RELEASE).filter(
      (file) => file !== `${RPM_FEDORA44}.sig` && file !== `${RPM_RHEL10}.sig`,
    );
    const { code, stdout, manifest } = runManifest(unsignedRpmRelease, [
      '--allow-missing-platform',
      'linux-x86_64-rpm-fedora44',
      '--allow-missing-platform',
      'linux-x86_64-rpm-rhel10',
    ]);

    assert.equal(code, 0);
    assert.equal(manifest.platforms['linux-x86_64-rpm-fedora44'], undefined);
    assert.equal(manifest.platforms['linux-x86_64-rpm-rhel10'], undefined);
    assert.equal(
      manifest.platforms['linux-x86_64-deb'].url,
      `${DOWNLOAD_BASE}/${DEB}`,
    );
    assert.match(
      stdout,
      /::warning::no updater signature for linux-x86_64-rpm-fedora44;/,
    );
    assert.match(
      stdout,
      /::warning::no updater signature for linux-x86_64-rpm-rhel10;/,
    );
  });

  // The rpm signature tolerance must not leak onto the arm64 legs, which the
  // OSS re-mirror names in the same --allow-missing-platform set: an arm64
  // installer without its .sig is a broken release, not an older one.
  it('refuses a re-mirror whose arm64 artifact uploaded without its signature', () => {
    const { code, stderr } = runManifest(
      signed(FULL_RELEASE).filter((file) => file !== `${APP_IMAGE_ARM}.sig`),
      [
        '--allow-missing-platform',
        'linux-aarch64',
        '--allow-missing-platform',
        'linux-aarch64-deb',
        '--allow-missing-platform',
        'linux-x86_64-rpm-fedora44',
        '--allow-missing-platform',
        'linux-x86_64-rpm-rhel10',
      ],
    );

    assert.notEqual(code, 0);
    assert.match(
      stderr,
      new RegExp(`Missing updater signature for ${APP_IMAGE_ARM}`),
    );
  });

  it('emits no warning when a tolerated unsigned rpm leg fails alongside a non-tolerated leg', () => {
    const files = signed(FULL_RELEASE).filter(
      (file) => file !== `${RPM_FEDORA44}.sig` && file !== `${DEB}.sig`,
    );
    const { code, stdout, stderr } = runManifest(files, [
      '--allow-missing-platform',
      'linux-x86_64-rpm-fedora44',
    ]);

    assert.notEqual(code, 0);
    assert.match(stderr, new RegExp(`Missing updater signature for ${DEB}`));
    assert.doesNotMatch(stdout, /::warning::/);
  });
});

describe('signed desktop verification', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const id = Buffer.from('12345678');
  const encode = (value) => Buffer.from(value).toString('base64');
  const pub = Buffer.concat([
    Buffer.from('Ed'),
    id,
    Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url'),
  ]);
  const anchor = encode(`untrusted comment: test key\n${encode(pub)}\n`);

  function fixture(t) {
    const input = mkdtempSync(join(tmpdir(), 'verify-desktop-updater-'));
    t.after(() => rmSync(input, { recursive: true, force: true }));
    const output = join(input, 'metadata');
    const run = () => verifyDesktopUpdater(input, output, anchor);
    return { input, output, run };
  }

  function signUpdater(input, name, algorithm = 'ED') {
    const bytes = Buffer.from(`payload for ${name}`);
    const message =
      algorithm === 'ED'
        ? createHash('blake2b512').update(bytes).digest()
        : bytes;
    const signature = sign(null, message, privateKey);
    const trusted = 'timestamp:1234\tfile:Original Name.rpm';
    const comment = Buffer.concat([signature, Buffer.from(trusted)]);
    const text = [
      'untrusted comment: signature from tauri secret key',
      encode(Buffer.concat([Buffer.from(algorithm), id, signature])),
      `trusted comment: ${trusted}`,
      encode(sign(null, comment, privateKey)),
    ].join('\n');
    writeFileSync(join(input, name), bytes);
    writeFileSync(join(input, `${name}.sig`), encode(text));
    return text;
  }

  it('retains only signature digests and empty updater files', (t) => {
    const { input, output, run } = fixture(t);
    const names = FULL_RELEASE;
    for (const name of names)
      signUpdater(input, name, name === DEB ? 'Ed' : 'ED');
    for (const name of ['a.dmg', 'RPM-GPG-KEY-Qwen-Code', 'other.sig']) {
      writeFileSync(join(input, name), 'do not forward');
    }
    run();
    assert.deepEqual(
      readdirSync(output).sort(),
      names.flatMap((name) => [name, `${name}.sig`]).sort(),
    );
    const manifest = join(input, 'manifest.json');
    const result = spawnSync(process.execPath, [
      SCRIPT,
      '--assets',
      output,
      '--repository',
      REPOSITORY,
      '--tag',
      `desktop-v${VERSION}`,
      '--version',
      VERSION,
      '--output',
      manifest,
    ]);
    assert.equal(result.status, 0);
    const { platforms } = JSON.parse(readFileSync(manifest, 'utf8'));
    assert.equal(Object.keys(platforms).length, names.length);
    for (const name of names) {
      assert.equal(readFileSync(join(output, name)).length, 0);
      assert.equal(
        readFileSync(join(output, `${name}.sig`), 'utf8'),
        createHash('sha256')
          .update(readFileSync(join(input, `${name}.sig`)))
          .digest('hex'),
      );
    }
  });

  it('rejects missing signatures and altered packages or comments', (t) => {
    const { input, output, run } = fixture(t);
    assert.throws(run, /No updater artifacts/);
    writeFileSync(join(input, 'a.rpm'), 'unsigned');
    assert.throws(run, /Missing updater signature/);
    signUpdater(input, 'a.rpm');
    writeFileSync(join(input, 'a.rpm'), 'tampered');
    assert.throws(run, /Invalid updater signature/);
    const signature = signUpdater(input, 'a.rpm');
    const sidecar = join(input, 'a.rpm.sig');
    writeFileSync(sidecar, encode(signature.replace('1234', '5555')));
    assert.throws(run, /Invalid updater signature/);
    writeFileSync(sidecar, encode(signature + '\nextra data'));
    assert.throws(run, /Invalid updater signature envelope/);
    writeFileSync(sidecar, encode(signature) + '!');
    assert.throws(run, /Invalid updater Base64/);
    assert.equal(existsSync(output), false);
  });
});
