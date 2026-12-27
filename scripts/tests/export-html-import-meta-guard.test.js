/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  findUnexpectedImportMeta,
  TOLERATED_TRANSCRIPT_IMPORT_META_READS,
} from '../../packages/web-templates/src/export-html/import-meta-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', '..');
const sourceExportHtmlDir = path.join(
  root,
  'packages',
  'web-templates',
  'src',
  'export-html',
);
const exportDist = path.join(sourceExportHtmlDir, 'dist');
const prebuiltTranscript = path.join(
  root,
  'packages',
  'web-shell',
  'dist',
  'transcript.js',
);

function createBuilderEnvironment() {
  const env = { ...process.env };
  delete env.QWEN_EXPORT_RENDERER_IDENTITY;
  delete env.QWEN_EXPORT_RENDERER_INTEGRITY;
  delete env.QWEN_EXPORT_RENDERER_CSS_INTEGRITY;
  delete env.QWEN_EXPORT_RENDERER_SCHEMA_MAX_VERSION;
  delete env.EXPORT_HTML_METAFILE;
  return env;
}

describe('findUnexpectedImportMeta', () => {
  const at = (file, line = 1, column = 1) => ({
    id: 'empty-import-meta',
    location: { file, line, column },
  });

  it('tolerates exactly the deliberate reads in the prebuilt transcript bundle', () => {
    const warnings = Array.from(
      { length: TOLERATED_TRANSCRIPT_IMPORT_META_READS },
      () => at('packages/web-shell/dist/transcript.js', 13513, 35),
    );
    expect(findUnexpectedImportMeta(warnings)).toEqual([]);
  });

  it('flags a fourth read arriving through the same bundle', () => {
    const warnings = Array.from(
      { length: TOLERATED_TRANSCRIPT_IMPORT_META_READS + 1 },
      () => at('packages/web-shell/dist/transcript.js', 13513, 35),
    );
    const unexpected = findUnexpectedImportMeta(warnings);
    expect(unexpected).toHaveLength(1);
    expect(unexpected[0]).toContain('beyond the tolerated reads');
  });

  it('flags reads from any other file, with line and column', () => {
    const unexpected = findUnexpectedImportMeta([
      at('src/export-html/src/document-main.tsx', 42, 7),
    ]);
    expect(unexpected).toEqual(['src/export-html/src/document-main.tsx:42:7']);
  });

  it('flags reads with no location at all', () => {
    expect(findUnexpectedImportMeta([{ id: 'empty-import-meta' }])).toEqual([
      '<unknown>',
    ]);
  });

  it('ignores other warning ids', () => {
    expect(
      findUnexpectedImportMeta([
        { id: 'duplicate-object-key', location: { file: 'x.js' } },
      ]),
    ).toEqual([]);
  });
});

// The e2e half drives the real build inside an isolated temporary copy so
// probing document-main.tsx or transcript.js never mutates the shared worktree
// or races with sibling tests running in parallel workers.
const hasPrebuiltTranscript = existsSync(prebuiltTranscript);

describe.skipIf(!hasPrebuiltTranscript)(
  'export-html import.meta guard (end-to-end)',
  () => {
    let isolatedRoot;
    let isolatedTemplatesDir;
    let isolatedDocumentEntry;
    let isolatedTranscript;
    let hadBuiltRendererBeforeRun;

    beforeAll(() => {
      hadBuiltRendererBeforeRun = existsSync(
        path.join(exportDist, 'export-transcript-document.js'),
      );
      isolatedRoot = mkdtempSync(
        path.join(tmpdir(), 'export-html-import-meta-guard-'),
      );
      isolatedTemplatesDir = path.join(
        isolatedRoot,
        'packages',
        'web-templates',
      );
      const isolatedExportHtmlDir = path.join(
        isolatedTemplatesDir,
        'src',
        'export-html',
      );
      const isolatedWebShellDir = path.join(
        isolatedRoot,
        'packages',
        'web-shell',
      );
      const isolatedWebShellDistDir = path.join(isolatedWebShellDir, 'dist');
      const isolatedTemplatesScopeDir = path.join(
        isolatedTemplatesDir,
        'node_modules',
        '@qwen-code',
      );

      mkdirSync(path.join(isolatedTemplatesDir, 'src'), { recursive: true });
      mkdirSync(isolatedWebShellDistDir, { recursive: true });
      mkdirSync(isolatedTemplatesScopeDir, { recursive: true });

      copyFileSync(
        path.join(root, 'package.json'),
        path.join(isolatedRoot, 'package.json'),
      );
      symlinkSync(
        path.join(root, 'node_modules'),
        path.join(isolatedRoot, 'node_modules'),
        'junction',
      );

      copyFileSync(
        path.join(root, 'packages', 'web-shell', 'package.json'),
        path.join(isolatedWebShellDir, 'package.json'),
      );
      isolatedTranscript = path.join(isolatedWebShellDistDir, 'transcript.js');
      copyFileSync(prebuiltTranscript, isolatedTranscript);
      symlinkSync(
        isolatedWebShellDir,
        path.join(isolatedTemplatesScopeDir, 'web-shell'),
        'junction',
      );

      cpSync(sourceExportHtmlDir, isolatedExportHtmlDir, {
        recursive: true,
        filter: (src) => {
          const rel = path
            .relative(sourceExportHtmlDir, src)
            .replaceAll('\\', '/');
          return rel !== 'dist' && !rel.startsWith('dist/');
        },
      });
      isolatedDocumentEntry = path.join(
        isolatedExportHtmlDir,
        'src',
        'document-main.tsx',
      );
    });

    afterAll(() => {
      if (isolatedRoot) {
        rmSync(isolatedRoot, { recursive: true, force: true });
      }
    });

    function runBuildWithProbe(targetFile, probeLine) {
      const original = readFileSync(targetFile, 'utf8');
      writeFileSync(targetFile, `${original}\n${probeLine}\n`);
      try {
        return spawnSync(process.execPath, ['src/export-html/build.mjs'], {
          cwd: isolatedTemplatesDir,
          env: createBuilderEnvironment(),
          encoding: 'utf8',
          timeout: 120_000,
        });
      } finally {
        writeFileSync(targetFile, original);
      }
    }

    it('fails the build when an import.meta read lands in the document entry', () => {
      const result = runBuildWithProbe(
        isolatedDocumentEntry,
        'globalThis.__importMetaProbe = import.meta.url;',
      );
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.status).not.toBe(0);
      expect(output).toContain('unexpected import.meta use');
      expect(output).toContain('document-main.tsx');
      // The failing build runs in isolation and must never wipe the worktree artifact.
      if (hadBuiltRendererBeforeRun) {
        expect(
          existsSync(path.join(exportDist, 'export-transcript-document.js')),
        ).toBe(true);
      }
    });

    it('fails the build on a fourth import.meta read inside the prebuilt transcript bundle', () => {
      const result = runBuildWithProbe(
        isolatedTranscript,
        'globalThis.__importMetaProbe2 = import.meta.url;',
      );
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.status).not.toBe(0);
      expect(output).toContain('unexpected import.meta use');
      expect(output).toContain('beyond the tolerated reads');
      if (hadBuiltRendererBeforeRun) {
        expect(
          existsSync(path.join(exportDist, 'export-transcript-document.js')),
        ).toBe(true);
      }
    });
  },
);
