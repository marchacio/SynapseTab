import { SynapseApiClient } from './api.js';
import { reconcile } from './diff.js';
import {
  WorkspaceManager,
  StoredWorkspace,
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_NAME,
  isSafeWebUrl,
} from './workspaces.js';
import { exportToStgFormat, importFromStgFormat } from './stg-adapter.js';
import { exportToSynapseFormat, importFromSynapseFormat, sanitizeTabUrl } from './backup-format.js';
import { initContextMenus, setupContextMenus } from './menus.js';
import { updateActionIcon } from './action-icon.js';
import {
  determineSyncAction,
  isNonSyncUrl,
  evaluateSessionMissingTabs,
  LocalTabSummary,
  resolveLastSyncedVersion,
  computeNextPushVersion,
  evaluateManualPull,
  evaluateManualPush,
  evaluateEnableAutoSync,
} from './sync-action.js';
import {
  SynapseSettings,
  SyncStatus,
  SyncPayload,
  TabItem,
  Workspace,
  DebugLogLevel,
  DebugLogEntry,
  DebugDiagnostics,
  LocalVersionState,
  PullNowResponse,
  PushNowResponse,
  SetAutoSyncResponse,
  AutoSyncConflictResolution,
} from './types.js';

export const DEFAULT_DEBOUNCE_DELAY_MS = 3000;
const DEFAULT_SETTINGS: SynapseSettings = {
  backendUrl: 'http://localhost:8080',
  syncSecret: 'synapse_dev_secret_123',
  userId: 'default',
  clientId: `firefox-${crypto.randomUUID().slice(0, 8)}`,
  pollIntervalSeconds: 15,
  debounceDelayMs: DEFAULT_DEBOUNCE_DELAY_MS,
  autoSync: true,
};

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let remoteDiffLockCount = 0;
let hasCompletedInitialPull = false;
let memorySessionActive = false;
let listenersRegistered = false;

let syncQueue: Promise<void> = Promise.resolve();

function enqueueSyncOperation<T>(op: () => Promise<T>): Promise<T> {
  const next = syncQueue.then(op, op);
  syncQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function acquireRemoteDiffLock(): void {
  remoteDiffLockCount++;
}

async function releaseRemoteDiffLock(
  delayMs: number = 0,
  onReleased?: () => void | Promise<void>
): Promise<void> {
  if (delayMs > 0) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, delayMs);
    });
  }

  remoteDiffLockCount = Math.max(0, remoteDiffLockCount - 1);

  if (onReleased) {
    try {
      await onReleased();
    } catch (err) {
      console.warn('[SynapseTab] Error in lock release callback:', err);
    }
  }
}

async function isBrowserSessionActive(): Promise<boolean> {
  try {
    if (typeof browser !== 'undefined' && browser.storage?.session) {
      const data = await browser.storage.session.get('synapse_session_active');
      if (typeof data?.synapse_session_active === 'boolean') {
        return data.synapse_session_active;
      }
    }
  } catch { }
  return memorySessionActive;
}

async function markBrowserSessionActive(): Promise<void> {
  memorySessionActive = true;
  try {
    if (typeof browser !== 'undefined' && browser.storage?.session) {
      await browser.storage.session.set({ synapse_session_active: true });
    }
  } catch { }
}

let currentStatus: SyncStatus = {
  state: 'idle',
  lastSyncTime: null,
  errorMessage: null,
  autoSync: true,
  hasLocalChanges: false,
};

const MAX_DEBUG_LOGS = 250;
const DEBUG_LOG_FLUSH_DELAY_MS = 2000;
let debugLogs: DebugLogEntry[] = [];
let debugLogFlushTimer: ReturnType<typeof setTimeout> | null = null;
const serviceStartTime = Date.now();
let currentTabCount = 0;
let lastLoggedTabCount = 0;
const knownNonSyncTabIds = new Set<number>();

function redactUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    }
    return `${parsed.protocol}//[redacted]`;
  } catch {
    return rawUrl.split('?')[0].split('#')[0];
  }
}

function sanitizeLogString(input: string): string {
  const firstLine = input.includes('\n    at ') ? input.split('\n')[0] : input;
  return firstLine.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => redactUrlForLog(match));
}

function sanitizeDebugDetails(details: any): any {
  if (details === undefined || details === null) return details;
  if (details instanceof Error) {
    return { name: details.name, message: sanitizeLogString(details.message || 'Error') };
  }
  if (typeof details === 'string') {
    return sanitizeLogString(details);
  }
  if (Array.isArray(details)) {
    return details.map((item) => sanitizeDebugDetails(item));
  }
  if (typeof details === 'object') {
    const out: Record<string, any> = {};
    for (const key of Object.keys(details)) {
      if (key === 'stack' || key === 'syncSecret') continue;
      out[key] = sanitizeDebugDetails(details[key]);
    }
    return out;
  }
  return details;
}

function scheduleDebugLogFlush(): void {
  if (debugLogFlushTimer) return;
  debugLogFlushTimer = setTimeout(() => {
    debugLogFlushTimer = null;
    browser.storage.local.set({ debug_logs: debugLogs }).catch(() => {});
  }, DEBUG_LOG_FLUSH_DELAY_MS);
}

async function flushDebugLogs(): Promise<void> {
  if (debugLogFlushTimer) {
    clearTimeout(debugLogFlushTimer);
    debugLogFlushTimer = null;
  }
  await browser.storage.local.set({ debug_logs: debugLogs }).catch(() => {});
}

async function loadStoredLogs(): Promise<void> {
  try {
    const data = await browser.storage.local.get(['debug_logs']);
    if (Array.isArray(data.debug_logs)) {
      debugLogs = data.debug_logs.slice(-MAX_DEBUG_LOGS);
    }
  } catch { }
}

async function refreshTabCount(): Promise<void> {
  try {
    const existingTabs = await browser.tabs.query({});
    currentTabCount = existingTabs.length;
    for (const t of existingTabs) {
      if (t.id !== undefined && isNonSyncUrl(t.url)) {
        knownNonSyncTabIds.add(t.id);
      }
    }
  } catch { }
}

function addDebugLog(
  level: DebugLogLevel,
  category: string,
  message: string,
  details?: any
): void {
  const tabDelta = currentTabCount - lastLoggedTabCount;
  const tabDeltaFormatted = tabDelta > 0 ? `+${tabDelta}` : `${tabDelta}`;
  const tabCountInfo = {
    current: currentTabCount,
    previous: lastLoggedTabCount,
    delta: tabDeltaFormatted,
  };
  lastLoggedTabCount = currentTabCount;

  const sanitizedMessage = sanitizeLogString(message);
  const sanitizedDetails = sanitizeDebugDetails(details);

  let mergedDetails: any;
  if (sanitizedDetails !== undefined && typeof sanitizedDetails === 'object' && sanitizedDetails !== null && !Array.isArray(sanitizedDetails)) {
    mergedDetails = { ...sanitizedDetails, tabCountChange: tabCountInfo };
  } else if (sanitizedDetails !== undefined) {
    mergedDetails = { payload: sanitizedDetails, tabCountChange: tabCountInfo };
  } else {
    mergedDetails = { tabCountChange: tabCountInfo };
  }

  const entry: DebugLogEntry = {
    id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: Date.now(),
    level,
    category,
    message: sanitizedMessage,
    details: JSON.stringify(mergedDetails, null, 2),
  };

  debugLogs.push(entry);
  if (debugLogs.length > MAX_DEBUG_LOGS) {
    debugLogs = debugLogs.slice(-MAX_DEBUG_LOGS);
  }

  scheduleDebugLogFlush();

  const prefix = `[SynapseTab ${level.toUpperCase()}][${category}][tabs: ${tabCountInfo.current} (${tabCountInfo.delta})]`;
  if (level === 'error') {
    console.error(prefix, sanitizedMessage, mergedDetails);
  } else if (level === 'warn') {
    console.warn(prefix, sanitizedMessage, mergedDetails);
  } else {
    console.log(prefix, sanitizedMessage, mergedDetails);
  }
}

async function getDebugDiagnostics(): Promise<DebugDiagnostics> {
  const [settings, localVer, wsState, allTabs] = await Promise.all([
    loadSettings(),
    getLocalVersionState(),
    WorkspaceManager.getWorkspacesAndActiveId(),
    browser.tabs.query({ currentWindow: true }),
  ]);

  const redactedSettings: SynapseSettings = {
    ...settings,
    syncSecret: '',
  };

  return {
    status: currentStatus,
    localVersionState: localVer,
    settings: redactedSettings,
    activeWorkspaceId: wsState.activeWorkspaceId,
    workspacesCount: wsState.workspaces.length,
    tabsCount: allTabs.length,
    uptimeSeconds: Math.floor((Date.now() - serviceStartTime) / 1000),
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'Firefox',
  };
}

let cachedSettings: SynapseSettings | null = null;
let cachedLocalVersionState: LocalVersionState | null = null;

function isAutoSyncEnabled(settings: SynapseSettings): boolean {
  return settings.autoSync !== false;
}

async function saveAutoSyncSetting(enabled: boolean): Promise<SynapseSettings> {
  const current = await loadSettings();
  const updated: SynapseSettings = { ...current, autoSync: enabled };
  cachedSettings = updated;
  await browser.storage.local.set({ settings: updated });
  return updated;
}

