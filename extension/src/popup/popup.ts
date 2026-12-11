import {
  Workspace,
  WorkspaceCustomType,
  SynapseSettings,
  SyncStatus,
  PullNowResponse,
  PushNowResponse,
  SetAutoSyncResponse,
  AutoSyncConflictResolution,
  BackupMetadata,
  BackupRecord,
  BackupConfig,
  BackupListResponse,
  DebugLogEntry,
  DebugDataResponse,
} from '../types.js';
import { importFromStgFormat, StgImportResult } from '../stg-adapter.js';
import {
  importFromSynapseFormat,
  detectBackupFormat,
  SynapseTabImportResult,
} from '../backup-format.js';
import { getContrastingTextColor } from '../theme/tokens.js';
import { SynapseApiClient, TestConnectionResult } from '../api.js';

const DEFAULT_ACCENT_COLOR = '#38bdf8';
const MAX_BACKUP_FILE_BYTES = 15 * 1024 * 1024;
const DEFAULT_FAVICON_URL =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#85858b" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/></svg>'
  );

let currentWorkspaces: Workspace[] = [];
let activeWorkspaceId = 'default';
let currentSettings: SynapseSettings;
let loadedStgResult: StgImportResult | null = null;
let loadedSynapseResult: SynapseTabImportResult | null = null;
let currentImportType: 'synapsetab' | 'stg' | null = null;
let rawImportedJson: any = null;
let workspacesDirty = false;

// Modal Editing State
let editingWorkspace: Workspace | null = null;
let currentEditType: WorkspaceCustomType = 'emoji';
let currentEditValue = '🚀';
let currentEditColor = DEFAULT_ACCENT_COLOR;

interface SvgChildSpec {
  tag: 'path' | 'polyline' | 'line' | 'circle' | 'rect';
  attrs: Record<string, string>;
}

/**
 * Creates an inline SVG element safely via DOM APIs without innerHTML.
 */
function createSvgElement(
  width: number,
  height: number,
  children: SvgChildSpec[],
  options: { viewBox?: string; strokeWidth?: string; fill?: string; stroke?: string } = {}
): SVGSVGElement {
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.setAttribute('viewBox', options.viewBox || '0 0 24 24');
  svg.setAttribute('fill', options.fill || 'none');
  svg.setAttribute('stroke', options.stroke || 'currentColor');
  svg.setAttribute('stroke-width', options.strokeWidth || '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');

  for (const child of children) {
    const el = document.createElementNS(svgNS, child.tag);
    for (const [key, val] of Object.entries(child.attrs)) {
      el.setAttribute(key, val);
    }
    svg.appendChild(el);
  }
  return svg;
}

/**
 * Validates tab favicon URLs, permitting only http:, https:, or data:image/.
 */
function getSafeFaviconUrl(url?: string): string {
  if (!url) return DEFAULT_FAVICON_URL;
  const trimmed = url.trim();
  if (/^(https?:\/\/|data:image\/)/i.test(trimmed)) {
    return trimmed;
  }
  return DEFAULT_FAVICON_URL;
}

/**
 * Validates and normalizes hex colors before applying inline styles.
 */
function getSafeHexColor(color?: string, fallback: string = DEFAULT_ACCENT_COLOR): string {
  if (!color) return fallback;
  const trimmed = color.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed;
  }
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return fallback;
}

// DOM Elements - Header & Global
const statusBadge = document.getElementById('statusBadge') as HTMLElement;
const statusLabel = document.getElementById('statusLabel') as HTMLElement;
const autoSyncQuickToggle = document.getElementById('autoSyncQuickToggle') as HTMLButtonElement | null;
const autoSyncQuickLabel = document.getElementById('autoSyncQuickLabel') as HTMLElement | null;
const pullNowBtn = document.getElementById('pullNowBtn') as HTMLButtonElement | null;
const pushNowBtn = (document.getElementById('pushNowBtn') || document.getElementById('syncNowBtn')) as HTMLButtonElement;
const settingsBtn = document.getElementById('settingsBtn') as HTMLButtonElement;
const lastSyncedText = document.getElementById('lastSyncedText') as HTMLElement;

// Navigation
const navWorkspaces = document.getElementById('navWorkspaces') as HTMLButtonElement;
const navBackups = document.getElementById('navBackups') as HTMLButtonElement;
const navImportExport = document.getElementById('navImportExport') as HTMLButtonElement;
const navSettings = document.getElementById('navSettings') as HTMLButtonElement;
const navCustomization = document.getElementById('navCustomization') as HTMLButtonElement | null;
const navDebug = document.getElementById('navDebug') as HTMLButtonElement | null;
const navInformation = document.getElementById('navInformation') as HTMLButtonElement | null;
const navDestroy = document.getElementById('navDestroy') as HTMLButtonElement | null;

// Main Sections
const workspacesSection = document.getElementById('workspacesSection') as HTMLElement;
const backupsSection = document.getElementById('backupsSection') as HTMLElement;
const importExportSection = document.getElementById('importExportSection') as HTMLElement;
const settingsSection = document.getElementById('settingsSection') as HTMLElement;
const customizationSection = document.getElementById('customizationSection') as HTMLElement | null;
const debugSection = document.getElementById('debugSection') as HTMLElement;
const informationSection = document.getElementById('informationSection') as HTMLElement | null;
const destroySection = document.getElementById('destroySection') as HTMLElement | null;

// Customization Section Elements
const debounceManualNotice = document.getElementById('debounceManualNotice') as HTMLElement | null;
const debounceTimingControls = document.getElementById('debounceTimingControls') as HTMLElement | null;
const settingDebounceDelay = document.getElementById('settingDebounceDelay') as HTMLInputElement | null;
const saveCustomizationBtn = document.getElementById('saveCustomizationBtn') as HTMLButtonElement | null;
const resetCustomizationBtn = document.getElementById('resetCustomizationBtn') as HTMLButtonElement | null;
const customizationFeedbackMsg = document.getElementById('customizationFeedbackMsg') as HTMLElement | null;

// Information Section Elements
const infoVersionBadge = document.getElementById('infoVersionBadge') as HTMLElement | null;
const infoExtensionVersion = document.getElementById('infoExtensionVersion') as HTMLElement | null;
const infoPlatformEngine = document.getElementById('infoPlatformEngine') as HTMLElement | null;

// Destroy Section Elements
const destroyCardTitle = document.getElementById('destroyCardTitle') as HTMLElement | null;
const destroyDesc = document.getElementById('destroyDesc') as HTMLElement | null;
const destroyRemoteListItem = document.getElementById('destroyRemoteListItem') as HTMLElement | null;
const destroyConfirmText = document.getElementById('destroyConfirmText') as HTMLElement | null;
const confirmDestroyCheckbox = document.getElementById('confirmDestroyCheckbox') as HTMLInputElement | null;
const executeDestroyBtn = document.getElementById('executeDestroyBtn') as HTMLButtonElement | null;
const destroyFeedbackMsg = document.getElementById('destroyFeedbackMsg') as HTMLElement | null;

// Workspaces & Tabs containers
const workspacesList = document.getElementById('workspacesList') as HTMLElement;
const addWorkspaceBtn = document.getElementById('addWorkspaceBtn') as HTMLButtonElement;
const newWorkspaceRow = document.getElementById('newWorkspaceRow') as HTMLElement;
const newWorkspaceInput = document.getElementById('newWorkspaceInput') as HTMLInputElement;
const confirmAddWsBtn = document.getElementById('confirmAddWsBtn') as HTMLButtonElement;
const cancelAddWsBtn = document.getElementById('cancelAddWsBtn') as HTMLButtonElement;

const pinnedSectionWrapper = document.getElementById('pinnedSectionWrapper') as HTMLElement | null;
const pinnedCountBadge = document.getElementById('pinnedCountBadge') as HTMLElement | null;
const pinnedTabsList = document.getElementById('pinnedTabsList') as HTMLElement | null;

const addDividerBtn = document.getElementById('addDividerBtn') as HTMLButtonElement | null;
const archivedHeaderBtn = document.getElementById('archivedHeaderBtn') as HTMLElement | null;
const toggleArchivedBtn = document.getElementById('toggleArchivedBtn') as HTMLButtonElement | null;
const archivedChevronIcon = document.getElementById('archivedChevronIcon') as HTMLElement | null;
const archivedCountBadge = document.getElementById('archivedCountBadge') as HTMLElement | null;
const archivedWorkspacesContent = document.getElementById('archivedWorkspacesContent') as HTMLElement | null;
const archivedWorkspacesList = document.getElementById('archivedWorkspacesList') as HTMLElement | null;

// Workspace Edit Modal Elements
const wsEditModal = document.getElementById('wsEditModal') as HTMLElement;
const closeWsEditModalBtn = document.getElementById('closeWsEditModalBtn') as HTMLButtonElement;
const cancelWsEditBtn = document.getElementById('cancelWsEditBtn') as HTMLButtonElement;
const saveWsEditBtn = document.getElementById('saveWsEditBtn') as HTMLButtonElement;
const wsEditNameInput = document.getElementById('wsEditNameInput') as HTMLInputElement;
const wsTypeSegments = document.getElementById('wsTypeSegments') as HTMLElement;
const wsEmojiSection = document.getElementById('wsEmojiSection') as HTMLElement;
const wsEmojiInput = document.getElementById('wsEmojiInput') as HTMLInputElement;
const wsQuickEmojiGrid = document.getElementById('wsQuickEmojiGrid') as HTMLElement;
const wsTextSection = document.getElementById('wsTextSection') as HTMLElement;
const wsTagInput = document.getElementById('wsTagInput') as HTMLInputElement;
const wsColorSection = document.getElementById('wsColorSection') as HTMLElement;
const wsColorPalette = document.getElementById('wsColorPalette') as HTMLElement;
const wsPreviewBadge = document.getElementById('wsPreviewBadge') as HTMLElement;
const wsPreviewName = document.getElementById('wsPreviewName') as HTMLElement;
const promptDeleteWsBtn = document.getElementById('promptDeleteWsBtn') as HTMLButtonElement;
const promptArchiveWsBtn = document.getElementById('promptArchiveWsBtn') as HTMLButtonElement | null;
const promptArchiveWsText = document.getElementById('promptArchiveWsText') as HTMLSpanElement | null;
const wsDeleteConfirmBox = document.getElementById('wsDeleteConfirmBox') as HTMLElement;
const wsDeleteConfirmText = document.getElementById('wsDeleteConfirmText') as HTMLElement;
const confirmDeleteWsBtn = document.getElementById('confirmDeleteWsBtn') as HTMLButtonElement;
const cancelDeleteWsBtn = document.getElementById('cancelDeleteWsBtn') as HTMLButtonElement;

// Backups elements
const createBackupBtn = document.getElementById('createBackupBtn') as HTMLButtonElement;
const backupIntervalSelect = document.getElementById('backupIntervalSelect') as HTMLSelectElement;
const backupRetentionInput = document.getElementById('backupRetentionInput') as HTMLInputElement;
const saveBackupConfigBtn = document.getElementById('saveBackupConfigBtn') as HTMLButtonElement;
const backupsCountBadge = document.getElementById('backupsCountBadge') as HTMLElement;
const backupsList = document.getElementById('backupsList') as HTMLElement;

// Explorer elements
const backupExplorer = document.getElementById('backupExplorer') as HTMLElement;
const closeExplorerBtn = document.getElementById('closeExplorerBtn') as HTMLButtonElement;
const explorerSnapshotName = document.getElementById('explorerSnapshotName') as HTMLElement;
const explorerSnapshotDate = document.getElementById('explorerSnapshotDate') as HTMLElement;
const explorerContent = document.getElementById('explorerContent') as HTMLElement;

// Backup & Restore elements
const exportSynapseBtn = document.getElementById('exportSynapseBtn') as HTMLButtonElement | null;
const importSynapseBtn = document.getElementById('importSynapseBtn') as HTMLButtonElement | null;
const exportStgBtn = document.getElementById('exportStgBtn') as HTMLButtonElement;
const importStgBtn = document.getElementById('importStgBtn') as HTMLButtonElement | null;
const stgFileInput = document.getElementById('stgFileInput') as HTMLInputElement;
const stgDropZone = document.getElementById('stgDropZone') as HTMLElement;
const dropZoneText = document.getElementById('dropZoneText') as HTMLElement;
const importPreviewCard = document.getElementById('importPreviewCard') as HTMLElement;
const previewFileName = document.getElementById('previewFileName') as HTMLElement;
const previewVersionBadge = document.getElementById('previewVersionBadge') as HTMLElement;
const previewWarningNotice = document.getElementById('previewWarningNotice') as HTMLElement | null;
const previewWsCount = document.getElementById('previewWsCount') as HTMLElement;
const previewPinnedCount = document.getElementById('previewPinnedCount') as HTMLElement;
const previewTabsCount = document.getElementById('previewTabsCount') as HTMLElement;
const previewGroupsChips = document.getElementById('previewGroupsChips') as HTMLElement;
const executeImportBtn = document.getElementById('executeImportBtn') as HTMLButtonElement;
const importFeedbackMsg = document.getElementById('importFeedbackMsg') as HTMLElement;

// Restore Loading Screen Overlay Elements
const restoreLoadingOverlay = document.getElementById('restoreLoadingOverlay') as HTMLElement;
const restoreIconCenter = document.getElementById('restoreIconCenter') as HTMLElement;
const restoreLoadingTitle = document.getElementById('restoreLoadingTitle') as HTMLElement;
const restoreLoadingStatus = document.getElementById('restoreLoadingStatus') as HTMLElement;
const restoreProgressBar = document.getElementById('restoreProgressBar') as HTMLElement;
const restoreLoadingDetail = document.getElementById('restoreLoadingDetail') as HTMLElement;
const restoreCompletedActions = document.getElementById('restoreCompletedActions') as HTMLElement;
const restoreDoneBtn = document.getElementById('restoreDoneBtn') as HTMLButtonElement;

// Sync Confirmation Modal Elements
const syncConfirmModal = document.getElementById('syncConfirmModal') as HTMLElement | null;
const closeSyncConfirmModalBtn = document.getElementById('closeSyncConfirmModalBtn') as HTMLButtonElement | null;
const syncConfirmTitle = document.getElementById('syncConfirmTitle') as HTMLElement | null;
const syncConfirmMessage = document.getElementById('syncConfirmMessage') as HTMLElement | null;
const syncConfirmMeta = document.getElementById('syncConfirmMeta') as HTMLElement | null;
const syncConfirmCancelBtn = document.getElementById('syncConfirmCancelBtn') as HTMLButtonElement | null;
const syncConfirmSecondaryBtn = document.getElementById('syncConfirmSecondaryBtn') as HTMLButtonElement | null;
const syncConfirmPrimaryBtn = document.getElementById('syncConfirmPrimaryBtn') as HTMLButtonElement | null;

function syncManifestVersion(): void {
  let version = '1.7.0';
  try {
    const manifest = browser.runtime.getManifest();
    if (manifest?.version) {
      version = manifest.version;
    }
  } catch {
    // Fallback when running outside extension context
  }
  document.querySelectorAll('.version-tag').forEach((el) => {
    el.textContent = version;
  });
  if (infoVersionBadge) infoVersionBadge.textContent = `v${version}`;
  if (infoExtensionVersion) infoExtensionVersion.textContent = version;
}

