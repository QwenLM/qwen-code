import { useCallback, useEffect, useMemo, useState, type Ref } from 'react';
import { ArrowLeftIcon } from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { AgentsManagerPage } from '../agents/AgentsManagerPage';
import { ExtensionsManagerPage } from '../extensions/ExtensionsManagerPage';
import {
  ManagedExtensionsManagerPage,
  type ManagedExtensionsManagerPageProps,
} from '../managed/ManagedExtensionsManagerPage';
import { McpManagerPage } from '../mcp/McpManagerPage';
import {
  ManagedMcpManagerPage,
  type ManagedMcpManagerPageProps,
} from '../managed/ManagedMcpManagerPage';
import {
  SkillsManagerPage,
  type SkillComposer,
} from '../skills/SkillsManagerPage';
import { Button } from '../ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { useI18n } from '../../i18n';
import {
  PluginManagerCustomTabPanel,
  PluginManagerTabTriggersSlot,
  usePluginManagerCustomTabGuard,
} from '../../plugins/PluginManagerSlots';
import { workspaceLabel } from '../../utils/workspace';
import type { EmbeddedManagerPage } from './manager-page';

type BuiltinPluginTab = 'extensions' | 'mcp' | 'skills' | 'agents';
type PluginTab = BuiltinPluginTab | (string & {});

interface PluginManagerPageProps {
  onClose: () => void;
  onUseSkill: (name: string) => void;
  skillComposer?: SkillComposer;
  showBackButton?: boolean;
  initialFocusRef?: Ref<HTMLButtonElement>;
  initialTab?: PluginTab;
  initialWorkspaceCwd?: string;
  navigationRequest?: number;
  skillsWorkspaceCwd?: string;
  onSkillsWorkspaceChange?: (cwd: string) => void;
  managedSkills?: boolean;
  managedExtensions?: Omit<ManagedExtensionsManagerPageProps, 'onClose'>;
  managedMcp?: ManagedMcpManagerPageProps;
}

