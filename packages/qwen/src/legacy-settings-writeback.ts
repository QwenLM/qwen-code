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
  providerHasModel,
  restoreModelName,
  restorePreferences,
  storeModelName,
  storePreferences,
  type LegacyMigrationScope,
  type ModelLookup,
  type SettingsRoot,
} from './legacy-settings-keys.js';
import {
  addProviders,
  dropRepeatedProviders,
  resolveProviderEnvApiKeysInMemory,
  type ProviderIds,
} from './legacy-providers.js';
import {
  applyEntryEdits,
  storeProviders,
  type ProviderWrite,
} from './legacy-providers-writeback.js';
import { createViewLookup } from './legacy-settings-migration.js';

type Path = readonly string[];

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

/** Arrays of a commented document are a subclass, which never equals an array. */
const plainSettings = (root: unknown): SettingsRoot =>
  structuredClone(toPlainJsonValue<SettingsRoot>(root));

export interface WriteBackContext {
  readonly scope: LegacyMigrationScope;
  /** Raw user settings, for project and local files. */
  readonly user?: SettingsRoot;
  /** The ids that the user file's providers keep while the process runs. */
  readonly providerIds: ProviderIds;
  /** Whether OPENAI_* variables in `env` declare a provider. */
  readonly envAuth?: boolean;
  /** Where a source looks up the keys of the user file's providers. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** The part of `providers` that a project or local file keeps as it is. */
function keepChangedProviders(
  disk: SettingsRoot,
  before: SettingsRoot,
  after: SettingsRoot,
): SettingsRoot | undefined {
  const own = isRecord(disk['providers']) ? { ...disk['providers'] } : {};
  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (isDeepStrictEqual(before[id], after[id])) continue;
    if (after[id] === undefined) delete own[id];
    else own[id] = after[id];
  }
  return Object.keys(own).length > 0 || isRecord(disk['providers'])
    ? own
    : undefined;
}

/** Whether `name`, a `provider/model`, is one of `providers`. */
function declaresModel(providers: SettingsRoot, name: string): boolean {
  return Object.entries(providers).some(
    ([id, provider]) =>
      name.startsWith(`${id}/`) &&
      isRecord(provider) &&
      providerHasModel(provider, name.slice(id.length + 1)),
  );
}