function showRestoreLoadingScreen(title: string, status: string, detail?: string): void {
  restoreLoadingTitle.textContent = title;
  restoreLoadingStatus.textContent = status;
  if (detail) {
    restoreLoadingDetail.textContent = detail;
  }
  restoreIconCenter.className = 'restore-icon-center';
  restoreIconCenter.replaceChildren(
    createSvgElement(24, 24, [
      { tag: 'path', attrs: { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' } },
      { tag: 'polyline', attrs: { points: '7 10 12 15 17 10' } },
      { tag: 'line', attrs: { x1: '12', y1: '15', x2: '12', y2: '3' } },
    ])
  );
  restoreProgressBar.className = 'restore-progress-bar indeterminate';
  restoreCompletedActions.classList.add('hidden');
  restoreLoadingOverlay.classList.remove('hidden');
}

function completeRestoreLoadingScreen(title: string, status: string, detail?: string, onDone?: () => void): void {
  restoreLoadingTitle.textContent = title;
  restoreLoadingStatus.textContent = status;
  if (detail) {
    restoreLoadingDetail.textContent = detail;
  }
  restoreIconCenter.className = 'restore-icon-center success';
  restoreIconCenter.replaceChildren(
    createSvgElement(
      24,
      24,
      [{ tag: 'polyline', attrs: { points: '20 6 9 17 4 12' } }],
      { stroke: '#4cc38a', strokeWidth: '2' }
    )
  );
  restoreProgressBar.className = 'restore-progress-bar success';
  restoreCompletedActions.classList.remove('hidden');
  restoreDoneBtn.textContent = 'Go to Workspaces';

  let handled = false;
  const handleDone = () => {
    if (handled) return;
    handled = true;
    restoreLoadingOverlay.classList.add('hidden');
    if (onDone) onDone();
  };

  restoreDoneBtn.onclick = handleDone;

  // Automatically transition after 2.2 seconds if user does not click
  setTimeout(() => {
    if (!restoreLoadingOverlay.classList.contains('hidden')) {
      handleDone();
    }
  }, 2200);
}

function failRestoreLoadingScreen(title: string, errorMsg: string): void {
  restoreLoadingTitle.textContent = title;
  restoreLoadingStatus.textContent = errorMsg;
  restoreLoadingDetail.textContent = 'Check connection and debug logs for details';
  restoreIconCenter.className = 'restore-icon-center error';
  restoreIconCenter.replaceChildren(
    createSvgElement(
      24,
      24,
      [
        { tag: 'circle', attrs: { cx: '12', cy: '12', r: '10' } },
        { tag: 'line', attrs: { x1: '15', y1: '9', x2: '9', y2: '15' } },
        { tag: 'line', attrs: { x1: '9', y1: '9', x2: '15', y2: '15' } },
      ],
      { stroke: '#e5484d', strokeWidth: '2' }
    )
  );
  restoreProgressBar.className = 'restore-progress-bar error';
  restoreCompletedActions.classList.remove('hidden');
  restoreDoneBtn.textContent = 'Dismiss';
  restoreDoneBtn.onclick = () => {
    restoreLoadingOverlay.classList.add('hidden');
  };
}

async function executeRestoreWithLoadingScreen(backupId: string, label: string): Promise<void> {
  showRestoreLoadingScreen(
    'Restoring Workspaces & Tabs',
    `Applying ${label}`,
    'Materializing tabs in suspended state to preserve memory'
  );

  try {
    const res = await browser.runtime.sendMessage({
      type: 'RESTORE_BACKUP',
      backupId,
    });
    if (res?.error) {
      throw new Error(res.error);
    }
    await refreshState();
    completeRestoreLoadingScreen(
      'Backup restored',
      'All workspaces and tabs are synchronized',
      'Tabs restored in suspended state',
      async () => {
        await switchSection('workspaces');
      }
    );
  } catch (err: any) {
    failRestoreLoadingScreen('Restore failed', err.message || 'An error occurred during restore');
  }
}

async function executeStgImportWithLoadingScreen(
  stgData: string,
  mode: 'replace' | 'merge',
  info: { groupCount: number; tabCount: number; pinnedCount: number }
): Promise<void> {
  showRestoreLoadingScreen(
    'Importing Workspaces & Tabs',
    `Restoring ${info.groupCount} workspaces and ${info.tabCount + info.pinnedCount} tabs (${mode} mode)`,
    'Materializing tabs in suspended state to preserve memory'
  );

  try {
    const res = await browser.runtime.sendMessage({
      type: 'IMPORT_STG',
      stgData,
      mode,
    });
    if (res?.error) {
      throw new Error(res.error);
    }
    await refreshState();
    completeRestoreLoadingScreen(
      'Import completed',
      `Restored ${res.workspacesCount} workspaces and ${res.tabsCount + res.pinnedCount} tabs`,
      'State synchronized and persisted',
      async () => {
        await switchSection('workspaces');
      }
    );
  } catch (err: any) {
    failRestoreLoadingScreen('Import failed', err.message || 'Failed to import backup');
  }
}

async function executeSynapseImportWithLoadingScreen(
  backupData: any,
  mode: 'replace' | 'merge',
  info: { workspaceCount: number; tabCount: number; pinnedCount: number }
): Promise<void> {
  showRestoreLoadingScreen(
    'Importing SynapseTab Backup',
    `Restoring ${info.workspaceCount} workspaces and ${info.tabCount + info.pinnedCount} tabs (${mode} mode)`,
    'Materializing tabs in suspended state with full fidelity'
  );

  try {
    const res = await browser.runtime.sendMessage({
      type: 'IMPORT_SYNAPSE_BACKUP',
      backupData,
      mode,
    });
    if (res?.error) {
      throw new Error(res.error);
    }
    await refreshState();
    completeRestoreLoadingScreen(
      'Import completed',
      `Restored ${res.workspacesCount} workspaces (${res.dividerCount || 0} dividers, ${res.archivedCount || 0} archived) and ${res.tabsCount + res.pinnedCount} tabs`,
      'State synchronized and persisted',
      async () => {
        await switchSection('workspaces');
      }
    );
  } catch (err: any) {
    failRestoreLoadingScreen('Import failed', err.message || 'Failed to import backup');
  }
}

// Debug Page Elements
const openDebugFromSettingsBtn = document.getElementById('openDebugFromSettingsBtn') as HTMLButtonElement | null;
const refreshDebugBtn = document.getElementById('refreshDebugBtn') as HTMLButtonElement;
const copyDebugLogsBtn = document.getElementById('copyDebugLogsBtn') as HTMLButtonElement;
const clearDebugLogsBtn = document.getElementById('clearDebugLogsBtn') as HTMLButtonElement;
const debugSyncVersion = document.getElementById('debugSyncVersion') as HTMLElement;
const debugSyncState = document.getElementById('debugSyncState') as HTMLElement;
const debugLocalChanges = document.getElementById('debugLocalChanges') as HTMLElement;
const debugInitialSync = document.getElementById('debugInitialSync') as HTMLElement;
const debugServerStatus = document.getElementById('debugServerStatus') as HTMLElement;
const debugServerUrl = document.getElementById('debugServerUrl') as HTMLElement;
const debugTabsCount = document.getElementById('debugTabsCount') as HTMLElement;
const debugUptime = document.getElementById('debugUptime') as HTMLElement;
const countAllLogs = document.getElementById('countAllLogs') as HTMLElement;
const countErrorLogs = document.getElementById('countErrorLogs') as HTMLElement;
const countWarnLogs = document.getElementById('countWarnLogs') as HTMLElement;
const countSyncLogs = document.getElementById('countSyncLogs') as HTMLElement;
const countInfoLogs = document.getElementById('countInfoLogs') as HTMLElement;
const debugSearchInput = document.getElementById('debugSearchInput') as HTMLInputElement;
const debugLiveAutoRefresh = document.getElementById('debugLiveAutoRefresh') as HTMLInputElement;
const debugShowingCount = document.getElementById('debugShowingCount') as HTMLElement;
const debugCopyFeedback = document.getElementById('debugCopyFeedback') as HTMLElement;
const debugLogsContainer = document.getElementById('debugLogsContainer') as HTMLElement;

// Settings inputs
const settingAutoSyncToggle = document.getElementById('settingAutoSyncToggle') as HTMLInputElement | null;
const syncModeFeedbackMsg = document.getElementById('syncModeFeedbackMsg') as HTMLElement | null;
const settingBackendUrl = document.getElementById('settingBackendUrl') as HTMLInputElement;
const settingSyncSecret = document.getElementById('settingSyncSecret') as HTMLInputElement;
const settingUserId = document.getElementById('settingUserId') as HTMLInputElement;
const settingClientId = document.getElementById('settingClientId') as HTMLInputElement;
const saveSettingsBtn = document.getElementById('saveSettingsBtn') as HTMLButtonElement;
const testConnectionBtn = document.getElementById('testConnectionBtn') as HTMLButtonElement;
const settingsFeedbackMsg = document.getElementById('settingsFeedbackMsg') as HTMLElement;

function isAutoSyncEnabled(): boolean {
  return currentSettings?.autoSync !== false;
}

function formatRelativeTime(timestamp: number): string {
  const elapsedSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (elapsedSec < 10) return 'just now';
  if (elapsedSec < 60) return `${elapsedSec}s ago`;
  const mins = Math.floor(elapsedSec / 60);
  return `${mins}m ago`;
}

function updateDestroySectionCopy(isAutoSync: boolean): void {
  if (isAutoSync) {
    if (destroyCardTitle) destroyCardTitle.textContent = 'Delete All Workspaces (Local & Remote Server)';
    if (destroyDesc) {
      destroyDesc.textContent =
        'Permanently delete all saved workspaces and their associated tabs from both your local browser and your remote SynapseTab sync server';
    }
    if (destroyRemoteListItem) {
      destroyRemoteListItem.textContent =
        'The active workspace snapshot stored in Redis on your remote server will be deleted';
    }
    if (destroyConfirmText) {
      destroyConfirmText.textContent =
        'I understand that this action is permanent and will delete all saved workspaces locally and on the remote server';
    }
    if (executeDestroyBtn && !executeDestroyBtn.disabled) {
      setDestroyButtonContent(executeDestroyBtn, 'Destroy All Workspaces (Local & Remote)', true);
    } else if (executeDestroyBtn && (!confirmDestroyCheckbox || !confirmDestroyCheckbox.checked)) {
      setDestroyButtonContent(executeDestroyBtn, 'Destroy All Workspaces (Local & Remote)', true);
    }
  } else {
    if (destroyCardTitle) destroyCardTitle.textContent = 'Delete All Local Workspaces (Manual Mode)';
    if (destroyDesc) {
      destroyDesc.textContent =
        'Permanently delete all saved workspaces and their associated tabs from your local browser only. Your remote SynapseTab sync server will not be touched.';
    }
    if (destroyRemoteListItem) {
      destroyRemoteListItem.textContent =
        'Your remote server snapshot and historical backups will remain untouched in Manual Mode';
    }
    if (destroyConfirmText) {
      destroyConfirmText.textContent =
        'I understand that this action is permanent and will delete all saved local workspaces without modifying the remote server';
    }
    if (executeDestroyBtn && !executeDestroyBtn.disabled) {
      setDestroyButtonContent(executeDestroyBtn, 'Destroy All Local Workspaces', true);
    } else if (executeDestroyBtn && (!confirmDestroyCheckbox || !confirmDestroyCheckbox.checked)) {
      setDestroyButtonContent(executeDestroyBtn, 'Destroy All Local Workspaces', true);
    }
  }
}

function updateAutoSyncUI(autoSyncEnabled: boolean): void {
  if (autoSyncQuickToggle) {
    autoSyncQuickToggle.setAttribute('aria-pressed', String(autoSyncEnabled));
    autoSyncQuickToggle.classList.toggle('manual', !autoSyncEnabled);
    autoSyncQuickToggle.title = autoSyncEnabled
      ? 'Automatic synchronization enabled — click to switch to Manual Sync'
      : 'Manual Sync mode active — click to enable Automatic Synchronization';
  }
  if (autoSyncQuickLabel) {
    autoSyncQuickLabel.textContent = autoSyncEnabled ? 'Auto' : 'Manual';
  }
  if (settingAutoSyncToggle) {
    settingAutoSyncToggle.checked = autoSyncEnabled;
  }
  if (debounceManualNotice) {
    debounceManualNotice.classList.toggle('hidden', autoSyncEnabled);
  }
  if (debounceTimingControls) {
    debounceTimingControls.classList.toggle('timing-inactive', !autoSyncEnabled);
  }
  updateDestroySectionCopy(autoSyncEnabled);
}

interface SyncConfirmMetaRow {
  label: string;
  value: string;
}

interface SyncConfirmModalOptions {
  title: string;
  message: string;
  meta?: SyncConfirmMetaRow[];
  cancelLabel?: string;
  secondaryLabel?: string;
  primaryLabel: string;
  primaryVariant?: 'primary' | 'danger';
}

function openSyncConfirmModal(options: SyncConfirmModalOptions): Promise<'primary' | 'secondary' | 'cancel'> {
  if (!syncConfirmModal || !syncConfirmTitle || !syncConfirmMessage || !syncConfirmCancelBtn || !syncConfirmPrimaryBtn) {
    return Promise.resolve('cancel');
  }

  syncConfirmTitle.textContent = options.title;
  syncConfirmMessage.textContent = options.message;
  syncConfirmCancelBtn.textContent = options.cancelLabel || 'Cancel';
  syncConfirmPrimaryBtn.textContent = options.primaryLabel;
  syncConfirmPrimaryBtn.className =
    options.primaryVariant === 'danger' ? 'btn btn-sm btn-danger' : 'btn btn-sm btn-primary';

  if (syncConfirmSecondaryBtn) {
    if (options.secondaryLabel) {
      syncConfirmSecondaryBtn.textContent = options.secondaryLabel;
      syncConfirmSecondaryBtn.classList.remove('hidden');
    } else {
      syncConfirmSecondaryBtn.classList.add('hidden');
    }
  }

  if (syncConfirmMeta) {
    if (options.meta && options.meta.length > 0) {
      const rows = options.meta.map((row) => {
        const rowEl = document.createElement('div');
        rowEl.className = 'sync-confirm-meta-row';
        const labelEl = document.createElement('span');
        labelEl.className = 'sync-confirm-meta-label';
        labelEl.textContent = row.label;
        const valEl = document.createElement('span');
        valEl.className = 'sync-confirm-meta-value';
        valEl.textContent = row.value;
        rowEl.append(labelEl, valEl);
        return rowEl;
      });
      syncConfirmMeta.replaceChildren(...rows);
      syncConfirmMeta.classList.remove('hidden');
    } else {
      syncConfirmMeta.replaceChildren();
      syncConfirmMeta.classList.add('hidden');
    }
  }

  syncConfirmModal.classList.remove('hidden');

  return new Promise((resolve) => {
    let settled = false;

    const cleanup = () => {
      syncConfirmModal.classList.add('hidden');
      syncConfirmCancelBtn.removeEventListener('click', onCancel);
      closeSyncConfirmModalBtn?.removeEventListener('click', onCancel);
      syncConfirmSecondaryBtn?.removeEventListener('click', onSecondary);
      syncConfirmPrimaryBtn.removeEventListener('click', onPrimary);
      syncConfirmModal.removeEventListener('click', onBackdropClick);
      document.removeEventListener('keydown', onKeyDown);
    };

    const finish = (choice: 'primary' | 'secondary' | 'cancel') => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(choice);
    };

    const onCancel = () => finish('cancel');
    const onSecondary = () => finish('secondary');
    const onPrimary = () => finish('primary');
    const onBackdropClick = (e: MouseEvent) => {
      if (e.target === syncConfirmModal) finish('cancel');
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') finish('cancel');
    };

    syncConfirmCancelBtn.addEventListener('click', onCancel);
    closeSyncConfirmModalBtn?.addEventListener('click', onCancel);
    syncConfirmSecondaryBtn?.addEventListener('click', onSecondary);
    syncConfirmPrimaryBtn.addEventListener('click', onPrimary);
    syncConfirmModal.addEventListener('click', onBackdropClick);
    document.addEventListener('keydown', onKeyDown);
  });
}

function buildVersionMeta(res: {
  localVersion?: number;
  remoteVersion?: number;
  lastSyncedVersion?: number;
  remoteUpdatedAt?: number;
}): SyncConfirmMetaRow[] {
  const rows: SyncConfirmMetaRow[] = [];
  if (typeof res.localVersion === 'number') {
    rows.push({ label: 'Local version', value: `v${res.localVersion}` });
  }
  if (typeof res.remoteVersion === 'number') {
    rows.push({ label: 'Remote server version', value: `v${res.remoteVersion}` });
  }
  if (typeof res.lastSyncedVersion === 'number') {
    rows.push({ label: 'Last synced version', value: `v${res.lastSyncedVersion}` });
  }
  if (typeof res.remoteUpdatedAt === 'number' && res.remoteUpdatedAt > 0) {
    const tsMs = res.remoteUpdatedAt < 1e12 ? res.remoteUpdatedAt * 1000 : res.remoteUpdatedAt;
    rows.push({ label: 'Remote updated', value: new Date(tsMs).toLocaleString() });
  }
  return rows;
}

/**
 * Updates the sync status badge in the header.
 */
function renderSyncStatus(status: SyncStatus): void {
  const isManual =
    status.state === 'manual' ||
    status.autoSync === false ||
    (currentSettings?.autoSync === false && status.state !== 'syncing' && status.state !== 'error');

  const autoSyncEnabled =
    typeof status.autoSync === 'boolean'
      ? status.autoSync
      : status.state === 'manual'
        ? false
        : isAutoSyncEnabled();
  updateAutoSyncUI(autoSyncEnabled);

  if (status.state === 'syncing') {
    statusBadge.className = 'status-badge syncing';
    statusLabel.textContent = 'Syncing';
  } else if (status.state === 'error') {
    statusBadge.className = 'status-badge error';
    statusLabel.textContent = 'Sync Error';
  } else if (isManual) {
    if (status.hasLocalChanges) {
      statusBadge.className = 'status-badge manual-unpushed';
      statusLabel.textContent = 'Manual · Unpushed';
      pushNowBtn.classList.add('has-unpushed');
      pushNowBtn.title = 'Push local changes now (unpushed changes)';
    } else {
      statusBadge.className = 'status-badge manual';
      statusLabel.textContent = 'Manual';
      pushNowBtn.classList.remove('has-unpushed');
      pushNowBtn.title = 'Push changes now';
    }
  } else {
    pushNowBtn.classList.remove('has-unpushed');
    pushNowBtn.title = 'Push changes now';
    statusBadge.className = `status-badge ${status.state}`;

    switch (status.state) {
      case 'synced':
        statusLabel.textContent = 'Synced';
        break;
      case 'pending':
        statusLabel.textContent = 'Pending';
        break;
      default:
        statusLabel.textContent = 'Ready';
        break;
    }
  }

  if (isManual) {
    if (status.hasLocalChanges) {
      lastSyncedText.textContent = 'Manual mode · Unpushed changes';
    } else if (status.lastSyncTime) {
      lastSyncedText.textContent = `Manual mode · Last sync ${formatRelativeTime(status.lastSyncTime)}`;
    } else {
      lastSyncedText.textContent = 'Manual mode · Not yet synced';
    }
  } else if (status.lastSyncTime) {
    lastSyncedText.textContent = `Synced ${formatRelativeTime(status.lastSyncTime)}`;
  } else {
    lastSyncedText.textContent = 'Not yet synced';
  }
}

export type NavSection =
  | 'workspaces'
  | 'backups'
  | 'importExport'
  | 'settings'
  | 'customization'
  | 'information'
  | 'destroy'
  | 'debug';

/**
 * Switches the active section in full-page mode.
 */
async function switchSection(section: NavSection): Promise<void> {
  workspacesSection.classList.add('hidden');
  backupsSection.classList.add('hidden');
  importExportSection.classList.add('hidden');
  settingsSection.classList.add('hidden');
  customizationSection?.classList.add('hidden');
  debugSection.classList.add('hidden');
  informationSection?.classList.add('hidden');
  destroySection?.classList.add('hidden');

  navWorkspaces?.classList.remove('active');
  navBackups?.classList.remove('active');
  navImportExport?.classList.remove('active');
  navSettings?.classList.remove('active');
  navCustomization?.classList.remove('active');
  navDebug?.classList.remove('active');
  navInformation?.classList.remove('active');
  navDestroy?.classList.remove('active');

  if (section !== 'debug' && debugLiveTimer) {
    clearInterval(debugLiveTimer);
    debugLiveTimer = null;
  }

  switch (section) {
    case 'workspaces':
      workspacesSection.classList.remove('hidden');
      navWorkspaces?.classList.add('active');
      workspacesDirty = false;
      await refreshState();
      break;
    case 'backups':
      backupsSection.classList.remove('hidden');
      navBackups?.classList.add('active');
      await loadAndRenderBackups();
      break;
    case 'importExport':
      importExportSection.classList.remove('hidden');
      navImportExport?.classList.add('active');
      break;
    case 'settings':
      settingsSection.classList.remove('hidden');
      navSettings?.classList.add('active');
      await loadAndDisplaySettings();
      break;
    case 'customization':
      customizationSection?.classList.remove('hidden');
      navCustomization?.classList.add('active');
      await loadAndDisplayCustomization();
      break;
    case 'debug':
      debugSection.classList.remove('hidden');
      navDebug?.classList.add('active');
      await loadAndRenderDebugData();
      startDebugLiveTimer();
      break;
    case 'information':
      informationSection?.classList.remove('hidden');
      navInformation?.classList.add('active');
      await loadAndDisplayInformation();
      break;
    case 'destroy':
      destroySection?.classList.remove('hidden');
      navDestroy?.classList.add('active');
      initDestroySection();
      break;
  }
}

/**
 * Loads settings from storage and populates inputs.
 */
async function loadAndDisplaySettings(): Promise<void> {
  const data = await browser.storage.local.get('settings');
  currentSettings = {
    backendUrl: 'http://localhost:8080',
    syncSecret: 'synapse_dev_secret_123',
    userId: 'default',
    clientId: 'laptop-firefox-01',
    pollIntervalSeconds: 15,
    debounceDelayMs: 3000,
    autoSync: true,
    ...(data.settings || {}),
  };

  settingBackendUrl.value = currentSettings.backendUrl;
  settingSyncSecret.value = currentSettings.syncSecret;
  settingUserId.value = currentSettings.userId || 'default';
  settingClientId.value = currentSettings.clientId;
  updateAutoSyncUI(currentSettings.autoSync !== false);
}

/**
 * Loads customization settings from storage and populates inputs.
 */
async function loadAndDisplayCustomization(): Promise<void> {
  const data = await browser.storage.local.get('settings');
  const delay = typeof data?.settings?.debounceDelayMs === 'number'
    ? data.settings.debounceDelayMs
    : 3000;

  if (settingDebounceDelay) {
    settingDebounceDelay.value = String(delay);
  }
  updatePresetChipsState(delay);
  updateAutoSyncUI(data?.settings?.autoSync !== false);
  if (customizationFeedbackMsg) {
    customizationFeedbackMsg.className = 'import-feedback feedback-mt hidden';
  }
}

function updatePresetChipsState(currentDelay: number): void {
  const chips = document.querySelectorAll<HTMLButtonElement>('#customizationSection .preset-chip');
  chips.forEach((chip) => {
    const val = parseInt(chip.getAttribute('data-delay') || '0', 10);
    if (val === currentDelay) {
      chip.classList.add('active');
    } else {
      chip.classList.remove('active');
    }
  });
}

/**
 * Loads information about the extension runtime and manifest.
 */
async function loadAndDisplayInformation(): Promise<void> {
  syncManifestVersion();
  if (infoPlatformEngine) {
    infoPlatformEngine.textContent = navigator.userAgent.includes('Firefox')
      ? 'Mozilla Firefox'
      : 'Gecko / WebExtension';
  }
}

/**
 * Resets the destroy confirmation section state.
 */
function initDestroySection(): void {
  if (confirmDestroyCheckbox) {
    confirmDestroyCheckbox.checked = false;
  }
  if (executeDestroyBtn) {
    executeDestroyBtn.disabled = true;
  }
  if (destroyFeedbackMsg) {
    destroyFeedbackMsg.className = 'import-feedback feedback-mt hidden';
  }
  updateDestroySectionCopy(isAutoSyncEnabled());
}

/**
 * Queries the state and updates workspaces, tabs, and pinned tabs UI.
 */
async function refreshState(): Promise<void> {
  const data = await browser.storage.local.get(['workspaces', 'active_workspace_id', 'sync_status']);

  const storedWorkspaces: { id: string; name: string }[] = data.workspaces || [{ id: 'default', name: 'Main' }];
  activeWorkspaceId = data.active_workspace_id || 'default';

  if (data.sync_status) {
    renderSyncStatus(data.sync_status);
  }

  // Get current tabs in window
  const tabs = await browser.tabs.query({ currentWindow: true });

  // Pinned tabs handling
  const pinnedTabs = tabs.filter((t) => t.pinned);
  renderPinnedTabs(pinnedTabs);

  // Map tabs to workspaces (excluding pinned tabs from regular count)
  const wsMap = new Map<string, any[]>();
  for (const ws of storedWorkspaces) {
    wsMap.set(ws.id, []);
  }

  // Resolve tab workspace assignments in parallel
  const tabWorkspaceEntries = await Promise.all(
    tabs.map(async (tab) => {
      if (tab.id === undefined) {
        return { tab, wsId: activeWorkspaceId };
      }
      let wsId = activeWorkspaceId;
      try {
        const storedWs = await browser.sessions.getTabValue(tab.id, 'workspace_id');
        if (typeof storedWs === 'string') {
          wsId = storedWs;
        }
      } catch {
        // Ignored
      }
      return { tab, wsId };
    })
  );

  for (const { tab, wsId } of tabWorkspaceEntries) {
    if (tab.id === undefined || tab.pinned) continue;
    const list = wsMap.get(wsId);
    if (list) {
      list.push(tab);
    } else {
      const defaultList = wsMap.get(storedWorkspaces[0]?.id || 'default');
      defaultList?.push(tab);
    }
  }

  // Render Workspaces List
  currentWorkspaces = storedWorkspaces.map((ws: any) => ({
    id: ws.id,
    name: ws.name,
    customType: ws.customType,
    customValue: ws.customValue,
    color: ws.color,
    icon: ws.icon,
    order: ws.order,
    isDivider: ws.isDivider,
    isArchived: ws.isArchived,
    tabs: (wsMap.get(ws.id) || []).map((t, idx) => ({
      uuid: '',
      url: t.url || '',
      title: t.title || '',
      favIconUrl: t.favIconUrl || undefined,
      pinned: t.pinned || false,
      active: t.active || false,
      index: t.index ?? idx,
      localTabId: t.id,
    })),
  }));

  renderWorkspacesList(currentWorkspaces, activeWorkspaceId);
}

/**
 * Renders global pinned tabs.
 */
function renderPinnedTabs(pinnedTabs: browser.tabs.Tab[]): void {
  if (!pinnedTabsList || !pinnedSectionWrapper || !pinnedCountBadge) {
    return;
  }

  if (pinnedTabs.length === 0) {
    pinnedTabsList.replaceChildren();
    pinnedSectionWrapper.classList.add('hidden');
    return;
  }

  pinnedSectionWrapper.classList.remove('hidden');
  pinnedCountBadge.textContent = `${pinnedTabs.length} pinned`;

  const fragment = document.createDocumentFragment();
  for (const tab of pinnedTabs) {
    const row = document.createElement('div');
    row.className = 'tab-row';

    const info = document.createElement('div');
    info.className = 'tab-info';

    const img = document.createElement('img');
    img.className = 'tab-favicon';
    img.src = getSafeFaviconUrl(tab.favIconUrl);
    img.onerror = () => {
      img.src = DEFAULT_FAVICON_URL;
    };

    const title = document.createElement('span');
    title.className = 'tab-title-text';
    title.textContent = tab.title || tab.url || 'Pinned Tab';
    title.title = tab.url || '';

    info.appendChild(img);
    info.appendChild(title);

    info.addEventListener('click', async () => {
      if (tab.id !== undefined) {
        await browser.tabs.update(tab.id, { active: true });
        window.close();
      }
    });

    const actions = document.createElement('div');
    actions.className = 'tab-actions';

    // Unpin button
    const unpinBtn = document.createElement('button');
    unpinBtn.className = 'tab-pin-btn pinned';
    unpinBtn.title = 'Unpin tab';
    unpinBtn.replaceChildren(
      createSvgElement(16, 16, [
        { tag: 'line', attrs: { x1: '12', y1: '17', x2: '12', y2: '22' } },
        { tag: 'path', attrs: { d: 'M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z' } },
      ])
    );
    unpinBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (tab.id !== undefined) {
        await browser.runtime.sendMessage({
          type: 'TOGGLE_PIN_TAB',
          tabId: tab.id,
        });
        await refreshState();
      }
    });

    actions.appendChild(unpinBtn);
    row.appendChild(info);
    row.appendChild(actions);
    fragment.appendChild(row);
  }

  pinnedTabsList.replaceChildren(fragment);
}