async function getLocalVersionState(): Promise<LocalVersionState> {
  if (cachedLocalVersionState) {
    return { ...cachedLocalVersionState };
  }
  const data = await browser.storage.local.get(['local_version_state']);
  if (data.local_version_state) {
    const existing = data.local_version_state;
    const version = existing.version ?? 0;
    const hasLocalChanges = Boolean(existing.hasLocalChanges);
    const normalized: LocalVersionState = {
      version,
      updatedAt: existing.updatedAt ?? 0,
      hasLocalChanges,
      initialSyncCompleted: existing.initialSyncCompleted ?? (
        version > 0 || (existing.updatedAt ?? 0) > 0
      ),
      lastSyncedVersion: resolveLastSyncedVersion({
        version,
        hasLocalChanges,
        lastSyncedVersion: existing.lastSyncedVersion,
      }),
    };
    cachedLocalVersionState = normalized;
    return { ...normalized };
  }
  const initial: LocalVersionState = {
    version: 0,
    updatedAt: 0,
    hasLocalChanges: false,
    initialSyncCompleted: false,
    lastSyncedVersion: 0,
  };
  cachedLocalVersionState = initial;
  await browser.storage.local.set({ local_version_state: initial });
  return { ...initial };
}

async function setLocalVersionState(state: Partial<LocalVersionState>): Promise<void> {
  const current = await getLocalVersionState();
  const merged: LocalVersionState = { ...current, ...state };
  const updated: LocalVersionState = {
    ...merged,
    lastSyncedVersion: resolveLastSyncedVersion({
      version: merged.version,
      hasLocalChanges: merged.hasLocalChanges,
      lastSyncedVersion: state.lastSyncedVersion !== undefined ? state.lastSyncedVersion : merged.lastSyncedVersion,
    }),
  };
  cachedLocalVersionState = updated;
  await browser.storage.local.set({ local_version_state: updated });
}

/**
 * Loads extension configuration from local storage (with in-memory caching).
 */
async function loadSettings(): Promise<SynapseSettings> {
  if (cachedSettings) {
    return { ...cachedSettings };
  }
  const data = await browser.storage.local.get(['settings']);
  if (data.settings) {
    const normalized: SynapseSettings = {
      ...DEFAULT_SETTINGS,
      ...data.settings,
      userId: data.settings.userId || 'default',
      debounceDelayMs: typeof data.settings.debounceDelayMs === 'number' && data.settings.debounceDelayMs >= 100
        ? data.settings.debounceDelayMs
        : DEFAULT_DEBOUNCE_DELAY_MS,
      autoSync: data.settings.autoSync !== false,
    };
    cachedSettings = normalized;
    return { ...normalized };
  }
  cachedSettings = { ...DEFAULT_SETTINGS };
  await browser.storage.local.set({ settings: cachedSettings });
  return { ...cachedSettings };
}

/**
 * Updates internal sync status and informs popup.
 */
async function updateStatus(statusUpdate: Partial<SyncStatus>): Promise<void> {
  const autoSync = statusUpdate.autoSync ?? currentStatus.autoSync ?? (cachedSettings ? isAutoSyncEnabled(cachedSettings) : true);
  const hasLocalChanges =
    statusUpdate.hasLocalChanges ??
    currentStatus.hasLocalChanges ??
    (cachedLocalVersionState ? cachedLocalVersionState.hasLocalChanges : false);

  currentStatus = {
    ...currentStatus,
    ...statusUpdate,
    autoSync,
    hasLocalChanges,
  };
  await browser.storage.local.set({ sync_status: currentStatus });
}

/**
 * Increments the local version and marks that unpushed changes exist.
 * Ensures the version is bumped and persisted immediately, even when offline.
 */
async function recordLocalChange(): Promise<number> {
  const versionState = await getLocalVersionState();
  if (versionState.hasLocalChanges) {
    return Math.max(versionState.version, 1);
  }
  const nextVersion = versionState.version + 1;
  const now = Math.floor(Date.now() / 1000);

  await setLocalVersionState({
    version: nextVersion,
    updatedAt: now,
    hasLocalChanges: true,
  });
  return nextVersion;
}

/**
 * Emits local state to the backend after the configured debounce delay.
 * In Manual Sync mode, records local changes without scheduling a push.
 * Sets status to 'pending' while waiting for debounce in Auto-Sync mode.
 */
async function triggerPushSync(): Promise<void> {
  if (remoteDiffLockCount > 0 || !hasCompletedInitialPull) {
    return;
  }

  const settings = await loadSettings();
  if (!isAutoSyncEnabled(settings)) {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    await recordLocalChange();
    await updateStatus({
      state: 'manual',
      autoSync: false,
      hasLocalChanges: true,
      errorMessage: null,
    });
    return;
  }

  const versionState = await getLocalVersionState();
  const alreadyPending = currentStatus.state === 'pending' && versionState.hasLocalChanges;

  if (!alreadyPending) {
    await recordLocalChange();
    await updateStatus({
      state: 'pending',
      autoSync: true,
      hasLocalChanges: true,
      errorMessage: null,
    });
  }

  if (debounceTimer) {
    clearTimeout(debounceTimer);
  }

  const delay = typeof settings.debounceDelayMs === 'number' && settings.debounceDelayMs >= 100
    ? settings.debounceDelayMs
    : DEFAULT_DEBOUNCE_DELAY_MS;

  debounceTimer = setTimeout(async () => {
    debounceTimer = null;
    await pushSync();
  }, delay);
}

/**
 * Pushes immediately in Auto-Sync mode, or marks local changes in Manual Sync mode.
 */
async function maybeAutoPush(): Promise<void> {
  const settings = await loadSettings();
  if (!isAutoSyncEnabled(settings)) {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    await updateStatus({
      state: 'manual',
      autoSync: false,
      hasLocalChanges: true,
      errorMessage: null,
    });
    return;
  }
  await pushSync();
}

/**
 * Executes local state push to backend (single-flight queued via pushSync).
 */
async function executePushSync(forceIncrement = false, explicitTargetVersion?: number): Promise<void> {
  if (remoteDiffLockCount > 0) return;

  let versionToPush = 1;
  let updatedAtToPush = Math.floor(Date.now() / 1000);

  try {
    const [settings, versionState] = await Promise.all([
      loadSettings(),
      getLocalVersionState(),
    ]);
    const autoSyncEnabled = isAutoSyncEnabled(settings);

    await updateStatus({
      state: 'syncing',
      autoSync: autoSyncEnabled,
      errorMessage: null,
    });

    versionToPush = versionState.version;
    updatedAtToPush = versionState.updatedAt || Math.floor(Date.now() / 1000);

    if (typeof explicitTargetVersion === 'number' && Number.isFinite(explicitTargetVersion) && explicitTargetVersion >= 1) {
      versionToPush = explicitTargetVersion;
      updatedAtToPush = Math.floor(Date.now() / 1000);
      await setLocalVersionState({
        version: versionToPush,
        updatedAt: updatedAtToPush,
        hasLocalChanges: true,
      });
    } else if (forceIncrement) {
      versionToPush = versionState.version + 1;
      updatedAtToPush = Math.floor(Date.now() / 1000);
      await setLocalVersionState({
        version: versionToPush,
        updatedAt: updatedAtToPush,
        hasLocalChanges: true,
      });
    } else if (versionToPush === 0) {
      versionToPush = 1;
      updatedAtToPush = Math.floor(Date.now() / 1000);
      await setLocalVersionState({
        version: versionToPush,
        updatedAt: updatedAtToPush,
        hasLocalChanges: true,
      });
    }

    const localState = await WorkspaceManager.captureLocalState(
      settings.clientId,
      versionToPush,
      updatedAtToPush
    );

    const totalTabs = localState.workspaces.reduce((acc, ws) => acc + (ws.tabs?.length || 0), 0);
    if (totalTabs === 0) {
      console.warn('[SynapseTab] Aborting pushSync: total tab count across all workspaces is 0. Window is closing or empty.');
      addDebugLog('warn', 'sync', 'Aborted pushSync: total tab count across all workspaces is 0 (window closing or empty).');
      await updateStatus({
        state: autoSyncEnabled ? 'idle' : 'manual',
        autoSync: autoSyncEnabled,
        errorMessage: null,
      });
      return;
    }

    const pushRes = await SynapseApiClient.pushLocalState(settings, localState);
    const confirmedVersion = pushRes.version ?? versionToPush;
    const confirmedUpdatedAt = pushRes.updated_at ?? updatedAtToPush;

    await setLocalVersionState({
      version: confirmedVersion,
      updatedAt: confirmedUpdatedAt,
      hasLocalChanges: false,
      initialSyncCompleted: true,
      lastSyncedVersion: confirmedVersion,
    });

    await updateStatus({
      state: autoSyncEnabled ? 'synced' : 'manual',
      autoSync: autoSyncEnabled,
      hasLocalChanges: false,
      lastSyncTime: Date.now(),
      errorMessage: null,
    });
    addDebugLog('sync', 'push', `Local state pushed successfully (v${confirmedVersion}).`, {
      version: confirmedVersion,
      updatedAt: confirmedUpdatedAt,
    });
  } catch (err: any) {
    // If push failed (e.g. offline NetworkError), ensure the bumped version and unpushed state remain persisted locally
    await setLocalVersionState({
      version: versionToPush,
      updatedAt: updatedAtToPush,
      hasLocalChanges: true,
    });
    const settings = await loadSettings().catch(() => null);
    addDebugLog('error', 'push', `Push sync failed: ${err?.message || String(err)}`);
    await updateStatus({
      state: 'error',
      autoSync: settings ? isAutoSyncEnabled(settings) : currentStatus.autoSync,
      hasLocalChanges: true,
      errorMessage: err?.message || 'Push sync failed',
    });
  }
}

