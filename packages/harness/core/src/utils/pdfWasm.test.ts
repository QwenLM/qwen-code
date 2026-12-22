/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { build } from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import type { PDFMetrics } from './pdfMetrics.js';
import { readWasmPDF } from './pdfWasm.js';
import { runPDFProcess } from './pdfProcess.js';
import { IMAGE_MAX_WIDTH, IMAGE_MAX_HEIGHT } from './constants.js';
import {
  enableDetachedProcessGuard,
  stopDetachedProcessGuard,
  drainDetachedProcessGuard,
} from '../services/detachedProcessGuard.js';

let directory: string;
let processEntry: string;
let document: string;

beforeAll(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'test-pdf-process-'));
  processEntry = path.join(directory, 'pdf-process.mjs');
  await build({
    entryPoints: [
      fileURLToPath(new URL('./pdfProcessEntry.ts', import.meta.url)),
    ],
    outfile: processEntry,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    define: { __PDF_PROCESS__: JSON.stringify('bundled') },
    banner: {
      js: "import { createRequire as __banner_createRequire } from 'node:module'; const require = __banner_createRequire(import.meta.url);",
    },
  });
  await fs.mkdir(path.join(directory, 'pdfium'));
  await fs.copyFile(
    fileURLToPath(new URL('./pdfium/pdfium.esm.wasm', import.meta.url)),
    path.join(directory, 'pdfium/pdfium.esm.wasm'),
  );
  const photon = path.dirname(
    createRequire(import.meta.url).resolve('@silvia-odwyer/photon-node'),
  );
  await fs.mkdir(path.join(directory, 'node_modules', '@silvia-odwyer'), {
    recursive: true,
  });
  await fs.cp(
    photon,
    path.join(directory, 'node_modules', '@silvia-odwyer', 'photon-node'),
    { recursive: true },
  );
  document = path.join(directory, 'document.pdf');
  await fs.writeFile(document, fixturePDF(2));
});

afterAll(async () => {
  await fs.rm(directory, { recursive: true, force: true });
});