function createFolderIconSvg(): SVGSVGElement {
  return createSvgElement(16, 16, [
    { tag: 'path', attrs: { d: 'M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-6l-2-2H5a2 2 0 0 0-2 2z' } },
  ]);
}

/**
 * Generates a badge element for a workspace based on its customization settings.
 */
function createWorkspaceBadge(ws: Workspace): HTMLElement {
  const badge = document.createElement('span');
  const customType = ws.customType || (ws.icon ? 'emoji' : ws.color ? 'color' : 'default');
  const safeColor = getSafeHexColor(ws.color, DEFAULT_ACCENT_COLOR);
  const safeOptionalColor = ws.color ? getSafeHexColor(ws.color, '') : '';

  if (customType === 'emoji') {
    badge.className = 'ws-badge ws-badge-emoji';
    badge.textContent = ws.customValue || ws.icon || '🚀';
    if (safeOptionalColor) {
      badge.style.backgroundColor = `${safeOptionalColor}25`;
      badge.style.border = `1px solid ${safeOptionalColor}60`;
    }
  } else if (customType === 'text') {
    badge.className = 'ws-badge ws-badge-text';
    const tag = (ws.customValue || ws.name.slice(0, 3) || 'WS').slice(0, 3).toUpperCase();
    badge.textContent = tag;
    badge.style.backgroundColor = safeColor;
    badge.style.color = getContrastingTextColor(safeColor);
  } else if (customType === 'color') {
    badge.className = 'ws-badge ws-badge-color';
    badge.style.backgroundColor = safeColor;
  } else {
    badge.className = 'ws-badge ws-badge-default';
    badge.replaceChildren(createFolderIconSvg());
    if (safeOptionalColor) {
      badge.style.color = safeOptionalColor;
      badge.style.border = `1px solid ${safeOptionalColor}50`;
    }
  }
  return badge;
}

/**
 * Updates the live preview in the workspace edit modal.
 */
function updateModalPreview(): void {
  const name = wsEditNameInput.value.trim() || (editingWorkspace ? editingWorkspace.name : 'Workspace Name');
  wsPreviewName.textContent = name;

  // Reset preview badge element
  wsPreviewBadge.className = 'ws-badge';
  wsPreviewBadge.replaceChildren();
  wsPreviewBadge.style.backgroundColor = '';
  wsPreviewBadge.style.border = '';
  wsPreviewBadge.style.color = '';

  const safeColor = getSafeHexColor(currentEditColor, DEFAULT_ACCENT_COLOR);

  if (currentEditType === 'emoji') {
    wsPreviewBadge.classList.add('ws-badge-emoji');
    wsPreviewBadge.textContent = wsEmojiInput.value.trim() || currentEditValue || '🚀';
    if (safeColor) {
      wsPreviewBadge.style.backgroundColor = `${safeColor}25`;
      wsPreviewBadge.style.border = `1px solid ${safeColor}60`;
    }
  } else if (currentEditType === 'text') {
    wsPreviewBadge.classList.add('ws-badge-text');
    const tag = (wsTagInput.value.trim().slice(0, 3) || name.slice(0, 3) || 'TAG').toUpperCase();
    wsPreviewBadge.textContent = tag;
    wsPreviewBadge.style.backgroundColor = safeColor;
    wsPreviewBadge.style.color = getContrastingTextColor(safeColor);
  } else if (currentEditType === 'color') {
    wsPreviewBadge.classList.add('ws-badge-color');
    wsPreviewBadge.style.backgroundColor = safeColor;
  } else {
    wsPreviewBadge.classList.add('ws-badge-default');
    wsPreviewBadge.replaceChildren(createFolderIconSvg());
    if (safeColor) {
      wsPreviewBadge.style.color = safeColor;
      wsPreviewBadge.style.border = `1px solid ${safeColor}50`;
    }
  }
}