/**
 * Queued pushSync wrapper ensuring serialized execution.
 */
function pushSync(forceIncrement = false, explicitTargetVersion?: number): Promise<void> {
  return enqueueSyncOperation(() => executePushSync(forceIncrement, explicitTargetVersion));
}

/**
 * Executes remote pull and reconciliation (single-flight queued via pullSync).
 */
async function executePullSync(_isInitial: boolean = false, preloadedRemoteState?: SyncPayload): Promise<void> {
  if (remoteDiffLockCount > 0) return;

  try {
    const settings = await loadSettings();
    const autoSyncEnabled = isAutoSyncEnabled(settings);
    const remoteState = preloadedRemoteState ?? (await SynapseApiClient.fetchRemoteState(settings));

    if (!remoteState) {
      // Nothing remote yet, push initial local snapshot within the same queued slot
      await executePushSync();
      return;
    }

    const localState = await WorkspaceManager.captureLocalState(settings.clientId);

    // Compute execution plan
    const plan = reconcile(localState, remoteState);

    // If the plan has no changes, still record version and return
    const hasChanges =
      plan.tabsToCreate.length > 0 ||
      plan.tabsToClose.length > 0 ||
      plan.tabsToUpdate.length > 0 ||
      plan.tabsToMove.length > 0 ||
      plan.workspacesToCreate.length > 0 ||
      plan.workspacesToUpdate.length > 0 ||
      plan.workspacesToRemove.length > 0 ||
      (plan.activeWorkspaceId && plan.activeWorkspaceId !== localState.active_workspace_id);

    if (hasChanges) {
      // Apply plan with lock to avoid listener loops
      acquireRemoteDiffLock();
      try {
        await WorkspaceManager.applyExecutionPlan(plan);
      } finally {
        // Allow tab events and DOM to settle before releasing lock
        await releaseRemoteDiffLock(600);
        await refreshTabCount();
      }
    }

    const pulledVersion = remoteState.version ?? 1;
    // Update local version tracking to match pulled remote state
    await setLocalVersionState({
      version: pulledVersion,
      updatedAt: remoteState.updated_at,
      hasLocalChanges: false,
      initialSyncCompleted: true,
      lastSyncedVersion: pulledVersion,
    });

    await updateStatus({
      state: autoSyncEnabled ? 'synced' : 'manual',
      autoSync: autoSyncEnabled,
      hasLocalChanges: false,
      lastSyncTime: Date.now(),
      errorMessage: null,
    });
    addDebugLog(
      'sync',
      'pull',
      `Remote reconciliation applied successfully (v${remoteState.version ?? remoteState.updated_at}).`,
      { version: remoteState.version, updatedAt: remoteState.updated_at }
    );
  } catch (err: any) {
    addDebugLog('error', 'pull', `Pull sync failed: ${err?.message || String(err)}`);
    const settings = await loadSettings().catch(() => null);
    await updateStatus({
      state: 'error',
      autoSync: settings ? isAutoSyncEnabled(settings) : currentStatus.autoSync,
      errorMessage: err?.message || 'Pull sync failed',
    });
    throw err;
  }
}

/**
 * Queued pullSync wrapper ensuring serialized execution.
 */
function pullSync(isInitial: boolean = false, preloadedRemoteState?: SyncPayload): Promise<void> {
  return enqueueSyncOperation(() => executePullSync(isInitial, preloadedRemoteState));
}

/**
 * Register tab event listeners with DEBOUNCE_DELAY_MS debounce.
 * Only pushes changes when user interacts with tabs; never pulls automatically.
 * Ignores internal, empty, settings, and extension pages (about:*, moz-extension://*, etc.).
 */
function setupTabListeners(): void {
  const onTabChange = () => {
    if (hasCompletedInitialPull && remoteDiffLockCount === 0) {
      triggerPushSync();
    }
  };

  browser.tabs.onCreated.addListener(async (tab) => {
    if (!hasCompletedInitialPull || remoteDiffLockCount > 0) {
      return;
    }
    currentTabCount++;
    if (tab.id !== undefined) {
      await WorkspaceManager.getOrAssignTabUuid(tab.id);
      const activeWs = await WorkspaceManager.getActiveWorkspaceId();
      await WorkspaceManager.setTabWorkspaceId(tab.id, activeWs);

      if (isNonSyncUrl(tab.url)) {
        knownNonSyncTabIds.add(tab.id);
        addDebugLog('info', 'tabs', `Ignored tab creation for non-sync URL`);
      } else {
        knownNonSyncTabIds.delete(tab.id);
        addDebugLog('info', 'tabs', `Tab created with syncable URL`);
        onTabChange();
      }
    }
  });

  browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (!hasCompletedInitialPull || remoteDiffLockCount > 0) {
      return;
    }

    const effectiveUrl = changeInfo.url || tab?.url;

    if (isNonSyncUrl(effectiveUrl)) {
      knownNonSyncTabIds.add(tabId);
      return;
    }

    knownNonSyncTabIds.delete(tabId);

    // Only react to significant user/content updates (url, meaningful title change, pinned)
    if (changeInfo.url || (changeInfo.title && changeInfo.title !== 'New Tab') || changeInfo.pinned !== undefined) {
      const safeUrlForLog = effectiveUrl ? redactUrlForLog(effectiveUrl) : 'page';
      addDebugLog('info', 'tabs', `Tab updated: ${safeUrlForLog} [Tab #${tabId}]`);
      onTabChange();
    }
  });

  browser.tabs.onRemoved.addListener((tabId, removeInfo) => {
    currentTabCount = Math.max(0, currentTabCount - 1);
    WorkspaceManager.clearTabCache(tabId);
    const wasKnownNonSync = knownNonSyncTabIds.has(tabId);
    knownNonSyncTabIds.delete(tabId);

    if (currentTabCount === 0) {
      knownNonSyncTabIds.clear();
      WorkspaceManager.clearTabCache();
    }

    if (!hasCompletedInitialPull || remoteDiffLockCount > 0) {
      return;
    }

    if (removeInfo && removeInfo.isWindowClosing) {
      // Entire window is closing (Firefox exiting or closing window). Cancel debounce timer!
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      return;
    }

    if (currentTabCount === 0) {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      return;
    }

    if (wasKnownNonSync) {
      addDebugLog('info', 'tabs', `Ignored tab removal for non-sync page [Tab #${tabId}]`);
      return;
    }

    addDebugLog('info', 'tabs', `Tab closed [Tab #${tabId}]`);
    onTabChange();
  });

  browser.tabs.onMoved.addListener((tabId, _moveInfo) => {
    if (!hasCompletedInitialPull || remoteDiffLockCount > 0) {
      return;
    }
    if (knownNonSyncTabIds.has(tabId)) {
      return;
    }
    onTabChange();
  });

  browser.tabs.onActivated.addListener(async (activeInfo) => {
    if (!hasCompletedInitialPull || remoteDiffLockCount > 0) {
      return;
    }
    if (knownNonSyncTabIds.has(activeInfo.tabId)) {
      return;
    }
    try {
      const tab = await browser.tabs.get(activeInfo.tabId);
      if (tab && isNonSyncUrl(tab.url)) {
        knownNonSyncTabIds.add(activeInfo.tabId);
        return;
      }
      if (tab && !tab.pinned && tab.id !== undefined && remoteDiffLockCount === 0) {
        const activeWs = await WorkspaceManager.getActiveWorkspaceId();
        const [wsId, uuid] = await Promise.all([
          WorkspaceManager.getTabWorkspaceId(tab.id, activeWs),
          WorkspaceManager.getOrAssignTabUuid(tab.id),
        ]);
        const prev = await WorkspaceManager.getLastActiveTab(wsId);
        if (!prev || prev.uuid !== uuid || prev.tabId !== tab.id || prev.url !== tab.url) {
          await WorkspaceManager.setLastActiveTab(wsId, uuid, tab.url, tab.id);
        }
      }
    } catch { }
  });
}

/**
 * Setup lifecycle listeners to push state when Firefox or windows close.
 */
function setupLifecycleListeners(): void {
  // If a window is removed, check if any normal windows remain
  browser.windows.onRemoved.addListener(async () => {
    try {
      const normalWindows = await browser.windows.getAll({ windowTypes: ['normal'] });
      if (normalWindows.length === 0) {
        // Last window closed: Firefox is quitting.
        // Clear any pending debounce timer to prevent pushing an empty state!
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        return;
      }
    } catch { }

    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
      const settings = await loadSettings();
      if (isAutoSyncEnabled(settings)) {
        await init();
        await pushSync();
      }
    }
  });

  // Flush pending changes on extension suspend / shutdown
  if (typeof browser.runtime.onSuspend !== 'undefined' && browser.runtime.onSuspend.addListener) {
    browser.runtime.onSuspend.addListener(() => {
      // Browser or extension is shutting down. Cancel pending debounce timer!
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
    });
  }
}

/**
 * Setup network listeners to detect when device reconnects to Wi-Fi/Internet.
 * If local unpushed changes exist, automatically pushes them to the server.
 */
