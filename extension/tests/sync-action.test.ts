import { describe, it, expect } from 'vitest';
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
} from '../src/sync-action.js';
import { LocalVersionState, SyncPayload } from '../src/types.js';

describe('determineSyncAction Pure Decision Engine', () => {
  const createMockSnapshot = (version?: number, updatedAt: number = 1000): SyncPayload => ({
    client_id: 'firefox-remote',
    updated_at: updatedAt,
    version,
    active_workspace_id: 'default',
    workspaces: [
      {
        id: 'default',
        name: 'Main',
        tabs: [],
      },
    ],
  });

  describe('When server snapshot is null', () => {
    it('returns push when server has no snapshot yet', () => {
      const action = determineSyncAction(null, {
        version: 1,
        updatedAt: 1000,
        hasLocalChanges: false,
        initialSyncCompleted: true,
      });
      expect(action).toBe('push');
    });

    it('returns push when server has no snapshot even on initial setup', () => {
      const action = determineSyncAction(null, {
        version: 0,
        updatedAt: 0,
        hasLocalChanges: false,
        initialSyncCompleted: false,
      });
      expect(action).toBe('push');
    });
  });

  describe('Fresh installation / Uninitialized client safeguard', () => {
    it('returns pull when extension is newly installed and server has an existing snapshot', () => {
      const serverSnapshot = createMockSnapshot(5, 1000);
      const action = determineSyncAction(serverSnapshot, {
        version: 0,
        updatedAt: 0,
        hasLocalChanges: false,
        initialSyncCompleted: false,
      });
      expect(action).toBe('pull');
    });

    it('returns pull on fresh install even if local browser opened tabs (hasLocalChanges is true)', () => {
      const serverSnapshot = createMockSnapshot(5, 1000);
      const action = determineSyncAction(serverSnapshot, {
        version: 0,
        updatedAt: 0,
        hasLocalChanges: true,
        initialSyncCompleted: false,
      });
      expect(action).toBe('pull');
    });

    it('returns pull if initialSyncCompleted is undefined but version and updatedAt are 0', () => {
      const serverSnapshot = createMockSnapshot(1, 1000);
      const action = determineSyncAction(serverSnapshot, {
        version: 0,
        updatedAt: 0,
        hasLocalChanges: false,
      });
      expect(action).toBe('pull');
    });
  });

  describe('Numeric version comparisons', () => {
    it('returns pull when server contains a newer version than local instance (another PC worked)', () => {
      const serverSnapshot = createMockSnapshot(5, 1000);
      const action = determineSyncAction(serverSnapshot, {
        version: 3,
        updatedAt: 900,
        hasLocalChanges: false,
        initialSyncCompleted: true,
      });
      expect(action).toBe('pull');
    });

    it('returns none when server contains an equal version to local instance and no local changes (do nothing)', () => {
      const serverSnapshot = createMockSnapshot(5, 1000);
      const action = determineSyncAction(serverSnapshot, {
        version: 5,
        updatedAt: 1000,
        hasLocalChanges: false,
        initialSyncCompleted: true,
      });
      expect(action).toBe('none');
    });

    it('returns push when server contains an equal base version but local has unpushed offline changes', () => {
      // Laptop was outside and made changes that were not pushed -> local is newer -> push!
      const serverSnapshot = createMockSnapshot(5, 1000);
      const action = determineSyncAction(serverSnapshot, {
        version: 5,
        updatedAt: 1000,
        hasLocalChanges: true,
        initialSyncCompleted: true,
      });
      expect(action).toBe('push');
    });

    it('returns push when server contains a lower version than local instance', () => {
      const serverSnapshot = createMockSnapshot(4, 1000);
      const action = determineSyncAction(serverSnapshot, {
        version: 5,
        updatedAt: 1100,
        hasLocalChanges: false,
        initialSyncCompleted: true,
      });
      expect(action).toBe('push');
    });

    it('returns push when local version is higher than server even if isLocalSessionMissingTabs is true (laptop worked offline and closed tabs)', () => {
      const serverSnapshot = createMockSnapshot(195, 1000);
      serverSnapshot.workspaces[0].tabs = [
        { uuid: 'tab-1', url: 'https://example.com/1', title: 'Example 1', pinned: false, index: 0 },
        { uuid: 'tab-2', url: 'https://example.com/2', title: 'Example 2', pinned: false, index: 1 },
      ];
      // Laptop closed 2 tabs offline and bumped version to 196
      const action = determineSyncAction(serverSnapshot, {
        version: 196,
        updatedAt: 1200,
        hasLocalChanges: true,
        initialSyncCompleted: true,
        isLocalSessionMissingTabs: true,
      });
      expect(action).toBe('push');
    });

    it('returns push when versions match and hasLocalChanges is true even if isLocalSessionMissingTabs is true (offline modifications with closed tabs)', () => {
      const serverSnapshot = createMockSnapshot(195, 1000);
      serverSnapshot.workspaces[0].tabs = [
        { uuid: 'tab-1', url: 'https://example.com/1', title: 'Example 1', pinned: false, index: 0 },
      ];
      const action = determineSyncAction(serverSnapshot, {
        version: 195,
        updatedAt: 1000,
        hasLocalChanges: true,
        initialSyncCompleted: true,
        isLocalSessionMissingTabs: true,
      });
      expect(action).toBe('push');
    });

    it('returns pull when server version is higher than local base version even if local has unpushed changes', () => {
      // Remote desktop pushed v7 while laptop was offline at v4 -> remote is ahead -> pull!
      const serverSnapshot = createMockSnapshot(7, 1000);
      const action = determineSyncAction(serverSnapshot, {
        version: 4,
        updatedAt: 1000,
        hasLocalChanges: true,
        initialSyncCompleted: true,
      });
      expect(action).toBe('pull');
    });

    it('returns pull when versions match but local session is missing remote tabs (e.g. restart without session restore)', () => {
      const serverSnapshot = createMockSnapshot(5, 1000);
      serverSnapshot.workspaces[0].tabs = [
        { uuid: 'tab-1', url: 'https://example.com', title: 'Example', pinned: false, index: 0 },
      ];
      const action = determineSyncAction(serverSnapshot, {
        version: 5,
        updatedAt: 1000,
        hasLocalChanges: false,
        initialSyncCompleted: true,
        isLocalSessionMissingTabs: true,
      });
      expect(action).toBe('pull');
    });

    it('returns none when versions match and isLocalSessionMissingTabs is true but server has 0 tabs', () => {
      const serverSnapshot = createMockSnapshot(5, 1000);
      serverSnapshot.workspaces[0].tabs = [];
      const action = determineSyncAction(serverSnapshot, {
        version: 5,
        updatedAt: 1000,
        hasLocalChanges: false,
        initialSyncCompleted: true,
        isLocalSessionMissingTabs: true,
      });
      expect(action).toBe('none');
    });
  });

  describe('Timestamp fallback comparisons (when versions are absent/uninitialized)', () => {
    it('returns pull when server has a newer timestamp than local instance', () => {
      const serverSnapshot = createMockSnapshot(undefined, 2000);
      const action = determineSyncAction(serverSnapshot, {
        version: 0,
        updatedAt: 1000,
        hasLocalChanges: false,
        initialSyncCompleted: true,
      });
      expect(action).toBe('pull');
    });

    it('returns none when server has an equal timestamp and no local changes', () => {
      const serverSnapshot = createMockSnapshot(undefined, 1000);
      const action = determineSyncAction(serverSnapshot, {
        version: 0,
        updatedAt: 1000,
        hasLocalChanges: false,
        initialSyncCompleted: true,
      });
      expect(action).toBe('none');
    });

    it('returns push when server has an older timestamp than local instance', () => {
      const serverSnapshot = createMockSnapshot(undefined, 900);
      const action = determineSyncAction(serverSnapshot, {
        version: 0,
        updatedAt: 1000,
        hasLocalChanges: false,
        initialSyncCompleted: true,
      });
      expect(action).toBe('push');
    });

    it('returns push when timestamps are equal but local has unpushed changes', () => {
      const serverSnapshot = createMockSnapshot(undefined, 1000);
      const action = determineSyncAction(serverSnapshot, {
        version: 0,
        updatedAt: 1000,
        hasLocalChanges: true,
        initialSyncCompleted: true,
      });
      expect(action).toBe('push');
    });
  });

  describe('isNonSyncUrl URL Filtering', () => {
    it('identifies undefined, null, and empty string as non-sync URLs', () => {
      expect(isNonSyncUrl(undefined)).toBe(true);
      expect(isNonSyncUrl(null)).toBe(true);
      expect(isNonSyncUrl('')).toBe(true);
      expect(isNonSyncUrl('   ')).toBe(true);
    });

    it('identifies about: pages as non-sync URLs', () => {
      expect(isNonSyncUrl('about:blank')).toBe(true);
      expect(isNonSyncUrl('about:newtab')).toBe(true);
      expect(isNonSyncUrl('about:home')).toBe(true);
      expect(isNonSyncUrl('about:preferences')).toBe(true);
      expect(isNonSyncUrl('about:preferences#privacy')).toBe(true);
      expect(isNonSyncUrl('about:config')).toBe(true);
      expect(isNonSyncUrl('about:addons')).toBe(true);
      expect(isNonSyncUrl('about:debugging')).toBe(true);
    });

    it('identifies moz-extension:// pages as non-sync URLs', () => {
      expect(isNonSyncUrl('moz-extension://a3f5-6789-bcde/popup/index.html')).toBe(true);
      expect(isNonSyncUrl('moz-extension://some-uuid/settings.html')).toBe(true);
    });

    it('identifies chrome:// and internal schemes as non-sync URLs', () => {
      expect(isNonSyncUrl('chrome://browser/content/browser.xhtml')).toBe(true);
      expect(isNonSyncUrl('resource://gre/modules/Services.jsm')).toBe(true);
      expect(isNonSyncUrl('view-source:about:blank')).toBe(true);
    });

    it('allows normal web URLs to trigger sync', () => {
      expect(isNonSyncUrl('https://github.com/marco/SynapseTab')).toBe(false);
      expect(isNonSyncUrl('http://localhost:8080')).toBe(false);
      expect(isNonSyncUrl('https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons')).toBe(false);
      expect(isNonSyncUrl('http://192.168.1.100:3000')).toBe(false);
    });
  });

  describe('evaluateSessionMissingTabs pure evaluator', () => {
    const createRemoteWithTabs = (count: number): SyncPayload => {
      const tabs = Array.from({ length: count }, (_, i) => ({
        uuid: `tab-uuid-${i + 1}`,
        url: `https://example.com/${i + 1}`,
        title: `Tab ${i + 1}`,
        pinned: false,
        index: i,
      }));
      return {
        client_id: 'remote-1',
        updated_at: 1000,
        version: 366,
        active_workspace_id: 'ws-1',
        workspaces: [
          {
            id: 'ws-1',
            name: 'Main',
            tabs,
          },
        ],
      };
    };

    it('returns isMissing: false when 96 out of 97 remote tabs match locally (user closed 1 tab or minor disparity)', () => {
      const remote = createRemoteWithTabs(97);
      // Local has 96 matching tabs
      const localTabs: LocalTabSummary[] = Array.from({ length: 96 }, (_, i) => ({
        id: i + 1,
        url: `https://example.com/${i + 1}`,
        uuid: `tab-uuid-${i + 1}`,
      }));

      const result = evaluateSessionMissingTabs(remote, localTabs);
      expect(result.isMissing).toBe(false);
      expect(result.matchingCount).toBe(96);
      expect(result.remoteTabsCount).toBe(97);
      expect(result.reason).toContain('Session is intact');
    });

    it('returns isMissing: false when even 1 remote tab matches locally', () => {
      const remote = createRemoteWithTabs(50);
      const localTabs: LocalTabSummary[] = [
        { id: 1, url: 'https://example.com/1', uuid: 'tab-uuid-1' },
      ];

      const result = evaluateSessionMissingTabs(remote, localTabs);
      expect(result.isMissing).toBe(false);
      expect(result.matchingCount).toBe(1);
    });

    it('returns isMissing: true when 0 tabs match and local has only 1 default newtab (fresh launch without session restore)', () => {
      const remote = createRemoteWithTabs(97);
      const localTabs: LocalTabSummary[] = [
        { id: 1, url: 'about:newtab', uuid: 'new-random-uuid' },
      ];

      const result = evaluateSessionMissingTabs(remote, localTabs);
      expect(result.isMissing).toBe(true);
      expect(result.matchingCount).toBe(0);
      expect(result.remoteTabsCount).toBe(97);
      expect(result.reason).toContain('Fresh browser session detected');
    });

    it('returns isMissing: true when 0 tabs match and local tab list is empty', () => {
      const remote = createRemoteWithTabs(10);
      const localTabs: LocalTabSummary[] = [];

      const result = evaluateSessionMissingTabs(remote, localTabs);
      expect(result.isMissing).toBe(true);
      expect(result.matchingCount).toBe(0);
    });

    it('returns isMissing: false when remote has 0 tabs', () => {
      const remote: SyncPayload = {
        client_id: 'remote-1',
        updated_at: 1000,
        version: 1,
        active_workspace_id: 'ws-1',
        workspaces: [{ id: 'ws-1', name: 'Main', tabs: [] }],
      };
      const localTabs: LocalTabSummary[] = [
        { id: 1, url: 'about:newtab' },
      ];

      const result = evaluateSessionMissingTabs(remote, localTabs);
      expect(result.isMissing).toBe(false);
      expect(result.remoteTabsCount).toBe(0);
    });

    it('returns isMissing: false when remote snapshot is null', () => {
      const result = evaluateSessionMissingTabs(null, [{ id: 1, url: 'about:newtab' }]);
      expect(result.isMissing).toBe(false);
    });

    it('returns isMissing: false when 0 tabs match but local has a full non-matching session (different URLs)', () => {
      const remote = createRemoteWithTabs(5);
      const localTabs: LocalTabSummary[] = [
        { id: 1, url: 'https://github.com', uuid: 'unrelated-1' },
        { id: 2, url: 'https://news.ycombinator.com', uuid: 'unrelated-2' },
      ];

      const result = evaluateSessionMissingTabs(remote, localTabs);
      expect(result.isMissing).toBe(false);
      expect(result.matchingCount).toBe(0);
      expect(result.reason).toContain('active non-matching browsing state');
    });
  });

  describe('Manual Sync Pure Decision Engine', () => {
    const createLocalState = (overrides: Partial<LocalVersionState> = {}): LocalVersionState => ({
      version: 5,
      updatedAt: 1000,
      hasLocalChanges: false,
      initialSyncCompleted: true,
      ...overrides,
    });

    describe('resolveLastSyncedVersion', () => {
      it('returns lastSyncedVersion when it is a finite number >= 0', () => {
        expect(resolveLastSyncedVersion({ version: 5, hasLocalChanges: true, lastSyncedVersion: 3 })).toBe(3);
        expect(resolveLastSyncedVersion({ version: 2, hasLocalChanges: true, lastSyncedVersion: 0 })).toBe(0);
      });

      it('falls back to Math.max(0, version - 1) when hasLocalChanges is true and lastSyncedVersion is missing or invalid', () => {
        expect(resolveLastSyncedVersion({ version: 5, hasLocalChanges: true })).toBe(4);
        expect(resolveLastSyncedVersion({ version: 0, hasLocalChanges: true })).toBe(0);
        expect(resolveLastSyncedVersion({ version: 5, hasLocalChanges: true, lastSyncedVersion: -1 })).toBe(4);
        expect(resolveLastSyncedVersion({ version: 5, hasLocalChanges: true, lastSyncedVersion: Number.NaN })).toBe(4);
        expect(resolveLastSyncedVersion({ version: Number.NaN, hasLocalChanges: true })).toBe(0);
      });

      it('falls back to Math.max(0, version) when hasLocalChanges is false and lastSyncedVersion is missing', () => {
        expect(resolveLastSyncedVersion({ version: 5, hasLocalChanges: false })).toBe(5);
        expect(resolveLastSyncedVersion({ version: 0 })).toBe(0);
        expect(resolveLastSyncedVersion({ version: -3 })).toBe(0);
        expect(resolveLastSyncedVersion({ version: Number.POSITIVE_INFINITY })).toBe(0);
      });
    });

    describe('computeNextPushVersion', () => {
      it('computes max(local, remote) + 1 with a minimum of 1', () => {
        expect(computeNextPushVersion(0, 0)).toBe(1);
        expect(computeNextPushVersion(0, null)).toBe(1);
        expect(computeNextPushVersion(0, undefined)).toBe(1);
        expect(computeNextPushVersion(-2, -1)).toBe(1);
        expect(computeNextPushVersion(5, 3)).toBe(6);
        expect(computeNextPushVersion(3, 8)).toBe(9);
        expect(computeNextPushVersion(Number.NaN, 4)).toBe(5);
      });
    });

    describe('evaluateManualPull', () => {
      it('returns none when remoteSnapshot is null', () => {
        const res = evaluateManualPull(null, createLocalState({ version: 3 }), { autoSync: false });
        expect(res.action).toBe('none');
        expect(res.remoteVersion).toBe(0);
        expect(res.localVersion).toBe(3);
        expect(res.reason).toBe('No workspace snapshot found on remote server.');
      });

      it('in Manual Mode, returns confirm when hasLocalChanges is true and force is not set', () => {
        const remote = createMockSnapshot(4, 900);
        const local = createLocalState({ version: 5, hasLocalChanges: true, lastSyncedVersion: 4 });
        const res = evaluateManualPull(remote, local, { autoSync: false });
        expect(res.action).toBe('confirm');
        expect(res.remoteVersion).toBe(4);
        expect(res.localVersion).toBe(5);
        expect(res.lastSyncedVersion).toBe(4);
        expect(res.reason).toBe('Local unpushed changes will be overwritten by the server state.');
      });

      it('in Manual Mode, returns pull when force is true even if hasLocalChanges is true', () => {
        const remote = createMockSnapshot(4, 900);
        const local = createLocalState({ version: 5, hasLocalChanges: true, lastSyncedVersion: 4 });
        const res = evaluateManualPull(remote, local, { autoSync: false, force: true });
        expect(res.action).toBe('pull');
      });

      it('in Manual Mode, always pulls remote state when no local changes exist, even if remoteVersion <= localVersion', () => {
        const remote = createMockSnapshot(2, 800);
        const local = createLocalState({ version: 5, hasLocalChanges: false, lastSyncedVersion: 5 });
        const res = evaluateManualPull(remote, local, { autoSync: false });
        expect(res.action).toBe('pull');
        expect(res.remoteVersion).toBe(2);
      });

      it('in Auto Mode, returns pull when force is true even if remote is not newer', () => {
        const remote = createMockSnapshot(3, 800);
        const local = createLocalState({ version: 5 });
        const res = evaluateManualPull(remote, local, { autoSync: true, force: true });
        expect(res.action).toBe('pull');
      });

      it('in Auto Mode, pulls only when remoteVersion > localVersion (both > 0)', () => {
        const local = createLocalState({ version: 5 });
        expect(evaluateManualPull(createMockSnapshot(6, 1000), local, { autoSync: true }).action).toBe('pull');
        expect(evaluateManualPull(createMockSnapshot(5, 2000), local, { autoSync: true }).action).toBe('none');
        expect(evaluateManualPull(createMockSnapshot(4, 2000), local, { autoSync: true }).action).toBe('none');
      });

      it('in Auto Mode, falls back to updated_at when versions are 0 or missing', () => {
        const local = createLocalState({ version: 0, updatedAt: 1000 });
        expect(evaluateManualPull(createMockSnapshot(undefined, 1500), local, { autoSync: true }).action).toBe('pull');
        expect(evaluateManualPull(createMockSnapshot(undefined, 1000), local, { autoSync: true }).action).toBe('none');
        expect(evaluateManualPull(createMockSnapshot(undefined, 500), local, { autoSync: true }).action).toBe('none');
      });
    });

    describe('evaluateManualPush', () => {
      it('pushes without conflict when remoteSnapshot is null', () => {
        const local = createLocalState({ version: 2, hasLocalChanges: true });
        const res = evaluateManualPush(null, local);
        expect(res.action).toBe('push');
        expect(res.conflict).toBe(false);
        expect(res.targetVersion).toBe(3);
        expect(res.remoteVersion).toBe(0);
      });

      it('detects conflict and returns confirm when remoteVersion > lastSyncedVersion', () => {
        const remote = createMockSnapshot(7, 2000);
        const local = createLocalState({ version: 6, hasLocalChanges: true, lastSyncedVersion: 5 });
        const res = evaluateManualPush(remote, local);
        expect(res.action).toBe('confirm');
        expect(res.conflict).toBe(true);
        expect(res.targetVersion).toBe(8);
        expect(res.lastSyncedVersion).toBe(5);
      });

      it('returns push when conflict exists but force is true', () => {
        const remote = createMockSnapshot(7, 2000);
        const local = createLocalState({ version: 6, hasLocalChanges: true, lastSyncedVersion: 5 });
        const res = evaluateManualPush(remote, local, { force: true });
        expect(res.action).toBe('push');
        expect(res.conflict).toBe(true);
        expect(res.targetVersion).toBe(8);
      });

      it('detects conflict in timestamp fallback when remote is newer and !hasLocalChanges', () => {
        const remote = createMockSnapshot(undefined, 2000);
        const local = createLocalState({ version: 0, updatedAt: 1000, hasLocalChanges: false });
        const res = evaluateManualPush(remote, local);
        expect(res.action).toBe('confirm');
        expect(res.conflict).toBe(true);
      });

      it('does not flag conflict in timestamp fallback when hasLocalChanges is true', () => {
        const remote = createMockSnapshot(undefined, 2000);
        const local = createLocalState({ version: 0, updatedAt: 1000, hasLocalChanges: true });
        const res = evaluateManualPush(remote, local);
        expect(res.action).toBe('push');
        expect(res.conflict).toBe(false);
      });

      it('detects conflict when initialSyncCompleted is false and remoteSnapshot exists', () => {
        const remote = createMockSnapshot(1, 1000);
        const local = createLocalState({ version: 1, lastSyncedVersion: 1, initialSyncCompleted: false });
        const res = evaluateManualPush(remote, local);
        expect(res.action).toBe('confirm');
        expect(res.conflict).toBe(true);
      });

      it('returns push without conflict when remoteVersion <= lastSyncedVersion', () => {
        const remote = createMockSnapshot(5, 1000);
        const local = createLocalState({ version: 6, hasLocalChanges: true, lastSyncedVersion: 5 });
        const res = evaluateManualPush(remote, local);
        expect(res.action).toBe('push');
        expect(res.conflict).toBe(false);
        expect(res.targetVersion).toBe(7);
      });
    });

    describe('evaluateEnableAutoSync', () => {
      it('returns push when remoteSnapshot is null', () => {
        const local = createLocalState({ version: 2, hasLocalChanges: true, lastSyncedVersion: 1 });
        const res = evaluateEnableAutoSync(null, local);
        expect(res.action).toBe('push');
        expect(res.remoteVersion).toBe(0);
        expect(res.targetVersion).toBe(3);
      });

      it('returns conflict when both local and remote are ahead (numeric versions)', () => {
        const remote = createMockSnapshot(7, 2000);
        const local = createLocalState({ version: 6, hasLocalChanges: true, lastSyncedVersion: 5 });
        const res = evaluateEnableAutoSync(remote, local);
        expect(res.action).toBe('conflict');
        expect(res.remoteVersion).toBe(7);
        expect(res.localVersion).toBe(6);
        expect(res.lastSyncedVersion).toBe(5);
      });

      it('returns conflict when local is ahead and initialSyncCompleted is false', () => {
        const remote = createMockSnapshot(3, 2000);
        const local = createLocalState({ version: 4, hasLocalChanges: true, lastSyncedVersion: 3, initialSyncCompleted: false });
        const res = evaluateEnableAutoSync(remote, local);
        expect(res.action).toBe('conflict');
      });

      it('returns push when only local is ahead', () => {
        const remote = createMockSnapshot(5, 1000);
        const local = createLocalState({ version: 6, hasLocalChanges: true, lastSyncedVersion: 5 });
        const res = evaluateEnableAutoSync(remote, local);
        expect(res.action).toBe('push');
        expect(res.targetVersion).toBe(7);
      });

      it('returns pull when only remote is ahead', () => {
        const remote = createMockSnapshot(8, 2000);
        const local = createLocalState({ version: 5, hasLocalChanges: false, lastSyncedVersion: 5 });
        const res = evaluateEnableAutoSync(remote, local);
        expect(res.action).toBe('pull');
        expect(res.remoteVersion).toBe(8);
      });

      it('returns none when local and remote are in sync', () => {
        const remote = createMockSnapshot(5, 1000);
        const local = createLocalState({ version: 5, hasLocalChanges: false, lastSyncedVersion: 5 });
        const res = evaluateEnableAutoSync(remote, local);
        expect(res.action).toBe('none');
      });

      it('handles timestamp fallback when remoteVersion is 0', () => {
        const localClean = createLocalState({ version: 0, updatedAt: 1000, hasLocalChanges: false });
        const localDirty = createLocalState({ version: 0, updatedAt: 1000, hasLocalChanges: true });

        expect(evaluateEnableAutoSync(createMockSnapshot(undefined, 1500), localClean).action).toBe('pull');
        expect(evaluateEnableAutoSync(createMockSnapshot(undefined, 1500), localDirty).action).toBe('conflict');
        expect(evaluateEnableAutoSync(createMockSnapshot(undefined, 1000), localDirty).action).toBe('push');
        expect(evaluateEnableAutoSync(createMockSnapshot(undefined, 1000), localClean).action).toBe('none');
      });
    });
  });
});
