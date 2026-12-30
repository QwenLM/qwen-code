/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExportSessionData } from '../types.js';
import { minimizeSkillBlock, skillCallIds } from '../skill-share.js';
import { randomBytes } from 'node:crypto';
import {
  EXPORT_TRANSCRIPT_DOCUMENT_MAX_SCHEMA_VERSION,
  EXPORT_TRANSCRIPT_HTML_TEMPLATE,
  EXPORT_TRANSCRIPT_RENDERER_LIMITS,
  EXPORT_TRANSCRIPT_RENDERER_VERSION,
} from '@qwen-code/web-templates';
import {
  assertExportTranscriptDocumentV1,
  assertExportTranscriptDocumentV2,
  createExportTranscriptDocumentForHtml,
  createExportTranscriptDocumentForHtmlAsync,
  createStreamingExportTranscriptDocumentForHtml,
  EXPORT_TRANSCRIPT_LIMITS_V1,
  type ExportTranscriptDocumentV1,
  type ExportTranscriptDocumentV2,
} from '../export-transcript-document.js';
import { escapeJsonForHtmlScriptData } from '../html-script-data.js';

export function injectDocumentIntoHtmlTemplate(
  template: string,
  document: unknown,
): string {
  return injectJsonScript(template, 'transcript-document', document);
}

export function renderExportTranscriptDocumentToHtml(
  document: ExportTranscriptDocumentV1 | ExportTranscriptDocumentV2,
): string {
  if (document.schemaVersion > EXPORT_TRANSCRIPT_DOCUMENT_MAX_SCHEMA_VERSION) {
    throw new Error(
      `Export transcript schema version ${document.schemaVersion} exceeds the renderer ceiling of ${EXPORT_TRANSCRIPT_DOCUMENT_MAX_SCHEMA_VERSION}.`,
    );
  }
  if (document.schemaVersion === 1) {
    assertExportTranscriptDocumentV1(document);
  } else {
    assertExportTranscriptDocumentV2(document);
  }
  const skills = skillCallIds(document.blocks);
  const blocks = document.blocks.map((block) =>
    minimizeSkillBlock(block, skills),
  );
  if (blocks.some((block, index) => block !== document.blocks[index])) {
    const shared = {
      ...document,
      blocks,
      metadata: { ...document.metadata, complete: false, truncated: true },
    };
    if (shared.schemaVersion === 1) {
      assertExportTranscriptDocumentV1(shared);
    } else {
      assertExportTranscriptDocumentV2(shared);
    }
    return renderValidatedExportTranscriptDocumentToHtml(shared);
  }
  return renderValidatedExportTranscriptDocumentToHtml(document);
}

function renderValidatedExportTranscriptDocumentToHtmlChunks(
  document: ExportTranscriptDocumentV1 | ExportTranscriptDocumentV2,
  escapedJsonData?: string,
): [string, string, string] {
  if (document.schemaVersion > EXPORT_TRANSCRIPT_DOCUMENT_MAX_SCHEMA_VERSION) {
    throw new Error(
      `Export transcript schema version ${document.schemaVersion} exceeds the renderer ceiling of ${EXPORT_TRANSCRIPT_DOCUMENT_MAX_SCHEMA_VERSION}.`,
    );
  }
  if (document.rendererVersion !== EXPORT_TRANSCRIPT_RENDERER_VERSION) {
    throw new Error('Export transcript renderer version mismatch.');
  }
  if (
    EXPORT_TRANSCRIPT_RENDERER_LIMITS.maxBlocks !==
      EXPORT_TRANSCRIPT_LIMITS_V1.maxBlocks ||
    EXPORT_TRANSCRIPT_RENDERER_LIMITS.maxEnvelopeBytes !==
      EXPORT_TRANSCRIPT_LIMITS_V1.maxEnvelopeBytes
  ) {
    throw new Error('Export transcript renderer limits mismatch.');
  }
  const nonce = randomBytes(16).toString('base64url');
  const template = injectDocumentNonce(EXPORT_TRANSCRIPT_HTML_TEMPLATE, nonce);
  const escaped =
    escapedJsonData ?? escapeJsonForHtmlScriptData(JSON.stringify(document));
  return splitEscapedJsonScriptChunks(template, 'transcript-document', escaped);
}

function renderValidatedExportTranscriptDocumentToHtml(
  document: ExportTranscriptDocumentV1 | ExportTranscriptDocumentV2,
  escapedJsonData?: string,
): string {
  return renderValidatedExportTranscriptDocumentToHtmlChunks(
    document,
    escapedJsonData,
  ).join('');
}

function injectDocumentNonce(template: string, nonce: string): string {
  if (!template.includes('__EXPORT_NONCE__')) {
    throw new Error('Export HTML template is missing its CSP nonce slot.');
  }
  return template.replaceAll('__EXPORT_NONCE__', nonce);
}

