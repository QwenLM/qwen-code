/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  assertReportDocument,
  type ReportBlock,
  type ReportScope,
  REPORT_LIMITS,
  REPORT_RENDERER_VERSION,
  ReportValidationError,
} from './report-schema.js';

const REPORT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; connect-src 'none'; script-src 'none'; object-src 'none'; frame-src 'none'";

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderScope(scope: ReportScope): string {
  const details = [
    escapeHtml(scope.sourceType),
    escapeHtml(scope.selection),
    `Captured: ${escapeHtml(scope.capturedAt)}`,
    `Rows: ${scope.actualRows} of ${scope.availableRows ?? 'unknown total'}`,
    `Columns: ${scope.actualColumns} of ${scope.availableColumns ?? 'unknown total'}`,
  ];
  if (scope.sampled) details.push('Sampled');
  if (scope.truncated) details.push('Truncated');
  return `<p class="scope">${details.join(' · ')}</p>`;
}

function renderBlock(block: ReportBlock): string {
  const heading = `<h2>${escapeHtml(block.title)}</h2>`;
  switch (block.type) {
    case 'text':
      return `<section>${heading}<p>${escapeHtml(block.text)}</p></section>`;
    case 'table': {
      const headers = block.columns
        .map((column) => `<th scope="col">${escapeHtml(column.label)}</th>`)
        .join('');
      const rows = block.rows
        .map((row) => {
          const cells = row.map((cell) =>
            cell === null
              ? '<td><i>∅ NULL</i></td>'
              : `<td>${escapeHtml(String(cell))}</td>`,
          );
          return `<tr>${cells.join('')}</tr>`;
        })
        .join('');
      return `<section>${heading}${renderScope(block.scope)}<div class="table"><table><thead><tr>${headers}</tr></thead><tbody>${rows}</tbody></table></div></section>`;
    }
    default:
      return `<section>${heading}${renderScope(block.scope)}<img src="${escapeHtml(block.image.dataUri)}" alt="${escapeHtml(block.alt)}"></section>`;
  }
}

export function renderReportHtml(value: unknown): string {
  const report = assertReportDocument(value);
  const title = escapeHtml(report.title);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${REPORT_CSP}"><title>${title}</title><style>
body{font-family:system-ui,sans-serif;max-width:960px;margin:2rem auto;padding:0 1rem;color:#1f2937;overflow-wrap:anywhere}
p,th,td{white-space:pre-wrap}.scope{color:#4b5563;font-size:.9rem}
.table{overflow-x:auto}table{border-collapse:collapse;width:100%}th,td{border:1px solid #d1d5db;padding:.5rem;text-align:left}img{max-width:100%;height:auto}
</style></head><body><header><h1>${title}</h1><p>${escapeHtml(report.description)}</p></header><main>${report.blocks.map(renderBlock).join('')}</main><footer>Report schema ${report.schemaVersion}; renderer ${REPORT_RENDERER_VERSION}</footer></body></html>`;
  if (new TextEncoder().encode(html).length > REPORT_LIMITS.maxHtmlBytes) {
    throw new ReportValidationError('capacity-exceeded', 'HTML bytes');
  }
  return html;
}