/**
 * Switches the active visual customization type in the modal.
 */
function setModalCustomType(type: WorkspaceCustomType): void {
  currentEditType = type;

  // Update segment buttons active state
  const segmentBtns = wsTypeSegments.querySelectorAll('.segment-btn');
  segmentBtns.forEach((btn) => {
    if (btn.getAttribute('data-type') === type) {
      btn.classList.add('active');
    } else {
      btn.classList.remove('active');
    }
  });

  // Toggle visible sections based on selected customization type
  wsEmojiSection.classList.add('hidden');
  wsTextSection.classList.add('hidden');

  if (type === 'emoji') {
    wsEmojiSection.classList.remove('hidden');
    if (!wsEmojiInput.value) {
      wsEmojiInput.value = currentEditValue || '🚀';
    }
    currentEditValue = wsEmojiInput.value;
  } else if (type === 'text') {
    wsTextSection.classList.remove('hidden');
    if (!wsTagInput.value || wsTagInput.value.length > 3) {
      wsTagInput.value = (wsEditNameInput.value.slice(0, 3) || 'WS').toUpperCase();
    }
    currentEditValue = wsTagInput.value;
  }

  // Color selector remains editable across emoji, 3-char tag, and color-only options
  if (type === 'default') {
    wsColorSection.classList.add('hidden');
  } else {
    wsColorSection.classList.remove('hidden');
  }

  updateModalPreview();
}

/**
 * Opens the workspace edit & configuration modal for a given workspace.
 */
function openWorkspaceEditModal(ws: Workspace, allWorkspaces: Workspace[]): void {
  editingWorkspace = ws;
  wsDeleteConfirmBox.classList.add('hidden');

  wsEditNameInput.value = ws.name;
  currentEditColor = getSafeHexColor(ws.color, DEFAULT_ACCENT_COLOR);

  // Highlight active color swatch
  const swatches = wsColorPalette.querySelectorAll('.color-swatch');
  swatches.forEach((s) => {
    if (s.getAttribute('data-color') === currentEditColor) {
      s.classList.add('active');
    } else {
      s.classList.remove('active');
    }
  });

  // Determine initial visual type
  const type: WorkspaceCustomType = ws.customType || (ws.icon ? 'emoji' : ws.color ? 'color' : 'default');
  currentEditValue = ws.customValue || ws.icon || (type === 'text' ? ws.name.slice(0, 3).toUpperCase() : (type === 'emoji' ? '🚀' : ''));

  if (type === 'emoji') {
    wsEmojiInput.value = currentEditValue || '🚀';
  } else if (type === 'text') {
    wsTagInput.value = currentEditValue || ws.name.slice(0, 3).toUpperCase();
  }

  // Highlight active emoji in grid if matching
  const emojiVal = wsEmojiInput.value || currentEditValue;
  const emojiBtns = wsQuickEmojiGrid.querySelectorAll('.emoji-btn');
  emojiBtns.forEach((b) => {
    if (b.getAttribute('data-emoji') === emojiVal) {
      b.classList.add('active');
    } else {
      b.classList.remove('active');
    }
  });

  setModalCustomType(type);

  // Disable delete button if only 1 active workspace exists
  const activeWsCount = allWorkspaces.filter((w) => !w.isDivider && !w.isArchived).length;
  if (activeWsCount <= 1 && !ws.isArchived) {
    promptDeleteWsBtn.disabled = true;
    promptDeleteWsBtn.title = 'Cannot delete the only remaining active workspace';
  } else {
    promptDeleteWsBtn.disabled = false;
    promptDeleteWsBtn.title = 'Delete workspace';
  }

  // Setup archive button
  if (promptArchiveWsBtn && promptArchiveWsText) {
    if (ws.isArchived) {
      promptArchiveWsText.textContent = 'Restore / Unarchive';
      promptArchiveWsBtn.title = 'Restore this workspace to active list';
      promptArchiveWsBtn.disabled = false;
    } else {
      promptArchiveWsText.textContent = 'Archive';
      promptArchiveWsBtn.title = 'Archive workspace';
      if (activeWsCount <= 1) {
        promptArchiveWsBtn.disabled = true;
        promptArchiveWsBtn.title = 'Cannot archive the only remaining active workspace';
      } else {
        promptArchiveWsBtn.disabled = false;
      }
    }
  }

  wsEditModal.classList.remove('hidden');
  wsEditNameInput.focus();
}

/**
 * Closes the workspace edit modal.
 */
function closeWorkspaceEditModal(): void {
  wsEditModal.classList.add('hidden');
  editingWorkspace = null;
}

function createDragHandle(): HTMLElement {
  const handle = document.createElement('div');
  handle.className = 'drag-handle';
  handle.title = 'Drag to reorder';
  handle.replaceChildren(
    createSvgElement(
      12,
      16,
      [
        { tag: 'circle', attrs: { cx: '8', cy: '5', r: '1.5' } },
        { tag: 'circle', attrs: { cx: '16', cy: '5', r: '1.5' } },
        { tag: 'circle', attrs: { cx: '8', cy: '12', r: '1.5' } },
        { tag: 'circle', attrs: { cx: '16', cy: '12', r: '1.5' } },
        { tag: 'circle', attrs: { cx: '8', cy: '19', r: '1.5' } },
        { tag: 'circle', attrs: { cx: '16', cy: '19', r: '1.5' } },
      ],
      { fill: 'currentColor', stroke: 'none' }
    )
  );
  return handle;
}

let draggedWorkspaceId: string | null = null;

function setupDragAndDrop(
  item: HTMLElement,
  wsId: string,
  allVisibleWorkspaces: Workspace[],
  allWorkspaces: Workspace[]
): void {
  item.setAttribute('draggable', 'true');

  item.addEventListener('dragstart', (e) => {
    draggedWorkspaceId = wsId;
    item.classList.add('is-dragging');
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', wsId);
    }
  });

  item.addEventListener('dragend', () => {
    draggedWorkspaceId = null;
    item.classList.remove('is-dragging');
    document.querySelectorAll('.drop-target-above, .drop-target-below').forEach((el) => {
      el.classList.remove('drop-target-above', 'drop-target-below');
    });
  });

  item.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (!draggedWorkspaceId || draggedWorkspaceId === wsId) return;
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'move';
    }

    const rect = item.getBoundingClientRect();
    const midpoint = rect.top + rect.height / 2;
    if (e.clientY < midpoint) {
      item.classList.add('drop-target-above');
      item.classList.remove('drop-target-below');
    } else {
      item.classList.add('drop-target-below');
      item.classList.remove('drop-target-above');
    }
  });

  item.addEventListener('dragleave', () => {
    item.classList.remove('drop-target-above', 'drop-target-below');
  });

  item.addEventListener('drop', async (e) => {
    e.preventDefault();
    item.classList.remove('drop-target-above', 'drop-target-below');
    if (!draggedWorkspaceId || draggedWorkspaceId === wsId) return;

    const rect = item.getBoundingClientRect();
    const insertBefore = e.clientY < rect.top + rect.height / 2;

    const currentVisibleIds = allVisibleWorkspaces.map((w) => w.id);
    const fromIndex = currentVisibleIds.indexOf(draggedWorkspaceId);
    let toIndex = currentVisibleIds.indexOf(wsId);
    if (fromIndex === -1 || toIndex === -1) return;

    currentVisibleIds.splice(fromIndex, 1);
    toIndex = currentVisibleIds.indexOf(wsId);
    if (!insertBefore) {
      toIndex += 1;
    }
    currentVisibleIds.splice(toIndex, 0, draggedWorkspaceId);

    // Keep archived workspaces at the end of the order list
    const archivedIds = allWorkspaces.filter((w) => w.isArchived).map((w) => w.id);
    const finalOrderedIds = [...currentVisibleIds, ...archivedIds];

    const res = await browser.runtime.sendMessage({
      type: 'REORDER_WORKSPACES',
      orderedIds: finalOrderedIds,
    });
    if (res?.error) {
      console.error('[Popup] Failed to reorder workspaces:', res.error);
      return;
    }
    await refreshState();
  });
}

/**
 * Renders the workspaces list with visual customization badges, drag-and-drop handles, dividers, and edit/archive actions.
 */
function renderWorkspacesList(workspaces: Workspace[], activeId: string): void {
  const isTabMode = document.body.classList.contains('tab-mode');
  const activeAndDividers = workspaces.filter((w) => !w.isArchived);
  const archived = workspaces.filter((w) => w.isArchived);

  // Update archived count badge
  if (isTabMode && archivedCountBadge) {
    archivedCountBadge.textContent = String(archived.length);
  }

  const listFragment = document.createDocumentFragment();

  for (const ws of activeAndDividers) {
    if (ws.isDivider) {
      if (isTabMode) {
        // Tab Mode: Orderable divider row with drag handle, customizable name input, and delete button
        const divItem = document.createElement('div');
        divItem.className = 'workspace-divider-item';

        const divLeft = document.createElement('div');
        divLeft.className = 'divider-left';

        const handle = createDragHandle();
        divLeft.appendChild(handle);

        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'divider-name-input';
        input.title = 'Divider name (optional)';
        const isCustomized = Boolean(ws.name && ws.name.trim() !== '' && ws.name.trim() !== 'Divider');
        input.value = isCustomized ? ws.name.trim().toUpperCase() : '';
        input.placeholder = '';

        // Prevent drag-and-drop / row click interference
        input.addEventListener('pointerdown', (e) => e.stopPropagation());
        input.addEventListener('mousedown', (e) => e.stopPropagation());
        input.addEventListener('click', (e) => e.stopPropagation());
        input.addEventListener('dragstart', (e) => {
          e.stopPropagation();
          e.preventDefault();
        });

        let originalValue = input.value;
        const saveDividerName = async () => {
          const currentVal = input.value.trim().toUpperCase();
          if (currentVal === originalValue) return;
          const prevValue = originalValue;
          originalValue = currentVal;
          input.value = currentVal;
          ws.name = currentVal;
          const res = await browser.runtime.sendMessage({
            type: 'UPDATE_WORKSPACE',
            workspaceId: ws.id,
            name: currentVal,
          });
          if (res?.error) {
            originalValue = prevValue;
            input.value = prevValue;
            console.error('[Popup] Failed to update divider:', res.error);
          }
        };

        input.addEventListener('change', () => {
          saveDividerName();
        });

        input.addEventListener('blur', () => {
          saveDividerName();
        });

        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            input.blur();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            input.value = originalValue;
            input.blur();
          }
        });

        divLeft.appendChild(input);

        const line = document.createElement('div');
        line.className = 'divider-line-fill';
        divLeft.appendChild(line);

        divItem.appendChild(divLeft);

        const delBtn = document.createElement('button');
        delBtn.className = 'divider-delete-btn';
        delBtn.title = 'Remove divider';
        delBtn.textContent = '×';
        delBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const res = await browser.runtime.sendMessage({
            type: 'DELETE_WORKSPACE',
            workspaceId: ws.id,
          });
          if (res?.error) {
            alert(res.error);
            return;
          }
          await refreshState();
        });
        divItem.appendChild(delBtn);

        setupDragAndDrop(divItem, ws.id, activeAndDividers, workspaces);
        listFragment.appendChild(divItem);
      } else {
        // Popup Mode: Visual separator (with optional uppercase custom name on left)
        const isCustomized = Boolean(ws.name && ws.name.trim() !== '' && ws.name.trim() !== 'Divider');
        const separator = document.createElement('div');
        separator.role = 'separator';

        if (isCustomized) {
          separator.className = 'workspace-divider-separator with-name';

          const nameSpan = document.createElement('span');
          nameSpan.className = 'workspace-divider-name';
          nameSpan.textContent = ws.name.trim().toUpperCase();

          const line = document.createElement('div');
          line.className = 'workspace-divider-line';

          separator.appendChild(nameSpan);
          separator.appendChild(line);
        } else {
          separator.className = 'workspace-divider-separator';
        }

        listFragment.appendChild(separator);
      }
      continue;
    }

    // Regular active workspace item
    const item = document.createElement('div');
    item.className = `workspace-item ${ws.id === activeId ? 'active' : ''}`;

    const leftGroup = document.createElement('div');
    leftGroup.className = 'workspace-left';

    if (isTabMode) {
      const handle = createDragHandle();
      leftGroup.appendChild(handle);
    }

    const info = document.createElement('div');
    info.className = 'workspace-info';

    const badge = createWorkspaceBadge(ws);
    info.appendChild(badge);

    const name = document.createElement('span');
    name.className = 'ws-name';
    name.textContent = ws.name;
    info.appendChild(name);

    const count = document.createElement('span');
    count.className = 'ws-tabs-count';
    const tabCount = ws.tabs ? ws.tabs.length : 0;
    count.textContent = String(tabCount);
    count.title = `${tabCount} tab${tabCount === 1 ? '' : 's'}`;
    info.appendChild(count);

    leftGroup.appendChild(info);
    item.appendChild(leftGroup);

    item.addEventListener('click', async (e) => {
      const target = e.target as HTMLElement;
      if (
        target.closest('.ws-edit-btn') ||
        target.closest('.drag-handle')
      ) {
        return;
      }

      if (isTabMode) {
        openWorkspaceEditModal(ws, workspaces);
      } else {
        const currentWindow = await browser.windows.getCurrent().catch(() => null);
        await browser.runtime.sendMessage({
          type: 'SWITCH_WORKSPACE',
          workspaceId: ws.id,
          windowId: currentWindow?.id,
        });
        await refreshState();
      }
    });

    const actions = document.createElement('div');
    actions.className = 'ws-actions';

    const editBtn = document.createElement('button');
    editBtn.className = 'ws-edit-btn';
    editBtn.title = `Configure workspace "${ws.name}"`;
    editBtn.replaceChildren(
      createSvgElement(16, 16, [
        { tag: 'path', attrs: { d: 'M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7' } },
        { tag: 'path', attrs: { d: 'M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z' } },
      ])
    );
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openWorkspaceEditModal(ws, workspaces);
    });
    actions.appendChild(editBtn);

    item.appendChild(actions);

    if (isTabMode) {
      setupDragAndDrop(item, ws.id, activeAndDividers, workspaces);
    }
    listFragment.appendChild(item);
  }

  workspacesList.replaceChildren(listFragment);

  // Render Archived Workspaces List (ONLY in Tab Mode)
  if (isTabMode && archivedWorkspacesList) {
    const archivedFragment = document.createDocumentFragment();

    if (archived.length === 0) {
      const emptyMsg = document.createElement('div');
      emptyMsg.className = 'archived-empty-msg';
      emptyMsg.textContent = 'No archived workspaces';
      archivedFragment.appendChild(emptyMsg);
    } else {
      for (const aws of archived) {
        const row = document.createElement('div');
        row.className = 'archived-workspace-item';

        const rowInfo = document.createElement('div');
        rowInfo.className = 'workspace-info workspace-info-clickable';

        const badge = createWorkspaceBadge(aws);
        rowInfo.appendChild(badge);

        const name = document.createElement('span');
        name.className = 'ws-name';
        name.textContent = aws.name;
        rowInfo.appendChild(name);

        const count = document.createElement('span');
        count.className = 'ws-tabs-count';
        const tabCount = aws.tabs ? aws.tabs.length : 0;
        count.textContent = String(tabCount);
        count.title = `${tabCount} tab${tabCount === 1 ? '' : 's'}`;
        rowInfo.appendChild(count);

        rowInfo.addEventListener('click', () => {
          openWorkspaceEditModal(aws, workspaces);
        });

        row.appendChild(rowInfo);

        const actions = document.createElement('div');
        actions.className = 'archived-actions';

        const restoreBtn = document.createElement('button');
        restoreBtn.className = 'btn btn-xs btn-secondary';
        restoreBtn.textContent = 'Restore';
        restoreBtn.title = 'Restore workspace to active list';
        restoreBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          try {
            const res = await browser.runtime.sendMessage({
              type: 'ARCHIVE_WORKSPACE',
              workspaceId: aws.id,
              archive: false,
            });
            if (res?.error) throw new Error(res.error);
            await refreshState();
          } catch (err: any) {
            alert(err.message || 'Failed to restore workspace');
          }
        });
        actions.appendChild(restoreBtn);

        const delBtn = document.createElement('button');
        delBtn.className = 'btn btn-xs btn-ghost btn-danger';
        delBtn.textContent = 'Delete';
        delBtn.title = 'Permanently delete archived workspace and tabs';
        delBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (confirm(`Permanently delete archived workspace "${aws.name}"?`)) {
            try {
              const res = await browser.runtime.sendMessage({
                type: 'DELETE_WORKSPACE',
                workspaceId: aws.id,
              });
              if (res?.error) throw new Error(res.error);
              await refreshState();
            } catch (err: any) {
              alert(err.message || 'Failed to delete workspace');
            }
          }
        });
        actions.appendChild(delBtn);

        row.appendChild(actions);
        archivedFragment.appendChild(row);
      }
    }

    archivedWorkspacesList.replaceChildren(archivedFragment);
  }
}

