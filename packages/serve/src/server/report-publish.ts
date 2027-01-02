/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstatSync, mkdirSync } from 'node:fs';
import { rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { sanitizeArtifactTitle } from '@qwen-code/qwen-code-core/tools/artifact/html.js';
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
const uploadRejected = new Error('Report upload rejected');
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
    let preparedId: string | undefined;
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
            const prepared = preflight.prepare(context, report);
            preparedId = prepared.publicationId;
            return { status: 200, body: prepared };
          }
          return {
            delivery: preflight.confirm(context, report, req.body),
            grant,
            title: report.title,
          };
        },
        () => {
          if (preparedId) preflight.release(preparedId);
        },
      ),
    );
    if (!result) return failure(404, 'report_not_found');
    if (!('delivery' in result) || !result.delivery) return result;
    const {
      delivery: { publicationId, html },
      grant,
      title,
    } = result;
    // Recheck after both the draft lock and the archive guard have been released.
    const stillAuthorized = () =>
      JSON.stringify(permission()) === JSON.stringify(grant);
    if (!stillAuthorized()) return forbidden;

    let publisher: ArtifactPublisher;
    let localDir: string | undefined;
    if (grant.target === 'local') {
      const root = localDestinationRoot(service);
      try {
        if (localDestinationStatus(root) === 'missing')
          mkdirSync(root, { recursive: true, mode: 0o700 });
        if (localDestinationStatus(root) !== 'ready') return forbidden;
        localDir = path.join(root, publicationId);
        mkdirSync(localDir, { mode: 0o700 });
      } catch {
        return destinationUnavailable;
      }
      publisher = new LocalPublisher(root);
    } else {
      const credentials = ossCredentialsFromEnv(
        runtime.env.effectiveEnv ??
          (runtime.env.mode === 'parent-process' ? undefined : {}),
      );
      if (!credentials) return destinationUnavailable;
      publisher = new OssPublisher(
        {
          bucket: grant.bucket,
          endpoint: grant.endpoint,
          acl: grant.acl,
          keyPrefix: 'reports',
        },
        {
          credentials: () => credentials,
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
            if (
              response.status >= 400 &&
              response.status < 500 &&
              response.status !== 408
            )
              throw uploadRejected;
            if (!response.ok) throw new Error('Report upload failed');
          },
        },
      );
    }
    let url: string;
    try {
      ({ url } = await publisher.publish(
        {
          id: publicationId,
          html,
          // The publisher's title limit can cut a UTF-16 pair in half.
          title:
            sanitizeArtifactTitle(title).replace(/\p{Cs}/gu, '') || 'Report',
        },
        controller.signal,
      ));
    } catch (error) {
      if (error === uploadRejected) return destinationUnavailable;
      const unknown = {
        status: 200,
        body: { publicationId, status: 'unknown' as const },
      };
      if (!localDir) return unknown;
      try {
        await rm(path.join(localDir, 'index.html'), { force: true });
      } catch {
        return unknown;
      }
      await rmdir(localDir).catch(() => {});
      return destinationUnavailable;
    }
    const published = { publicationId, status: 'published' as const, url };
    try {
      if (stillAuthorized()) {
        const artifactId =
          clientId === undefined
            ? await owner.register(url, title)
            : await owner.register(url, title, clientId);
        return {
          status: 200,
          body: {
            ...published,
            artifactId,
            registration: 'ephemeral' as const,
          },
        };
      }
    } catch {
      createDebugLogger('REPORT').warn('Report artifact registration failed');
    }
    return {
      status: 200,
      body: { ...published, registration: 'failed' as const },
    };
  } catch (error) {
    if (error instanceof ReportValidationError) {
      if (
        error.code === 'invalid-image' &&
        error.message.endsWith(': PNG metadata')
      )
        return failure(422, 'report_image_metadata');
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
