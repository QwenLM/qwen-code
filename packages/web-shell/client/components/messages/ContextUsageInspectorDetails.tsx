/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import type {
  ContextUsageMemoryDetail,
  ContextUsageSkillDetail,
  ContextUsageToolDetail,
} from '../artifacts/contextUsageView';
import type { ContextInspectorTarget } from '../artifacts/contextInspectorTypes';
import { formatContextTokens as formatTokens } from '../../utils/formatTokenCount';
import styles from './ContextUsageMessage.module.css';

const DESCRIPTION_ONLY_AUTO_COLLAPSE_THRESHOLD = 5;

function sortByTokens<T extends { tokens: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => b.tokens - a.tokens);
}

function LiveDetailRow({
  name,
  tokens,
  tokenLabel,
  onOpen,
  isFilePath = false,
}: {
  name: string;
  tokens: number;
  tokenLabel: string;
  onOpen?: () => void;
  isFilePath?: boolean;
}) {
  const fileStart = isFilePath
    ? Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1
    : 0;
  return (
    <div className={styles.detailRow}>
      <span className={styles.secondary}>{'\u2514'} </span>
      {onOpen ? (
        <button
          type="button"
          className={`${styles.detailNameButton}${isFilePath ? ` ${styles.detailPathButton}` : ''}`}
          title={name}
          onClick={onOpen}
          aria-label={name}
        >
          {fileStart > 0 && (
            <span className={styles.directory}>{name.slice(0, fileStart)}</span>
          )}
          <span className={styles.filename}>{name.slice(fileStart)}</span>
        </button>
      ) : (
        <span className={styles.detailName} title={name}>
          {name}
        </span>
      )}
      <span className={styles.value}>
        {formatTokens(tokens)} {tokenLabel}
      </span>
    </div>
  );
}

interface GroupedMcpToolEntry {
  displayName: string;
  canonicalName: string;
  tokens: number;
  serverName?: string;
}

function LiveMcpDetails({
  tools,
  tokenLabel,
  onInspectTarget,
}: {
  tools: readonly ContextUsageToolDetail[];
  tokenLabel: string;
  onInspectTarget?: (target: ContextInspectorTarget) => void;
}) {
  const groups = new Map<string, GroupedMcpToolEntry[]>();
  const other: GroupedMcpToolEntry[] = [];
  for (const tool of tools) {
    const [server, name, extra] = tool.name.split('__');
    if (
      !server ||
      !name ||
      extra !== undefined ||
      server.endsWith('_') ||
      name.startsWith('_')
    ) {
      other.push({
        displayName: tool.name,
        canonicalName: tool.name,
        tokens: tool.tokens,
      });
      continue;
    }
    const items = groups.get(server) ?? [];
    items.push({
      displayName: name,
      canonicalName: tool.name,
      tokens: tool.tokens,
      serverName: server,
    });
    groups.set(server, items);
  }
  const renderEntries = (entries: readonly GroupedMcpToolEntry[]) =>
    [...entries]
      .sort((a, b) => b.tokens - a.tokens)
      .map((entry) => (
        <LiveDetailRow
          key={entry.canonicalName}
          name={entry.displayName}
          tokens={entry.tokens}
          tokenLabel={tokenLabel}
          onOpen={
            onInspectTarget
              ? () =>
                  onInspectTarget({
                    kind: 'mcp_tool',
                    name: entry.canonicalName,
                    label: entry.displayName,
                    ...(entry.serverName
                      ? { serverName: entry.serverName }
                      : {}),
                  })
              : undefined
          }
        />
      ));
  return (
    <>
      {Array.from(groups, ([server, items]) => (
        <details key={server}>
          <summary className={styles.server}>
            {server} ·{' '}
            {formatTokens(items.reduce((sum, item) => sum + item.tokens, 0))}{' '}
            {tokenLabel}
          </summary>
          {renderEntries(items)}
        </details>
      ))}
      {renderEntries(other)}
    </>
  );
}

function LiveDetailSection({
  items,
  tokenLabel,
  onOpen,
  inspectKind,
  onInspectTarget,
}: {
  items: readonly (ContextUsageToolDetail | ContextUsageMemoryDetail)[];
  tokenLabel: string;
  onOpen?: (item: ContextUsageMemoryDetail) => void;
  inspectKind?: 'builtin_tool' | 'mcp_tool' | 'auto_memory';
  onInspectTarget?: (target: ContextInspectorTarget) => void;
}) {
  const sorted = sortByTokens(items);
  if (sorted.length === 0) return null;
  return (
    <>
      {sorted.map((item) => {
        const isFile = 'absolutePath' in item && Boolean(item.absolutePath);
        const name = 'path' in item ? item.path : item.name;
        let handleOpen: (() => void) | undefined;
        if (onOpen && isFile && 'absolutePath' in item) {
          handleOpen = () => onOpen(item);
        } else if (onInspectTarget && inspectKind === 'builtin_tool') {
          handleOpen = () => onInspectTarget({ kind: 'builtin_tool', name });
        } else if (onInspectTarget && inspectKind === 'mcp_tool') {
          handleOpen = () => onInspectTarget({ kind: 'mcp_tool', name });
        } else if (
          onInspectTarget &&
          inspectKind === 'auto_memory' &&
          !isFile
        ) {
          handleOpen = () =>
            onInspectTarget({ kind: 'auto_memory', label: name });
        }
        return (
          <LiveDetailRow
            key={name}
            name={name}
            tokens={item.tokens}
            tokenLabel={tokenLabel}
            onOpen={handleOpen}
            isFilePath={isFile}
          />
        );
      })}
    </>
  );
}