function injectJsonScript(
  template: string,
  elementId: string,
  data: unknown,
): string {
  const jsonData = JSON.stringify(data);
  const escapedJsonData = escapeJsonForHtmlScriptData(jsonData);
  return injectEscapedJsonScript(template, elementId, escapedJsonData);
}

function splitEscapedJsonScriptChunks(
  template: string,
  elementId: string,
  escapedJsonData: string,
): [string, string, string] {
  const idAttribute = `id="${elementId}"`;
  const idIndex = template.indexOf(idAttribute);
  if (idIndex === -1) {
    throw new Error(`Export HTML template is missing ${elementId}.`);
  }
  const openTagEnd = template.indexOf('>', idIndex);
  if (openTagEnd === -1) {
    throw new Error(`Export HTML template has an invalid ${elementId} tag.`);
  }
  const closeTagStart = template.indexOf('</script>', openTagEnd);
  if (closeTagStart === -1) {
    throw new Error(`Export HTML template has an unclosed ${elementId} tag.`);
  }
  return [
    template.slice(0, openTagEnd + 1),
    escapedJsonData,
    template.slice(closeTagStart),
  ];
}

function injectEscapedJsonScript(
  template: string,
  elementId: string,
  escapedJsonData: string,
): string {
  return splitEscapedJsonScriptChunks(
    template,
    elementId,
    escapedJsonData,
  ).join('');
}

function htmlDocumentOptions(sessionData: ExportSessionData): {
  schemaVersion: 1 | 2;
  options: { rendererVersion: string; exportedAt: string };
} {
  return {
    schemaVersion: EXPORT_TRANSCRIPT_DOCUMENT_MAX_SCHEMA_VERSION === 1 ? 1 : 2,
    options: {
      rendererVersion: EXPORT_TRANSCRIPT_RENDERER_VERSION,
      exportedAt: sessionData.metadata?.exportTime ?? new Date().toISOString(),
    },
  };
}

/**
 * Converts ExportSessionData to HTML format.
 */
export function toHtml(
  sessionData: ExportSessionData,
  originalRecords: readonly unknown[],
): string {
  const { schemaVersion, options } = htmlDocumentOptions(sessionData);
  const { document, escapedJson } = createExportTranscriptDocumentForHtml(
    originalRecords,
    sessionData,
    options,
    schemaVersion,
  );
  return renderValidatedExportTranscriptDocumentToHtml(document, escapedJson);
}

/**
 * Asynchronously converts ExportSessionData to HTML format, yielding to the
 * event loop periodically so large exports do not stall the daemon.
 */
export async function toHtmlAsync(
  sessionData: ExportSessionData,
  originalRecords: readonly unknown[],
): Promise<string> {
  const { schemaVersion, options } = htmlDocumentOptions(sessionData);
  const { document, escapedJson } =
    await createExportTranscriptDocumentForHtmlAsync(
      originalRecords,
      sessionData,
      options,
      schemaVersion,
    );
  return renderValidatedExportTranscriptDocumentToHtml(document, escapedJson);
}

export interface StreamingHtmlExporter {
  addRecord(record: unknown): void;
  addExcludedInternalSystemCount(count: number): void;
  finish(sessionData: ExportSessionData): Promise<string>;
  finishChunks(
    sessionData: ExportSessionData,
  ): Promise<[string, string, string]>;
}

/**
 * Streaming HTML exporter that consumes active-branch records one at a time
 * without retaining the raw ChatRecord[] array in V8 heap.
 */
export function createStreamingHtmlExporter(): StreamingHtmlExporter {
  const schemaVersion: 1 | 2 =
    EXPORT_TRANSCRIPT_DOCUMENT_MAX_SCHEMA_VERSION === 1 ? 1 : 2;
  const builder = createStreamingExportTranscriptDocumentForHtml(schemaVersion);
  return {
    addRecord(record: unknown): void {
      builder.addRecord(record);
    },
    addExcludedInternalSystemCount(count: number): void {
      builder.addExcludedInternalSystemCount(count);
    },
    async finish(sessionData: ExportSessionData): Promise<string> {
      const { options } = htmlDocumentOptions(sessionData);
      const { document, escapedJson } = await builder.finish(
        sessionData,
        options,
      );
      return renderValidatedExportTranscriptDocumentToHtml(
        document,
        escapedJson,
      );
    },
    async finishChunks(
      sessionData: ExportSessionData,
    ): Promise<[string, string, string]> {
      const { options } = htmlDocumentOptions(sessionData);
      const { document, escapedJson } = await builder.finish(
        sessionData,
        options,
      );
      return renderValidatedExportTranscriptDocumentToHtmlChunks(
        document,
        escapedJson,
      );
    },
  };
}
