/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { TeamAccount, TeamLogin, type TeamUser } from './TeamLogin';
import { TeamMembers } from './TeamMembers';
import { TeamModels } from './TeamModels';
import { TeamUsage } from './TeamUsage';
import { TeamWorkspaces } from './TeamWorkspaces';
import { getTeamCopy } from './team-copy';
import styles from './TeamGate.module.css';
import AppStyles from '../../App.module.css';
import {
  I18nProvider,
  languageDirection,
  type WebShellLanguage,
} from '../../i18n';
import { WebShellThemeId } from '../../themeContext';
import { useCareMode } from '../../care-mode/useCareMode';
import { useBrowserAppearance } from '../../themes/useBrowserAppearance';
import { editStyle, resolvePreset } from '../../themes/presets';
import { setMemoryDaemonToken } from '../../config/daemon';

interface TeamGateProps {
  bootstrapToken?: string;
  children: (token: string) => ReactNode;
  language: WebShellLanguage;
}

export function TeamGate(props: TeamGateProps) {
  const { theme, appearance } = useBrowserAppearance();
  const { enabled: careMode } = useCareMode();
  const presetId = resolvePreset(theme, appearance[theme]);
  const gateStyle = editStyle(
    presetId,
    appearance.overrides?.[presetId],
    careMode,
  );
  const light = theme === WebShellThemeId.Light;
  return (
    <I18nProvider language={props.language}>
      <div
        lang={props.language}
        dir={languageDirection(props.language)}
        data-web-shell-root
        data-web-shell-shadcn
        data-web-shell-gate
        data-web-shell-preset={presetId}
        data-web-shell-care-mode={careMode || undefined}
        data-web-shell-ui-font={appearance.overrides?.[presetId]?.font}
        style={gateStyle}
        className={`${styles.root} ${light ? AppStyles.themeLight : `${AppStyles.themeDark} dark`}`}
      >
        <TeamSession {...props} />
      </div>
    </I18nProvider>
  );
}

function TeamSession({ bootstrapToken, children, language }: TeamGateProps) {
  const copy = getTeamCopy(language);
  const [session, setSession] = useState<{ user: TeamUser; token: string }>();
  const [workspace, setWorkspace] = useState(false);
  const [workspaceNode, setWorkspaceNode] = useState<{
    token: string;
    node: ReactNode;
  }>();
  const [setup, setSetup] = useState(bootstrapToken);
  const logout = useCallback(() => {
    setWorkspace(false);
    setWorkspaceNode(undefined);
    setSession(undefined);
  }, []);
  useEffect(() => {
    if (!session) return;
    setMemoryDaemonToken(session.token);
    return () => setMemoryDaemonToken(undefined);
  }, [session]);
  useEffect(() => {
    if (!session) return;
    const controller = new AbortController();
    const check = async () => {
      try {
        const response = await fetch('/team/auth/me', {
          headers: { Authorization: `Bearer ${session.token}` },
          signal: controller.signal,
        });
        if (response.status === 401 && !controller.signal.aborted) logout();
      } catch {
        // A transient connection loss is not a logout.
      }
    };
    const timer = window.setInterval(() => void check(), 30000);
    window.addEventListener('focus', check);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', check);
    };
  }, [session, logout]);
  if (!session)
    return (
      <TeamLogin
        bootstrapToken={setup}
        onLogin={(user, token) => {
          setSetup(undefined);
          setSession({ user, token });
        }}
      />
    );
  const { user, token } = session;
  const admin = user.role === 'ADMIN';
  const retainWorkspace = admin && workspaceNode?.token === token;
  const showWorkspace = retainWorkspace && workspace;
  return (
    <div className={styles.page}>
      {admin && (
        <nav className={styles.nav}>
          <button
            type="button"
            aria-pressed={!workspace}
            onClick={() => setWorkspace(false)}
          >
            {copy.gate.teamAccount}
          </button>
          <button
            type="button"
            aria-pressed={workspace}
            onClick={() => {
              if (workspaceNode?.token !== token) {
                setWorkspaceNode({ token, node: children(token) });
              }
              setWorkspace(true);
            }}
          >
            {copy.gate.workspaces}
          </button>
        </nav>
      )}
      {retainWorkspace && (
        <div
          className={styles.shell}
          hidden={!showWorkspace}
          style={showWorkspace ? undefined : { display: 'none' }}
        >
          {workspaceNode.node}
        </div>
      )}
      <div
        className={styles.account}
        hidden={showWorkspace}
        style={showWorkspace ? { display: 'none' } : undefined}
      >
        <TeamAccount user={user} token={token} onLogout={logout} />
        <TeamWorkspaces admin={admin} token={token} onUnauthorized={logout} />
        {admin && <TeamMembers token={token} onUnauthorized={logout} />}
        {admin && <TeamModels token={token} onUnauthorized={logout} />}
        <TeamUsage admin={admin} token={token} onUnauthorized={logout} />
      </div>
    </div>
  );
}
