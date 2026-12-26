/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isDeepStrictEqual } from 'node:util';
import {
  deleteCommentJsonProperty,
  getCommentJsonProperty,
  setCommentJsonProperty,
  toPlainJsonValue,
  type CommentJsonPath,
  type SettingsFileMutation,
  type SettingsMutationEditor,
} from '@qwen-code/resource';
import {
  addNewKeys,
  hasOwn,
  isAccountType,
  isRecord,
  movedSettingsFor,
  restoreModelName,
  restorePreferences,
  storeModelName,
  storePreferences,
  type LegacyMigrationScope,
  type ModelLookup,
  type SettingsRoot,
} from './legacy-settings-keys.js';

type Path = readonly string[];
/** Builds the lookup from the raw content of the file being written. */
type CreateLookup = (disk: SettingsRoot) => ModelLookup;

const segments = (path: CommentJsonPath): Path =>
  typeof path === 'string' ? path.split('.') : path;

const overlaps = (a: Path, b: Path): boolean =>
  a.slice(0, b.length).every((key, index) => key === b[index]);

/** Removes `path` and the containers the file itself does not have. */
function removeNewKey(
  root: SettingsRoot,
  path: Path,
  disk: SettingsRoot,
): void {
  deleteCommentJsonProperty(root, path);
  for (let end = path.length - 1; end > 0; end -= 1) {
    const container = path.slice(0, end);
    const value = getCommentJsonProperty(root, container);
    if (
      !isRecord(value) ||
      Object.keys(value).length > 0 ||
      getCommentJsonProperty(disk, container) !== undefined
    ) {
      return;
    }
    deleteCommentJsonProperty(root, container);
  }
}

/**
 * Runs `mutate` on the settings as the kernel sees them and returns what the
 * file should hold: settings that 0.28 has too go under its key, unless 0.28
 * cannot express the value. A pair the mutation did not touch only loses a new
 * key that repeats the 0.28 one. Returns undefined when `mutate` returns false.
 *
 * `disk` is the plain content of the file, so nothing that is only resolved in
 * memory (`${VAR}`, environment auth, `-m`) can end up in the result.
 */
function rewrite(
  disk: SettingsRoot,
  scope: LegacyMigrationScope,
  createLookup: CreateLookup,
  mutate: (view: SettingsRoot) => boolean,
  touched: readonly Path[],
): SettingsRoot | undefined {
  const lookup = createLookup(disk);
  const before = structuredClone(disk);
  addNewKeys(before, scope, lookup);
  let result = structuredClone(before);
  if (!mutate(result)) return undefined;

  for (const setting of movedSettingsFor(scope)) {
    const { next } = setting;
    const previous = getCommentJsonProperty(before, next);
    let value = getCommentJsonProperty(result, next);
    if (isRecord(value) && Object.keys(value).length === 0) value = undefined;
    const legacy = setting.read(result, lookup);
    if (
      value !== undefined &&
      isDeepStrictEqual(value, previous) &&
      setting.present(result) &&
      !isDeepStrictEqual(value, legacy) &&
      !touched.some((path) => overlaps(path, next))
    ) {
      continue;
    }
    if (value === undefined) {
      if (previous === undefined) continue;
      if (legacy !== undefined) setting.clear(result);
    } else if (!isDeepStrictEqual(value, legacy)) {
      const trial = structuredClone(result);
      setting.write(trial, value, lookup);
      if (!isDeepStrictEqual(value, setting.read(trial, lookup))) continue;
      result = trial;
    }
    removeNewKey(result, next, disk);
  }

  const diskName = getCommentJsonProperty(disk, ['model', 'name']);
  const oldName = getCommentJsonProperty(before, ['model', 'name']);
  const name = getCommentJsonProperty(result, ['model', 'name']);
  if (typeof name === 'string') {
    const ownType = getCommentJsonProperty(result, [
      'security',
      'auth',
      'selectedType',
    ]);
    const selectedType =
      scope === 'user' ? ownType : (ownType ?? lookup.selectedType);
    const current = { ...lookup, selectedType };
    const hasRoute = (model: unknown) =>
      lookup.routes.some(({ key }) => key === model);
    // An unrelated write must not replace the account the user signed in to.
    if (
      name !== oldName ||
      (hasRoute(diskName) && !isAccountType(selectedType))
    ) {
      storeModelName(result, name, current);
    } else {
      setCommentJsonProperty(result, ['model', 'name'], diskName);
      // A bare id names another model once the auth type changed.
      if (restoreModelName(result['model'], current) !== name) {
        setCommentJsonProperty(result, ['model', 'name'], name);
        deleteCommentJsonProperty(result, ['model', 'baseUrl']);
      }
    }
  } else if (oldName !== undefined) {
    deleteCommentJsonProperty(result, ['model', 'baseUrl']);
  }

  const preferencesPath = ['model', 'preferences'];
  const diskPreferences = getCommentJsonProperty(disk, preferencesPath);
  const preferences = getCommentJsonProperty(result, preferencesPath);
  if (isRecord(preferences)) {
    const stored = isRecord(diskPreferences) ? diskPreferences : {};
    const next = storePreferences(
      stored,
      restorePreferences(stored, lookup) ?? {},
      preferences,
      lookup,
    );
    setCommentJsonProperty(result, preferencesPath, next);
  }
  return result;
}