/**
 * Loads backups from server and renders list & policy values.
 */
async function loadAndRenderBackups(): Promise<void> {
  const loading = document.createElement('div');
  loading.className = 'list-status-msg';
  loading.textContent = 'Loading backups from server';
  backupsList.replaceChildren(loading);

  try {
    const res: BackupListResponse & { error?: string } = await browser.runtime.sendMessage({ type: 'LIST_BACKUPS' });
    if (!res || res.error) {
      throw new Error(res?.error || 'Failed to load backups');
    }

    const backups: BackupMetadata[] = res.backups || [];
    const config: BackupConfig = res.config || { interval: 'hourly', retentionCopies: 10 };

    backupIntervalSelect.value = config.interval;
    backupRetentionInput.value = String(config.retentionCopies);
    backupsCountBadge.textContent = `${backups.length} cop${backups.length === 1 ? 'y' : 'ies'}`;

    if (backups.length === 0) {
      const emptyMsg = document.createElement('div');
      emptyMsg.className = 'list-status-msg';
      emptyMsg.textContent = 'No server backups found. Click "+ Backup Now" to create one';
      backupsList.replaceChildren(emptyMsg);
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const bk of backups) {
      const card = document.createElement('div');
      card.className = 'backup-card';

      const topRow = document.createElement('div');
      topRow.className = 'backup-card-top';

      const timeEl = document.createElement('span');
      timeEl.className = 'backup-time';
      const date = new Date(bk.timestamp);
      timeEl.textContent = date.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });

      const badge = document.createElement('span');
      badge.className = `backup-badge ${bk.reason}`;
      badge.textContent = bk.reason;

      topRow.appendChild(timeEl);
      topRow.appendChild(badge);

      const bodyRow = document.createElement('div');
      bodyRow.className = 'backup-card-body';

      const meta = document.createElement('div');
      meta.className = 'backup-meta';
      meta.textContent = `${bk.workspaces_count} ws • ${bk.tabs_count} tab${bk.tabs_count === 1 ? '' : 's'}`;

      const actions = document.createElement('div');
      actions.className = 'backup-actions';

      const exploreBtn = document.createElement('button');
      exploreBtn.className = 'btn btn-sm btn-ghost';
      exploreBtn.textContent = 'Explore';
      exploreBtn.title = 'Inspect workspaces and tabs in this backup';
      exploreBtn.addEventListener('click', () => {
        exploreBackup(bk.id);
      });

      const restoreBtn = document.createElement('button');
      restoreBtn.className = 'btn btn-sm btn-primary';
      restoreBtn.textContent = 'Restore';
      restoreBtn.title = 'Restore this snapshot to active state';
      restoreBtn.addEventListener('click', async () => {
        const formatted = date.toLocaleString();
        if (confirm(`Restore snapshot from ${formatted}? Current tabs will synchronize with this backup.`)) {
          if (!document.body.classList.contains('tab-mode')) {
            await browser.tabs.create({
              url: browser.runtime.getURL(`popup/index.html?mode=tab&section=backups&restoreBackupId=${encodeURIComponent(bk.id)}`),
              active: true,
            });
            window.close();
            return;
          }

          await executeRestoreWithLoadingScreen(bk.id, `Backup from ${formatted}`);
        }
      });

      const deleteBtn = document.createElement('button');
      deleteBtn.className = 'btn btn-sm btn-ghost btn-danger';
      deleteBtn.textContent = '×';
      deleteBtn.title = 'Delete backup from server';
      deleteBtn.addEventListener('click', async () => {
        const formatted = date.toLocaleString();
        if (confirm(`Delete server backup from ${formatted}?`)) {
          try {
            const delRes = await browser.runtime.sendMessage({
              type: 'DELETE_BACKUP',
              backupId: bk.id,
            });
            if (delRes?.error) throw new Error(delRes.error);
            await loadAndRenderBackups();
          } catch (err: any) {
            alert(`Delete failed: ${err.message}`);
          }
        }
      });

      const downloadBtn = document.createElement('button');
      downloadBtn.className = 'btn btn-sm btn-ghost';
      downloadBtn.textContent = 'JSON';
      downloadBtn.title = 'Download SynapseTab JSON backup file';
      downloadBtn.addEventListener('click', async () => {
        try {
          const backupData = await browser.runtime.sendMessage({
            type: 'DOWNLOAD_BACKUP',
            backupId: bk.id,
          });
          if (!backupData || backupData.error) {
            throw new Error(backupData?.error || 'Failed to download backup');
          }
          const jsonStr = JSON.stringify(backupData, null, 2);
          const blob = new Blob([jsonStr], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          const dateStr = new Date(bk.timestamp).toISOString().replace(/[:.]/g, '-').slice(0, 19);
          a.href = url;
          a.download = `synapsetab-backup-${dateStr}.json`;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
        } catch (err: any) {
          alert(`Download failed: ${err.message}`);
        }
      });

      actions.appendChild(exploreBtn);
      actions.appendChild(downloadBtn);
      actions.appendChild(restoreBtn);
      actions.appendChild(deleteBtn);

      bodyRow.appendChild(meta);
      bodyRow.appendChild(actions);

      card.appendChild(topRow);
      card.appendChild(bodyRow);
      fragment.appendChild(card);
    }

    backupsList.replaceChildren(fragment);
  } catch (err: any) {
    const errorEl = document.createElement('div');
    errorEl.className = 'list-status-msg list-status-msg-error';
    errorEl.textContent = `Failed to load backups: ${err.message}`;
    backupsList.replaceChildren(errorEl);
  }
}

/**
 * Explores a specific backup and renders tree in preview drawer.
 */
async function exploreBackup(backupId: string): Promise<void> {
  backupExplorer.classList.remove('hidden');
  const loadingEl = document.createElement('div');
  loadingEl.className = 'list-status-msg';
  loadingEl.textContent = 'Loading snapshot details';
  explorerContent.replaceChildren(loadingEl);

  try {
    const record: BackupRecord & { error?: string } = await browser.runtime.sendMessage({
      type: 'GET_BACKUP',
      backupId,
    });
    if (!record || record.error) {
      throw new Error(record?.error || 'Failed to load snapshot');
    }

    explorerSnapshotName.textContent = `Backup (${record.reason})`;
    explorerSnapshotDate.textContent = new Date(record.timestamp).toLocaleString();

    const fragment = document.createDocumentFragment();
    const workspacesToExplore = (record.backup && record.backup.workspaces) || record.snapshot?.workspaces || [];

    if (record.backup?.pinnedTabs && record.backup.pinnedTabs.length > 0) {
      const pinnedGroup = document.createElement('div');
      pinnedGroup.className = 'explorer-ws-group';
      const pTitle = document.createElement('div');
      pTitle.className = 'explorer-ws-title';
      pTitle.textContent = `Pinned Tabs (${record.backup.pinnedTabs.length})`;
      pinnedGroup.appendChild(pTitle);
      for (const tab of record.backup.pinnedTabs) {
        const tabItem = document.createElement('div');
        tabItem.className = 'explorer-tab-item';
        tabItem.textContent = tab.title || tab.url || 'Pinned Tab';
        tabItem.title = tab.url;
        pinnedGroup.appendChild(tabItem);
      }
      fragment.appendChild(pinnedGroup);
    }

    if (workspacesToExplore.length === 0) {
      const emptyEl = document.createElement('div');
      emptyEl.className = 'text-muted-xs';
      emptyEl.textContent = 'Empty snapshot';
      fragment.appendChild(emptyEl);
      explorerContent.replaceChildren(fragment);
      return;
    }

    for (const ws of workspacesToExplore) {
      const wsGroup = document.createElement('div');
      wsGroup.className = 'explorer-ws-group';

      const title = document.createElement('div');
      title.className = 'explorer-ws-title';
      if (ws.isDivider) {
        const isCustomized = Boolean(ws.name && ws.name.trim() !== '' && ws.name.trim() !== 'Divider');
        title.textContent = isCustomized ? `Divider: ${ws.name.trim().toUpperCase()}` : 'Divider';
      } else {
        const count = ws.tabs ? ws.tabs.length : 0;
        const archivedTag = ws.isArchived ? ' [Archived]' : '';
        title.textContent = `${ws.name}${archivedTag} (${count} tab${count === 1 ? '' : 's'})`;
      }
      wsGroup.appendChild(title);

      if (ws.tabs && ws.tabs.length > 0) {
        for (const tab of ws.tabs) {
          const tabItem = document.createElement('div');
          tabItem.className = 'explorer-tab-item';
          tabItem.textContent = tab.title || tab.url || 'Tab';
          tabItem.title = tab.url;
          wsGroup.appendChild(tabItem);
        }
      } else if (!ws.isDivider) {
        const noTab = document.createElement('div');
        noTab.className = 'explorer-tab-item';
        noTab.textContent = 'No tabs';
        wsGroup.appendChild(noTab);
      }

      fragment.appendChild(wsGroup);
    }

    explorerContent.replaceChildren(fragment);
  } catch (err: any) {
    const errorEl = document.createElement('div');
    errorEl.className = 'text-muted-xs list-status-msg-error';
    errorEl.textContent = `Error loading snapshot: ${err.message}`;
    explorerContent.replaceChildren(errorEl);
  }
}

/**
 * Common processor for parsed JSON content (from file or paste).
 */
function processJsonContent(content: string, sourceName: string = 'backup.json'): void {
  importFeedbackMsg.className = 'import-feedback hidden';
  dropZoneText.textContent = sourceName;

  try {
    rawImportedJson = JSON.parse(content);
    const format = detectBackupFormat(rawImportedJson);

    if (format === 'synapsetab') {
      currentImportType = 'synapsetab';
      loadedSynapseResult = importFromSynapseFormat(rawImportedJson);
      loadedStgResult = null;

      previewFileName.textContent = sourceName;
      previewVersionBadge.textContent = `SynapseTab v${loadedSynapseResult.version} (Native)`;
      previewVersionBadge.className = 'badge badge-accent';
      previewWarningNotice?.classList.add('hidden');

      const parts: string[] = [`${loadedSynapseResult.activeCount} active`];
      if (loadedSynapseResult.dividerCount > 0) {
        parts.push(`${loadedSynapseResult.dividerCount} divider${loadedSynapseResult.dividerCount === 1 ? '' : 's'}`);
      }
      if (loadedSynapseResult.archivedCount > 0) {
        parts.push(`${loadedSynapseResult.archivedCount} archived`);
      }

      previewWsCount.textContent = `${loadedSynapseResult.workspaceCount} workspaces (${parts.join(', ')})`;
      previewPinnedCount.textContent = `${loadedSynapseResult.pinnedCount} pinned`;
      previewTabsCount.textContent = `${loadedSynapseResult.tabCount} total tabs`;

      const chipsFragment = document.createDocumentFragment();
      for (const ws of loadedSynapseResult.workspaces) {
        const chip = document.createElement('span');
        chip.className = 'group-chip';
        if (ws.isDivider) {
          const isCustomized = Boolean(ws.name && ws.name.trim() !== '' && ws.name.trim() !== 'Divider');
          chip.textContent = isCustomized ? ws.name.trim().toUpperCase() : 'Divider';
          chip.classList.add('group-chip-divider');
        } else if (ws.isArchived) {
          chip.textContent = `${ws.name} [Archived]`;
          chip.classList.add('group-chip-archived');
          const tabsCountSpan = document.createElement('span');
          tabsCountSpan.className = 'group-chip-tabs';
          tabsCountSpan.textContent = String(ws.tabs.length);
          chip.appendChild(tabsCountSpan);
        } else {
          chip.textContent = ws.name;
          const tabsCountSpan = document.createElement('span');
          tabsCountSpan.className = 'group-chip-tabs';
          tabsCountSpan.textContent = String(ws.tabs.length);
          chip.appendChild(tabsCountSpan);
        }
        chipsFragment.appendChild(chip);
      }
      previewGroupsChips.replaceChildren(chipsFragment);

      importPreviewCard.classList.remove('hidden');
    } else if (format === 'stg') {
      currentImportType = 'stg';
      loadedStgResult = importFromStgFormat(rawImportedJson);
      loadedSynapseResult = null;

      previewFileName.textContent = sourceName;
      previewVersionBadge.textContent = `STG ${loadedStgResult.version} (Compatibility)`;
      previewVersionBadge.className = 'badge badge-warning';
      previewWarningNotice?.classList.remove('hidden');

      previewWsCount.textContent = `${loadedStgResult.groupCount} workspaces`;
      previewPinnedCount.textContent = `${loadedStgResult.pinnedCount} pinned`;
      previewTabsCount.textContent = `${loadedStgResult.tabCount} total tabs`;

      const chipsFragment = document.createDocumentFragment();
      for (const ws of loadedStgResult.workspaces) {
        const chip = document.createElement('span');
        chip.className = 'group-chip';
        chip.textContent = ws.name;

        const tabsCountSpan = document.createElement('span');
        tabsCountSpan.className = 'group-chip-tabs';
        tabsCountSpan.textContent = String(ws.tabs.length);
        chip.appendChild(tabsCountSpan);

        chipsFragment.appendChild(chip);
      }
      previewGroupsChips.replaceChildren(chipsFragment);

      importPreviewCard.classList.remove('hidden');
    } else {
      throw new Error('Unrecognized JSON format. File must be a SynapseTab backup or Simple Tab Groups export');
    }
  } catch (err: any) {
    loadedStgResult = null;
    loadedSynapseResult = null;
    currentImportType = null;
    rawImportedJson = null;
    importPreviewCard.classList.add('hidden');
    importFeedbackMsg.className = 'import-feedback error';
    importFeedbackMsg.textContent = `Error parsing file: ${err.message}`;
    importFeedbackMsg.classList.remove('hidden');
  }
}

/**
 * Parses selected STG / SynapseTab JSON file after validating size limit.
 */
async function handleFileSelected(file: File): Promise<void> {
  if (file.size > MAX_BACKUP_FILE_BYTES) {
    importFeedbackMsg.className = 'import-feedback error';
    importFeedbackMsg.textContent = 'File exceeds 15 MB size limit';
    importFeedbackMsg.classList.remove('hidden');
    return;
  }

  try {
    const content = await file.text();
    processJsonContent(content, file.name);
  } catch (err: any) {
    importFeedbackMsg.className = 'import-feedback error';
    importFeedbackMsg.textContent = `Failed to read file: ${err.message}`;
    importFeedbackMsg.classList.remove('hidden');
  }
}

