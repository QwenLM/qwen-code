/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstatSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { LocalPublisher } from '@qwen-code/qwen-code-core/tools/artifact/local-publisher.js';
import {
  OssPublisher,
  ossCredentialsFromEnv,
} from '@qwen-code/qwen-code-core/tools/artifact/oss-publisher.js';
import type { ArtifactPublisher } from '@qwen-code/qwen-code-core/tools/artifact/publisher.js';
import { ReportValidationError } from '@qwen-code/web-templates';
import { getRequestOAuthSession } from '../remote-oauth/csrf.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { reportReplacementRequired, withSavedReport } from './report-draft.js';
import {
  ReportPublicationPreflight,
  type ReportPublicationContext,
} from './report-publication.js';
export { ReportPublicationPreflight };

const grantSchema = z.discriminatedUnion('target', [
  z.strictObject({ target: z.literal('local'), writable: z.literal(true) }),
  z.strictObject({
    target: z.literal('oss'),
    writable: z.literal(true),
    trustedHost: z.literal(true),
    bucket: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
    endpoint: z.string().regex(/^oss-[a-z0-9-]+\.aliyuncs\.com$/),
    acl: z.enum(['private', 'public-read']),
  }),
]);
export type AuthorizeReportPublication = (scope: {
  providerId: string;
  subject: string;
  workspaceId: string;
  sessionId: string;
}) => z.infer<typeof grantSchema> | undefined;

function failure(status: number, code: string) {
  return { status, body: { code, error: code } };
}
const forbidden = failure(403, 'report_publication_forbidden');
const destinationUnavailable = failure(500, 'report_destination_unavailable');
const prepareSchema = z.strictObject({
  expectedRevision: z.int().nonnegative(),
});

function identityShared<T>(operation: () => Promise<T>): Promise<T> {
  return operation();
}

function localDestinationRoot(service: Parameters<typeof withSavedReport>[0]) {
  return path.join(
    service.getChatsDirForArchiveState('active'),
    '..',
    'report-artifacts',
  );
}

function localDestinationStatus(root: string) {
  try {
    const stat = lstatSync(root, { throwIfNoEntry: false });
    if (!stat) return 'missing';
    return stat.isDirectory() &&
      (process.platform === 'win32' || (stat.mode & 0o077) === 0)
      ? 'ready'
      : 'unusable';
  } catch {
    return 'unusable';
  }
}