type DiffTarget = Pick<SettingsMutationEditor, 'set' | 'delete'>;

/** Applies only what differs, so everything else keeps its comments. */
function applyDiff(
  target: DiffTarget,
  from: SettingsRoot,
  to: SettingsRoot,
  parent: Path = [],
): boolean {
  let changed = false;
  for (const key of new Set([...Object.keys(from), ...Object.keys(to)])) {
    const path = [...parent, key];
    const previous = hasOwn(from, key) ? from[key] : undefined;
    const value = hasOwn(to, key) ? to[key] : undefined;
    if (isDeepStrictEqual(previous, value)) continue;
    if (value === undefined) {
      changed = target.delete(path) || changed;
    } else if (isRecord(previous) && isRecord(value)) {
      changed = applyDiff(target, previous, value, path) || changed;
    } else {
      changed = target.set(path, value) || changed;
    }
  }
  return changed;
}

const editorFor = (root: SettingsRoot): SettingsMutationEditor => ({
  get: (path) => toPlainJsonValue(getCommentJsonProperty(root, path)),
  set: (path, value) => setCommentJsonProperty(root, path, value),
  delete: (path) => deleteCommentJsonProperty(root, path),
  update: (path, updater) => {
    const next = updater(toPlainJsonValue(getCommentJsonProperty(root, path)));
    return next === undefined
      ? deleteCommentJsonProperty(root, path)
      : setCommentJsonProperty(root, path, next);
  },
});

/** Write-back for `SettingsFileSource.mutate`. */
export function writeBackMutation(
  mutation: SettingsFileMutation,
  scope: LegacyMigrationScope,
  createLookup: CreateLookup,
): SettingsFileMutation {
  return (latest) => {
    const disk = toPlainJsonValue<SettingsRoot>(latest);
    const result = rewrite(disk, scope, createLookup, mutation, []);
    return result !== undefined && applyDiff(editorFor(latest), disk, result);
  };
}

/** Write-back for `LoadedSettings.mutateScope`. */
export function writeBackEdit(
  mutation: (editor: SettingsMutationEditor) => void,
  scope: LegacyMigrationScope,
  createLookup: CreateLookup,
): (editor: SettingsMutationEditor) => void {
  return (editor) => {
    const disk = editor.get([]) as SettingsRoot;
    const touched: Path[] = [];
    const result = rewrite(
      disk,
      scope,
      createLookup,
      (view) => {
        const inner = editorFor(view);
        const touch = (path: CommentJsonPath) => touched.push(segments(path));
        mutation({
          get: inner.get,
          set: (path, value) => {
            touch(path);
            return inner.set(path, value);
          },
          delete: (path) => {
            touch(path);
            return inner.delete(path);
          },
          update: (path, updater) => {
            touch(path);
            return inner.update(path, updater);
          },
        });
        return true;
      },
      touched,
    )!;
    applyDiff(editor, disk, result);
    // The kernel refreshes only the paths its editor saw, and the mutation
    // named the new keys. An update to the same value changes nothing on disk.
    for (const path of touched) editor.update(path, (current) => current);
  };
}
