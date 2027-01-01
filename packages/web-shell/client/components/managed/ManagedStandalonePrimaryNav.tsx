/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ActivityIcon,
  GitPullRequestIcon,
  HomeIcon,
  LibraryBigIcon,
  ListIcon,
} from 'lucide-react';
import { useContext, type ReactNode } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { ManagedLocalOpsOpenContext } from './ManagedStandaloneSidebar';

export function ManagedStandalonePrimaryNav({
  pendingInbox,
  workersEntry,
  localOpsEntry,
  onHome,
  onSessions,
  onOpenArtifactLibrary,
  onOpenGitHubPrs,
}: {
  pendingInbox?: ReactNode;
  workersEntry?: ReactNode;
  localOpsEntry?: ReactNode;
  onHome: () => void;
  onSessions: () => void;
  onOpenArtifactLibrary?: () => void;
  onOpenGitHubPrs?: () => void;
}) {
  const { t } = useI18n();
  const openLocalOps = useContext(ManagedLocalOpsOpenContext);
  return (
    <nav
      aria-label={t('sidebar.navigation')}
      data-managed-primary-nav
      className="flex flex-col gap-1 border-b border-border/60 pb-2"
    >
      <Button
        type="button"
        variant="ghost"
        className="justify-start"
        onClick={onHome}
        data-managed-primary-nav-item="home"
      >
        <HomeIcon aria-hidden="true" />
        <span className="truncate">{t('sidebar.home')}</span>
      </Button>
      <Button
        type="button"
        variant="ghost"
        className="justify-start"
        onClick={onSessions}
        data-managed-primary-nav-item="sessions"
      >
        <ListIcon aria-hidden="true" />
        <span className="truncate">{t('managed.sessions')}</span>
      </Button>
      {pendingInbox}
      {onOpenArtifactLibrary && (
        <Button
          type="button"
          variant="ghost"
          className="justify-start"
          onClick={onOpenArtifactLibrary}
          data-managed-primary-nav-item="artifacts"
        >
          <LibraryBigIcon aria-hidden="true" />
          <span className="truncate">{t('managed.artifactLibrary.title')}</span>
        </Button>
      )}
      {onOpenGitHubPrs && (
        <Button
          type="button"
          variant="ghost"
          className="justify-start"
          onClick={onOpenGitHubPrs}
          data-managed-primary-nav-item="pull-requests"
        >
          <GitPullRequestIcon aria-hidden="true" />
          <span className="truncate">{t('githubPrs.title')}</span>
        </Button>
      )}
      {workersEntry}
      {localOpsEntry && openLocalOps && (
        <Button
          type="button"
          variant="ghost"
          className="justify-start"
          onClick={openLocalOps}
          data-managed-primary-nav-item="local-ops"
        >
          <ActivityIcon aria-hidden="true" />
          <span className="truncate">{localOpsEntry}</span>
        </Button>
      )}
    </nav>
  );
}