function LiveSkillsSection({
  skills,
  labels,
  onInspectTarget,
}: {
  skills: readonly ContextUsageSkillDetail[];
  labels: {
    bodyLoaded: string;
    tokens: string;
    loadedGroup: string;
    descriptionGroup: string;
  };
  onInspectTarget?: (target: ContextInspectorTarget) => void;
}) {
  const sortSkills = (list: readonly ContextUsageSkillDetail[]) =>
    [...list].sort(
      (a, b) =>
        b.tokens + (b.bodyTokens ?? 0) - (a.tokens + (a.bodyTokens ?? 0)),
    );
  const hasKnownLoadedState = skills.every(
    (skill) => typeof skill.loaded === 'boolean',
  );
  const loadedSkills = sortSkills(
    skills.filter((skill) => skill.loaded === true),
  );
  const descriptionSkills = sortSkills(
    skills.filter((skill) => skill.loaded !== true),
  );
  if (loadedSkills.length === 0 && descriptionSkills.length === 0) {
    return null;
  }

  const renderSkillRow = (skill: ContextUsageSkillDetail) => (
    <div key={skill.name} className={styles.skillBlock}>
      <LiveDetailRow
        name={skill.name}
        tokens={skill.tokens}
        tokenLabel={labels.tokens}
        onOpen={
          onInspectTarget
            ? () => onInspectTarget({ kind: 'skill', name: skill.name })
            : undefined
        }
      />
      {skill.loaded && skill.bodyTokens != null && skill.bodyTokens > 0 && (
        <div className={styles.subDetailRow}>
          <span className={styles.secondary}>{'  \u2514'} </span>
          <span className={styles.bodyLoaded}>{labels.bodyLoaded}</span>
          <span className={styles.success}>
            +{formatTokens(skill.bodyTokens)} {labels.tokens}
          </span>
        </div>
      )}
    </div>
  );

  // Hosts that never report `loaded` (e.g. Managed) stay flat so we never
  // misclassify unknown loading state as "Description only".
  if (!hasKnownLoadedState) {
    return <>{sortSkills(skills).map(renderSkillRow)}</>;
  }

  const descriptionDefaultOpen =
    loadedSkills.length === 0 &&
    descriptionSkills.length <= DESCRIPTION_ONLY_AUTO_COLLAPSE_THRESHOLD;

  return (
    <>
      {loadedSkills.length > 0 && (
        <details className={styles.skillGroup} open data-skill-group="loaded">
          <summary className={styles.skillGroupSummary}>
            {labels.loadedGroup} ({loadedSkills.length})
          </summary>
          {loadedSkills.map(renderSkillRow)}
        </details>
      )}
      {descriptionSkills.length > 0 && (
        <details
          className={styles.skillGroup}
          open={descriptionDefaultOpen}
          data-skill-group="description"
        >
          <summary className={styles.skillGroupSummary}>
            {labels.descriptionGroup} ({descriptionSkills.length})
          </summary>
          {descriptionSkills.map(renderSkillRow)}
        </details>
      )}
    </>
  );
}

export interface ContextUsageLiveDetailArgs {
  compact: boolean;
  hasWorkspaceCwd: boolean;
  items?: readonly (ContextUsageToolDetail | ContextUsageMemoryDetail)[];
  skills?: readonly ContextUsageSkillDetail[];
  isMcpCategory: boolean;
  inspectKind?: 'builtin_tool' | 'mcp_tool' | 'auto_memory';
  tokenLabel: string;
  bodyLoadedLabel: string;
  loadedGroupLabel: string;
  descriptionGroupLabel: string;
  onOpenMemoryFile?: (file: ContextUsageMemoryDetail) => void;
  onInspectTarget?: (target: ContextInspectorTarget) => void;
}

export function renderContextUsageLiveDetails(
  args: ContextUsageLiveDetailArgs,
): ReactNode {
  if (args.items?.length) {
    if (args.compact && args.isMcpCategory && args.hasWorkspaceCwd) {
      return (
        <LiveMcpDetails
          tools={args.items as readonly ContextUsageToolDetail[]}
          tokenLabel={args.tokenLabel}
          onInspectTarget={args.onInspectTarget}
        />
      );
    }
    return (
      <LiveDetailSection
        items={args.items}
        tokenLabel={args.tokenLabel}
        onOpen={args.onOpenMemoryFile}
        inspectKind={args.inspectKind}
        onInspectTarget={args.onInspectTarget}
      />
    );
  }
  if (args.skills?.length) {
    return (
      <LiveSkillsSection
        skills={args.skills}
        labels={{
          bodyLoaded: args.bodyLoadedLabel,
          tokens: args.tokenLabel,
          loadedGroup: args.loadedGroupLabel,
          descriptionGroup: args.descriptionGroupLabel,
        }}
        onInspectTarget={args.onInspectTarget}
      />
    );
  }
  return undefined;
}