// Header & Global Actions
async function requestToggleAutoSync(enabled: boolean): Promise<void> {
  if (autoSyncQuickToggle) autoSyncQuickToggle.disabled = true;
  if (settingAutoSyncToggle) settingAutoSyncToggle.disabled = true;
  if (syncModeFeedbackMsg) syncModeFeedbackMsg.className = 'import-feedback feedback-mt hidden';

  try {
    let res: SetAutoSyncResponse = await browser.runtime.sendMessage({
      type: 'SET_AUTO_SYNC',
      enabled,
    });

    if (res?.needsConfirmation && res?.conflict) {
      const choice = await openSyncConfirmModal({
        title: 'Sync Conflict Detected',
        message:
          res.message ||
          'Local workspaces and the remote server have diverged. Choose how to resolve the conflict before enabling Automatic Synchronization.',
        meta: buildVersionMeta(res),
        cancelLabel: 'Stay in Manual Mode',
        secondaryLabel: 'Pull Server to Local',
        primaryLabel: 'Push Local to Server',
      });

      if (choice === 'cancel') {
        updateAutoSyncUI(false);
        return;
      }

      const resolution: AutoSyncConflictResolution = choice === 'secondary' ? 'pull' : 'push';
      res = await browser.runtime.sendMessage({
        type: 'SET_AUTO_SYNC',
        enabled: true,
        resolution,
      });
    }

    if (res?.success) {
      currentSettings = {
        ...(currentSettings || {
          backendUrl: 'http://localhost:8080',
          syncSecret: 'synapse_dev_secret_123',
          userId: 'default',
          clientId: 'laptop-firefox-01',
          pollIntervalSeconds: 15,
          debounceDelayMs: 3000,
        }),
        autoSync: res.autoSync,
      };
      updateAutoSyncUI(res.autoSync);
      if (res.status) {
        renderSyncStatus(res.status);
      }
      if (syncModeFeedbackMsg) {
        const isErrStatus = res.status?.state === 'error';
        syncModeFeedbackMsg.className = `import-feedback feedback-mt ${isErrStatus ? 'error' : 'success'}`;
        syncModeFeedbackMsg.textContent =
          res.message ||
          (res.autoSync ? 'Automatic Synchronization enabled' : 'Manual Sync mode enabled');
        syncModeFeedbackMsg.classList.remove('hidden');
      }
      await refreshState();
    } else {
      updateAutoSyncUI(isAutoSyncEnabled());
      const errMsg = res?.error || res?.message || 'Failed to update sync mode';
      if (syncModeFeedbackMsg && !settingsSection.classList.contains('hidden')) {
        syncModeFeedbackMsg.className = 'import-feedback feedback-mt error';
        syncModeFeedbackMsg.textContent = errMsg;
        syncModeFeedbackMsg.classList.remove('hidden');
      } else {
        renderSyncStatus({
          state: 'error',
          lastSyncTime: null,
          errorMessage: errMsg,
        });
      }
    }
  } catch (err: any) {
    updateAutoSyncUI(isAutoSyncEnabled());
    if (syncModeFeedbackMsg && !settingsSection.classList.contains('hidden')) {
      syncModeFeedbackMsg.className = 'import-feedback feedback-mt error';
      syncModeFeedbackMsg.textContent = err?.message || 'Failed to update sync mode';
      syncModeFeedbackMsg.classList.remove('hidden');
    }
  } finally {
    if (autoSyncQuickToggle) autoSyncQuickToggle.disabled = false;
    if (settingAutoSyncToggle) settingAutoSyncToggle.disabled = false;
  }
}

autoSyncQuickToggle?.addEventListener('click', async () => {
  await requestToggleAutoSync(!isAutoSyncEnabled());
});

settingAutoSyncToggle?.addEventListener('change', async () => {
  await requestToggleAutoSync(settingAutoSyncToggle.checked);
});

pullNowBtn?.addEventListener('click', async () => {
  pullNowBtn.classList.add('spinning');
  try {
    let res: PullNowResponse = await browser.runtime.sendMessage({ type: 'PULL_NOW' });

    if (res?.needsConfirmation) {
      pullNowBtn.classList.remove('spinning');
      const choice = await openSyncConfirmModal({
        title: 'Overwrite Local Changes?',
        message:
          res.message ||
          'You have unpushed local changes. Pulling from the server will overwrite your local workspaces and tabs.',
        meta: buildVersionMeta(res),
        cancelLabel: 'Cancel',
        primaryLabel: 'Pull & Overwrite Local',
        primaryVariant: 'danger',
      });
      if (choice !== 'primary') {
        return;
      }
      pullNowBtn.classList.add('spinning');
      res = await browser.runtime.sendMessage({ type: 'PULL_NOW', force: true });
    }

    if (res?.error) {
      renderSyncStatus({
        state: 'error',
        lastSyncTime: null,
        errorMessage: res.error,
      });
    } else if (res?.status) {
      renderSyncStatus(res.status);
    } else if (res && res.pulled) {
      renderSyncStatus({
        state: isAutoSyncEnabled() ? 'synced' : 'manual',
        lastSyncTime: Date.now(),
        errorMessage: null,
        autoSync: isAutoSyncEnabled(),
        hasLocalChanges: false,
      });
    }
  } catch (err: any) {
    console.error('[SynapseTab Pull Error]', err);
    renderSyncStatus({ state: 'error', lastSyncTime: null, errorMessage: err?.message || 'Pull failed' });
  } finally {
    setTimeout(() => {
      pullNowBtn.classList.remove('spinning');
    }, 600);
    await refreshState();
  }
});

pushNowBtn.addEventListener('click', async () => {
  pushNowBtn.classList.add('spinning');
  renderSyncStatus({ state: 'syncing', lastSyncTime: null, errorMessage: null });

  try {
    let res: PushNowResponse = await browser.runtime.sendMessage({ type: 'PUSH_NOW' });

    if (res?.needsConfirmation) {
      pushNowBtn.classList.remove('spinning');
      if (res.status) {
        renderSyncStatus(res.status);
      }
      const choice = await openSyncConfirmModal({
        title: 'Server Has Newer Version',
        message:
          res.message ||
          'The remote server has a newer version than your last sync. Pushing now will overwrite the remote server state.',
        meta: buildVersionMeta(res),
        cancelLabel: 'Cancel',
        primaryLabel: 'Push & Overwrite Server',
        primaryVariant: 'danger',
      });
      if (choice !== 'primary') {
        return;
      }
      pushNowBtn.classList.add('spinning');
      renderSyncStatus({ state: 'syncing', lastSyncTime: null, errorMessage: null });
      res = await browser.runtime.sendMessage({ type: 'PUSH_NOW', force: true });
    }

    if (res?.error) {
      renderSyncStatus({ state: 'error', lastSyncTime: null, errorMessage: res.error });
    } else if (res?.status) {
      renderSyncStatus(res.status);
    } else if (res && typeof res.state === 'string') {
      renderSyncStatus({
        state: res.state,
        lastSyncTime: res.lastSyncTime ?? null,
        errorMessage: res.errorMessage ?? null,
        autoSync: res.autoSync,
        hasLocalChanges: res.hasLocalChanges,
      });
    }
  } catch (err: any) {
    renderSyncStatus({ state: 'error', lastSyncTime: null, errorMessage: err?.message || 'Push failed' });
  } finally {
    setTimeout(() => {
      pushNowBtn.classList.remove('spinning');
    }, 600);
    await refreshState();
  }
});

settingsBtn.addEventListener('click', async () => {
  if (!document.body.classList.contains('tab-mode')) {
    await browser.tabs.create({
      url: browser.runtime.getURL('popup/index.html?mode=tab&section=workspaces'),
    });
    window.close();
  } else {
    await switchSection('workspaces');
  }
});

// Sidebar Navigation Items
navWorkspaces?.addEventListener('click', () => switchSection('workspaces'));
navBackups?.addEventListener('click', () => switchSection('backups'));
navImportExport?.addEventListener('click', () => switchSection('importExport'));
navSettings?.addEventListener('click', () => switchSection('settings'));
navCustomization?.addEventListener('click', () => switchSection('customization'));
navDebug?.addEventListener('click', () => switchSection('debug'));
navInformation?.addEventListener('click', () => switchSection('information'));
navDestroy?.addEventListener('click', () => switchSection('destroy'));
openDebugFromSettingsBtn?.addEventListener('click', () => switchSection('debug'));

// Explorer Close
closeExplorerBtn.addEventListener('click', () => {
  backupExplorer.classList.add('hidden');
});

// Export SynapseTab Native JSON Action
exportSynapseBtn?.addEventListener('click', async () => {
  if (!exportSynapseBtn) return;
  exportSynapseBtn.disabled = true;

  try {
    const backupData = await browser.runtime.sendMessage({ type: 'EXPORT_SYNAPSE_BACKUP' });
    if (backupData?.error) throw new Error(backupData.error);
    const jsonStr = JSON.stringify(backupData, null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);

    const now = new Date();
    const dateStr = now.toISOString().slice(0, 10);
    const timeStr = `${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}`;
    const filename = `synapsetab-backup-${dateStr}_${timeStr}.json`;

    const downloadLink = document.createElement('a');
    downloadLink.href = url;
    downloadLink.download = filename;
    document.body.appendChild(downloadLink);
    downloadLink.click();
    document.body.removeChild(downloadLink);
    URL.revokeObjectURL(url);
  } catch (err: any) {
    alert(`Export failed: ${err.message}`);
  } finally {
    exportSynapseBtn.disabled = false;
  }
});

// Import SynapseTab Button Action -> Open file picker
importSynapseBtn?.addEventListener('click', () => {
  stgFileInput?.click();
});

// Export STG JSON Action
exportStgBtn?.addEventListener('click', async () => {
  exportStgBtn.disabled = true;

  try {
    const stgData = await browser.runtime.sendMessage({ type: 'EXPORT_STG' });
    if (stgData?.error) throw new Error(stgData.error);
    const jsonStr = JSON.stringify(stgData, null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);

    const now = new Date();
    const dateStr = now.toISOString().slice(0, 10);
    const timeStr = `${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}`;
    const filename = `synapsetab-stg-backup-${dateStr}_${timeStr}.json`;

    const downloadLink = document.createElement('a');
    downloadLink.href = url;
    downloadLink.download = filename;
    document.body.appendChild(downloadLink);
    downloadLink.click();
    document.body.removeChild(downloadLink);
    URL.revokeObjectURL(url);
  } catch (err: any) {
    alert(`Export failed: ${err.message}`);
  } finally {
    exportStgBtn.disabled = false;
  }
});

// Import STG Button Action -> Open file picker
importStgBtn?.addEventListener('click', () => {
  stgFileInput?.click();
});

// Import STG File Input & Drag and Drop
stgFileInput.addEventListener('change', (e) => {
  const target = e.target as HTMLInputElement;
  if (target.files && target.files.length > 0) {
    handleFileSelected(target.files[0]);
    target.value = '';
  }
});

stgDropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  stgDropZone.classList.add('dragover');
});

stgDropZone.addEventListener('dragleave', () => {
  stgDropZone.classList.remove('dragover');
});

stgDropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  stgDropZone.classList.remove('dragover');
  if (e.dataTransfer && e.dataTransfer.files.length > 0) {
    handleFileSelected(e.dataTransfer.files[0]);
  } else if (e.dataTransfer) {
    const text = e.dataTransfer.getData('text');
    if (text) {
      processJsonContent(text, 'dropped-data.json');
    }
  }
});

// ==========================================================================
// Debug & Diagnostics Subsystem
// ==========================================================================
interface CachedTabCountChange {
  current: number;
  delta?: string | number;
}

let allDebugLogs: DebugLogEntry[] = [];
let currentDebugFilter: 'all' | 'error' | 'warn' | 'sync' | 'info' = 'all';
let debugLiveTimer: ReturnType<typeof setInterval> | null = null;
let debugSearchTimer: ReturnType<typeof setTimeout> | null = null;
let lastRenderedLogsLength = -1;
let lastRenderedLastLogId: string | null = null;
const tabCountChangeCache = new Map<string, CachedTabCountChange | null>();

function getCachedTabCountChange(entry: DebugLogEntry): CachedTabCountChange | null {
  if (tabCountChangeCache.has(entry.id)) {
    return tabCountChangeCache.get(entry.id) ?? null;
  }

  let parsedResult: CachedTabCountChange | null = null;
  if (entry.details) {
    try {
      const parsed = JSON.parse(entry.details);
      if (parsed && parsed.tabCountChange && typeof parsed.tabCountChange.current === 'number') {
        parsedResult = {
          current: parsed.tabCountChange.current,
          delta: parsed.tabCountChange.delta,
        };
      }
    } catch {
      // Ignore malformed details JSON
    }
  }

  if (tabCountChangeCache.size > 500) {
    tabCountChangeCache.clear();
  }
  tabCountChangeCache.set(entry.id, parsedResult);
  return parsedResult;
}

function startDebugLiveTimer(): void {
  if (debugLiveTimer) clearInterval(debugLiveTimer);
  if (debugLiveAutoRefresh && debugLiveAutoRefresh.checked) {
    debugLiveTimer = setInterval(async () => {
      if (!debugSection.classList.contains('hidden')) {
        await loadAndRenderDebugData(true);
      }
    }, 3000);
  }
}

async function loadAndRenderDebugData(isLiveUpdate: boolean = false): Promise<void> {
  try {
    const res: DebugDataResponse = await browser.runtime.sendMessage({ type: 'GET_DEBUG_DATA' });
    if (!res) return;

    allDebugLogs = res.logs || [];
    const diag = res.diagnostics;

    if (diag) {
      const ver = diag.localVersionState?.version ?? 0;
      const state = diag.status?.state ?? 'idle';
      const syncModeLabel = diag.settings?.autoSync === false ? 'Manual' : 'Auto';
      const lastSyncedVer = diag.localVersionState?.lastSyncedVersion;
      const lastSyncedVerStr = typeof lastSyncedVer === 'number' ? `v${lastSyncedVer}` : 'none';

      debugSyncVersion.textContent = `v${ver} (${state.toUpperCase()})`;
      debugSyncState.textContent = diag.status?.errorMessage
        ? `Error: ${diag.status.errorMessage} • Mode: ${syncModeLabel}`
        : `Mode: ${syncModeLabel} • State: ${state} • Last: ${diag.status?.lastSyncTime ? new Date(diag.status.lastSyncTime).toLocaleTimeString() : 'never'}`;

      const hasChanges = diag.localVersionState?.hasLocalChanges;
      debugLocalChanges.textContent = hasChanges ? 'Pending Changes' : 'Clean';
      debugLocalChanges.classList.remove('debug-metric-warning', 'debug-metric-positive');
      debugLocalChanges.classList.add(hasChanges ? 'debug-metric-warning' : 'debug-metric-positive');
      debugInitialSync.textContent = `Last synced: ${lastSyncedVerStr} • Initial sync: ${diag.localVersionState?.initialSyncCompleted ? 'completed' : 'pending'}`;

      debugServerUrl.textContent = diag.settings?.backendUrl || 'None';
      debugTabsCount.textContent = `${diag.workspacesCount} ws / ${diag.tabsCount} tabs`;
      const hrs = Math.floor(diag.uptimeSeconds / 3600);
      const mins = Math.floor((diag.uptimeSeconds % 3600) / 60);
      const secs = diag.uptimeSeconds % 60;
      debugUptime.textContent = `Uptime: ${hrs > 0 ? `${hrs}h ` : ''}${mins}m ${secs}s`;

      if (!isLiveUpdate) {
        debugServerStatus.textContent = 'Testing...';
        debugServerStatus.classList.remove('debug-metric-positive', 'debug-metric-negative');
        SynapseApiClient.testConnection(diag.settings.backendUrl)
          .then((testRes) => {
            if (testRes.ok) {
              debugServerStatus.textContent = `Connected (${testRes.latencyMs}ms)`;
              debugServerStatus.classList.add('debug-metric-positive');
              debugServerStatus.classList.remove('debug-metric-negative');
            } else {
              debugServerStatus.textContent = 'Degraded / Error';
              debugServerStatus.classList.add('debug-metric-negative');
              debugServerStatus.classList.remove('debug-metric-positive');
            }
          })
          .catch(() => {
            debugServerStatus.textContent = 'Offline';
            debugServerStatus.classList.add('debug-metric-negative');
            debugServerStatus.classList.remove('debug-metric-positive');
          });
      }
    }

    const nextLastId = allDebugLogs.length > 0 ? allDebugLogs[allDebugLogs.length - 1].id : null;
    if (isLiveUpdate && allDebugLogs.length === lastRenderedLogsLength && nextLastId === lastRenderedLastLogId) {
      return;
    }

    let errCount = 0;
    let warnCount = 0;
    let syncCount = 0;
    let infoCount = 0;
    for (const l of allDebugLogs) {
      if (l.level === 'error') errCount++;
      else if (l.level === 'warn') warnCount++;
      else if (l.level === 'sync') syncCount++;
      else if (l.level === 'info') infoCount++;
    }

    countAllLogs.textContent = String(allDebugLogs.length);
    countErrorLogs.textContent = String(errCount);
    countWarnLogs.textContent = String(warnCount);
    countSyncLogs.textContent = String(syncCount);
    countInfoLogs.textContent = String(infoCount);

    renderDebugLogs();
  } catch (err: any) {
    console.error('Failed to load debug data:', err);
  }
}

