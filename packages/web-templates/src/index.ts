/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export { INSIGHT_JS, INSIGHT_CSS } from './generated/insightTemplate.js';

export {
  DOCUMENT_HTML_TEMPLATE as EXPORT_TRANSCRIPT_HTML_TEMPLATE,
  EXPORT_TRANSCRIPT_DOCUMENT_MAX_SCHEMA_VERSION,
  EXPORT_TRANSCRIPT_RENDERER_LIMITS,
  EXPORT_TRANSCRIPT_RENDERER_VERSION,
} from './generated/exportTranscriptDocumentTemplate.js';

export {
  assertReportDocument,
  REPORT_LIMITS,
  REPORT_RENDERER_VERSION,
  REPORT_SCHEMA_VERSION,
  ReportValidationError,
} from './report-schema.js';
export type {
  ReportBlock,
  ReportChartBlock,
  ReportDocumentV1,
  ReportScope,
  ReportTableBlock,
  ReportTableCell,
  ReportTableColumn,
  ReportTextBlock,
  ReportValidationCode,
} from './report-schema.js';
export { renderReportHtml } from './report-renderer.js';