function setupNetworkListeners(): void {
  const target: any = typeof window !== 'undefined' ? window : (typeof self !== 'undefined' ? self : globalThis);
  if (target && typeof target.addEventListener === 'function') {
    target.addEventListener('online', async () => {
      addDebugLog('info', 'network', 'Device connected to network (online event detected).');
      try {
        const settings = await loadSettings();
        if (!isAutoSyncEnabled(settings)) {
          addDebugLog('info', 'network', 'Online event ignored in Manual Sync mode.');
          return;
        }
        await init();
        const versionState = await getLocalVersionState();
        if (versionState.hasLocalChanges) {
          addDebugLog('sync', 'network', `Network connection restored with pending local changes (v${versionState.version}). Pushing to server...`);
          await pushSync();
        } else {
          const remoteState = await SynapseApiClient.fetchRemoteState(settings);
          if (remoteState && (remoteState.version ?? 0) > versionState.version) {
            addDebugLog('sync', 'network', `Network connection restored: server version (v${remoteState.version}) is newer than local (v${versionState.version}). Pulling...`);
            await pullSync(false, remoteState);
          }
        }
      } catch (err: any) {
        addDebugLog('warn', 'network', `Network reconnection sync attempt failed: ${err?.message || String(err)}`);
      }
    });
  }
}

/**
 * Evaluates whether the local browser session is missing remote workspaces/tabs
 * (for example, if Firefox started fresh without session restore, after a crash, or on a clean profile).
 */
async function checkLocalSessionMissingTabs(remoteState: SyncPayload | null): Promise<boolean> {
  if (!remoteState) return false;

  const allLocalTabs = await browser.tabs.query({});
  const validTabs = allLocalTabs.filter((tab): tab is browser.tabs.Tab & { id: number } => tab.id !== undefined);

  const tabSummaries: LocalTabSummary[] = await Promise.all(
    validTabs.map(async (tab) => {
      let uuid: string | undefined;
      try {
        const storedUuid = await browser.sessions.getTabValue(tab.id, 'tab_uuid');
        if (typeof storedUuid === 'string' && storedUuid.length > 0) {
          uuid = storedUuid;
        }
      } catch { }
      return {
        id: tab.id,
        url: tab.url,
        uuid,
      };
    })
  );

  const evaluation = evaluateSessionMissingTabs(remoteState, tabSummaries);
  if (evaluation.isMissing) {
    addDebugLog(
      'info',
      'startup',
      evaluation.reason || 'Local session is missing remote tabs.'
    );
    return true;
  }

  return false;
}

/**
 * Handles the manual "Push changes now" button click with conflict detection.
 */
async function handlePushNowButton(force = false): Promise<PushNowResponse> {
  try {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }

    const [settings, versionState] = await Promise.all([
      loadSettings(),
      getLocalVersionState(),
    ]);
    const autoSyncEnabled = isAutoSyncEnabled(settings);

    let remoteState: SyncPayload | null = null;
    try {
      remoteState = await SynapseApiClient.fetchRemoteState(settings);
    } catch (fetchErr: any) {
      const errorMsg = fetchErr?.message || 'Push failed: unable to reach remote server';
      console.error('[SynapseTab Push Error]', errorMsg);
      addDebugLog('error', 'manual', `Manual push failed during remote check: ${errorMsg}`);
      await updateStatus({
        state: 'error',
        autoSync: autoSyncEnabled,
        hasLocalChanges: versionState.hasLocalChanges,
        errorMessage: errorMsg,
      });
      return {
        pushed: false,
        error: errorMsg,
        status: currentStatus,
        ...currentStatus,
      };
    }

    const decision = evaluateManualPush(remoteState, versionState, { force });
    if (decision.action === 'confirm') {
      addDebugLog(
        'warn',
        'manual',
        `Manual push conflict detected (remote v${decision.remoteVersion} > lastSynced v${decision.lastSyncedVersion}). Awaiting confirmation.`
      );
      return {
        pushed: false,
        needsConfirmation: true,
        remoteVersion: decision.remoteVersion,
        localVersion: decision.localVersion,
        lastSyncedVersion: decision.lastSyncedVersion,
        remoteUpdatedAt: remoteState?.updated_at,
        message: decision.reason,
        status: currentStatus,
      };
    }

    addDebugLog('sync', 'manual', `Manual push requested: pushing local state to server (v${decision.targetVersion}).`);
    await pushSync(false, decision.targetVersion);

    if (currentStatus.state === 'error') {
      return {
        pushed: false,
        error: currentStatus.errorMessage || 'Push failed',
        status: currentStatus,
        ...currentStatus,
      };
    }

    hasCompletedInitialPull = true;
    return {
      pushed: true,
      remoteVersion: decision.remoteVersion,
      localVersion: decision.targetVersion,
      lastSyncedVersion: decision.targetVersion,
      status: currentStatus,
      ...currentStatus,
    };
  } catch (err: any) {
    console.error('[SynapseTab Push Error]', err?.message || err);
    addDebugLog('error', 'manual', `Push failed: ${err?.message || String(err)}`);
    const settings = await loadSettings().catch(() => null);
    await updateStatus({
      state: 'error',
      autoSync: settings ? isAutoSyncEnabled(settings) : currentStatus.autoSync,
      errorMessage: err?.message || 'Push failed',
    });
    return {
      pushed: false,
      error: err?.message || 'Push failed',
      status: currentStatus,
      ...currentStatus,
    };
  }
}

/**
 * Handles the manual "Pull remote changes" button click with Manual Sync awareness.
 */
async function handlePullNowButton(force = false): Promise<PullNowResponse> {
  try {
    const [settings, localState] = await Promise.all([
      loadSettings(),
      getLocalVersionState(),
    ]);
    const autoSyncEnabled = isAutoSyncEnabled(settings);
    const remoteState = await SynapseApiClient.fetchRemoteState(settings);

    const decision = evaluateManualPull(remoteState, localState, {
      autoSync: autoSyncEnabled,
      force,
    });

    if (decision.action === 'none') {
      addDebugLog('sync', 'pull', `Manual pull check: ${decision.reason}`);
      return {
        pulled: false,
        remoteVersion: decision.remoteVersion,
        localVersion: decision.localVersion,
        lastSyncedVersion: decision.lastSyncedVersion,
        remoteUpdatedAt: remoteState?.updated_at,
        message: decision.reason,
        status: currentStatus,
      };
    }

    if (decision.action === 'confirm') {
      addDebugLog('warn', 'pull', `Manual pull confirmation required: ${decision.reason}`);
      return {
        pulled: false,
        needsConfirmation: true,
        remoteVersion: decision.remoteVersion,
        localVersion: decision.localVersion,
        lastSyncedVersion: decision.lastSyncedVersion,
        remoteUpdatedAt: remoteState?.updated_at,
        message: decision.reason,
        status: currentStatus,
      };
    }

    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }

    addDebugLog(
      'sync',
      'pull',
      `Manual pull: applying remote state (v${decision.remoteVersion}).`
    );
    await updateStatus({
      state: 'syncing',
      autoSync: autoSyncEnabled,
      errorMessage: null,
    });
    await pullSync(false, remoteState!);
    hasCompletedInitialPull = true;
    return {
      pulled: true,
      remoteVersion: decision.remoteVersion,
      localVersion: decision.remoteVersion,
      lastSyncedVersion: decision.remoteVersion,
      remoteUpdatedAt: remoteState?.updated_at,
      message: decision.reason,
      status: currentStatus,
    };
  } catch (err: any) {
    console.error('[SynapseTab Pull Error]', err?.message || err);
    addDebugLog('error', 'pull', `Manual pull failed: ${err?.message || String(err)}`);
    const settings = await loadSettings().catch(() => null);
    await updateStatus({
      state: 'error',
      autoSync: settings ? isAutoSyncEnabled(settings) : currentStatus.autoSync,
      errorMessage: err?.message || 'Pull failed',
    });
    return {
      pulled: false,
      message: `Pull failed: ${err?.message || String(err)}`,
      error: err?.message || 'Pull failed',
      status: currentStatus,
    };
  }
}

/**
 * Toggles Auto-Sync mode on or off, performing conflict detection when re-enabling.
 */