function renderDebugLogs(): void {
  const searchTerm = debugSearchInput.value.trim().toLowerCase();

  lastRenderedLogsLength = allDebugLogs.length;
  lastRenderedLastLogId = allDebugLogs.length > 0 ? allDebugLogs[allDebugLogs.length - 1].id : null;

  const filtered = allDebugLogs.filter((entry) => {
    if (currentDebugFilter !== 'all' && entry.level !== currentDebugFilter) {
      return false;
    }
    if (searchTerm) {
      const matchMsg = entry.message.toLowerCase().includes(searchTerm);
      const matchCat = entry.category.toLowerCase().includes(searchTerm);
      const matchDetails = entry.details ? entry.details.toLowerCase().includes(searchTerm) : false;
      return matchMsg || matchCat || matchDetails;
    }
    return true;
  });

  debugShowingCount.textContent = String(filtered.length);

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'debug-empty-state';
    empty.textContent = allDebugLogs.length === 0
      ? 'No logs captured yet'
      : 'No matching logs';
    debugLogsContainer.replaceChildren(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (let i = filtered.length - 1; i >= 0; i--) {
    const entry = filtered[i];
    const row = document.createElement('div');
    row.className = 'debug-log-line';

    const header = document.createElement('div');
    header.className = 'debug-log-header';

    const time = document.createElement('span');
    time.className = 'debug-log-time';
    const d = new Date(entry.timestamp);
    const ms = String(d.getMilliseconds()).padStart(3, '0');
    time.textContent = `${d.toTimeString().slice(0, 8)}.${ms}`;

    const badge = document.createElement('span');
    badge.className = `debug-log-badge debug-badge-${entry.level}`;
    badge.textContent = entry.level;

    const cat = document.createElement('span');
    cat.className = 'debug-log-cat';
    cat.textContent = `[${entry.category}]`;

    let tabCountChip: HTMLElement | null = null;
    const cachedChange = getCachedTabCountChange(entry);
    if (cachedChange) {
      const { current, delta } = cachedChange;
      tabCountChip = document.createElement('span');
      tabCountChip.className = 'debug-log-tabs-chip';
      const hasDelta = delta !== undefined && delta !== '0' && delta !== '+0';
      if (typeof delta === 'string' && delta.startsWith('+') && delta !== '+0') {
        tabCountChip.classList.add('delta-inc');
      } else if (typeof delta === 'string' && delta.startsWith('-')) {
        tabCountChip.classList.add('delta-dec');
      }
      tabCountChip.textContent = `tabs: ${current}${hasDelta ? ` (${delta})` : ''}`;
    }

    const msg = document.createElement('span');
    msg.className = 'debug-log-msg';
    msg.textContent = entry.message;

    header.appendChild(time);
    header.appendChild(badge);
    header.appendChild(cat);
    if (tabCountChip) {
      header.appendChild(tabCountChip);
    }
    header.appendChild(msg);

    if (entry.details) {
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'debug-log-details-toggle';
      toggleBtn.textContent = 'details';

      const pre = document.createElement('pre');
      pre.className = 'debug-log-details-pre hidden';
      pre.textContent = entry.details;

      toggleBtn.addEventListener('click', () => {
        const isHidden = pre.classList.toggle('hidden');
        toggleBtn.textContent = isHidden ? 'details' : 'hide';
      });

      header.appendChild(toggleBtn);
      row.appendChild(header);
      row.appendChild(pre);
    } else {
      row.appendChild(header);
    }

    fragment.appendChild(row);
  }

  debugLogsContainer.replaceChildren(fragment);
}

// Debug Filter Chip Listeners
document.querySelectorAll('.debug-filter-chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.debug-filter-chip').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    currentDebugFilter = (btn.getAttribute('data-level') || 'all') as any;
    renderDebugLogs();
  });
});

debugSearchInput.addEventListener('input', () => {
  if (debugSearchTimer) clearTimeout(debugSearchTimer);
  debugSearchTimer = setTimeout(() => {
    renderDebugLogs();
  }, 150);
});

debugLiveAutoRefresh.addEventListener('change', () => {
  if (debugLiveAutoRefresh.checked) {
    startDebugLiveTimer();
  } else if (debugLiveTimer) {
    clearInterval(debugLiveTimer);
    debugLiveTimer = null;
  }
});

refreshDebugBtn.addEventListener('click', async () => {
  refreshDebugBtn.disabled = true;
  await loadAndRenderDebugData();
  refreshDebugBtn.disabled = false;
});

copyDebugLogsBtn.addEventListener('click', async () => {
  const text = allDebugLogs
    .map((l) => {
      const date = new Date(l.timestamp).toISOString();
      const cachedChange = getCachedTabCountChange(l);
      const tabPrefix = cachedChange
        ? ` [tabs: ${cachedChange.current} (${cachedChange.delta})]`
        : '';
      const det = l.details ? `\nDetails: ${l.details}` : '';
      return `[${date}] [${l.level.toUpperCase()}] [${l.category}]${tabPrefix} ${l.message}${det}`;
    })
    .join('\n');

  try {
    await navigator.clipboard.writeText(text);
    debugCopyFeedback.classList.remove('hidden');
    setTimeout(() => {
      debugCopyFeedback.classList.add('hidden');
    }, 2500);
  } catch {
    alert('Failed to copy logs to clipboard');
  }
});

clearDebugLogsBtn.addEventListener('click', async () => {
  if (confirm('Clear all debug logs?')) {
    await browser.runtime.sendMessage({ type: 'CLEAR_DEBUG_LOGS' });
    tabCountChangeCache.clear();
    await loadAndRenderDebugData();
  }
});

// Execute Import
executeImportBtn.addEventListener('click', async () => {
  if (!rawImportedJson || (!loadedStgResult && !loadedSynapseResult)) return;

  const modeRadio = document.querySelector('input[name="importMode"]:checked') as HTMLInputElement;
  const mode = (modeRadio ? modeRadio.value : 'replace') as 'replace' | 'merge';

  const wsCount = loadedSynapseResult ? loadedSynapseResult.workspaceCount : loadedStgResult!.groupCount;
  const pinnedCount = loadedSynapseResult ? loadedSynapseResult.pinnedCount : loadedStgResult!.pinnedCount;
  const formatName = currentImportType === 'synapsetab' ? 'SynapseTab' : 'STG';

  const confirmMsg =
    mode === 'replace'
      ? `Replace all current workspaces with ${wsCount} ${formatName} workspaces and ${pinnedCount} pinned tabs?`
      : `Merge ${wsCount} ${formatName} workspaces and ${pinnedCount} pinned tabs into your current setup?`;

  if (!confirm(confirmMsg)) return;

  if (currentImportType === 'synapsetab' && loadedSynapseResult) {
    await executeSynapseImportWithLoadingScreen(rawImportedJson, mode, loadedSynapseResult);
  } else if (currentImportType === 'stg' && loadedStgResult) {
    await executeStgImportWithLoadingScreen(rawImportedJson, mode, loadedStgResult);
  }
});

// Create Backup Manual Action
createBackupBtn.addEventListener('click', async () => {
  createBackupBtn.disabled = true;
  createBackupBtn.textContent = 'Backing up...';

  try {
    const res = await browser.runtime.sendMessage({ type: 'CREATE_BACKUP' });
    if (res?.error) throw new Error(res.error);
    await loadAndRenderBackups();
  } catch (err: any) {
    alert(`Failed to create backup: ${err.message}`);
  } finally {
    createBackupBtn.disabled = false;
    createBackupBtn.textContent = '+ Backup Now';
  }
});

// Save Backup Policy
saveBackupConfigBtn.addEventListener('click', async () => {
  saveBackupConfigBtn.disabled = true;
  saveBackupConfigBtn.textContent = 'Saving...';

  const newConfig: BackupConfig = {
    interval: backupIntervalSelect.value as any,
    retentionCopies: Math.max(1, Math.min(100, parseInt(backupRetentionInput.value, 10) || 10)),
  };

  try {
    const res = await browser.runtime.sendMessage({
      type: 'UPDATE_BACKUP_CONFIG',
      config: newConfig,
    });
    if (res?.error) throw new Error(res.error);
    await loadAndRenderBackups();
  } catch (err: any) {
    alert(`Failed to save policy: ${err.message}`);
  } finally {
    saveBackupConfigBtn.disabled = false;
    saveBackupConfigBtn.textContent = 'Save Policy';
  }
});

// Save Settings Action
saveSettingsBtn.addEventListener('click', async () => {
  saveSettingsBtn.disabled = true;
  saveSettingsBtn.textContent = 'Saving...';
  settingsFeedbackMsg.className = 'import-feedback feedback-mt hidden';

  let rawUrl = settingBackendUrl.value.trim() || 'http://localhost:8080';
  const secret = settingSyncSecret.value.trim();

  try {
    const testRes = await SynapseApiClient.testConnection(rawUrl, secret);
    if (testRes.ok && testRes.effectiveUrl) {
      rawUrl = testRes.effectiveUrl;
      settingBackendUrl.value = rawUrl;
    }
  } catch {
    rawUrl = SynapseApiClient.normalizeUrl(rawUrl);
  }

  const userId = settingUserId.value.trim() || 'default';
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(userId)) {
    settingsFeedbackMsg.className = 'import-feedback feedback-mt error';
    settingsFeedbackMsg.textContent = 'User ID must be 1–64 characters using letters, numbers, dots, hyphens, or underscores';
    settingsFeedbackMsg.classList.remove('hidden');
    saveSettingsBtn.disabled = false;
    saveSettingsBtn.textContent = 'Save Configuration';
    return;
  }

  const newSettings: SynapseSettings = {
    backendUrl: rawUrl,
    syncSecret: settingSyncSecret.value.trim() || 'synapse_dev_secret_123',
    userId,
    clientId: settingClientId.value.trim() || 'laptop-firefox-01',
    pollIntervalSeconds: 15,
    debounceDelayMs: typeof currentSettings?.debounceDelayMs === 'number' ? currentSettings.debounceDelayMs : 3000,
    autoSync: currentSettings?.autoSync !== false,
  };

  await browser.storage.local.set({ settings: newSettings });
  currentSettings = newSettings;

  settingsFeedbackMsg.className = 'import-feedback feedback-mt success';
  settingsFeedbackMsg.textContent =
    newSettings.autoSync !== false
      ? `Configuration saved (${rawUrl})`
      : `Configuration saved (${rawUrl}). Manual mode active — click Push when ready to sync.`;
  settingsFeedbackMsg.classList.remove('hidden');
  saveSettingsBtn.disabled = false;
  saveSettingsBtn.textContent = 'Save Configuration';

  if (newSettings.autoSync !== false) {
    pushNowBtn.click();
  }
});

// Test Connection Action
testConnectionBtn?.addEventListener('click', async () => {
  testConnectionBtn.disabled = true;
  testConnectionBtn.textContent = 'Testing...';
  settingsFeedbackMsg.className = 'import-feedback feedback-mt hidden';

  const rawUrl = settingBackendUrl.value.trim();
  const secret = settingSyncSecret.value.trim();

  try {
    const res: TestConnectionResult = await SynapseApiClient.testConnection(rawUrl, secret);

    if (res.ok) {
      if (res.autoSwitchedProtocol || res.effectiveUrl !== rawUrl) {
        settingBackendUrl.value = res.effectiveUrl;
      }
      settingsFeedbackMsg.className = 'import-feedback feedback-mt success';
      const switchNotice = res.autoSwitchedProtocol
        ? ` (Auto-detected ${res.effectiveUrl.startsWith('https') ? 'HTTPS' : 'HTTP'})`
        : '';
      settingsFeedbackMsg.textContent = `Server reachable${switchNotice} (Status: ${res.status}, Redis: ${res.redis}, Latency: ${res.latencyMs}ms)`;
      settingsFeedbackMsg.classList.remove('hidden');
    } else {
      settingsFeedbackMsg.className = 'import-feedback feedback-mt error';
      settingsFeedbackMsg.textContent = `Connection failed: ${res.error || 'Server unreachable'}`;
      settingsFeedbackMsg.classList.remove('hidden');
    }
  } catch (err: any) {
    settingsFeedbackMsg.className = 'import-feedback feedback-mt error';
    settingsFeedbackMsg.textContent = `Connection failed: ${err.message}`;
    settingsFeedbackMsg.classList.remove('hidden');
  } finally {
    testConnectionBtn.disabled = false;
    testConnectionBtn.textContent = 'Test Connection';
  }
});

// Customization Section Actions
document.querySelectorAll<HTMLButtonElement>('#customizationSection .preset-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    const delay = parseInt(chip.getAttribute('data-delay') || '3000', 10);
    if (settingDebounceDelay) {
      settingDebounceDelay.value = String(delay);
    }
    updatePresetChipsState(delay);
  });
});

settingDebounceDelay?.addEventListener('input', () => {
  if (settingDebounceDelay) {
    const delay = parseInt(settingDebounceDelay.value, 10);
    updatePresetChipsState(delay);
  }
});

saveCustomizationBtn?.addEventListener('click', async () => {
  if (!settingDebounceDelay || !customizationFeedbackMsg) return;
  saveCustomizationBtn.disabled = true;
  saveCustomizationBtn.textContent = 'Saving...';
  customizationFeedbackMsg.className = 'import-feedback feedback-mt hidden';

  try {
    const parsed = parseInt(settingDebounceDelay.value, 10);
    const delay = isNaN(parsed) || parsed < 200 ? 3000 : parsed;
    settingDebounceDelay.value = String(delay);
    updatePresetChipsState(delay);

    const data = await browser.storage.local.get('settings');
    const updated: SynapseSettings = {
      ...(data.settings || currentSettings),
      debounceDelayMs: delay,
    };

    await browser.storage.local.set({ settings: updated });
    currentSettings = updated;

    customizationFeedbackMsg.className = 'import-feedback feedback-mt success';
    customizationFeedbackMsg.textContent = `Preferences saved (Debounce delay: ${delay}ms)`;
    customizationFeedbackMsg.classList.remove('hidden');
  } catch (err: any) {
    customizationFeedbackMsg.className = 'import-feedback feedback-mt error';
    customizationFeedbackMsg.textContent = `Failed to save preferences: ${err.message}`;
    customizationFeedbackMsg.classList.remove('hidden');
  } finally {
    saveCustomizationBtn.disabled = false;
    saveCustomizationBtn.textContent = 'Save Customization';
  }
});