describe('real PDFium subprocess', () => {
  it('preserves a Chinese filename split across stdin chunks', async () => {
    const filePath = path.join(directory, '中文.pdf');
    await fs.copyFile(document, filePath);
    const input = Buffer.from(
      JSON.stringify({
        request: { filePath, mode: 'text' },
        outputDir: directory,
      }),
    );
    const split = input.indexOf(Buffer.from('中')) + 1;
    const stdin = vi
      .spyOn(process, 'stdin', 'get')
      .mockReturnValue(
        Readable.from([
          input.subarray(0, split),
          input.subarray(split),
        ]) as typeof process.stdin,
      );
    let output = '';
    const stdout = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk) => {
        output += chunk;
        return true;
      });
    const exitCode = process.exitCode;
    try {
      await runPDFProcess();
    } finally {
      stdin.mockRestore();
      stdout.mockRestore();
      process.exitCode = exitCode;
    }
    expect(JSON.parse(output)).toMatchObject({
      result: { type: 'text', pageCount: 2 },
    });
  });

  it('extracts page text through the production subprocess', async () => {
    const metrics: PDFMetrics = {};
    const result = await readWasmPDF(
      { filePath: document, mode: 'text' },
      new AbortController().signal,
      processEntry,
      metrics,
    );
    expect(metrics).toMatchObject({
      pageCount: 2,
      processedPages: 2,
      stage: 'extract',
    });
    for (const field of [
      'compileMs',
      'initializeMs',
      'openMs',
      'extractMs',
      'processMs',
    ] as const)
      expect(metrics[field]).toBeGreaterThanOrEqual(0);
    expect(metrics.renderMs).toBeUndefined();
    expect(metrics.abortToCloseMs).toBeUndefined();
    expect(result).toMatchObject({
      type: 'text',
      pageCount: 2,
      firstPage: 1,
      lastPage: 2,
      lastCompletePage: 2,
      truncated: false,
    });
    if (result.type !== 'text') throw new Error('expected text');
    expect(result.content).toContain('Hello page 1');
    expect(result.content).toContain('Hello page 2');
  });

  it('renders and normalizes JPEG with the delivered Photon package', async () => {
    const metrics: PDFMetrics = {};
    const result = await readWasmPDF(
      {
        filePath: document,
        mode: 'images',
        range: { firstPage: 2, lastPage: 2 },
      },
      new AbortController().signal,
      processEntry,
      metrics,
    );
    expect(metrics).toMatchObject({
      pageCount: 2,
      processedPages: 1,
      stage: 'write',
    });
    for (const field of ['renderMs', 'encodeMs', 'writeMs'] as const)
      expect(metrics[field]).toBeGreaterThan(0);
    expect(metrics.extractMs).toBeUndefined();
    expect(result).toMatchObject({
      type: 'images',
      firstPage: 2,
      lastPage: 2,
    });
    if (result.type !== 'images') throw new Error('expected images');
    try {
      const files = await fs.readdir(result.outputDir);
      expect(files).toHaveLength(1);
      const bytes = await fs.readFile(path.join(result.outputDir, files[0]));
      const photon = createRequire(import.meta.url)(
        '@silvia-odwyer/photon-node',
      );
      const decoded = photon.PhotonImage.new_from_byteslice(bytes);
      try {
        const width = decoded.get_width();
        const height = decoded.get_height();
        // Aspect-preserving encoders may round the fitted width down by one pixel.
        expect(width).toBeGreaterThanOrEqual(IMAGE_MAX_WIDTH - 1);
        expect(width).toBeLessThanOrEqual(IMAGE_MAX_WIDTH);
        expect(height).toBeGreaterThan(0);
        expect(height).toBeLessThanOrEqual(IMAGE_MAX_HEIGHT);
        expect(Math.abs(width / height - 3)).toBeLessThan(0.01);
        expect(bytes.toString('base64').length).toBeLessThanOrEqual(
          5 * 1024 * 1024,
        );
      } finally {
        decoded.free();
      }
    } finally {
      await fs.rm(result.outputDir, { recursive: true, force: true });
    }
  });

  it('reports a corrupt document and can open another afterwards', async () => {
    const bad = path.join(directory, 'bad.pdf');
    await fs.writeFile(bad, 'not a PDF');
    const metrics: PDFMetrics = {};
    await expect(
      readWasmPDF(
        { filePath: bad, mode: 'text' },
        new AbortController().signal,
        processEntry,
        metrics,
      ),
    ).rejects.toThrow('could not open');
    expect(metrics.stage).toBe('open');
    expect(metrics.openMs).toBeGreaterThan(0);
    expect(metrics.compileMs).toBeGreaterThan(0);
    expect(metrics.extractMs).toBeUndefined();
    await expect(
      readWasmPDF(
        { filePath: document, mode: 'text' },
        new AbortController().signal,
        processEntry,
      ),
    ).resolves.toMatchObject({ type: 'text', pageCount: 2 });
  });

  it('allows another request when a sibling is cancelled before startup', async () => {
    const controller = new AbortController();
    const cancelled = readWasmPDF(
      { filePath: document, mode: 'images' },
      controller.signal,
      processEntry,
    );
    const rejection = cancelled.catch((error: unknown) => error);
    const other = readWasmPDF(
      { filePath: document, mode: 'text' },
      new AbortController().signal,
      processEntry,
    );
    controller.abort(new Error('stop PDF'));
    expect(await rejection).toMatchObject({ message: 'stop PDF' });
    await expect(other).resolves.toMatchObject({ type: 'text', pageCount: 2 });
  });

  it('discards a posted result on cancellation and cleans up after subprocess exit', async () => {
    const ready = path.join(directory, 'process-ready.json');
    const entry = path.join(directory, 'delayed-exit.mjs');
    await fs.writeFile(
      entry,
      `
      import fs from 'node:fs/promises';
      let input='';for await (const chunk of process.stdin) input+=chunk;
      const {outputDir}=JSON.parse(input);
      process.stdout.write(JSON.stringify({result:{type:'images', pageCount:1, firstPage:1, lastPage:1, outputDir}}));
      await fs.writeFile(${JSON.stringify(ready)}, JSON.stringify(outputDir));
      setTimeout(() => {}, 10000);
    `,
    );
    const controller = new AbortController();
    let returned = false;
    const pending = readWasmPDF(
      { filePath: document, mode: 'images' },
      controller.signal,
      entry,
    ).then(
      () => {
        returned = true;
        return null;
      },
      (error: unknown) => error,
    );
    await vi.waitFor(async () => {
      await fs.access(ready);
    });
    const outputDir = JSON.parse(await fs.readFile(ready, 'utf8')) as string;
    expect(returned).toBe(false);
    await fs.access(outputDir);
    controller.abort(new Error('cancel posted result'));
    expect(await pending).toMatchObject({ message: 'cancel posted result' });
    await vi.waitFor(async () => {
      await expect(fs.access(outputDir)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });
    expect(returned).toBe(false);
  });

  it.each(['cancel', 'host shutdown'] as const)(
    'stops a running WASM loop on %s, cleans up and recovers',
    async (cause) => {
      const ready = path.join(directory, `loop-${cause}-ready.json`);
      const entry = path.join(directory, 'wasm-loop.mjs');
      await fs.writeFile(
        entry,
        `
      import fs from 'node:fs';
      let input='';for await(const c of process.stdin)input+=c;
      const {outputDir}=JSON.parse(input);
      const {instance}=await WebAssembly.instantiate(new Uint8Array([0,97,115,109,1,0,0,0,1,4,1,96,0,0,3,2,1,0,7,7,1,3,114,117,110,0,0,10,9,1,7,0,3,64,12,0,11,11]));
      fs.writeFileSync(outputDir+'/partial.jpg','partial');
      fs.writeFileSync(${JSON.stringify(ready)},JSON.stringify({pid:process.pid,outputDir}));
      instance.exports.run();
    `,
      );
      if (cause === 'host shutdown') enableDetachedProcessGuard();
      const controller = new AbortController();
      const metrics: PDFMetrics = {};
      const pending = readWasmPDF(
        { filePath: document, mode: 'images' },
        controller.signal,
        entry,
        metrics,
      ).catch((error) => error);
      try {
        await vi.waitFor(() => fs.access(ready));
        const { pid, outputDir } = JSON.parse(await fs.readFile(ready, 'utf8'));
        await expect(
          readWasmPDF(
            { filePath: document, mode: 'text' },
            new AbortController().signal,
            processEntry,
          ),
        ).resolves.toMatchObject({ type: 'text', pageCount: 2 });
        if (cause === 'host shutdown') stopDetachedProcessGuard();
        else controller.abort(new Error('stop running WASM'));
        expect(await pending).toMatchObject({
          message:
            cause === 'host shutdown'
              ? expect.stringContaining('SIGKILL')
              : 'stop running WASM',
        });
        expect(metrics.processMs).toBeGreaterThan(0);
        if (cause === 'cancel')
          expect(metrics.abortToCloseMs).toBeGreaterThanOrEqual(0);
        expect(metrics.compileMs).toBeUndefined();
        expect(() => process.kill(pid, 0)).toThrow();
        await expect(fs.access(outputDir)).rejects.toMatchObject({
          code: 'ENOENT',
        });
        await expect(
          readWasmPDF(
            { filePath: document, mode: 'text' },
            new AbortController().signal,
            processEntry,
          ),
        ).resolves.toMatchObject({ type: 'text', pageCount: 2 });
      } finally {
        controller.abort();
        await pending;
        await drainDetachedProcessGuard();
      }
    },
  );

  it('checks open-ended ranges against the actual page count', async () => {
    const long = path.join(directory, 'long.pdf');
    await fs.writeFile(long, fixturePDF(25));
    await expect(
      readWasmPDF(
        { filePath: long, mode: 'text' },
        new AbortController().signal,
        processEntry,
      ),
    ).resolves.toMatchObject({ type: 'reference', pageCount: 25 });
    await expect(
      readWasmPDF(
        {
          filePath: long,
          mode: 'text',
          range: { firstPage: 3, lastPage: Infinity },
        },
        new AbortController().signal,
        processEntry,
      ),
    ).rejects.toThrow('at most 20');
  });
});

function fixturePDF(pages: number): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages} /Kids [${Array.from({ length: pages }, (_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (let page = 0; page < pages; page++) {
    const stream = `BT /F1 20 Tf 40 50 Td (Hello page ${page + 1}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1800 600] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + page * 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  }
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
    .join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}