async function handleSetAutoSync(
  enabled: boolean,
  resolution?: AutoSyncConflictResolution
): Promise<SetAutoSyncResponse> {
  if (!enabled) {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    await saveAutoSyncSetting(false);
    const versionState = await getLocalVersionState();
    await updateStatus({
      state: 'manual',
      autoSync: false,
      hasLocalChanges: versionState.hasLocalChanges,
      errorMessage: null,
    });
    addDebugLog('info', 'sync', 'Auto-Sync disabled. Switched to Manual Sync mode.');
    return {
      success: true,
      autoSync: false,
      actionTaken: 'manual',
      status: currentStatus,
    };
  }

  const [settings, versionState] = await Promise.all([
    loadSettings(),
    getLocalVersionState(),
  ]);

  let remoteState: SyncPayload | null = null;
  try {
    remoteState = await SynapseApiClient.fetchRemoteState(settings);
  } catch (err: any) {
    await saveAutoSyncSetting(true);
    await updateStatus({
      state: 'error',
      autoSync: true,
      hasLocalChanges: versionState.hasLocalChanges,
      errorMessage: err?.message || 'Server unreachable',
    });
    addDebugLog('warn', 'sync', `Auto-Sync enabled, but server is currently unreachable: ${err?.message || String(err)}`);
    return {
      success: true,
      autoSync: true,
      actionTaken: 'none',
      status: currentStatus,
      message: 'Auto-Sync enabled, but server is currently unreachable.',
    };
  }

  const decision = evaluateEnableAutoSync(remoteState, versionState);

  if (decision.action === 'conflict' && !resolution) {
    addDebugLog(
      'warn',
      'sync',
      `Cannot enable Auto-Sync without conflict resolution (local v${decision.localVersion}, remote v${decision.remoteVersion}, lastSynced v${decision.lastSyncedVersion}).`
    );
    return {
      success: false,
      autoSync: false,
      needsConfirmation: true,
      conflict: true,
      remoteVersion: decision.remoteVersion,
      localVersion: decision.localVersion,
      lastSyncedVersion: decision.lastSyncedVersion,
      remoteUpdatedAt: remoteState?.updated_at,
      status: currentStatus,
      message: 'Both local browser and remote server have changes.',
    };
  }

  await saveAutoSyncSetting(true);

  if (decision.action === 'conflict') {
    if (resolution === 'push') {
      const targetVersion = computeNextPushVersion(versionState.version, decision.remoteVersion);
      await pushSync(false, targetVersion);
      hasCompletedInitialPull = true;
      addDebugLog('sync', 'sync', `Auto-Sync enabled with conflict resolution: pushed local state (v${targetVersion}).`);
      return {
        success: true,
        autoSync: true,
        actionTaken: 'push',
        status: currentStatus,
      };
    }

    await pullSync(false, remoteState!);
    hasCompletedInitialPull = true;
    addDebugLog('sync', 'sync', `Auto-Sync enabled with conflict resolution: pulled remote state (v${decision.remoteVersion}).`);
    return {
      success: true,
      autoSync: true,
      actionTaken: 'pull',
      status: currentStatus,
    };
  }

  if (decision.action === 'push') {
    await pushSync(false, decision.targetVersion);
    hasCompletedInitialPull = true;
    addDebugLog('sync', 'sync', `Auto-Sync enabled: pushed local changes (v${decision.targetVersion}).`);
    return {
      success: true,
      autoSync: true,
      actionTaken: 'push',
      status: currentStatus,
    };
  }

  if (decision.action === 'pull') {
    await pullSync(false, remoteState!);
    hasCompletedInitialPull = true;
    addDebugLog('sync', 'sync', `Auto-Sync enabled: pulled remote changes (v${decision.remoteVersion}).`);
    return {
      success: true,
      autoSync: true,
      actionTaken: 'pull',
      status: currentStatus,
    };
  }

  await updateStatus({
    state: 'synced',
    autoSync: true,
    hasLocalChanges: false,
    lastSyncTime: Date.now(),
    errorMessage: null,
  });
  hasCompletedInitialPull = true;
  addDebugLog('info', 'sync', 'Auto-Sync enabled: local and remote states are already in sync.');
  return {
    success: true,
    autoSync: true,
    actionTaken: 'none',
    status: currentStatus,
  };
}

/**
 * Message handler for popup UI requests.
 */