/** Follows endpoints that changed, which are part of 0.28's keys. */
function movePreferences(
  preferences: SettingsRoot,
  from: ModelLookup,
  to: ModelLookup,
): SettingsRoot {
  const result = { ...preferences };
  for (const { key, preferenceKey } of from.routes) {
    const next = to.routes.find((route) => route.key === key)?.preferenceKey;
    if (
      next !== undefined &&
      next !== preferenceKey &&
      hasOwn(result, preferenceKey) &&
      !hasOwn(result, next) &&
      !to.routes.some((route) => route.preferenceKey === preferenceKey)
    ) {
      result[next] = result[preferenceKey];
      delete result[preferenceKey];
    }
  }
  return result;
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
  context: WriteBackContext,
  mutate: (view: SettingsRoot) => boolean,
  touched: readonly Path[],
): { result: SettingsRoot; providers?: ProviderWrite } | undefined {
  const { scope, providerIds, env = process.env } = context;
  const isUser = scope === 'user';
  // The view must match what a source reads, because the kernel compares both.
  const before = structuredClone(disk);
  addProviders(before, isUser ? providerIds : undefined);
  const providersOf = ({ providers }: SettingsRoot) =>
    isRecord(providers) ? providers : {};
  const oldLookup = createViewLookup(disk, context, providersOf(before));
  addNewKeys(before, scope, oldLookup);
  if (isUser) resolveProviderEnvApiKeysInMemory(before, env);
  let result = structuredClone(before);
  if (!mutate(result)) return undefined;

  const oldProviders = providersOf(before);
  const newProviders = providersOf(result);
  let providers: ProviderWrite | undefined;
  if (isUser) {
    // Without `modelProviders`, the only 0.28 provider follows `model.name`.
    const root: SettingsRoot = {
      ...structuredClone(result),
      model: disk['model'],
    };
    if (disk['providers'] === undefined) delete root['providers'];
    else root['providers'] = structuredClone(disk['providers']);
    // It follows the auth type too, so find it by the old one.
    const authTypePath = ['security', 'auth', 'selectedType'];
    const oldType = getCommentJsonProperty(disk, authTypePath);
    const newType = getCommentJsonProperty(result, authTypePath);
    const hasNewType = newType !== undefined && newType !== oldType;
    if (hasNewType) {
      if (oldType === undefined) deleteCommentJsonProperty(root, authTypePath);
      else setCommentJsonProperty(root, authTypePath, oldType);
    }
    const namePath = ['model', 'name'];
    providers = storeProviders(
      root,
      oldProviders,
      newProviders,
      providerIds,
      // `env` can also hold a `.env` that the kernel has not loaded.
      [process.env, env],
      hasNewType ||
        getCommentJsonProperty(before, namePath) !==
          getCommentJsonProperty(result, namePath),
    );
    result = { ...(providers?.root ?? root), model: result['model'] };
    if (result['model'] === undefined) delete result['model'];
    if (hasNewType) setCommentJsonProperty(result, authTypePath, newType);
  } else {
    const kept = keepChangedProviders(disk, oldProviders, newProviders);
    if (kept) result['providers'] = kept;
    else delete result['providers'];
  }
  if (isUser) dropRepeatedProviders(result);
  // The model of an environment provider is the one the file names.
  const lookup = createViewLookup(
    { ...result, model: disk['model'] },
    context,
    newProviders,
  );

  for (const setting of movedSettingsFor(scope)) {
    const { next } = setting;
    const previous = getCommentJsonProperty(before, next);
    let value = getCommentJsonProperty(result, next);
    if (isRecord(value) && Object.keys(value).length === 0) value = undefined;
    // Still under its 0.28 key, whatever a provider edit did to the lookup.
    if (
      isDeepStrictEqual(value, previous) &&
      getCommentJsonProperty(disk, next) === undefined &&
      isDeepStrictEqual(value, setting.read(result, oldLookup))
    ) {
      removeNewKey(result, next, disk);
      continue;
    }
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
    const endpointOf = ({ routes }: ModelLookup) =>
      routes.find(({ key }) => key === name)?.baseUrl;
    const hasMoved =
      endpointOf(lookup) !== undefined &&
      endpointOf(oldLookup) !== undefined &&
      endpointOf(lookup) !== endpointOf(oldLookup);
    // An unrelated write must not replace the account the user signed in to.
    if (
      name !== oldName ||
      ((hasRoute(diskName) || hasMoved) && !isAccountType(selectedType))
    ) {
      storeModelName(result, name, current);
    } else {
      setCommentJsonProperty(result, ['model', 'name'], diskName);
      // A bare id names another model once the auth type changed. But a
      // provider edit that only drops the model leaves the name to 0.28.
      const restored = (from: ModelLookup) =>
        restoreModelName(result['model'], { ...from, selectedType });
      if (
        restored(lookup) !== name &&
        (restored(oldLookup) !== name || declaresModel(newProviders, name))
      ) {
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
      movePreferences(stored, oldLookup, lookup),
      restorePreferences(stored, oldLookup) ?? {},
      preferences,
      lookup,
    );
    setCommentJsonProperty(result, preferencesPath, next);
  }
  return { result, providers };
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

/** Writes a rewritten file into its commented document. */
function applyRewrite(
  latest: SettingsRoot,
  disk: SettingsRoot,
  { result, providers }: { result: SettingsRoot; providers?: ProviderWrite },
): boolean {
  if (providers) {
    // An array set as a whole loses the comments inside its entries.
    applyEntryEdits(latest, providers.edits, (entry, next) =>
      applyDiff(editorFor(entry), plainSettings(entry), next),
    );
  }
  applyDiff(editorFor(latest), plainSettings(latest), result);
  return !isDeepStrictEqual(plainSettings(latest), disk);
}

/** Lets the running session keep the ids of the providers it just saved. */
function commitProviders(
  providers: ProviderWrite | undefined,
  { providerIds }: WriteBackContext,
): void {
  if (!providers) return;
  for (const [route, id] of providers.ids) providerIds.set(route, id);
}

/** Write-back for `SettingsFileSource.mutate`; call `commit` once saved. */
export function writeBackMutation(
  mutation: SettingsFileMutation,
  context: WriteBackContext,
): { mutation: SettingsFileMutation; commit(): void } {
  let providers: ProviderWrite | undefined;
  return {
    mutation: (latest) => {
      const disk = plainSettings(latest);
      const written = rewrite(disk, context, mutation, []);
      providers = written?.providers;
      return written !== undefined && applyRewrite(latest, disk, written);
    },
    commit: () => commitProviders(providers, context),
  };
}

type SettingsEdit = (editor: SettingsMutationEditor) => void;

/**
 * Write-back for `LoadedSettings.mutateScope`. Its editor can only replace the
 * arrays of `modelProviders`, which drops comments. So when providers change,
 * `edit` does nothing and `needsFile` is true: run `file` on the document
 * itself, `commit`, and let the kernel read the result back with `refresh`.
 */
export function writeBackEdit(
  mutation: SettingsEdit,
  context: WriteBackContext,
): {
  edit: SettingsEdit;
  needsFile(): boolean;
  file: SettingsFileMutation;
  commit(): void;
  refresh: SettingsEdit;
} {
  const touched: Path[] = [];
  const mutate = (view: SettingsRoot) => {
    touched.length = 0;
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
  };
  // The kernel refreshes only the paths its editor saw, and the mutation
  // named the new keys. An update to the same value changes nothing on disk.
  const refresh: SettingsEdit = (editor) => {
    for (const path of touched) editor.update(path, (current) => current);
  };
  let providers: ProviderWrite | undefined;
  let needsFile = false;
  return {
    edit: (editor) => {
      const disk = plainSettings(editor.get([]));
      const written = rewrite(disk, context, mutate, touched)!;
      needsFile = written.providers !== undefined;
      if (needsFile) return;
      applyDiff(editor, disk, written.result);
      refresh(editor);
    },
    needsFile: () => needsFile,
    file: (latest) => {
      const disk = plainSettings(latest);
      const written = rewrite(disk, context, mutate, touched)!;
      providers = written.providers;
      return applyRewrite(latest, disk, written);
    },
    commit: () => commitProviders(providers, context),
    refresh: (editor) => {
      refresh(editor);
      // Storing a provider can change these along.
      for (const path of [
        ['providers'],
        ['modelProviders'],
        ['providerProtocol'],
        ['env'],
        ['fastModel'],
        ['compactionModel'],
        ['model'],
        ['security', 'auth'],
      ]) {
        editor.update(path, (current) => current);
      }
    },
  };
}