export function PluginManagerPage({
  onClose,
  onUseSkill,
  skillComposer,
  showBackButton = false,
  initialFocusRef,
  initialTab = 'extensions',
  initialWorkspaceCwd,
  navigationRequest,
  skillsWorkspaceCwd,
  onSkillsWorkspaceChange,
  managedSkills = false,
  managedExtensions,
  managedMcp,
}: PluginManagerPageProps) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  const workspaces = useMemo(() => {
    const listed = (workspace.capabilities?.workspaces ?? []).filter(
      (entry) => entry.kind !== 'live',
    );
    if (listed.length > 0) return listed;
    return workspace.workspaceCwd
      ? [
          {
            id: 'primary',
            cwd: workspace.workspaceCwd,
            primary: true,
            trusted: true,
          },
        ]
      : [];
  }, [workspace.capabilities?.workspaces, workspace.workspaceCwd]);
  const defaultWorkspaceCwd =
    workspaces.find(
      (entry) => entry.cwd === workspace.workspaceCwd && entry.trusted,
    )?.cwd ??
    workspaces.find((entry) => entry.primary && entry.trusted)?.cwd ??
    workspaces.find((entry) => entry.trusted)?.cwd;
  const splitSkillsRuntimeAvailable =
    workspace.capabilities?.features?.includes(
      'workspace_skills_config_runtime',
    ) === true;
  const [selectedWorkspaceCwd, setSelectedWorkspaceCwd] = useState(
    () => initialWorkspaceCwd ?? skillsWorkspaceCwd ?? defaultWorkspaceCwd,
  );
  const [activeTab, setActiveTab] = useState<PluginTab>(initialTab);
  const [detailOpen, setDetailOpen] = useState(false);
  const [pageRevision, setPageRevision] = useState(0);
  const isBuiltinTab =
    activeTab === 'extensions' ||
    activeTab === 'mcp' ||
    activeTab === 'skills' ||
    activeTab === 'agents';
  const skillsWorkspace = splitSkillsRuntimeAvailable
    ? selectedWorkspaceCwd
    : workspace.workspaceCwd;

  usePluginManagerCustomTabGuard(activeTab, isBuiltinTab, () => {
    setActiveTab('extensions');
    setDetailOpen(false);
  });

  useEffect(() => {
    if (navigationRequest === undefined) return;
    setActiveTab(initialTab);
    if (initialWorkspaceCwd !== undefined) {
      setSelectedWorkspaceCwd(initialWorkspaceCwd);
    }
    setDetailOpen(false);
    setPageRevision((revision) => revision + 1);
  }, [initialTab, initialWorkspaceCwd, navigationRequest]);

  useEffect(() => {
    if (
      selectedWorkspaceCwd &&
      workspaces.some(
        (entry) => entry.cwd === selectedWorkspaceCwd && entry.trusted,
      )
    ) {
      return;
    }
    setSelectedWorkspaceCwd(defaultWorkspaceCwd);
  }, [defaultWorkspaceCwd, selectedWorkspaceCwd, workspaces]);

  useEffect(() => {
    if (activeTab === 'skills' && skillsWorkspace)
      onSkillsWorkspaceChange?.(skillsWorkspace);
  }, [activeTab, onSkillsWorkspaceChange, skillsWorkspace]);

  const resetToRoot = useCallback(() => {
    setDetailOpen(false);
    setPageRevision((revision) => revision + 1);
  }, []);
  const embedded = useMemo<EmbeddedManagerPage>(
    () => ({
      onRoot: resetToRoot,
      onDetailChange: setDetailOpen,
      onBack: showBackButton ? onClose : undefined,
    }),
    [onClose, resetToRoot, showBackButton],
  );

  const handleTabChange = (value: string) => {
    const nextTab = value as PluginTab;
    setActiveTab(nextTab);
    setDetailOpen(false);
    setPageRevision((revision) => revision + 1);
  };

  const workspaceSelect = (disabled: boolean) =>
    ((activeTab === 'extensions' && !managedExtensions) ||
      (activeTab === 'mcp' && !managedMcp) ||
      (activeTab === 'skills' && splitSkillsRuntimeAvailable)) &&
    workspaces.length > 1 ? (
      <Select
        value={selectedWorkspaceCwd}
        disabled={disabled}
        onValueChange={(cwd) => {
          setSelectedWorkspaceCwd(cwd);
          setDetailOpen(false);
          setPageRevision((revision) => revision + 1);
        }}
      >
        <SelectTrigger
          className="h-8 w-48"
          aria-label={t('sidebar.workspaceSelectLabel')}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {workspaces.map((entry) => (
            <SelectItem
              key={entry.id}
              value={entry.cwd}
              disabled={!entry.trusted}
            >
              {workspaceLabel(entry)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    ) : null;

  return (
    <Tabs value={activeTab} onValueChange={handleTabChange} className="w-full">
      {!detailOpen ? (
        <div className="sticky -top-4 z-10 -mx-5 -mt-4 flex flex-wrap items-center justify-between gap-3 border-b bg-background px-5 py-3">
          <div className="flex items-center gap-2">
            {showBackButton ? (
              <Button
                variant="ghost"
                size="icon"
                onClick={onClose}
                aria-label={t('plugins.backToChat')}
              >
                <ArrowLeftIcon className="rtl:-scale-x-100" />
              </Button>
            ) : null}
            <TabsList className="h-8" aria-label={t('plugins.sections')}>
              <TabsTrigger
                ref={activeTab === 'extensions' ? initialFocusRef : undefined}
                value="extensions"
              >
                {t('plugins.extensions')}
              </TabsTrigger>
              <TabsTrigger
                ref={activeTab === 'mcp' ? initialFocusRef : undefined}
                value="mcp"
              >
                {t('plugins.mcp')}
              </TabsTrigger>
              <TabsTrigger
                ref={activeTab === 'skills' ? initialFocusRef : undefined}
                value="skills"
              >
                {t('plugins.skills')}
              </TabsTrigger>
              <TabsTrigger
                ref={activeTab === 'agents' ? initialFocusRef : undefined}
                value="agents"
              >
                {t('plugins.agents')}
              </TabsTrigger>
              <PluginManagerTabTriggersSlot
                activeTab={activeTab}
                selectedWorkspaceCwd={selectedWorkspaceCwd}
                setActiveTab={handleTabChange}
              />
            </TabsList>
          </div>
          {workspaceSelect(false)}
        </div>
      ) : null}

      <TabsContent value={activeTab} className="mt-0">
        {activeTab === 'skills' && managedSkills && !managedExtensions && (
          <p className="my-2 text-sm text-muted-foreground">
            {t('managed.creationSkillsFromSettings')}
          </p>
        )}
        {activeTab === 'extensions' ? (
          <ExtensionsManagerPage
            key={`extensions-${pageRevision}-${selectedWorkspaceCwd ?? ''}`}
            managed={managedExtensions}
            onClose={onClose}
            embedded={embedded}
            workspaceCwd={selectedWorkspaceCwd}
            workspaceControl={workspaceSelect(true)}
          />
        ) : activeTab === 'skills' && managedExtensions ? (
          <ManagedExtensionsManagerPage
            {...managedExtensions}
            view="skills"
            onClose={onClose}
          />
        ) : activeTab === 'skills' ? (
          <SkillsManagerPage
            key={`skills-${pageRevision}-${selectedWorkspaceCwd ?? ''}`}
            onClose={onClose}
            onUseSkill={onUseSkill}
            skillComposer={skillComposer}
            embedded={embedded}
            workspaceCwd={skillsWorkspace}
            workspaceControl={workspaceSelect(true)}
          />
        ) : activeTab === 'agents' ? (
          <AgentsManagerPage
            key={`agents-${pageRevision}`}
            onClose={onClose}
            embedded={embedded}
          />
        ) : activeTab === 'mcp' ? (
          managedMcp ? (
            <ManagedMcpManagerPage
              {...managedMcp}
              onOpenExtensions={
                managedExtensions
                  ? () => setActiveTab('extensions')
                  : managedMcp.onOpenExtensions
              }
            />
          ) : (
            <McpManagerPage
              key={`mcp-${pageRevision}-${selectedWorkspaceCwd ?? ''}`}
              onClose={onClose}
              embedded={embedded}
              workspaceCwd={selectedWorkspaceCwd}
              workspaceControl={workspaceSelect(true)}
            />
          )
        ) : (
          <PluginManagerCustomTabPanel
            tabId={activeTab}
            selectedWorkspaceCwd={selectedWorkspaceCwd}
            setActiveTab={handleTabChange}
            close={onClose}
            embedded={embedded}
          />
        )}
      </TabsContent>
    </Tabs>
  );
}