function setupMessageListener(): void {
  browser.runtime.onMessage.addListener(async (message: any) => {
    try {
      if (!message || typeof message.type !== 'string') {
        return { error: 'Invalid message' };
      }

      await init();

      switch (message.type) {
        case 'GET_STATUS':
          return currentStatus;

        case 'PUSH_NOW':
        case 'SYNC_NOW':
          return await handlePushNowButton(Boolean(message.force));

        case 'PULL_NOW':
          return await handlePullNowButton(Boolean(message.force));

        case 'SET_AUTO_SYNC':
          return await handleSetAutoSync(Boolean(message.enabled), message.resolution);

        case 'SWITCH_WORKSPACE': {
          acquireRemoteDiffLock();
          try {
            await WorkspaceManager.switchToWorkspace(message.workspaceId, message.windowId);
            await updateActionIcon();
          } finally {
            releaseRemoteDiffLock(300, () => {
              triggerPushSync();
            });
          }
          return { success: true };
        }

        case 'CREATE_WORKSPACE': {
          const stored = await WorkspaceManager.getStoredWorkspaces();
          const id = `ws-${crypto.randomUUID().slice(0, 6)}`;
          stored.push({
            id,
            name: message.name || 'New Workspace',
            customType: message.customType,
            customValue: message.customValue,
            color: message.color,
            icon: message.icon,
            order: stored.length,
            isDivider: false,
            isArchived: false,
          });
          await WorkspaceManager.saveStoredWorkspaces(stored);
          await recordLocalChange();
          await maybeAutoPush();
          return { success: true, id };
        }

        case 'CREATE_DIVIDER': {
          const stored = await WorkspaceManager.getStoredWorkspaces();
          const id = `divider-${crypto.randomUUID().slice(0, 8)}`;
          const newDivider: StoredWorkspace = {
            id,
            name: message.name || '',
            isDivider: true,
            order: typeof message.targetIndex === 'number' ? message.targetIndex : stored.length,
          };
          if (typeof message.targetIndex === 'number' && message.targetIndex >= 0 && message.targetIndex <= stored.length) {
            stored.splice(message.targetIndex, 0, newDivider);
          } else {
            stored.push(newDivider);
          }
          stored.forEach((w, idx) => {
            w.order = idx;
          });
          await WorkspaceManager.saveStoredWorkspaces(stored);
          await recordLocalChange();
          await maybeAutoPush();
          return { success: true, id };
        }

        case 'REORDER_WORKSPACES': {
          const stored = await WorkspaceManager.getStoredWorkspaces();
          const orderedIds: string[] = message.orderedIds;
          if (!Array.isArray(orderedIds)) {
            throw new Error('orderedIds array is required');
          }
          const map = new Map(stored.map((w) => [w.id, w]));
          const reordered: StoredWorkspace[] = [];
          for (let i = 0; i < orderedIds.length; i++) {
            const id = orderedIds[i];
            const item = map.get(id);
            if (item) {
              item.order = i;
              reordered.push(item);
              map.delete(id);
            }
          }
          for (const item of map.values()) {
            item.order = reordered.length;
            reordered.push(item);
          }
          await WorkspaceManager.saveStoredWorkspaces(reordered);
          await recordLocalChange();
          await maybeAutoPush();
          return { success: true };
        }

        case 'ARCHIVE_WORKSPACE': {
          const stored = await WorkspaceManager.getStoredWorkspaces();
          const targetIndex = stored.findIndex((w) => w.id === message.workspaceId);
          if (targetIndex === -1) {
            throw new Error(`Workspace with id ${message.workspaceId} not found`);
          }
          const shouldArchive = Boolean(message.archive);
          if (shouldArchive) {
            const activeWorkspaces = stored.filter((w) => !w.isDivider && !w.isArchived);
            if (activeWorkspaces.length <= 1 && activeWorkspaces.some((w) => w.id === message.workspaceId)) {
              throw new Error('Cannot archive the only remaining active workspace');
            }
            const activeWs = await WorkspaceManager.getActiveWorkspaceId();
            if (activeWs === message.workspaceId) {
              const fallbackWs = stored.find((w) => w.id !== message.workspaceId && !w.isDivider && !w.isArchived);
              if (fallbackWs) {
                await WorkspaceManager.switchToWorkspace(fallbackWs.id);
              }
            }
            const allTabs = await browser.tabs.query({ currentWindow: true });
            const candidateTabs = allTabs.filter((t): t is browser.tabs.Tab & { id: number } => t.id !== undefined && !t.pinned);
            const tabWsResults = await Promise.all(
              candidateTabs.map(async (t) => ({
                id: t.id,
                ws: await WorkspaceManager.getTabWorkspaceId(t.id, ''),
              }))
            );
            const tabsToHide = tabWsResults
              .filter((r) => r.ws === message.workspaceId)
              .map((r) => r.id);

            if (tabsToHide.length > 0) {
              try {
                await browser.tabs.hide(tabsToHide);
              } catch {}
            }
            stored[targetIndex].isArchived = true;
          } else {
            stored[targetIndex].isArchived = false;
          }
          await WorkspaceManager.saveStoredWorkspaces(stored);
          await updateActionIcon();
          await recordLocalChange();
          await maybeAutoPush();
          return { success: true };
        }

        case 'UPDATE_WORKSPACE': {
          const stored = await WorkspaceManager.getStoredWorkspaces();
          const targetIndex = stored.findIndex((w) => w.id === message.workspaceId);
          if (targetIndex === -1) {
            throw new Error(`Workspace with id ${message.workspaceId} not found`);
          }
          const nextCustomType = message.customType !== undefined ? message.customType : stored[targetIndex].customType;
          let nextCustomValue: string | undefined;
          if (nextCustomType === 'default') {
            nextCustomValue = undefined;
          } else if (message.customValue !== undefined) {
            nextCustomValue = message.customValue;
          } else {
            nextCustomValue = stored[targetIndex].customValue;
          }

          const nextIcon = message.icon !== undefined ? message.icon : (nextCustomType === 'emoji' ? nextCustomValue : undefined);

          stored[targetIndex] = {
            id: stored[targetIndex].id,
            name: message.name !== undefined ? message.name : stored[targetIndex].name,
            customType: nextCustomType,
            customValue: nextCustomValue,
            color: message.color !== undefined ? message.color : stored[targetIndex].color,
            icon: nextIcon,
            order: message.order !== undefined ? message.order : stored[targetIndex].order,
            isDivider: message.isDivider !== undefined ? message.isDivider : stored[targetIndex].isDivider,
            isArchived: message.isArchived !== undefined ? message.isArchived : stored[targetIndex].isArchived,
          };
          await WorkspaceManager.saveStoredWorkspaces(stored);
          await recordLocalChange();
          await maybeAutoPush();
          return { success: true };
        }

        case 'DELETE_WORKSPACE': {
          const stored = await WorkspaceManager.getStoredWorkspaces();
          const targetWs = stored.find((w) => w.id === message.workspaceId);

          // If deleting a divider, simply remove without closing tabs
          if (targetWs?.isDivider) {
            const filtered = stored.filter((w) => w.id !== message.workspaceId);
            filtered.forEach((w, idx) => {
              w.order = idx;
            });
            await WorkspaceManager.saveStoredWorkspaces(filtered);
            await recordLocalChange();
            await maybeAutoPush();
            return { success: true };
          }

          const activeWorkspaces = stored.filter((w) => !w.isDivider && !w.isArchived);
          if (activeWorkspaces.length <= 1 && activeWorkspaces.some((w) => w.id === message.workspaceId)) {
            throw new Error('Cannot delete the only remaining workspace');
          }
          const filtered = stored.filter((w) => w.id !== message.workspaceId);
          const fallbackWs = filtered.find((w) => !w.isDivider && !w.isArchived)?.id || DEFAULT_WORKSPACE_ID;
          const activeWs = await WorkspaceManager.getActiveWorkspaceId();

          // If the workspace being deleted is currently active, switch to fallback workspace first
          if (activeWs === message.workspaceId) {
            await WorkspaceManager.switchToWorkspace(fallbackWs);
          }

          // Close all tabs belonging to the deleted workspace
          const allTabs = await browser.tabs.query({ currentWindow: true });
          const candidateTabs = allTabs.filter((t): t is browser.tabs.Tab & { id: number } => t.id !== undefined);
          const tabWsResults = await Promise.all(
            candidateTabs.map(async (t) => ({
              id: t.id,
              ws: await WorkspaceManager.getTabWorkspaceId(t.id, activeWs),
            }))
          );
          const tabsToClose = tabWsResults
            .filter((r) => r.ws === message.workspaceId)
            .map((r) => r.id);

          // Zero-tab window prevention safeguard
          const remainingTabsCount = allTabs.length - tabsToClose.length;
          if (remainingTabsCount <= 0) {
            try {
              const fallbackTab = await browser.tabs.create({ active: true, url: 'about:blank' });
              if (fallbackTab.id !== undefined) {
                await Promise.all([
                  WorkspaceManager.getOrAssignTabUuid(fallbackTab.id),
                  WorkspaceManager.setTabWorkspaceId(fallbackTab.id, fallbackWs),
                ]);
              }
            } catch (err) {
              console.error('[WorkspaceManager] Failed to create fallback tab during workspace deletion:', err);
            }
          }

          if (tabsToClose.length > 0) {
            for (const tabId of tabsToClose) {
              WorkspaceManager.clearTabCache(tabId);
            }
            try {
              await browser.tabs.remove(tabsToClose);
            } catch {
              for (const tabId of tabsToClose) {
                try {
                  await browser.tabs.remove(tabId);
                } catch (err) {
                  console.warn(`[WorkspaceManager] Failed to close tab ${tabId} during workspace deletion:`, err);
                }
              }
            }
          }

          filtered.forEach((w, idx) => {
            w.order = idx;
          });
          await WorkspaceManager.saveStoredWorkspaces(filtered);
          await recordLocalChange();
          await maybeAutoPush();
          return { success: true };
        }

        case 'DESTROY_ALL_WORKSPACES': {
          if (debounceTimer) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
          }
          acquireRemoteDiffLock();

          let remoteDeleteSuccess = false;
          let remoteErrorMessage: string | null = null;

          try {
            const settings = await loadSettings();
            const autoSyncEnabled = isAutoSyncEnabled(settings);

            if (autoSyncEnabled) {
              try {
                await SynapseApiClient.deleteRemoteWorkspaces(settings);
                remoteDeleteSuccess = true;
              } catch (apiErr: any) {
                remoteErrorMessage = apiErr?.message || String(apiErr);
                console.warn('[SynapseTab] Failed to delete remote workspaces:', remoteErrorMessage);
              }
            }

            // Create a clean new tab in each window to prevent window closure, associated with DEFAULT_WORKSPACE_ID
            const allTabs = await browser.tabs.query({});
            const keptTabIds = new Set<number>();
            try {
              const windows = await browser.windows.getAll();
              for (const win of windows) {
                if (win.id !== undefined) {
                  const fallbackTab = await browser.tabs.create({
                    windowId: win.id,
                    active: true,
                    url: 'about:blank',
                  });
                  if (fallbackTab.id !== undefined) {
                    keptTabIds.add(fallbackTab.id);
                    await Promise.all([
                      WorkspaceManager.getOrAssignTabUuid(fallbackTab.id),
                      WorkspaceManager.setTabWorkspaceId(fallbackTab.id, DEFAULT_WORKSPACE_ID),
                    ]);
                  }
                }
              }
            } catch {
              const fallbackTab = await browser.tabs.create({
                active: true,
                url: 'about:blank',
              });
              if (fallbackTab.id !== undefined) {
                keptTabIds.add(fallbackTab.id);
                await Promise.all([
                  WorkspaceManager.getOrAssignTabUuid(fallbackTab.id),
                  WorkspaceManager.setTabWorkspaceId(fallbackTab.id, DEFAULT_WORKSPACE_ID),
                ]);
              }
            }

            // Close all other tabs in batch (with per-tab fallback)
            const tabsToRemove = allTabs
              .map((t) => t.id)
              .filter((id): id is number => id !== undefined && !keptTabIds.has(id));
            WorkspaceManager.clearTabCache();
            if (tabsToRemove.length > 0) {
              try {
                await browser.tabs.remove(tabsToRemove);
              } catch {
                for (const id of tabsToRemove) {
                  try {
                    await browser.tabs.remove(id);
                  } catch {
                    // Tab may already have closed
                  }
                }
              }
            }

            // Reset stored workspaces to default only
            await WorkspaceManager.saveStoredWorkspaces([
              { id: DEFAULT_WORKSPACE_ID, name: DEFAULT_WORKSPACE_NAME },
            ]);
            await WorkspaceManager.setActiveWorkspaceId(DEFAULT_WORKSPACE_ID);

            // Reset local version state
            await setLocalVersionState({
              version: 0,
              updatedAt: Math.floor(Date.now() / 1000),
              hasLocalChanges: false,
              initialSyncCompleted: true,
              lastSyncedVersion: 0,
            });

            if (!autoSyncEnabled) {
              await updateStatus({
                state: 'manual',
                autoSync: false,
                hasLocalChanges: false,
                lastSyncTime: null,
                errorMessage: null,
              });

              await updateActionIcon();

              addDebugLog('warn', 'destroy', 'Destroyed all local workspaces (manual sync mode: remote server was not modified).');

              return {
                success: true,
                localOnly: true,
                remoteDeleteSuccess: false,
                remoteErrorMessage: null,
                message: 'All local workspaces deleted (manual sync mode: remote server was not modified).',
              };
            }

            // Reset sync status
            await updateStatus({
              state: 'idle',
              autoSync: true,
              hasLocalChanges: false,
              lastSyncTime: null,
              errorMessage: null,
            });

            await updateActionIcon();

            addDebugLog('warn', 'destroy', 'Destroyed all local workspaces and removed remote server state.', {
              remoteDeleteSuccess,
              remoteErrorMessage,
            });

            return {
              success: true,
              remoteDeleteSuccess,
              remoteErrorMessage,
              message: remoteDeleteSuccess
                ? 'All workspaces deleted locally and on remote server.'
                : `Workspaces deleted locally. Remote server error: ${remoteErrorMessage}`,
            };
          } finally {
            await releaseRemoteDiffLock(0);
          }
        }

        case 'MOVE_TAB_WORKSPACE': {
          await WorkspaceManager.moveTabToWorkspace(message.tabId, message.targetWorkspaceId);
          triggerPushSync();
          return { success: true };
        }

        case 'LIST_BACKUPS': {
          const settings = await loadSettings();
          return await SynapseApiClient.listBackups(settings);
        }

        case 'GET_BACKUP': {
          const settings = await loadSettings();
          return await SynapseApiClient.getBackup(settings, message.backupId);
        }

        case 'CREATE_BACKUP': {
          const settings = await loadSettings();
          return await SynapseApiClient.createBackup(settings);
        }

        case 'RESTORE_BACKUP': {
          const settings = await loadSettings();
          const res = await SynapseApiClient.restoreBackup(settings, message.backupId);
          if (!res || !res.restored_snapshot) {
            throw new Error('Failed to restore backup snapshot from server');
          }

          const restoredSnapshot: SyncPayload = res.restored_snapshot;
          let pinnedTabs: TabItem[] = [];
          let workspaces: Workspace[] = [];

          if (res.backup) {
            const imported = importFromSynapseFormat(res.backup);
            workspaces = imported.workspaces;
            pinnedTabs = imported.pinnedTabs;
          } else {
            for (const ws of (restoredSnapshot.workspaces || [])) {
              const wsRegularTabs: TabItem[] = [];
              for (const tab of (ws.tabs || [])) {
                const candidateUrl = sanitizeTabUrl(tab.url);
                const safeUrl = isSafeWebUrl(candidateUrl) ? candidateUrl : 'about:blank';
                const sanitizedTab: TabItem = { ...tab, url: safeUrl };
                if (sanitizedTab.pinned) {
                  if (!pinnedTabs.some((p) => p.url === safeUrl || (p.uuid && p.uuid === sanitizedTab.uuid))) {
                    pinnedTabs.push(sanitizedTab);
                  }
                } else {
                  wsRegularTabs.push(sanitizedTab);
                }
              }
              workspaces.push({
                id: ws.id,
                name: ws.name,
                customType: ws.customType,
                customValue: ws.customValue,
                color: ws.color,
                icon: ws.icon,
                order: ws.order,
                isDivider: ws.isDivider,
                isArchived: ws.isArchived,
                tabs: wsRegularTabs,
              });
            }
          }

          if (debounceTimer) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
          }

          acquireRemoteDiffLock();
          try {
            await WorkspaceManager.importWorkspacesAndTabs(
              workspaces.length > 0 ? workspaces : [{ id: DEFAULT_WORKSPACE_ID, name: DEFAULT_WORKSPACE_NAME, tabs: [] }],
              pinnedTabs,
              'replace',
              restoredSnapshot.active_workspace_id
            );
          } finally {
            await releaseRemoteDiffLock(600, async () => {
              await refreshTabCount();
              const restoredVersion = restoredSnapshot.version ?? 1;
              const autoSyncEnabled = isAutoSyncEnabled(settings);
              // Update local version tracking to match the restored snapshot directly
              await setLocalVersionState({
                version: restoredVersion,
                updatedAt: restoredSnapshot.updated_at,
                hasLocalChanges: false,
                initialSyncCompleted: true,
                lastSyncedVersion: restoredVersion,
              });
              await updateStatus({
                state: autoSyncEnabled ? 'synced' : 'manual',
                autoSync: autoSyncEnabled,
                hasLocalChanges: false,
                lastSyncTime: Date.now(),
                errorMessage: null,
              });
              addDebugLog(
                'sync',
                'restore',
                `Restored backup (${message.backupId}) with ${workspaces.length} workspaces and ${pinnedTabs.length} pinned tabs.`
              );
            });
          }

          return res;
        }

        case 'DELETE_BACKUP': {
          const settings = await loadSettings();
          return await SynapseApiClient.deleteBackup(settings, message.backupId);
        }

        case 'DOWNLOAD_BACKUP': {
          const settings = await loadSettings();
          return await SynapseApiClient.downloadBackup(settings, message.backupId);
        }

        case 'UPDATE_BACKUP_CONFIG': {
          const settings = await loadSettings();
          return await SynapseApiClient.updateBackupConfig(settings, message.config);
        }

        case 'TEST_CONNECTION': {
          return await SynapseApiClient.testConnection(message.url, message.secret);
        }

        case 'EXPORT_SYNAPSE_BACKUP': {
          const settings = await loadSettings();
          const [localState, pinnedTabs] = await Promise.all([
            WorkspaceManager.captureLocalState(settings.clientId),
            WorkspaceManager.getPinnedTabs(),
          ]);
          return exportToSynapseFormat(localState.workspaces, pinnedTabs);
        }

        case 'IMPORT_SYNAPSE_BACKUP': {
          const { backupData, mode } = message;
          const parsedResult = importFromSynapseFormat(backupData);
          acquireRemoteDiffLock();
          try {
            await WorkspaceManager.importWorkspacesAndTabs(
              parsedResult.workspaces,
              parsedResult.pinnedTabs,
              mode || 'replace'
            );
          } finally {
            await releaseRemoteDiffLock(500, async () => {
              await refreshTabCount();
              triggerPushSync();
            });
          }
          return {
            success: true,
            workspacesCount: parsedResult.workspaces.length,
            pinnedCount: parsedResult.pinnedTabs.length,
            tabsCount: parsedResult.tabCount,
            dividerCount: parsedResult.dividerCount,
            archivedCount: parsedResult.archivedCount,
          };
        }

        case 'EXPORT_STG': {
          const settings = await loadSettings();
          const [localState, pinnedTabs] = await Promise.all([
            WorkspaceManager.captureLocalState(settings.clientId),
            WorkspaceManager.getPinnedTabs(),
          ]);
          return exportToStgFormat(localState.workspaces, pinnedTabs);
        }

        case 'IMPORT_STG': {
          const { stgData, mode } = message;
          const parsedResult = importFromStgFormat(stgData);
          acquireRemoteDiffLock();
          try {
            await WorkspaceManager.importWorkspacesAndTabs(
              parsedResult.workspaces,
              parsedResult.pinnedTabs,
              mode || 'replace'
            );
          } finally {
            await releaseRemoteDiffLock(500, async () => {
              await refreshTabCount();
              triggerPushSync();
            });
          }
          return {
            success: true,
            workspacesCount: parsedResult.workspaces.length,
            pinnedCount: parsedResult.pinnedTabs.length,
            tabsCount: parsedResult.tabCount,
          };
        }

        case 'TOGGLE_PIN_TAB': {
          const newPinned = await WorkspaceManager.togglePinTab(message.tabId);
          triggerPushSync();
          return { success: true, pinned: newPinned };
        }

        case 'GET_DEBUG_DATA': {
          await flushDebugLogs();
          const diagnostics = await getDebugDiagnostics();
          return { logs: debugLogs, diagnostics };
        }

        case 'CLEAR_DEBUG_LOGS': {
          if (debugLogFlushTimer) {
            clearTimeout(debugLogFlushTimer);
            debugLogFlushTimer = null;
          }
          debugLogs = [];
          await browser.storage.local.remove(['debug_logs']);
          addDebugLog('info', 'lifecycle', 'Debug logs cleared by user.');
          await flushDebugLogs();
          return { success: true };
        }

        case 'LOG_CLIENT_DEBUG': {
          addDebugLog(message.level || 'info', message.category || 'client', message.message, message.details);
          return { success: true };
        }

        default:
          return { error: 'Unknown action' };
      }
    } catch (err: any) {
      console.error('[SynapseTab background] Error handling message:', message?.type, err);
      return { error: err?.message || String(err) };
    }
  });
}

