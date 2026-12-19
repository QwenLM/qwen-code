/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import styles from './WebShellSidebar.module.css';

export function DeleteHint({ label }: { label: string }) {
  return <p className={styles.confirmDescription}>{label}</p>;
}