resetCustomizationBtn?.addEventListener('click', () => {
  if (settingDebounceDelay) {
    settingDebounceDelay.value = '3000';
    updatePresetChipsState(3000);
  }
});

// Destroy Section Actions
confirmDestroyCheckbox?.addEventListener('change', () => {
  if (executeDestroyBtn && confirmDestroyCheckbox) {
    executeDestroyBtn.disabled = !confirmDestroyCheckbox.checked;
  }
});

function setDestroyButtonContent(btn: HTMLButtonElement, label: string, withIcon: boolean): void {
  const span = document.createElement('span');
  span.textContent = label;
  if (withIcon) {
    btn.replaceChildren(
      createSvgElement(16, 16, [
        { tag: 'polyline', attrs: { points: '3 6 5 6 21 6' } },
        { tag: 'path', attrs: { d: 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' } },
      ]),
      span
    );
  } else {
    btn.replaceChildren(span);
  }
}

executeDestroyBtn?.addEventListener('click', async () => {
  if (!confirmDestroyCheckbox || !confirmDestroyCheckbox.checked || !executeDestroyBtn || !destroyFeedbackMsg) {
    return;
  }

  const autoSync = isAutoSyncEnabled();
  const choice = await openSyncConfirmModal({
    title: autoSync ? 'Destroy All Workspaces?' : 'Destroy All Local Workspaces?',
    message: autoSync
      ? 'Are you sure you want to permanently delete all saved workspaces locally and on the remote server? This will reset your local tabs and erase the remote state snapshot.'
      : 'Are you sure you want to permanently delete all saved local workspaces? Your remote server snapshot will remain untouched in Manual Mode.',
    cancelLabel: 'Cancel',
    primaryLabel: autoSync ? 'Destroy Local & Remote' : 'Destroy Local Workspaces',
    primaryVariant: 'danger',
  });
  if (choice !== 'primary') {
    return;
  }

  executeDestroyBtn.disabled = true;
  setDestroyButtonContent(executeDestroyBtn, 'Destroying workspaces...', false);
  destroyFeedbackMsg.className = 'import-feedback feedback-mt hidden';

  try {
    const response = await browser.runtime.sendMessage({ type: 'DESTROY_ALL_WORKSPACES' });
    if (response && response.success) {
      destroyFeedbackMsg.className = 'import-feedback feedback-mt success';
      destroyFeedbackMsg.textContent =
        response.message ||
        (autoSync
          ? 'All workspaces deleted locally and on remote server'
          : 'All local workspaces deleted (remote server untouched)');
      destroyFeedbackMsg.classList.remove('hidden');
      confirmDestroyCheckbox.checked = false;
      await refreshState();
    } else {
      destroyFeedbackMsg.className = 'import-feedback feedback-mt error';
      destroyFeedbackMsg.textContent = response?.message || 'Error occurred while destroying workspaces';
      destroyFeedbackMsg.classList.remove('hidden');
    }
  } catch (err: any) {
    destroyFeedbackMsg.className = 'import-feedback feedback-mt error';
    destroyFeedbackMsg.textContent = `Failed to destroy workspaces: ${err.message}`;
    destroyFeedbackMsg.classList.remove('hidden');
  } finally {
    executeDestroyBtn.disabled = !confirmDestroyCheckbox.checked;
    setDestroyButtonContent(
      executeDestroyBtn,
      isAutoSyncEnabled() ? 'Destroy All Workspaces (Local & Remote)' : 'Destroy All Local Workspaces',
      true
    );
  }
});

// Workspaces Add Actions
addWorkspaceBtn.addEventListener('click', () => {
  newWorkspaceRow.classList.remove('hidden');
  newWorkspaceInput.value = '';
  newWorkspaceInput.focus();
});

cancelAddWsBtn.addEventListener('click', () => {
  newWorkspaceRow.classList.add('hidden');
});

confirmAddWsBtn.addEventListener('click', async () => {
  const name = newWorkspaceInput.value.trim();
  if (name) {
    const res = await browser.runtime.sendMessage({
      type: 'CREATE_WORKSPACE',
      name,
    });
    if (res?.error) {
      alert(res.error);
      return;
    }
    newWorkspaceRow.classList.add('hidden');
    await refreshState();
  }
});

newWorkspaceInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    confirmAddWsBtn.click();
  } else if (e.key === 'Escape') {
    cancelAddWsBtn.click();
  }
});

// Workspace Edit Modal Event Listeners
closeWsEditModalBtn?.addEventListener('click', () => {
  closeWorkspaceEditModal();
});

cancelWsEditBtn?.addEventListener('click', () => {
  closeWorkspaceEditModal();
});

wsEditModal?.addEventListener('click', (e) => {
  if (e.target === wsEditModal) {
    closeWorkspaceEditModal();
  }
});

wsEditNameInput?.addEventListener('input', () => {
  updateModalPreview();
});

wsTypeSegments?.addEventListener('click', (e) => {
  const target = (e.target as HTMLElement).closest('.segment-btn');
  if (target) {
    const type = target.getAttribute('data-type') as WorkspaceCustomType;
    if (type) {
      setModalCustomType(type);
    }
  }
});

wsEmojiInput?.addEventListener('input', () => {
  currentEditValue = wsEmojiInput.value.trim() || '🚀';
  const emojiBtns = wsQuickEmojiGrid.querySelectorAll('.emoji-btn');
  emojiBtns.forEach((b) => {
    if (b.getAttribute('data-emoji') === currentEditValue) {
      b.classList.add('active');
    } else {
      b.classList.remove('active');
    }
  });
  updateModalPreview();
});

wsQuickEmojiGrid?.addEventListener('click', (e) => {
  const target = (e.target as HTMLElement).closest('.emoji-btn');
  if (target) {
    const emoji = target.getAttribute('data-emoji');
    if (emoji) {
      currentEditValue = emoji;
      wsEmojiInput.value = emoji;
      wsQuickEmojiGrid.querySelectorAll('.emoji-btn').forEach((b) => b.classList.remove('active'));
      target.classList.add('active');
      updateModalPreview();
    }
  }
});

wsTagInput?.addEventListener('input', () => {
  currentEditValue = wsTagInput.value.slice(0, 3).toUpperCase();
  wsTagInput.value = currentEditValue;
  updateModalPreview();
});

wsColorPalette?.addEventListener('click', (e) => {
  const target = (e.target as HTMLElement).closest('.color-swatch');
  if (target) {
    const color = target.getAttribute('data-color');
    if (color) {
      currentEditColor = getSafeHexColor(color, DEFAULT_ACCENT_COLOR);
      wsColorPalette.querySelectorAll('.color-swatch').forEach((s) => s.classList.remove('active'));
      target.classList.add('active');
      updateModalPreview();
    }
  }
});

saveWsEditBtn?.addEventListener('click', async () => {
  if (!editingWorkspace) return;

  const newName = wsEditNameInput.value.trim() || editingWorkspace.name;
  let customVal: string | undefined = undefined;

  if (currentEditType === 'text') {
    customVal = (wsTagInput.value.trim().slice(0, 3) || newName.slice(0, 3)).toUpperCase();
  } else if (currentEditType === 'emoji') {
    customVal = wsEmojiInput.value.trim() || '🚀';
  } else if (currentEditType === 'color') {
    customVal = currentEditColor;
  } else {
    customVal = undefined;
  }

  const icon = currentEditType === 'emoji' ? customVal : undefined;

  saveWsEditBtn.disabled = true;
  saveWsEditBtn.textContent = 'Saving...';

  try {
    const res = await browser.runtime.sendMessage({
      type: 'UPDATE_WORKSPACE',
      workspaceId: editingWorkspace.id,
      name: newName,
      customType: currentEditType,
      customValue: customVal,
      color: currentEditColor,
      icon: icon,
    });
    if (res?.error) throw new Error(res.error);
    closeWorkspaceEditModal();
    await refreshState();
  } catch (err: any) {
    console.error('[Popup] Failed to update workspace:', err);
    alert(err?.message || 'Failed to update workspace');
  } finally {
    saveWsEditBtn.disabled = false;
    saveWsEditBtn.textContent = 'Save Changes';
  }
});

promptDeleteWsBtn?.addEventListener('click', () => {
  if (!editingWorkspace) return;
  const activeCount = currentWorkspaces.filter((w) => !w.isDivider && !w.isArchived).length;
  if (activeCount <= 1 && !editingWorkspace.isArchived) return;

  const tabCount = editingWorkspace.tabs ? editingWorkspace.tabs.length : 0;
  wsDeleteConfirmText.textContent = `Are you sure you want to delete workspace "${editingWorkspace.name}" and close all its ${tabCount} tab${tabCount === 1 ? '' : 's'}?`;
  wsDeleteConfirmBox.classList.remove('hidden');
});

promptArchiveWsBtn?.addEventListener('click', async () => {
  if (!editingWorkspace) return;
  const isArchived = Boolean(editingWorkspace.isArchived);
  const nextArchiveState = !isArchived;

  if (promptArchiveWsBtn) {
    promptArchiveWsBtn.disabled = true;
    if (promptArchiveWsText) {
      promptArchiveWsText.textContent = nextArchiveState ? 'Archiving...' : 'Restoring...';
    }
  }

  try {
    const res = await browser.runtime.sendMessage({
      type: 'ARCHIVE_WORKSPACE',
      workspaceId: editingWorkspace.id,
      archive: nextArchiveState,
    });
    if (res?.error) throw new Error(res.error);
    closeWorkspaceEditModal();
    await refreshState();
  } catch (err: any) {
    alert(err.message || 'Failed to archive workspace');
  } finally {
    if (promptArchiveWsBtn) {
      promptArchiveWsBtn.disabled = false;
      if (promptArchiveWsText) {
        promptArchiveWsText.textContent = nextArchiveState ? 'Restore / Unarchive' : 'Archive';
      }
    }
  }
});

addDividerBtn?.addEventListener('click', async () => {
  const res = await browser.runtime.sendMessage({
    type: 'CREATE_DIVIDER',
  });
  if (res?.error) {
    alert(res.error);
    return;
  }
  await refreshState();
});

let isArchivedExpanded = false;
function toggleArchivedView(): void {
  isArchivedExpanded = !isArchivedExpanded;
  if (isArchivedExpanded) {
    archivedWorkspacesContent?.classList.remove('hidden');
    archivedChevronIcon?.classList.add('expanded');
  } else {
    archivedWorkspacesContent?.classList.add('hidden');
    archivedChevronIcon?.classList.remove('expanded');
  }
}

archivedHeaderBtn?.addEventListener('click', toggleArchivedView);
toggleArchivedBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  toggleArchivedView();
});

cancelDeleteWsBtn?.addEventListener('click', () => {
  wsDeleteConfirmBox.classList.add('hidden');
});

confirmDeleteWsBtn?.addEventListener('click', async () => {
  if (!editingWorkspace) return;

  confirmDeleteWsBtn.disabled = true;
  confirmDeleteWsBtn.textContent = 'Deleting...';

  try {
    const res = await browser.runtime.sendMessage({
      type: 'DELETE_WORKSPACE',
      workspaceId: editingWorkspace.id,
    });
    if (res?.error) throw new Error(res.error);
    closeWorkspaceEditModal();
    await refreshState();
  } catch (err: any) {
    console.error('[Popup] Failed to delete workspace:', err);
    alert(err?.message || 'Failed to delete workspace');
  } finally {
    confirmDeleteWsBtn.disabled = false;
    confirmDeleteWsBtn.textContent = 'Confirm Delete';
  }
});

// Initialization
document.addEventListener('DOMContentLoaded', async () => {
  syncManifestVersion();

  const urlParams = new URLSearchParams(window.location.search);
  const isStartupLoading = urlParams.get('mode') === 'startup-loading';
  const forcePopup = Boolean((window as any).__SYNAPSE_FORCE_POPUP__);
  const isTab =
    !forcePopup &&
    (urlParams.get('mode') === 'tab' ||
      isStartupLoading ||
      !window.location.href.startsWith('moz-extension://') ||
      window.innerWidth > 500);

  if (isStartupLoading) {
    document.body.classList.add('tab-mode', 'startup-loading-mode');
    restoreLoadingOverlay.classList.remove('hidden');
    restoreLoadingTitle.textContent = 'Loading Workspaces & Tabs';
    restoreLoadingStatus.textContent = 'Downloading workspaces and tabs from server';
    restoreLoadingDetail.textContent = 'Materializing tabs in suspended state to preserve memory';
    restoreProgressBar.className = 'restore-progress-bar indeterminate';
    restoreCompletedActions.classList.add('hidden');

    browser.runtime.onMessage.addListener((message: any) => {
      if (message.type === 'STARTUP_SYNC_COMPLETED') {
        if (message.success) {
          restoreLoadingTitle.textContent = 'Workspaces ready';
          restoreLoadingStatus.textContent = 'All workspaces and tabs are synchronized';
          restoreProgressBar.className = 'restore-progress-bar success';
          restoreIconCenter.classList.add('success');
        } else {
          restoreLoadingTitle.textContent = 'Sync offline';
          restoreLoadingStatus.textContent = message.errorMessage || 'Unable to reach sync server. Operating offline';
          restoreLoadingDetail.textContent = 'Continuing with local workspaces';
        }
      }
    });

    // Fallback safety timeout (30s) in case background task fails to close tab
    setTimeout(() => {
      window.close();
    }, 30000);

    return;
  }

  if (isTab) {
    document.body.classList.add('tab-mode');
  }

  const requestedSection = urlParams.get('section') as NavSection | null;
  const validSections: NavSection[] = [
    'workspaces',
    'backups',
    'importExport',
    'settings',
    'customization',
    'information',
    'destroy',
    'debug',
  ];
  const initialSection: NavSection =
    isTab && requestedSection && validSections.includes(requestedSection)
      ? requestedSection
      : 'workspaces';

  await switchSection(initialSection);
  await loadAndDisplaySettings();

  if (initialSection !== 'workspaces') {
    await refreshState();
  }

  // Footer version tag opens Information section
  document.querySelectorAll('.version-tag').forEach((el) => {
    el.addEventListener('click', async () => {
      if (document.body.classList.contains('tab-mode')) {
        await switchSection('information');
      } else {
        await browser.tabs.create({
          url: browser.runtime.getURL('popup/index.html?mode=tab&section=information'),
        });
        window.close();
      }
    });
  });

  // If opened with restoreBackupId, confirm explicitly before restoring in foreground
  const restoreBackupId = urlParams.get('restoreBackupId');
  if (restoreBackupId) {
    window.history.replaceState({}, document.title, window.location.pathname + '?mode=tab&section=backups');
    if (confirm('Restore the selected server backup? Current workspace tabs will synchronize with this snapshot.')) {
      await executeRestoreWithLoadingScreen(restoreBackupId, 'Selected Server Backup');
    }
  }
});

// Reactively update popup UI when remote sync or background updates modify storage
browser.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;

  if (changes.settings?.newValue) {
    currentSettings = changes.settings.newValue;
    updateAutoSyncUI(currentSettings.autoSync !== false);
  }

  const hasWorkspaceChange = Boolean(changes.workspaces || changes.active_workspace_id);
  const hasSyncStatusChange = Boolean(changes.sync_status);

  if (hasSyncStatusChange && !hasWorkspaceChange) {
    if (changes.sync_status.newValue) {
      renderSyncStatus(changes.sync_status.newValue);
    }
    return;
  }

  if (hasWorkspaceChange) {
    if (workspacesSection.classList.contains('hidden')) {
      workspacesDirty = true;
      if (hasSyncStatusChange && changes.sync_status.newValue) {
        renderSyncStatus(changes.sync_status.newValue);
      }
    } else {
      workspacesDirty = false;
      refreshState();
    }
  }
});

export { workspacesDirty };