export async function handlePublication(options: {
  req: Request;
  res: Response;
  action: 'prepare' | 'publish';
  id: string;
  clientId?: string;
  service: Parameters<typeof withSavedReport>[0];
  runtime: WorkspaceRuntime;
  workspaceGeneration: string;
  runtimeGeneration: string;
  guard: NonNullable<WorkspaceRuntime['generationGuard']>;
  authorize: AuthorizeReportPublication;
  preflight: ReportPublicationPreflight;
  assertCurrent: () => void;
  runShared?: <T>(operation: () => Promise<T>) => Promise<T>;
}) {
  const {
    req,
    res,
    action,
    id,
    clientId,
    service,
    runtime,
    authorize,
    preflight,
    assertCurrent,
  } = options;
  const runShared = options.runShared ?? identityShared;
  const user = getRequestOAuthSession(req);
  if (!user?.subject || !user.providerId || !user.id) return forbidden;
  const scope = {
    providerId: user.providerId,
    subject: user.subject,
    workspaceId: runtime.workspaceId,
    sessionId: id,
  };
  const controller = new AbortController();
  const cancel = () => controller.abort();
  res.once('close', cancel);
  const removeGuard = options.guard.onClose?.(cancel);
  try {
    assertCurrent();
    const workspaceEnv = runtime.env.effectiveEnv ?? process.env;
    const owner = runtime.bridge.reportArtifactOwner?.(id);
    if (!owner) return forbidden;
    const permission = () => {
      assertCurrent();
      if (
        res.destroyed ||
        res.writableEnded ||
        controller.signal.aborted ||
        !(Date.now() < Math.min(user.expiresAt, user.idleExpiresAt)) ||
        runtime.bridge.reportArtifactOwner?.(id)?.generation !==
          owner.generation
      )
        return;
      const result = grantSchema.safeParse(authorize({ ...scope }));
      return result.success ? result.data : undefined;
    };
    if (!permission()) return forbidden;
    const result = await runShared(() =>
      withSavedReport(
        service,
        id,
        (report, revision) => {
          const grant = permission();
          if (!grant) return forbidden;
          if (!report) return reportReplacementRequired(revision);
          const destination: ReportPublicationContext['destination'] =
            grant.target === 'local'
              ? {
                  target: 'local',
                  id: 'report-artifacts',
                  visibility: 'local',
                }
              : {
                  target: 'oss',
                  id: `https://${grant.bucket}.${grant.endpoint}/reports`,
                  visibility: grant.acl,
                  trustedHost: grant.trustedHost,
                };
          const context: ReportPublicationContext = {
            principalId: JSON.stringify([
              user.providerId,
              user.subject,
              user.id,
            ]),
            workspaceId: runtime.workspaceId,
            workspaceGeneration: options.workspaceGeneration,
            runtimeGeneration: JSON.stringify([
              options.runtimeGeneration,
              owner.generation,
            ]),
            sessionId: id,
            authorized: grant.writable,
            destination,
          };
          if (action === 'prepare') {
            const body = prepareSchema.safeParse(req.body);
            if (!body.success) return failure(400, 'invalid_report_request');
            if (body.data.expectedRevision !== report.revision)
              return failure(409, 'report_revision_conflict');
            if (
              grant.target === 'local' &&
              localDestinationStatus(localDestinationRoot(service)) ===
                'unusable'
            )
              return failure(422, 'report_destination_unavailable');
            return { status: 200, body: preflight.prepare(context, report) };
          }
          if (grant.target === 'oss' && !ossCredentialsFromEnv(workspaceEnv))
            return destinationUnavailable;
          const { publicationId, html } = preflight.confirm(
            context,
            report,
            req.body,
          );
          let publisher: ArtifactPublisher;
          if (grant.target === 'local') {
            const root = localDestinationRoot(service);
            try {
              const existing = lstatSync(root, { throwIfNoEntry: false });
              if (existing && !existing.isDirectory()) return forbidden;
              mkdirSync(root, { recursive: true, mode: 0o700 });
              const stat = lstatSync(root);
              if (
                !stat.isDirectory() ||
                (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)
              )
                return forbidden;
              mkdirSync(path.join(root, publicationId), { mode: 0o700 });
            } catch {
              return destinationUnavailable;
            }
            publisher = new LocalPublisher(root);
          } else {
            publisher = new OssPublisher(
              {
                bucket: grant.bucket,
                endpoint: grant.endpoint,
                acl: grant.acl,
                keyPrefix: 'reports',
              },
              {
                credentials: () => ossCredentialsFromEnv(workspaceEnv),
                async httpPut(url, headers, body) {
                  const response = await fetch(url, {
                    method: 'PUT',
                    redirect: 'error',
                    headers,
                    body,
                    signal: AbortSignal.any([
                      controller.signal,
                      AbortSignal.timeout(60_000),
                    ]),
                  });
                  await response.body?.cancel().catch(() => {});
                  if (!response.ok) throw new Error('Report upload failed');
                },
              },
            );
          }
          const title = report.title.trim().slice(0, 200) || 'Report';
          if (JSON.stringify(permission()) !== JSON.stringify(grant))
            return forbidden;
          return {
            delivery: async () =>
              publisher
                .publish({ id: publicationId, html, title }, controller.signal)
                .then(
                  async ({ url }) => {
                    const published = {
                      publicationId,
                      status: 'published' as const,
                      url,
                    };
                    try {
                      if (
                        JSON.stringify(permission()) !== JSON.stringify(grant)
                      )
                        return {
                          ...published,
                          registration: 'failed' as const,
                        };
                      const artifactId =
                        clientId === undefined
                          ? await owner.register(url, title)
                          : await owner.register(url, title, clientId);
                      return {
                        ...published,
                        artifactId,
                        registration: 'ephemeral' as const,
                      };
                    } catch (error) {
                      createDebugLogger('REPORT').warn(
                        `Report artifact registration failed: ${error instanceof Error ? error.message : String(error)}`,
                      );
                      return { ...published, registration: 'failed' as const };
                    }
                  },
                  () => ({ publicationId, status: 'unknown' as const }),
                ),
          };
        },
        (discarded) => {
          const body = (discarded as unknown as { body?: unknown }).body;
          if (
            body &&
            typeof body === 'object' &&
            'publicationId' in body &&
            typeof (body as { publicationId?: unknown }).publicationId ===
              'string'
          )
            preflight.release(
              (body as { publicationId: string }).publicationId,
            );
        },
      ),
    );
    if (!result) return failure(404, 'report_not_found');
    if ('delivery' in result && typeof result.delivery === 'function')
      return { status: 200, body: await result.delivery() };
    return result;
  } catch (error) {
    if (error instanceof ReportValidationError) {
      return {
        status: error.code === 'capacity-exceeded' ? 413 : 400,
        body: { code: error.code, error: error.message },
      };
    }
    if (error instanceof Error) {
      switch (error.message) {
        case 'report-credential':
          return failure(422, 'report_credential');
        case 'invalid-report-confirmation':
          return failure(400, 'invalid_report_confirmation');
        case 'report-publication-unavailable':
        case 'report-publication-stale':
          return failure(409, 'report_publication_unavailable');
        case 'report-publication-busy':
          return failure(429, 'report_publication_busy');
        default:
          throw error;
      }
    }
    throw error;
  } finally {
    res.off('close', cancel);
    removeGuard?.();
  }
}
