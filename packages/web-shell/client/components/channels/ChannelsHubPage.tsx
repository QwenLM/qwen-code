/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
} from 'react';
import { ChannelSessionNavigation } from './ChannelSessionNavigation';
import { ArrowLeftIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { ChannelEventsPage } from './ChannelEventsPage';
import { ChannelsManagerPage } from './ChannelsManagerPage';
import styles from './ChannelsHubPage.module.css';

export type ChannelsHubTab = 'settings' | 'logs';

export interface ChannelsHubPageProps {
  channelSetupTypes?: readonly string[];
  onClose?: () => void;
  initialFocusRef?: Ref<HTMLHeadingElement>;
  activeTab: ChannelsHubTab;
  onTabChange: (tab: ChannelsHubTab) => void;
  initialChannel?: string;
  initialWorkspaceCwd?: string;
  navigationRequest?: number;
}

export function ChannelsHubPage({
  channelSetupTypes,
  onClose,
  initialFocusRef,
  activeTab,
  onTabChange,
  initialWorkspaceCwd,
  initialChannel,
  navigationRequest,
}: ChannelsHubPageProps) {
  const { t } = useI18n();
  const navigation = useContext(ChannelSessionNavigation);
  const [selectedWorkspaceCwd, setSelectedWorkspaceCwd] = useState<
    string | undefined
  >(() => initialWorkspaceCwd);
  const [logChannelFilter, setLogChannelFilter] = useState<string | undefined>(
    initialChannel,
  );

  const selectWorkspace = useCallback((cwd: string) => {
    setSelectedWorkspaceCwd(cwd);
    setLogChannelFilter(undefined);
  }, []);
  const blocked = Boolean(
    selectedWorkspaceCwd &&
      navigation &&
      selectedWorkspaceCwd !== navigation.legacyPrimary &&
      !navigation.workspaces.includes(selectedWorkspaceCwd),
  );
  const header = useRef<HTMLElement>(null);
  const wasBlocked = useRef(blocked);
  useLayoutEffect(() => {
    if (
      wasBlocked.current !== blocked &&
      document.activeElement === document.body
    ) {
      header.current
        ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
        ?.focus();
    }
    wasBlocked.current = blocked;
  }, [blocked]);

  useEffect(() => {
    if (navigationRequest === undefined) return;
    if (initialWorkspaceCwd !== undefined) {
      setSelectedWorkspaceCwd(initialWorkspaceCwd);
    }
    setLogChannelFilter(undefined);
  }, [initialWorkspaceCwd, navigationRequest]);

  const handleTabChange = useCallback(
    (value: string) => {
      const nextTab = value as ChannelsHubTab;
      if (nextTab === 'logs') {
        setLogChannelFilter(undefined);
      }
      onTabChange(nextTab);
    },
    [onTabChange],
  );

  const handleInspectLogs = useCallback(
    (channelName: string, workspaceCwd?: string) => {
      if (workspaceCwd !== undefined) {
        setSelectedWorkspaceCwd(workspaceCwd);
      }
      setLogChannelFilter(channelName);
      onTabChange('logs');
    },
    [onTabChange],
  );

  return (
    <Tabs
      value={activeTab}
      onValueChange={handleTabChange}
      className={styles.page}
      data-testid="channels-hub-page"
    >
      <header ref={header} className={styles.pageHeader}>
        <div className={styles.headerTitleGroup}>
          {onClose ? (
            <Button
              variant="ghost"
              size="icon"
              className={styles.backButton}
              onClick={onClose}
              aria-label={t('channels.action.back')}
            >
              <ArrowLeftIcon className="rtl:-scale-x-100" />
            </Button>
          ) : null}
          <h1 ref={initialFocusRef} tabIndex={-1} className={styles.title}>
            {t('sidebar.channels')}
          </h1>
        </div>
        <TabsList
          className={styles.tabsList}
          aria-label={t('channels.tabs.sections')}
        >
          <TabsTrigger value="settings">
            {t('channels.tabs.settings')}
          </TabsTrigger>
          <TabsTrigger value="logs">{t('channels.tabs.logs')}</TabsTrigger>
        </TabsList>
      </header>

      {blocked && navigation ? (
        <div className="flex flex-col items-start gap-2 overflow-auto p-4">
          <p role="alert">{t('capacityChoice.blocked.runtime_unavailable')}</p>
          {navigation.workspaces.map((cwd) => (
            <Button
              key={cwd}
              variant="outline"
              className="max-w-full"
              onClick={() => {
                selectWorkspace(cwd);
              }}
            >
              <span className="truncate" dir="auto">
                {cwd}
              </span>
            </Button>
          ))}
        </div>
      ) : (
        <>
          <TabsContent value="settings" className={styles.tabContent}>
            {activeTab === 'settings' ? (
              <ChannelsManagerPage
                embedded
                channelSetupTypes={channelSetupTypes}
                initialWorkspaceCwd={initialWorkspaceCwd}
                navigationRequest={navigationRequest}
                workspaceCwd={selectedWorkspaceCwd}
                onWorkspaceCwdChange={selectWorkspace}
                onInspectLogs={handleInspectLogs}
              />
            ) : null}
          </TabsContent>

          <TabsContent value="logs" className={styles.tabContent}>
            {activeTab === 'logs' ? (
              <ChannelEventsPage
                embedded
                workspaceCwd={selectedWorkspaceCwd}
                onWorkspaceCwdChange={selectWorkspace}
                initialChannel={logChannelFilter}
                onChannelChange={setLogChannelFilter}
              />
            ) : null}
          </TabsContent>
        </>
      )}
    </Tabs>
  );
}
