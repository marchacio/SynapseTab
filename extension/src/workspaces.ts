import { SyncPayload, Workspace, TabItem, ReconcilePlan, WorkspaceCustomType } from './types.js';

// Default initial workspace
export const DEFAULT_WORKSPACE_ID = 'default';
export const DEFAULT_WORKSPACE_NAME = 'Main';

export interface StoredWorkspace {
  id: string;
  name: string;
  customType?: WorkspaceCustomType;
  customValue?: string;
  color?: string;
  icon?: string;
  order?: number;
  isDivider?: boolean;
  isArchived?: boolean;
}

export interface LastActiveTabInfo {
  uuid: string;
  url?: string;
  tabId?: number;
}

const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/g;
const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeMapKey(key: string): boolean {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_MAP_KEYS.has(key);
}

/**
 * Checks whether a URL is a safe, standard web URL that can be passed to browser.tabs.create.
 * Strips control characters and permits only about:blank, about:newtab, http:, and https:.
 */
export function isSafeWebUrl(url?: string): boolean {
  if (!url || typeof url !== 'string') return false;
  const cleaned = url.replace(CONTROL_CHAR_REGEX, '').trim();
  if (!cleaned) return false;

  const lower = cleaned.toLowerCase();
  if (lower === 'about:blank' || lower === 'about:newtab') {
    return true;
  }

  try {
    const parsed = new URL(cleaned);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Workspace and Tab Visibility Manager using Firefox native APIs.
 */
export class WorkspaceManager {
  private static tabSessionCache = new Map<number, { url: string; title?: string }>();

  /**
   * Clears cached tab session metadata (all entries or a specific closed tab).
   */
  static clearTabCache(tabId?: number): void {
    if (tabId !== undefined) {
      this.tabSessionCache.delete(tabId);
    } else {
      this.tabSessionCache.clear();
    }
  }

  /**
   * Retrieves or assigns an immutable UUID for a browser tab using the Sessions API.
   */
  static async getOrAssignTabUuid(tabId: number): Promise<string> {
    try {
      const existingUuid = await browser.sessions.getTabValue(tabId, 'tab_uuid');
      if (typeof existingUuid === 'string' && existingUuid.length > 0) {
        return existingUuid;
      }
    } catch {
      // Tab may have closed or session value not found
    }

    const newUuid = crypto.randomUUID();
    try {
      await browser.sessions.setTabValue(tabId, 'tab_uuid', newUuid);
    } catch (err) {
      console.warn(`[WorkspaceManager] Failed to set tab_uuid for tab ${tabId}:`, err);
    }
    return newUuid;
  }

  /**
   * Gets the workspace ID associated with a tab.
   * Auto-persists the fallback workspace ID when not explicitly set to prevent tab floating.
   */
  static async getTabWorkspaceId(tabId: number, fallbackWorkspaceId: string): Promise<string> {
    try {
      const wsId = await browser.sessions.getTabValue(tabId, 'workspace_id');
      if (typeof wsId === 'string' && wsId.length > 0) {
        return wsId;
      }
    } catch {
      // Ignored
    }

    // Auto-persist fallback to bind the tab permanently to this workspace
    await this.setTabWorkspaceId(tabId, fallbackWorkspaceId);
    return fallbackWorkspaceId;
  }

  /**
   * Associates a tab with a workspace ID.
   */
  static async setTabWorkspaceId(tabId: number, workspaceId: string): Promise<void> {
    try {
      await browser.sessions.setTabValue(tabId, 'workspace_id', workspaceId);
    } catch (err) {
      console.warn(`[WorkspaceManager] Failed to set workspace_id for tab ${tabId}:`, err);
    }
  }

  /**
   * Retrieves the map of last active tabs per workspace from storage (prototype-pollution safe).
   */
  static async getLastActiveTabMap(): Promise<Record<string, LastActiveTabInfo>> {
    const safeMap: Record<string, LastActiveTabInfo> = Object.create(null);
    try {
      const data = await browser.storage.local.get('last_active_tab_map');
      const raw = data.last_active_tab_map;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const key of Object.keys(raw)) {
          if (!isSafeMapKey(key) || !Object.hasOwn(raw, key)) continue;
          const entry = raw[key];
          if (entry && typeof entry === 'object') {
            safeMap[key] = entry;
          }
        }
      }
    } catch {}
    return safeMap;
  }

  /**
   * Retrieves the last active tab info for a specific workspace.
   */
  static async getLastActiveTab(workspaceId: string): Promise<LastActiveTabInfo | null> {
    if (!isSafeMapKey(workspaceId)) return null;
    const map = await this.getLastActiveTabMap();
    return Object.hasOwn(map, workspaceId) ? map[workspaceId] : null;
  }

  /**
   * Persists the last active tab info for a specific workspace.
   */
  static async setLastActiveTab(workspaceId: string, tabUuid: string, url?: string, tabId?: number): Promise<void> {
    if (!isSafeMapKey(workspaceId) || !tabUuid) return;
    try {
      const map = await this.getLastActiveTabMap();
      map[workspaceId] = { uuid: tabUuid, url, tabId };
      await browser.storage.local.set({ last_active_tab_map: map });
    } catch (err) {
      console.warn('[WorkspaceManager] Failed to set last active tab:', err);
    }
  }

  /**
   * Initializes all existing tabs on extension startup, assigning UUIDs, workspace IDs,
   * restoring the last visited tab for the active workspace, and keeping inactive workspace tabs hidden.
   */
  static async initializeExistingTabs(): Promise<void> {
    const { activeWorkspaceId: activeWsId } = await this.getWorkspacesAndActiveId();
    const tabs = await browser.tabs.query({});
    const tabMetaMap = new Map<number, { uuid: string; wsId: string }>();

    await Promise.all(
      tabs.map(async (tab) => {
        if (tab.id === undefined) return;
        const [uuid, wsId] = await Promise.all([
          this.getOrAssignTabUuid(tab.id),
          this.getTabWorkspaceId(tab.id, activeWsId),
        ]);
        tabMetaMap.set(tab.id, { uuid, wsId });
      })
    );

    const activeWsTabs: browser.tabs.Tab[] = [];
    const inactiveWsTabs: browser.tabs.Tab[] = [];

    for (const tab of tabs) {
      if (tab.id === undefined) continue;
      const meta = tabMetaMap.get(tab.id);
      if (!meta) continue;

      if (meta.wsId === activeWsId) {
        activeWsTabs.push(tab);
      } else if (!tab.pinned) {
        inactiveWsTabs.push(tab);
      }
    }

    // 1. Identify last visited tab in the active workspace
    const lastActive = await this.getLastActiveTab(activeWsId);
    let tabToActivate: browser.tabs.Tab | undefined;

    if (activeWsTabs.length > 0) {
      if (lastActive) {
        for (const t of activeWsTabs) {
          if (t.id !== undefined && tabMetaMap.get(t.id)?.uuid === lastActive.uuid) {
            tabToActivate = t;
            break;
          }
        }
        if (!tabToActivate && lastActive.url) {
          tabToActivate = activeWsTabs.find((t) => t.url === lastActive.url);
        }
      }
      if (!tabToActivate) {
        tabToActivate = activeWsTabs.find((t) => t.active) || activeWsTabs[0];
      }
    }

    // 2. Activate the last opened tab in the active workspace FIRST
    // This ensures no inactive workspace tab remains focused in Firefox, allowing tabs.hide() to succeed
    if (tabToActivate && tabToActivate.id !== undefined) {
      try {
        await browser.tabs.update(tabToActivate.id, { active: true });
        const uuid = tabMetaMap.get(tabToActivate.id)?.uuid || (await this.getOrAssignTabUuid(tabToActivate.id));
        await this.setLastActiveTab(activeWsId, uuid, tabToActivate.url, tabToActivate.id);
      } catch (err) {
        console.warn('[WorkspaceManager] Failed to activate last tab on startup:', err);
      }
    }

    // 3. Hide tabs that belong to inactive workspaces in batch (with per-tab fallback)
    const hideIds = inactiveWsTabs
      .map((tab) => tab.id)
      .filter((id): id is number => id !== undefined && id !== tabToActivate?.id);

    if (hideIds.length > 0) {
      try {
        await browser.tabs.hide(hideIds);
      } catch {
        for (const id of hideIds) {
          try {
            await browser.tabs.hide(id);
          } catch {
            // Ignored
          }
        }
      }
    }

    // 4. Ensure non-active tabs in active workspace are kept suspended (discarded)
    // so only the last visited page is loaded on startup
    if (typeof browser.tabs.discard === 'function') {
      const discardIds = activeWsTabs
        .filter((tab) => tab.id !== undefined && tab.id !== tabToActivate?.id && !tab.pinned && !tab.active)
        .map((tab) => tab.id as number);

      await Promise.all(
        discardIds.map(async (id) => {
          try {
            await browser.tabs.discard(id);
          } catch {
            // Ignored
          }
        })
      );
    }
  }

  /**
   * Retrieves stored workspaces and active workspace ID in a single storage read.
   */
  static async getWorkspacesAndActiveId(): Promise<{
    workspaces: StoredWorkspace[];
    activeWorkspaceId: string;
  }> {
    const data = await browser.storage.local.get(['workspaces', 'active_workspace_id']);
    const rawStored = Array.isArray(data.workspaces) ? (data.workspaces as StoredWorkspace[]) : [];

    let workspaces: StoredWorkspace[];
    if (rawStored.length > 0) {
      workspaces = [...rawStored].sort((a, b) => {
        if (typeof a.order === 'number' && typeof b.order === 'number') {
          return a.order - b.order;
        }
        return 0;
      });
    } else {
      workspaces = [{ id: DEFAULT_WORKSPACE_ID, name: DEFAULT_WORKSPACE_NAME, order: 0 }];
    }

    const validWorkspaces = rawStored.filter((w) => !w.isDivider && !w.isArchived);
    let activeWorkspaceId =
      typeof data.active_workspace_id === 'string' ? data.active_workspace_id : DEFAULT_WORKSPACE_ID;

    if (validWorkspaces.length > 0 && !validWorkspaces.some((w) => w.id === activeWorkspaceId)) {
      activeWorkspaceId = validWorkspaces[0].id;
      await browser.storage.local.set({ active_workspace_id: activeWorkspaceId });
    }

    return { workspaces, activeWorkspaceId };
  }

  /**
   * Retrieves the current stored workspaces metadata from extension storage.
   */
  static async getStoredWorkspaces(): Promise<StoredWorkspace[]> {
    const { workspaces } = await this.getWorkspacesAndActiveId();
    return workspaces;
  }

  /**
   * Saves workspaces metadata to extension storage.
   */
  static async saveStoredWorkspaces(workspaces: StoredWorkspace[]): Promise<void> {
    await browser.storage.local.set({ workspaces });
  }

  /**
   * Gets the currently active workspace ID from storage.
   * Auto-falls back if stored active ID points to a divider or archived workspace.
   */
  static async getActiveWorkspaceId(): Promise<string> {
    const { activeWorkspaceId } = await this.getWorkspacesAndActiveId();
    return activeWorkspaceId;
  }

  /**
   * Sets the active workspace ID in storage.
   */
  static async setActiveWorkspaceId(workspaceId: string): Promise<void> {
    await browser.storage.local.set({ active_workspace_id: workspaceId });
  }

  /**
   * Captures the full local state across all workspaces and tabs in the current window.
   */
  static async captureLocalState(
    clientId: string,
    version?: number,
    updatedAt?: number
  ): Promise<SyncPayload> {
    const [{ workspaces: storedWorkspaces, activeWorkspaceId }, initialTabs] = await Promise.all([
      this.getWorkspacesAndActiveId(),
      (async () => {
        try {
          return await browser.tabs.query({});
        } catch {
          try {
            return await browser.tabs.query({ currentWindow: true });
          } catch {
            return [];
          }
        }
      })(),
    ]);

    const storedWorkspaceMap = new Map<string, StoredWorkspace>(
      storedWorkspaces.map((ws) => [ws.id, ws])
    );
    const workspaceTabsMap = new Map<string, TabItem[]>();
    for (const ws of storedWorkspaces) {
      workspaceTabsMap.set(ws.id, []);
    }

    const extensionBaseUrl =
      typeof browser !== 'undefined' && browser.runtime?.getURL ? browser.runtime.getURL('') : '';

    const syncableTabs = initialTabs.filter((tab) => {
      if (tab.id === undefined) return false;
      const tabRawUrl = tab.url || '';
      if (tabRawUrl.startsWith('moz-extension://')) return false;
      if (extensionBaseUrl && tabRawUrl.startsWith(extensionBaseUrl)) return false;
      return true;
    });

    const capturedTabs = await Promise.all(
      syncableTabs.map(async (tab) => {
        const tabId = tab.id as number;
        const [uuid, wsId] = await Promise.all([
          this.getOrAssignTabUuid(tabId),
          this.getTabWorkspaceId(tabId, activeWorkspaceId),
        ]);

        let tabUrl = tab.url;
        let tabTitle = tab.title;

        // If tab.url is missing or blank, check if a real URL was saved in cache or session storage
        if (!tabUrl || tabUrl === 'about:blank' || tabUrl === 'about:newtab') {
          const cached = this.tabSessionCache.get(tabId);
          if (cached && cached.url && cached.url !== 'about:blank' && cached.url !== 'about:newtab') {
            tabUrl = cached.url;
            if (cached.title && cached.title !== 'New Tab') {
              tabTitle = cached.title;
            }
          } else {
            try {
              const [savedUrl, savedTitle] = await Promise.all([
                browser.sessions.getTabValue(tabId, 'tab_url'),
                browser.sessions.getTabValue(tabId, 'tab_title'),
              ]);
              if (
                typeof savedUrl === 'string' &&
                savedUrl &&
                savedUrl !== 'about:blank' &&
                savedUrl !== 'about:newtab'
              ) {
                tabUrl = savedUrl;
                if (typeof savedTitle === 'string' && savedTitle && savedTitle !== 'New Tab') {
                  tabTitle = savedTitle;
                }
                this.tabSessionCache.set(tabId, { url: tabUrl, title: tabTitle });
              }
            } catch {}
          }
        } else if (tabUrl && (tabUrl.startsWith('http://') || tabUrl.startsWith('https://'))) {
          // Cache the latest active/loaded HTTP URL to session value only when changed
          const cached = this.tabSessionCache.get(tabId);
          const sessionWrites: Promise<any>[] = [];

          if (!cached || cached.url !== tabUrl) {
            sessionWrites.push(browser.sessions.setTabValue(tabId, 'tab_url', tabUrl).catch(() => {}));
          }
          if (tabTitle && tabTitle !== 'New Tab' && (!cached || cached.title !== tabTitle)) {
            sessionWrites.push(browser.sessions.setTabValue(tabId, 'tab_title', tabTitle).catch(() => {}));
          }
          if (sessionWrites.length > 0) {
            await Promise.all(sessionWrites);
          }
          this.tabSessionCache.set(tabId, {
            url: tabUrl,
            title: tabTitle && tabTitle !== 'New Tab' ? tabTitle : (cached?.url === tabUrl ? cached.title : undefined),
          });
        }

        const tabItem: TabItem = {
          uuid,
          url: tabUrl || 'about:blank',
          title: tabTitle || 'New Tab',
          favIconUrl: tab.favIconUrl,
          pinned: Boolean(tab.pinned),
          index: tab.index,
          localTabId: tabId,
        };

        return { wsId, tabItem };
      })
    );

    for (const { wsId, tabItem } of capturedTabs) {
      if (!workspaceTabsMap.has(wsId)) {
        workspaceTabsMap.set(wsId, []);
      }
      workspaceTabsMap.get(wsId)!.push(tabItem);
    }

    const workspaces: Workspace[] = [];
    for (const [wsId, wsTabs] of workspaceTabsMap.entries()) {
      const stored = storedWorkspaceMap.get(wsId);
      workspaces.push({
        id: wsId,
        name: stored ? stored.name : wsId,
        customType: stored?.customType,
        customValue: stored?.customValue,
        color: stored?.color,
        icon: stored?.icon,
        order: stored?.order,
        isDivider: stored?.isDivider,
        isArchived: stored?.isArchived,
        tabs: wsTabs,
      });
    }

    const payload: SyncPayload = {
      client_id: clientId,
      updated_at: updatedAt ?? Math.floor(Date.now() / 1000),
      active_workspace_id: activeWorkspaceId,
      workspaces,
    };
    if (typeof version === 'number') {
      payload.version = version;
    }
    return payload;
  }

  /**
   * Switches the active workspace, smoothly toggling tab visibility
   * and restoring the last visited tab for the target workspace.
   */
  static async switchToWorkspace(targetWorkspaceId: string, targetWindowId?: number): Promise<void> {
    const { workspaces: storedWorkspaces, activeWorkspaceId: currentActiveWsId } =
      await this.getWorkspacesAndActiveId();

    const targetWs = storedWorkspaces.find((w) => w.id === targetWorkspaceId);
    if (targetWs && (targetWs.isDivider || targetWs.isArchived)) {
      // Cannot switch to a divider or archived workspace
      return;
    }

    // Determine target normal window
    let windowId = targetWindowId;
    if (windowId === undefined) {
      try {
        const normalWindows = await browser.windows.getAll({ windowTypes: ['normal'], populate: false });
        const targetWin = normalWindows.find((w) => w.focused) || normalWindows[0];
        windowId = targetWin?.id;
      } catch {}
    }

    let tabs: browser.tabs.Tab[] = [];
    try {
      if (windowId !== undefined) {
        tabs = await browser.tabs.query({ windowId });
      } else {
        tabs = await browser.tabs.query({ currentWindow: true });
        if (tabs.length === 0) {
          tabs = await browser.tabs.query({ lastFocusedWindow: true });
        }
        if (tabs.length === 0) {
          tabs = await browser.tabs.query({});
        }
      }
    } catch {
      try {
        tabs = await browser.tabs.query({});
      } catch {}
    }

    const tabWsList = await Promise.all(
      tabs.map(async (tab) => {
        if (tab.id === undefined) return { tab, wsId: '' };
        const wsId = await this.getTabWorkspaceId(tab.id, currentActiveWsId);
        return { tab, wsId };
      })
    );

    const targetTabs: browser.tabs.Tab[] = [];
    const hideTabs: browser.tabs.Tab[] = [];

    for (const { tab, wsId } of tabWsList) {
      if (tab.id === undefined) continue;
      if (wsId === targetWorkspaceId) {
        targetTabs.push(tab);
      } else if (!tab.pinned) {
        hideTabs.push(tab);
      }
    }

    // If already in target workspace, verify whether the window tabs are already cleanly showing target workspace
    if (currentActiveWsId === targetWorkspaceId) {
      const hasForeignVisibleTab = hideTabs.some((t) => !t.hidden && !t.pinned);
      const hasHiddenTargetTab = targetTabs.some((t) => t.hidden);
      if (!hasForeignVisibleTab && !hasHiddenTargetTab && targetTabs.length > 0) {
        return;
      }
    }

    const targetTabIds = targetTabs.map((t) => t.id).filter((id): id is number => id !== undefined);

    // 1. Determine tab to activate: last visited tab in target workspace
    let tabToActivate: browser.tabs.Tab | undefined;
    let activatedUuid: string | undefined;
    const targetUuidMap = new Map<number, string>();

    if (targetTabs.length > 0) {
      const lastActive = await this.getLastActiveTab(targetWorkspaceId);
      if (lastActive) {
        await Promise.all(
          targetTabs.map(async (t) => {
            if (t.id !== undefined) {
              const uuid = await this.getOrAssignTabUuid(t.id);
              targetUuidMap.set(t.id, uuid);
            }
          })
        );
        for (const t of targetTabs) {
          if (t.id !== undefined && targetUuidMap.get(t.id) === lastActive.uuid) {
            tabToActivate = t;
            activatedUuid = lastActive.uuid;
            break;
          }
        }
        if (!tabToActivate && lastActive.url) {
          tabToActivate = targetTabs.find((t) => t.url === lastActive.url);
        }
      }
      if (!tabToActivate) {
        tabToActivate = targetTabs[0];
      }
      if (tabToActivate?.id !== undefined && !activatedUuid) {
        activatedUuid = targetUuidMap.get(tabToActivate.id);
      }
    }

    // 2. If target workspace has tabs, show them and activate the target tab
    if (targetTabIds.length > 0 && tabToActivate && tabToActivate.id !== undefined) {
      try {
        await browser.tabs.show(targetTabIds);
      } catch (err) {
        console.warn('[WorkspaceManager] Bulk show failed, attempting individual show:', err);
        for (const id of targetTabIds) {
          try {
            await browser.tabs.show(id);
          } catch {}
        }
      }
      try {
        await browser.tabs.update(tabToActivate.id, { active: true });
      } catch (err) {
        console.warn('[WorkspaceManager] Failed to activate target tab:', err);
      }
    } else if (targetTabIds.length === 0) {
      // If target workspace has no tabs, create one before hiding other tabs
      try {
        const createProps: browser.tabs._CreateCreateProperties = {
          active: true,
          url: 'about:blank',
        };
        if (windowId !== undefined) {
          createProps.windowId = windowId;
        } else if (tabs.length > 0 && tabs[0].windowId !== undefined) {
          createProps.windowId = tabs[0].windowId;
        }
        const newTab = await browser.tabs.create(createProps);
        if (newTab.id !== undefined) {
          const newUuid = await this.getOrAssignTabUuid(newTab.id);
          await Promise.all([
            this.setTabWorkspaceId(newTab.id, targetWorkspaceId),
            this.setLastActiveTab(targetWorkspaceId, newUuid, newTab.url, newTab.id),
          ]);
          targetTabIds.push(newTab.id);
          tabToActivate = newTab;
          activatedUuid = newUuid;
        }
      } catch (err) {
        console.error('[WorkspaceManager] Failed to create tab for target workspace:', err);
      }
    }

    // 3. Query fresh tab list in window to verify active state and safely hide inactive tabs
    let freshTabs: browser.tabs.Tab[] = [];
    try {
      freshTabs = windowId !== undefined
        ? await browser.tabs.query({ windowId })
        : await browser.tabs.query({ currentWindow: true });
      if (freshTabs.length === 0) {
        freshTabs = await browser.tabs.query({});
      }
    } catch {
      try {
        freshTabs = await browser.tabs.query({});
      } catch {}
    }

    const hideIdSet = new Set(hideTabs.map((t) => t.id).filter((id): id is number => id !== undefined));
    const activatedId = tabToActivate?.id;

    // Filter out pinned tabs and the newly activated tab
    const canHideIds = freshTabs
      .filter((t) => t.id !== undefined && hideIdSet.has(t.id) && !t.pinned && t.id !== activatedId)
      .map((t) => t.id as number);

    if (canHideIds.length > 0) {
      try {
        await browser.tabs.hide(canHideIds);
      } catch (err) {
        console.warn('[WorkspaceManager] Bulk hide failed, attempting individual hide:', err);
        for (const id of canHideIds) {
          try {
            await browser.tabs.hide(id);
          } catch {}
        }
      }
    }

    // 4. Update active workspace ID and last active tab in storage after tab state is settled
    await this.setActiveWorkspaceId(targetWorkspaceId);
    if (tabToActivate && tabToActivate.id !== undefined) {
      const activeUuid = activatedUuid || (await this.getOrAssignTabUuid(tabToActivate.id));
      await this.setLastActiveTab(targetWorkspaceId, activeUuid, tabToActivate.url, tabToActivate.id);
    }
  }

  /**
   * Applies the pure reconciliation plan against the Firefox browser environment.
   */
  static async applyExecutionPlan(plan: ReconcilePlan): Promise<void> {
    const { workspaces: storedWorkspaces, activeWorkspaceId: activeWsId } =
      await this.getWorkspacesAndActiveId();
    const targetActiveWs = plan.activeWorkspaceId || activeWsId;

    // 1. Handle workspace creations/deletions in storage
    let updatedWorkspaces = [...storedWorkspaces];

    for (const ws of plan.workspacesToCreate) {
      if (!updatedWorkspaces.some((w) => w.id === ws.id)) {
        updatedWorkspaces.push({
          id: ws.id,
          name: ws.name,
          customType: ws.customType,
          customValue: ws.customValue,
          color: ws.color,
          icon: ws.icon,
          order: ws.order,
          isDivider: ws.isDivider,
          isArchived: ws.isArchived,
        });
      }
    }

    if (plan.workspacesToUpdate && plan.workspacesToUpdate.length > 0) {
      for (const ws of plan.workspacesToUpdate) {
        const targetIndex = updatedWorkspaces.findIndex((w) => w.id === ws.id);
        if (targetIndex !== -1) {
          updatedWorkspaces[targetIndex] = {
            id: ws.id,
            name: ws.name !== undefined ? ws.name : updatedWorkspaces[targetIndex].name,
            customType: ws.customType,
            customValue: ws.customValue,
            color: ws.color,
            icon: ws.icon,
            order: ws.order !== undefined ? ws.order : updatedWorkspaces[targetIndex].order,
            isDivider: ws.isDivider !== undefined ? ws.isDivider : updatedWorkspaces[targetIndex].isDivider,
            isArchived: ws.isArchived !== undefined ? ws.isArchived : updatedWorkspaces[targetIndex].isArchived,
          };
        }
      }
    }

    for (const ws of plan.workspacesToRemove) {
      updatedWorkspaces = updatedWorkspaces.filter((w) => w.id !== ws.id);
    }

    updatedWorkspaces.sort((a, b) => {
      if (typeof a.order === 'number' && typeof b.order === 'number') {
        return a.order - b.order;
      }
      return 0;
    });

    await this.saveStoredWorkspaces(updatedWorkspaces);

    // Build uuid -> tabId lookup map once to eliminate O(M*N) scans
    const initialWindowTabs = await browser.tabs.query({ currentWindow: true });
    const uuidToTabId = new Map<string, number>();
    await Promise.all(
      initialWindowTabs.map(async (tab) => {
        if (tab.id === undefined) return;
        try {
          const val = await browser.sessions.getTabValue(tab.id, 'tab_uuid');
          if (typeof val === 'string' && val.length > 0) {
            uuidToTabId.set(val, tab.id);
          }
        } catch {}
      })
    );

    // 2. Create new remote tabs with LAZY MATERIALIZATION (discarded: true) FIRST
    // Creating tabs before closing ensures the browser window never closes due to 0 tabs.
    const inactiveCreatedTabIds: number[] = [];

    for (const createAction of plan.tabsToCreate) {
      const { tab, workspaceId } = createAction;

      try {
        const isSafe = isSafeWebUrl(tab.url);
        const isHttp = Boolean(tab.url && (tab.url.startsWith('http://') || tab.url.startsWith('https://')));
        let newTab: browser.tabs.Tab;

        const createProps: browser.tabs._CreateCreateProperties = {
          active: false,
          pinned: tab.pinned,
        };
        if (isSafe && tab.url && tab.url !== 'about:newtab') {
          createProps.url = tab.url;
        }

        // Lazy materialization: in Firefox, inactive HTTP tabs can be created directly with discarded: true.
        // DO NOT call browser.tabs.discard() afterwards, as calling discard while loading cancels the load!
        if (isHttp && !tab.pinned) {
          createProps.discarded = true;
          if (tab.title && tab.title !== 'New Tab') {
            createProps.title = tab.title;
          }
        }

        try {
          newTab = await browser.tabs.create(createProps);
        } catch {
          // Fallback without discarded/title if rejected by browser
          newTab = await browser.tabs.create({
            active: false,
            pinned: tab.pinned,
            url: isSafe && tab.url !== 'about:newtab' ? tab.url : undefined,
          });
        }

        if (newTab.id !== undefined) {
          const tabId = newTab.id;
          uuidToTabId.set(tab.uuid, tabId);

          const sessionWrites: Promise<any>[] = [
            browser.sessions.setTabValue(tabId, 'tab_uuid', tab.uuid),
            this.setTabWorkspaceId(tabId, workspaceId),
          ];
          if (tab.url && isSafe) {
            sessionWrites.push(browser.sessions.setTabValue(tabId, 'tab_url', tab.url));
          }
          if (tab.title && tab.title !== 'New Tab') {
            sessionWrites.push(browser.sessions.setTabValue(tabId, 'tab_title', tab.title));
          }
          await Promise.all(sessionWrites);

          if (tab.url && isSafe) {
            this.tabSessionCache.set(tabId, {
              url: tab.url,
              title: tab.title && tab.title !== 'New Tab' ? tab.title : undefined,
            });
          }

          if (workspaceId !== targetActiveWs && !tab.pinned) {
            inactiveCreatedTabIds.push(tabId);
          }
        }
      } catch (err) {
        console.error('[WorkspaceManager] Error creating tab:', err);
      }
    }

    if (inactiveCreatedTabIds.length > 0) {
      try {
        await browser.tabs.hide(inactiveCreatedTabIds);
      } catch {
        for (const id of inactiveCreatedTabIds) {
          try {
            await browser.tabs.hide(id);
          } catch {
            // Ignore if already hidden or not supported
          }
        }
      }
    }

    // 3. Update existing tabs
    for (const updateAction of plan.tabsToUpdate) {
      const tabId = updateAction.localTabId ?? uuidToTabId.get(updateAction.uuid);
      if (!tabId) continue;

      const updateProperties: browser.tabs._UpdateUpdateProperties = {};
      if (updateAction.url && isSafeWebUrl(updateAction.url)) {
        updateProperties.url = updateAction.url;
        this.tabSessionCache.delete(tabId);
      }
      if (updateAction.pinned !== undefined) updateProperties.pinned = updateAction.pinned;

      if (Object.keys(updateProperties).length > 0) {
        try {
          await browser.tabs.update(tabId, updateProperties);
        } catch (err) {
          console.warn(`[WorkspaceManager] Error updating tab ${tabId}:`, err);
        }
      }

      if (updateAction.workspaceId) {
        await this.setTabWorkspaceId(tabId, updateAction.workspaceId);
        if (updateAction.workspaceId !== targetActiveWs && !updateAction.pinned) {
          try {
            const currentTab = await browser.tabs.get(tabId);
            if (currentTab.active) {
              const allTabs = await browser.tabs.query({ currentWindow: true });
              const otherTab = allTabs.find((t) => t.id !== tabId && !t.hidden);
              if (otherTab && otherTab.id) {
                await browser.tabs.update(otherTab.id, { active: true });
              }
            }
            await browser.tabs.hide(tabId);
          } catch {}
        } else {
          try {
            await browser.tabs.show(tabId);
          } catch {}
        }
      }
    }

    // 4. Move tabs if needed
    for (const moveAction of plan.tabsToMove) {
      const tabId = moveAction.localTabId ?? uuidToTabId.get(moveAction.uuid);
      if (!tabId) continue;

      try {
        await browser.tabs.move(tabId, { index: moveAction.targetIndex });
      } catch (err) {
        console.warn(`[WorkspaceManager] Error moving tab ${tabId}:`, err);
      }
    }

    // 5. Close tabs planned for removal with zero-tab window prevention safeguard
    const currentTabsBeforeClose = await browser.tabs.query({ currentWindow: true });
    const currentTabIdSet = new Set(
      currentTabsBeforeClose.map((t) => t.id).filter((id): id is number => id !== undefined)
    );
    const extensionBaseUrl = browser.runtime.getURL('');
    const extensionTabIds = new Set(
      currentTabsBeforeClose
        .filter((t) => t.url && t.url.startsWith(extensionBaseUrl))
        .map((t) => t.id)
        .filter((id): id is number => id !== undefined)
    );
    const tabIdsToClose: number[] = [];

    for (const closeAction of plan.tabsToClose) {
      const targetTabId = closeAction.localTabId ?? uuidToTabId.get(closeAction.uuid);
      if (targetTabId !== undefined && currentTabIdSet.has(targetTabId) && !extensionTabIds.has(targetTabId)) {
        tabIdsToClose.push(targetTabId);
      }
    }

    const remainingTabsCount = currentTabsBeforeClose.length - tabIdsToClose.length;
    // If closing these tabs would leave 0 tabs in window, create a fallback tab first
    if (remainingTabsCount <= 0) {
      try {
        const fallbackTab = await browser.tabs.create({ active: true, url: 'about:blank' });
        if (fallbackTab.id !== undefined) {
          await Promise.all([
            this.getOrAssignTabUuid(fallbackTab.id),
            this.setTabWorkspaceId(fallbackTab.id, targetActiveWs),
          ]);
        }
      } catch (err) {
        console.error('[WorkspaceManager] Failed to create fallback tab before closing:', err);
      }
    }

    if (tabIdsToClose.length > 0) {
      for (const tabId of tabIdsToClose) {
        this.clearTabCache(tabId);
      }
      try {
        await browser.tabs.remove(tabIdsToClose);
      } catch {
        for (const tabId of tabIdsToClose) {
          if (extensionTabIds.has(tabId)) continue;
          try {
            await browser.tabs.remove(tabId);
          } catch (err) {
            console.warn(`[WorkspaceManager] Error closing tab ${tabId}:`, err);
          }
        }
      }
    }

    // 6. Switch active workspace if remote specified a different one and it exists
    // (Preserve focus if extension UI tab is currently active)
    const hasActiveExtensionTab = currentTabsBeforeClose.some(
      (t) => t.active && t.url && t.url.startsWith(extensionBaseUrl)
    );
    if (!hasActiveExtensionTab) {
      if (plan.activeWorkspaceId && plan.activeWorkspaceId !== activeWsId) {
        await this.switchToWorkspace(plan.activeWorkspaceId);
      } else {
        // Ensure active workspace has an active visible tab
        const currentWindowTabs = await browser.tabs.query({ currentWindow: true });
        const visibleTabs = currentWindowTabs.filter((t) => t.id !== undefined && !t.hidden);
        const wsResults = await Promise.all(
          visibleTabs.map(async (t) => ({
            tab: t,
            wsId: await this.getTabWorkspaceId(t.id as number, targetActiveWs),
          }))
        );
        const activeWsTabs = wsResults.filter((r) => r.wsId === targetActiveWs).map((r) => r.tab);

        if (activeWsTabs.length > 0 && !activeWsTabs.some((t) => t.active)) {
          const lastActive = await this.getLastActiveTab(targetActiveWs);
          let targetTab = activeWsTabs[0];
          if (lastActive) {
            const uuids = await Promise.all(
              activeWsTabs.map(async (t) => ({
                tab: t,
                uuid: await this.getOrAssignTabUuid(t.id as number),
              }))
            );
            const matched = uuids.find((item) => item.uuid === lastActive.uuid);
            if (matched) {
              targetTab = matched.tab;
            }
          }
          try {
            await browser.tabs.update(targetTab.id!, { active: true });
          } catch {}
        }
      }
    }
  }

  /**
   * Toggles the pinned status of a tab.
   */
  static async togglePinTab(tabId: number): Promise<boolean> {
    const tab = await browser.tabs.get(tabId);
    const newPinned = !tab.pinned;
    await browser.tabs.update(tabId, { pinned: newPinned });
    return newPinned;
  }

  /**
   * Retrieves all currently pinned tabs in the active window.
   */
  static async getPinnedTabs(): Promise<TabItem[]> {
    const tabs = await browser.tabs.query({ currentWindow: true, pinned: true });
    const validTabs = tabs.filter((tab): tab is browser.tabs.Tab & { id: number } => tab.id !== undefined);

    return Promise.all(
      validTabs.map(async (tab) => {
        const uuid = await this.getOrAssignTabUuid(tab.id);
        return {
          uuid,
          url: tab.url || 'about:blank',
          title: tab.title || 'Pinned Tab',
          favIconUrl: tab.favIconUrl,
          pinned: true,
          index: tab.index,
          localTabId: tab.id,
        };
      })
    );
  }

  /**
   * Moves a single tab to a target workspace, adjusting visibility if necessary.
   */
  static async moveTabToWorkspace(tabId: number, targetWorkspaceId: string): Promise<void> {
    return this.moveTabsToWorkspace([tabId], targetWorkspaceId);
  }

  /**
   * Moves multiple tabs to a target workspace, ensuring the window remains valid and inactive tabs are hidden.
   */
  static async moveTabsToWorkspace(tabIds: number[], targetWorkspaceId: string): Promise<void> {
    if (tabIds.length === 0) return;

    // Safely retrieve the tabs by ID rather than relying on fragile currentWindow queries
    const fetchedTabs = await Promise.all(
      tabIds.map(async (id) => {
        try {
          return await browser.tabs.get(id);
        } catch {
          return undefined;
        }
      })
    );
    const tabs = fetchedTabs.filter((tab): tab is browser.tabs.Tab => Boolean(tab && !tab.pinned));

    if (tabs.length === 0) return;

    const windowId = tabs[0].windowId;
    const [activeWs] = await Promise.all([
      this.getActiveWorkspaceId(),
      Promise.all(
        tabs.map((tab) =>
          tab.id !== undefined ? this.setTabWorkspaceId(tab.id, targetWorkspaceId) : Promise.resolve()
        )
      ),
    ]);

    // Query all tabs in the window where these tab(s) reside
    let windowTabs: browser.tabs.Tab[] = [];
    try {
      windowTabs = windowId !== undefined
        ? await browser.tabs.query({ windowId })
        : await browser.tabs.query({ currentWindow: true });
      if (windowTabs.length === 0) {
        windowTabs = await browser.tabs.query({});
      }
    } catch {
      try {
        windowTabs = await browser.tabs.query({});
      } catch {}
    }

    if (targetWorkspaceId !== activeWs) {
      const targetSet = new Set(tabs.map((t) => t.id).filter((id): id is number => id !== undefined));
      const activeTabToMove = windowTabs.find((t) => t.id !== undefined && targetSet.has(t.id) && t.active);

      if (activeTabToMove) {
        // Find another tab in the window that is not in targetSet and not hidden
        const remainingTab = windowTabs.find((t) => t.id !== undefined && !targetSet.has(t.id) && !t.hidden);
        if (remainingTab && remainingTab.id !== undefined) {
          await browser.tabs.update(remainingTab.id, { active: true });
        } else {
          const createProps: browser.tabs._CreateCreateProperties = {
            active: true,
            url: 'about:blank',
          };
          if (windowId !== undefined) {
            createProps.windowId = windowId;
          }
          const newTab = await browser.tabs.create(createProps);
          if (newTab.id !== undefined) {
            await Promise.all([
              this.getOrAssignTabUuid(newTab.id),
              this.setTabWorkspaceId(newTab.id, activeWs),
            ]);
          }
        }
      }

      const tabsToHide = tabs.map((t) => t.id).filter((id): id is number => id !== undefined);

      if (tabsToHide.length > 0) {
        try {
          await browser.tabs.hide(tabsToHide);
        } catch {
          for (const id of tabsToHide) {
            try {
              await browser.tabs.hide(id);
            } catch (err) {
              console.warn(`[WorkspaceManager] Could not hide tab ${id}:`, err);
            }
          }
        }
      }
    } else {
      // If moving into the currently active workspace, ensure tabs are visible
      const tabsToShow = tabs
        .filter((t) => t.hidden && t.id !== undefined)
        .map((t) => t.id as number);
      if (tabsToShow.length > 0) {
        try {
          await browser.tabs.show(tabsToShow);
        } catch (err) {
          console.warn('[WorkspaceManager] Failed to show moved tabs:', err);
        }
      }
    }
  }

  /**
   * Imports workspaces and pinned tabs in either 'merge' or 'replace' mode.
   */
  static async importWorkspacesAndTabs(
    importedWorkspaces: Workspace[],
    importedPinnedTabs: TabItem[],
    mode: 'merge' | 'replace' = 'replace',
    preferredActiveWorkspaceId?: string
  ): Promise<void> {
    if (importedWorkspaces.length === 0) {
      importedWorkspaces = [{ id: DEFAULT_WORKSPACE_ID, name: DEFAULT_WORKSPACE_NAME, tabs: [] }];
    }

    // Helper to safely create a tab with lazy materialization support
    const createSafeTab = async (
      url: string,
      title: string | undefined,
      isActive: boolean,
      isPinned: boolean,
      wsId: string,
      uuid: string
    ): Promise<number | undefined> => {
      const cleaned = typeof url === 'string' ? url.replace(CONTROL_CHAR_REGEX, '').trim() : '';
      const safeUrl = isSafeWebUrl(cleaned) ? cleaned : 'about:blank';
      const isHttp = safeUrl.startsWith('http://') || safeUrl.startsWith('https://');

      let newTab: browser.tabs.Tab | undefined;

      const createProps: browser.tabs._CreateCreateProperties = {
        active: isActive,
        pinned: isPinned,
      };
      if (safeUrl !== 'about:newtab') {
        createProps.url = safeUrl;
      }

      // Lazy materialization: in Firefox, inactive HTTP tabs can be created directly with discarded: true.
      if (isHttp && !isActive && !isPinned) {
        createProps.discarded = true;
        if (title && title !== 'New Tab') {
          createProps.title = title;
        }
      }

      try {
        newTab = await browser.tabs.create(createProps);
      } catch {
        try {
          newTab = await browser.tabs.create({
            active: isActive,
            pinned: isPinned,
            url: isHttp ? safeUrl : undefined,
          });
        } catch (err) {
          console.warn('[WorkspaceManager] Failed to create tab:', safeUrl, err);
          return undefined;
        }
      }

      if (newTab && newTab.id !== undefined) {
        const tabId = newTab.id;
        const sessionWrites: Promise<any>[] = [
          browser.sessions.setTabValue(tabId, 'tab_uuid', uuid),
          this.setTabWorkspaceId(tabId, wsId),
        ];
        if (safeUrl && safeUrl !== 'about:blank' && safeUrl !== 'about:newtab') {
          sessionWrites.push(browser.sessions.setTabValue(tabId, 'tab_url', safeUrl));
        }
        if (title && title !== 'New Tab') {
          sessionWrites.push(browser.sessions.setTabValue(tabId, 'tab_title', title));
        }
        await Promise.all(sessionWrites);
        if (isHttp) {
          this.tabSessionCache.set(tabId, {
            url: safeUrl,
            title: title && title !== 'New Tab' ? title : undefined,
          });
        }
        return tabId;
      }
      return undefined;
    };

    if (mode === 'replace') {
      // 1. Query and record IDs of all existing tabs before creating imported ones
      const existingTabs = await browser.tabs.query({ currentWindow: true });
      const oldTabIds = existingTabs
        .filter((t) => t.id !== undefined)
        .map((t) => t.id as number);

      const extensionTabs = existingTabs.filter((t) => t.url && t.url.startsWith(browser.runtime.getURL('')));
      const extensionTabIds = new Set(extensionTabs.map((t) => t.id).filter((id): id is number => id !== undefined));
      const hasActiveExtensionTab = extensionTabs.some((t) => t.active);

      const targetActiveWs = (preferredActiveWorkspaceId && importedWorkspaces.some((w) => w.id === preferredActiveWorkspaceId))
        ? preferredActiveWorkspaceId
        : importedWorkspaces[0].id;

      const createdTabIds = new Set<number>();
      const tabsToHide: number[] = [];

      // 2. Create pinned tabs from imported list
      for (const pinTab of importedPinnedTabs) {
        const createdId = await createSafeTab(
          pinTab.url,
          pinTab.title,
          false,
          true,
          targetActiveWs,
          pinTab.uuid || crypto.randomUUID()
        );
        if (createdId !== undefined) {
          createdTabIds.add(createdId);
        }
      }

      // 3. Create tabs for active workspace
      const activeWs = importedWorkspaces.find((w) => w.id === targetActiveWs) || importedWorkspaces[0];
      let activeTabCreated = false;

      for (let i = 0; i < activeWs.tabs.length; i++) {
        const tab = activeWs.tabs[i];
        // If an extension tab is active in foreground (e.g. restoring backup), do NOT steal focus!
        const shouldActivate = !hasActiveExtensionTab && i === 0;
        const createdId = await createSafeTab(
          tab.url,
          tab.title,
          shouldActivate,
          false,
          targetActiveWs,
          tab.uuid || crypto.randomUUID()
        );
        if (createdId !== undefined) {
          createdTabIds.add(createdId);
          if (shouldActivate) activeTabCreated = true;
        }
      }

      // Fallback if active workspace had no tabs created and no extension tab is active
      if (!activeTabCreated && !hasActiveExtensionTab) {
        const fallbackId = await createSafeTab(
          'about:blank',
          'New Tab',
          true,
          false,
          targetActiveWs,
          crypto.randomUUID()
        );
        if (fallbackId !== undefined) {
          createdTabIds.add(fallbackId);
        }
      }

      // 4. Create tabs for inactive workspaces
      for (const otherWs of importedWorkspaces) {
        if (otherWs.id === targetActiveWs) continue;
        for (const tab of otherWs.tabs) {
          const createdId = await createSafeTab(
            tab.url,
            tab.title,
            false,
            false,
            otherWs.id,
            tab.uuid || crypto.randomUUID()
          );
          if (createdId !== undefined) {
            createdTabIds.add(createdId);
            tabsToHide.push(createdId);
          }
        }
      }

      // 5. Hide inactive tabs in batch
      if (tabsToHide.length > 0) {
        try {
          await browser.tabs.hide(tabsToHide);
        } catch (err) {
          console.warn('[WorkspaceManager] Failed to batch hide inactive tabs on import, attempting individual hide:', err);
          for (const id of tabsToHide) {
            try {
              await browser.tabs.hide(id);
            } catch {}
          }
        }
      }

      // 6. Close ONLY the old tabs that existed prior to import in batch (preserving extension UI tabs)
      const oldTabsToRemove = oldTabIds.filter(
        (oldId) => !extensionTabIds.has(oldId) && !createdTabIds.has(oldId)
      );
      if (oldTabsToRemove.length > 0) {
        for (const oldId of oldTabsToRemove) {
          this.clearTabCache(oldId);
        }
        try {
          await browser.tabs.remove(oldTabsToRemove);
        } catch {
          for (const oldId of oldTabsToRemove) {
            try {
              await browser.tabs.remove(oldId);
            } catch {}
          }
        }
      }

      // 7. Save stored workspaces and active workspace ID
      await this.saveStoredWorkspaces(
        importedWorkspaces.map((w, idx) => ({
          id: w.id,
          name: w.name,
          customType: w.customType,
          customValue: w.customValue,
          color: w.color,
          icon: w.icon,
          order: typeof w.order === 'number' ? w.order : idx,
          isDivider: w.isDivider,
          isArchived: w.isArchived,
        }))
      );
      await this.setActiveWorkspaceId(targetActiveWs);

      // 8. Ensure extension UI tab stays active in foreground if it was open
      if (hasActiveExtensionTab) {
        const currentActiveExt = extensionTabs.find((t) => t.active) || extensionTabs[0];
        if (currentActiveExt && currentActiveExt.id !== undefined) {
          try {
            await browser.tabs.update(currentActiveExt.id, { active: true });
          } catch {}
        }
      }

    } else {
      // MODE: 'merge'
      const stored = await this.getStoredWorkspaces();
      const existingIds = new Set(stored.map((w) => w.id));
      const newWorkspacesToStore: StoredWorkspace[] = [...stored];
      const tabsToHide: number[] = [];

      // Create pinned tabs if not existing
      const existingPinned = await browser.tabs.query({ currentWindow: true, pinned: true });
      const existingPinnedUrls = new Set(existingPinned.map((t) => t.url));

      for (const pinTab of importedPinnedTabs) {
        if (!existingPinnedUrls.has(pinTab.url)) {
          await createSafeTab(
            pinTab.url,
            pinTab.title,
            false,
            true,
            stored[0]?.id || DEFAULT_WORKSPACE_ID,
            pinTab.uuid || crypto.randomUUID()
          );
        }
      }

      // Append new workspaces and create their hidden tabs
      for (const ws of importedWorkspaces) {
        let wsId = ws.id;
        if (existingIds.has(wsId)) {
          wsId = `ws-${crypto.randomUUID().slice(0, 6)}`;
        }
        existingIds.add(wsId);
        newWorkspacesToStore.push({
          id: wsId,
          name: ws.name,
          customType: ws.customType,
          customValue: ws.customValue,
          color: ws.color,
          icon: ws.icon,
          order: typeof ws.order === 'number' ? ws.order : newWorkspacesToStore.length,
          isDivider: ws.isDivider,
          isArchived: ws.isArchived,
        });

        for (const tab of ws.tabs) {
          const createdId = await createSafeTab(
            tab.url,
            tab.title,
            false,
            false,
            wsId,
            tab.uuid || crypto.randomUUID()
          );
          if (createdId !== undefined) {
            tabsToHide.push(createdId);
          }
        }
      }

      if (tabsToHide.length > 0) {
        try {
          await browser.tabs.hide(tabsToHide);
        } catch (err) {
          console.warn('[WorkspaceManager] Failed to hide merged tabs:', err);
        }
      }

      await this.saveStoredWorkspaces(newWorkspacesToStore);
    }
  }
}