/**
 * Registers storage change listeners to invalidate caches and keep the toolbar icon updated.
 */
function setupStorageListeners(): void {
  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (changes.settings) {
      cachedSettings = null;
      const prevSettings = changes.settings.oldValue as SynapseSettings | undefined;
      const newSettings = changes.settings.newValue as SynapseSettings | undefined;
      if (prevSettings?.autoSync !== false && newSettings?.autoSync === false) {
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        void getLocalVersionState().then((vs) =>
          updateStatus({
            state: 'manual',
            autoSync: false,
            hasLocalChanges: vs.hasLocalChanges,
            errorMessage: null,
          })
        );
      }
    }
    if (changes.local_version_state) {
      cachedLocalVersionState = null;
    }
    if (changes.active_workspace_id || changes.workspaces) {
      updateActionIcon();
    }
  });
}

/**
 * Registers all MV3 background listeners synchronously once at top-level.
 */
function registerAllListeners(): void {
  if (listenersRegistered) return;
  listenersRegistered = true;

  setupLifecycleListeners();
  setupNetworkListeners();
  setupMessageListener();
  setupTabListeners();
  setupStorageListeners();

  // Initialize Firefox tab context menus immediately at top-level on background load
  initContextMenus(() => triggerPushSync());

  // Listen for runtime install/update and browser startup to ensure context menus are freshly created
  if (typeof browser.runtime.onInstalled !== 'undefined' && browser.runtime.onInstalled.addListener) {
    browser.runtime.onInstalled.addListener(() => {
      setupContextMenus();
    });
  }
  if (typeof browser.runtime.onStartup !== 'undefined' && browser.runtime.onStartup.addListener) {
    browser.runtime.onStartup.addListener(() => {
      setupContextMenus();
      memorySessionActive = false;
      try {
        if (typeof browser !== 'undefined' && browser.storage?.session) {
          browser.storage.session.remove('synapse_session_active').catch(() => { });
        }
      } catch { }
    });
  }
}

/**
 * Safely shows the startup workspace download loading tab.
 */
async function showStartupLoadingTab(): Promise<number | null> {
  try {
    const currentTabs = await browser.tabs.query({ currentWindow: true });
    const activeTab = currentTabs.find((t) => t.active) || currentTabs[0];
    const loadingUrl = browser.runtime.getURL('popup/index.html?mode=startup-loading');

    const isBlankOrNew = (u?: string | null) =>
      !u || u === 'about:blank' || u === 'about:newtab' || u === 'about:home';

    if (activeTab && activeTab.id !== undefined && isBlankOrNew(activeTab.url)) {
      await browser.tabs.update(activeTab.id, { url: loadingUrl, active: true });
      return activeTab.id;
    } else {
      const newTab = await browser.tabs.create({ url: loadingUrl, active: true });
      return newTab.id ?? null;
    }
  } catch (err) {
    console.warn('[SynapseTab] Could not display startup loading tab:', err);
    return null;
  }
}

/**
 * Safely removes the startup loading tab and activates a real workspace tab.
 */
