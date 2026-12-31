/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  renderReportHtml,
  type ReportBlock,
  type ReportDocumentV1,
} from '@qwen-code/web-templates';
import { z } from 'zod';

const lifetimeMs = 5 * 60_000;
const maxPending = 256;
const identifier = z.string().regex(/\S/);
const contextSchema = z.strictObject({
  principalId: identifier,
  workspaceId: identifier,
  workspaceGeneration: identifier,
  runtimeGeneration: identifier,
  sessionId: identifier,
  authorized: z.literal(true),
  destination: z.discriminatedUnion('target', [
    z.strictObject({
      target: z.literal('local'),
      id: identifier,
      visibility: z.literal('local'),
    }),
    z.strictObject({
      target: z.literal('oss'),
      id: identifier,
      visibility: z.enum(['private', 'public-read']),
      trustedHost: z.literal(true),
    }),
  ]),
});

// Resolved anew by Serve for the exact destination, never from the request body.
export type ReportPublicationContext = z.infer<typeof contextSchema>;

const confirmationSchema = z.strictObject({
  publicationId: z.uuid(),
  revision: z.int().nonnegative(),
  confirmed: z.literal(true),
});

const credentialName =
  /(?:password|passwd|pwd|secret|token|api[ _-]?key|(?:access|refresh|auth|session|id)[ _-]?token|(?:client|app)[ _-]?secret|secret[ _-]?access[ _-]?key|access[ _-]?key[ _-]?secret|private[ _-]?key|authorization|密码|密钥|令牌)/i;
const credentialField = new RegExp(`^${credentialName.source}$`, 'i');
const assignment = new RegExp(
  String.raw`${credentialName.source}["']?\s*[:=：]\s*["']?[^\s"',}]`,
  'i',
);
const credentialValue =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|\bbearer\s+[\w+/.-]+|:\/\/[^\s/:@]+:[^\s/@]+@|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b(?:sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|AKIA[A-Z0-9]{16}|LTAI[\w]{12,})/i;
const sensitive =
  /e[ _-]?mail|phone|mobile|address|ssn|passport|credit[ _-]?card|identity|password|secret|token|api[ _-]?key|邮箱|电话|手机|地址|身份证|银行卡|姓名|密码|密钥|令牌|\S@\S/i;

function inspectText(value: string): boolean {
  if (credentialValue.test(value) || assignment.test(value)) {
    throw new Error('report-credential');
  }
  for (const match of value.matchAll(/\bBasic\s+([A-Za-z0-9+/]+=*)/gi)) {
    if (Buffer.from(match[1], 'base64').includes(':')) {
      throw new Error('report-credential');
    }
  }
  return sensitive.test(value);
}

function inspectBlock(block: ReportBlock) {
  const fields = [block.title];
  const sensitiveColumns: number[] = [];
  if (block.type === 'text') fields.push(block.text);
  else {
    fields.push(block.scope.sourceType, block.scope.selection);
    if (block.type === 'chart') fields.push(block.alt);
    else {
      block.columns.forEach(({ key, label }, index) => {
        const secret =
          credentialField.test(key.trim()) ||
          credentialField.test(label.trim());
        const headers = [key, label].map(inspectText);
        let flagged = secret || headers.includes(true);
        for (const row of block.rows) {
          const cell = String(row[index] ?? '').trim();
          if (secret && cell) throw new Error('report-credential');
          if (inspectText(cell)) flagged = true;
        }
        if (flagged) sensitiveColumns.push(index);
      });
    }
  }
  return {
    blockId: block.id,
    sampled: block.type !== 'text' && block.scope.sampled,
    truncated: block.type !== 'text' && block.scope.truncated,
    sensitiveText: fields.map(inspectText).includes(true),
    sensitiveColumns,
  };
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function inspect(context: ReportPublicationContext, report: ReportDocumentV1) {
  const scope = contextSchema.safeParse(context);
  if (!scope.success) throw new Error('report-publication-forbidden');
  const html = renderReportHtml(report);
  const review = {
    revision: report.revision,
    destination: scope.data.destination,
    contentDigest: digest(html),
    checks: {
      sensitiveHeader: [report.title, report.description]
        .map(inspectText)
        .includes(true),
      blocks: report.blocks.map(inspectBlock),
    },
  };
  const binding = digest(JSON.stringify([scope.data, report.id, review]));
  return { binding, html, review };
}

export class ReportPublicationPreflight {
  private readonly pending = new Map<
    string,
    { binding: string; expiresAt: number }
  >();

  release(publicationId: string) {
    this.pending.delete(publicationId);
  }

  prepare(context: ReportPublicationContext, report: ReportDocumentV1) {
    const now = Date.now();
    for (const [id, entry] of this.pending) {
      if (entry.expiresAt <= now) this.pending.delete(id);
    }
    if (this.pending.size >= maxPending)
      throw new Error('report-publication-busy');
    const { binding, html, review } = inspect(context, report);
    const publicationId = randomUUID();
    const expiresAt = Date.now() + lifetimeMs;
    this.pending.set(publicationId, { binding, expiresAt });
    return { publicationId, expiresAt, html, ...review };
  }

  confirm(
    context: ReportPublicationContext,
    report: ReportDocumentV1,
    request: unknown,
  ) {
    const result = confirmationSchema.safeParse(request);
    if (!result.success) throw new Error('invalid-report-confirmation');
    const { publicationId, revision } = result.data;
    const entry = this.pending.get(publicationId);
    if (!entry) throw new Error('report-publication-unavailable');
    // Consume synchronously before handoff. Even an unknown outcome cannot be retried by ID.
    this.pending.delete(publicationId);
    if (entry.expiresAt <= Date.now() || revision !== report.revision) {
      throw new Error('report-publication-stale');
    }
    const { binding, html, review } = inspect(context, report);
    if (binding !== entry.binding || entry.expiresAt <= Date.now()) {
      throw new Error('report-publication-stale');
    }
    return { publicationId, html, ...review };
  }
}
