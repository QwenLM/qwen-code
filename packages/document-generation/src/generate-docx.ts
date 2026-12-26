/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rm,
  rmdir,
} from 'node:fs/promises';
import path from 'node:path';
import { Document, HeadingLevel, Packer, Paragraph, Tab, TextRun } from 'docx';
import { z } from 'zod';

export const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MAX_CONTENT_BYTES = 1_048_576;
// Each line break or tab becomes its own XML element, and render time grows
// faster than their number, so the byte limit alone does not bound the work.
const MAX_BREAKS_AND_TABS = 10_000;

function isXmlText(text: string): boolean {
  return !/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(text);
}

function withinBreakLimit({
  title,
  paragraphs,
}: {
  title: string;
  paragraphs: string[];
}): boolean {
  let count = 0;
  const separator = /\r\n|[\r\n\t]/g;
  for (const text of [title, ...paragraphs]) {
    while (separator.test(text)) {
      if (++count > MAX_BREAKS_AND_TABS) return false;
    }
  }
  return true;
}

function isOutputPath(value: string): boolean {
  if (
    !isXmlText(value) ||
    path.isAbsolute(value) ||
    path.win32.isAbsolute(value)
  )
    return false;
  return (
    /\.docx$/i.test(value) &&
    // record_artifact rejects these display patterns in workspace paths.
    !/&(?:#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]+);/i.test(value) &&
    !/(?:^|[\s"'`])on[a-z][a-z0-9-]*\s*=/i.test(value) &&
    value
      .split('/')
      .every(
        (part) =>
          part.length > 0 &&
          Buffer.byteLength(part) <= 255 &&
          part !== '.' &&
          part !== '..' &&
          part === part.trim() &&
          !/[<>:"|?*\\]/.test(part) &&
          !/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(
            part,
          ) &&
          !/[. ]$/.test(part) &&
          !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
      )
  );
}

export const docxInputShape = {
  outputPath: z
    .string()
    .min(1)
    .max(500)
    .refine(
      isOutputPath,
      'Use a relative .docx path without traversal or unsafe characters. Each component must fit in 255 UTF-8 bytes.',
    )
    .describe(
      'New DOCX path relative to the configured workspace, at most 255 UTF-8 bytes per component. Existing files cannot be overwritten.',
    ),
  title: z
    .string()
    .min(1)
    .max(200)
    .refine((text) => text.trim().length > 0, 'Title cannot be blank.'),
  paragraphs: z.array(z.string().max(MAX_CONTENT_BYTES)).min(1).max(1000),
};

const inputSchema = z
  .strictObject(docxInputShape)
  .refine(({ title }) => isXmlText(title), 'Title must contain valid XML text.')
  .refine(
    ({ paragraphs }) => paragraphs.every(isXmlText),
    'Paragraphs must contain valid XML text.',
  )
  .refine(
    ({ title, paragraphs }) =>
      Buffer.byteLength(title) +
        paragraphs.reduce((size, text) => size + Buffer.byteLength(text), 0) <=
      MAX_CONTENT_BYTES,
    'Document text must not exceed 1 MiB in UTF-8.',
  )
  .refine(
    withinBreakLimit,
    'Document text must not contain more than 10,000 line breaks and tabs in total. Use separate paragraphs instead of line breaks.',
  );

export const docxResultShape = {
  resolvedPath: z.string(),
  mimeType: z.literal(DOCX_MIME),
  sizeBytes: z.number().int().nonnegative(),
};

export type GeneratedDocx = z.infer<z.ZodObject<typeof docxResultShape>>;

function isWithinWorkspace(root: string, directory: string): boolean {
  const relative = path.relative(root, directory);
  return (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function createTextRuns(text: string): TextRun[] {
  return text.split(/\r\n|\r|\n/).map(
    (line, index) =>
      new TextRun({
        break: index > 0 ? 1 : 0,
        children: line
          .split('\t')
          .flatMap((part, tab) => (tab > 0 ? [new Tab(), part] : [part])),
      }),
  );
}

export class UnsafeDirectoryError extends Error {
  constructor() {
    super('Output directories must be real directories inside the workspace.');
  }
}

async function checkDirectory(
  root: string,
  directory: string,
): Promise<string> {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new UnsafeDirectoryError();
  const canonical = await realpath(directory);
  if (!isWithinWorkspace(root, canonical)) throw new UnsafeDirectoryError();
  return canonical;
}

export async function createDocxGenerator(workspacePath: string) {
  if (!path.isAbsolute(workspacePath)) {
    throw new Error(
      'The configured workspace must be an absolute directory path.',
    );
  }
  const root = await realpath(workspacePath);
  await checkDirectory(root, root);

  return async (
    input: unknown,
    signal?: AbortSignal,
  ): Promise<GeneratedDocx> => {
    signal?.throwIfAborted();
    const params = inputSchema.parse(input);
    const document = new Document({
      sections: [
        {
          children: [
            new Paragraph({
              children: createTextRuns(params.title),
              heading: HeadingLevel.TITLE,
            }),
            ...params.paragraphs.map(
              (text) => new Paragraph({ children: createTextRuns(text) }),
            ),
          ],
        },
      ],
    });
    const bytes = await Packer.toBuffer(document);
    signal?.throwIfAborted();
    const parts = params.outputPath.split('/');
    const filename = parts.pop()!;
    let parent = root;
    const created: string[] = [];
    let temporaryDirectory: string | undefined;
    let published = false;
    try {
      for (const part of parts) {
        signal?.throwIfAborted();
        const directory = path.join(parent, part);
        try {
          await mkdir(directory, { mode: 0o700 });
          created.push(directory);
        } catch (error) {
          if (
            !(
              error instanceof Error &&
              'code' in error &&
              error.code === 'EEXIST'
            )
          )
            throw error;
        }
        parent = await checkDirectory(root, directory);
      }
      const destination = path.join(parent, filename);
      await checkDirectory(root, parent);
      temporaryDirectory = await mkdtemp(path.join(parent, '.qwen-docx-'));
      const temporaryFile = path.join(temporaryDirectory, 'document.docx');
      const handle = await open(temporaryFile, 'wx', 0o600);
      try {
        await handle.writeFile(bytes);
        try {
          await handle.sync();
        } catch (error) {
          // Recent Node.js versions disable fsync under --permission. The
          // bytes are already written, so only crash durability is lost.
          if (
            !(
              error instanceof Error &&
              'code' in error &&
              error.code === 'ERR_ACCESS_DENIED'
            )
          )
            throw error;
        }
      } finally {
        await handle.close();
      }
      await checkDirectory(root, parent);
      signal?.throwIfAborted();
      // A hard link publishes complete bytes and atomically refuses EEXIST.
      await link(temporaryFile, destination);
      published = true;
      return {
        resolvedPath: destination,
        mimeType: DOCX_MIME,
        sizeBytes: bytes.length,
      };
    } finally {
      if (temporaryDirectory) {
        await rm(temporaryDirectory, { recursive: true, force: true }).catch(
          () => {
            process.stderr.write(
              'Unable to remove the document temporary directory.\n',
            );
          },
        );
      }
      if (!published) {
        for (const directory of created.reverse()) {
          try {
            await rmdir(directory);
          } catch {
            // Another writer may now own content in this directory.
            break;
          }
        }
      }
    }
  };
}