async function dismissStartupLoadingTab(
  loadingTabId: number | null,
  success: boolean,
  errorMessage?: string
): Promise<void> {
  if (!loadingTabId) return;

  try {
    // Broadcast completion to the loading tab UI
    browser.runtime.sendMessage({
      type: 'STARTUP_SYNC_COMPLETED',
      success,
      errorMessage,
    }).catch(() => { });

    if (success) {
      const [activeWsId, currentTabs] = await Promise.all([
        WorkspaceManager.getActiveWorkspaceId(),
        browser.tabs.query({ currentWindow: true }),
      ]);

      const candidateTabs = currentTabs.filter(
        (t): t is browser.tabs.Tab & { id: number } => t.id !== undefined && t.id !== loadingTabId
      );
      const tabWsList = await Promise.all(
        candidateTabs.map(async (t) => ({
          tab: t,
          wsId: await WorkspaceManager.getTabWorkspaceId(t.id, activeWsId),
        }))
      );

      // Find tabs belonging to the active workspace that are not hidden
      let tabToActivate: number | null =
        tabWsList.find((item) => item.wsId === activeWsId && !item.tab.hidden)?.tab.id ?? null;

      // If no visible tab found, show all active workspace tabs and pick the first
      if (!tabToActivate) {
        const activeWsTabIds = tabWsList
          .filter((item) => item.wsId === activeWsId)
          .map((item) => item.tab.id);
        if (activeWsTabIds.length > 0) {
          try {
            await browser.tabs.show(activeWsTabIds);
          } catch { }
          tabToActivate = activeWsTabIds[0];
        }
      }

      // Fallback: any other tab in the window
      if (!tabToActivate) {
        const otherTab = candidateTabs.find((t) => !t.hidden);
        if (otherTab) {
          tabToActivate = otherTab.id;
        }
      }

      if (tabToActivate) {
        try {
          await browser.tabs.update(tabToActivate, { active: true });
        } catch { }
      }

      // Allow brief animation (400ms) for visual polish, then close loading tab
      await new Promise((resolve) => setTimeout(resolve, 400));
      await browser.tabs.remove(loadingTabId);
    } else {
      // In case of error, keep open for 1.8s so user sees the message, then close
      await new Promise((resolve) => setTimeout(resolve, 1800));
      await browser.tabs.remove(loadingTabId);
    }
  } catch (err) {
    console.warn('[SynapseTab] Error dismissing startup loading tab:', err);
    try {
      await browser.tabs.remove(loadingTabId);
    } catch { }
  }
}

let initPromise: Promise<void> | null = null;
let isInitialized = false;

/**
 * Initialize extension background process.
 */
async function init(): Promise<void> {
  if (isInitialized) {
    return;
  }
  if (initPromise) {
    return initPromise;
  }
  initPromise = doInit()
    .then(() => {
      isInitialized = true;
    })
    .finally(() => {
      initPromise = null;
    });
  return initPromise;
}

async function doInit(): Promise<void> {
  await loadStoredLogs();

  // Initialize tab counts and register non-sync URLs
  await refreshTabCount();
  lastLoggedTabCount = currentTabCount;

  const sessionAlreadyActive = await isBrowserSessionActive();

  if (sessionAlreadyActive) {
    // Background service awakened while browser session is already active
    addDebugLog('info', 'lifecycle', 'Background service awakened (active browser session).');
    hasCompletedInitialPull = true;

    const [settings, versionState] = await Promise.all([
      loadSettings(),
      getLocalVersionState(),
    ]);
    const stored = await WorkspaceManager.getStoredWorkspaces();
    if (stored.length === 0) {
      await WorkspaceManager.saveStoredWorkspaces([
        { id: DEFAULT_WORKSPACE_ID, name: DEFAULT_WORKSPACE_NAME },
      ]);
    }

    if (typeof browser.alarms !== 'undefined' && browser.alarms.clearAll) {
      await browser.alarms.clearAll().catch(() => { });
    }

    await updateActionIcon();

    if (!isAutoSyncEnabled(settings)) {
      await updateStatus({
        state: 'manual',
        autoSync: false,
        hasLocalChanges: versionState.hasLocalChanges,
        errorMessage: null,
      });
      addDebugLog('info', 'lifecycle', 'Background service awakened in Manual Sync mode (skipping remote server check).');
      return;
    }

    // Evaluate sync state silently in background: only pull if remote version is strictly newer
    try {
      let remoteState: SyncPayload | null = null;
      try {
        remoteState = await SynapseApiClient.fetchRemoteState(settings);
      } catch {
        // Server unreachable or offline: continue with existing state
        return;
      }

      if (remoteState && typeof remoteState.version === 'number' && remoteState.version > versionState.version) {
        addDebugLog(
          'sync',
          'pull',
          `Server contains newer version (v${remoteState.version} > v${versionState.version}). Pulling in background...`
        );
        await pullSync(false, remoteState);
      } else if (versionState.hasLocalChanges) {
        await triggerPushSync();
      } else {
        await updateStatus({
          state: 'synced',
          lastSyncTime: Date.now(),
          errorMessage: null,
        });
      }
    } catch (err: any) {
      console.warn('[SynapseTab] Background wakeup sync check failed:', err);
    }
    return;
  }

  // --- Cold browser startup initialization path ---
  addDebugLog('info', 'lifecycle', 'Background service initialized (browser startup).');
  await markBrowserSessionActive();
  const [settings, versionState] = await Promise.all([
    loadSettings(),
    getLocalVersionState(),
  ]);

  // Ensure default workspace exists
  const stored = await WorkspaceManager.getStoredWorkspaces();
  if (stored.length === 0) {
    await WorkspaceManager.saveStoredWorkspaces([
      { id: DEFAULT_WORKSPACE_ID, name: DEFAULT_WORKSPACE_NAME },
    ]);
  }

  // Initialize and assign UUIDs and workspaces for all existing tabs
  try {
    await WorkspaceManager.initializeExistingTabs();
  } catch (err: any) {
    console.warn('[SynapseTab] Failed to initialize existing tabs on startup:', err);
  }

  // Clear any existing alarms so background polling never runs during usage
  if (typeof browser.alarms !== 'undefined' && browser.alarms.clearAll) {
    await browser.alarms.clearAll().catch(() => { });
  }

  if (!isAutoSyncEnabled(settings)) {
    await updateActionIcon();
    hasCompletedInitialPull = true;
    await updateStatus({
      state: 'manual',
      autoSync: false,
      hasLocalChanges: versionState.hasLocalChanges,
      errorMessage: null,
    });
    addDebugLog('info', 'startup', 'Initialized in Manual Sync mode (skipping remote server contact).');
    return;
  }

  // Startup sync decision: check if local instance is older, newer, or same
  try {
    let remoteState: SyncPayload | null = null;

    try {
      remoteState = await SynapseApiClient.fetchRemoteState(settings);
    } catch (fetchErr: any) {
      console.warn('[SynapseTab] Could not reach sync server on startup:', fetchErr?.message || fetchErr);
      // If client has already completed initial sync in the past, allow working offline
      if (versionState.initialSyncCompleted) {
        hasCompletedInitialPull = true;
        console.log('[SynapseTab] Operating in offline mode with existing synced state.');
      }
      throw fetchErr;
    }

    const remoteTotalTabs = (remoteState?.workspaces || []).reduce((acc, ws) => acc + (ws.tabs?.length || 0), 0);
    const isMissingTabs = (!versionState.hasLocalChanges && (versionState.version <= (remoteState?.version ?? 0)))
      ? await checkLocalSessionMissingTabs(remoteState)
      : false;

    const action = determineSyncAction(remoteState, {
      version: versionState.version,
      updatedAt: versionState.updatedAt,
      hasLocalChanges: versionState.hasLocalChanges,
      initialSyncCompleted: versionState.initialSyncCompleted,
      isLocalSessionMissingTabs: isMissingTabs,
    });

    console.log(`[SynapseTab] Startup sync evaluation: action = ${action}`);

    if (action === 'pull' && remoteState) {
      const reason = isMissingTabs
        ? `Local browser is missing remote workspaces/tabs (${remoteTotalTabs} remote tabs). Restoring session...`
        : `Server contains newer version (${remoteState.version ?? remoteState.updated_at} > ${versionState.version ?? versionState.updatedAt}). Pulling...`;
      addDebugLog('sync', 'startup', reason);

      const loadingTabId = await showStartupLoadingTab();
      try {
        await pullSync(true, remoteState);
        await dismissStartupLoadingTab(loadingTabId, true);
      } catch (pullErr: any) {
        await dismissStartupLoadingTab(loadingTabId, false, pullErr?.message);
        throw pullErr;
      }
    } else if (action === 'push') {
      addDebugLog(
        'sync',
        'startup',
        `Local instance is newer or server uninitialized. Pushing...`
      );
      await pushSync();
    } else {
      // action === 'none': local instance is identical to server. Do nothing!
      addDebugLog(
        'info',
        'startup',
        `Local instance is identical to server (v${versionState.version}). No sync required.`
      );
      await updateStatus({
        state: 'synced',
        lastSyncTime: Date.now(),
        errorMessage: null,
      });
    }

    hasCompletedInitialPull = true;
  } catch (err: any) {
    addDebugLog('error', 'startup', `Startup sync error: ${err?.message || String(err)}`);
    await updateStatus({
      state: 'error',
      errorMessage: err?.message || 'Startup sync check failed',
    });
  }

  // Update browser toolbar icon for active workspace
  await updateActionIcon();
}

registerAllListeners();
init();
