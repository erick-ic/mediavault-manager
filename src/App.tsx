import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpDown,
  Check,
  Cloud,
  CloudUpload,
  Copy,
  FileArchive,
  FileWarning,
  Film,
  FolderPlus,
  GitCompareArrows,
  Image as ImageIcon,
  Images,
  Layers,
  LayoutDashboard,
  Lock,
  LockOpen,
  Music,
  Pause,
  Pencil,
  Plus,
  RefreshCw,
  Settings as SettingsIcon,
  ShieldCheck,
  Sparkles,
  Star,
  Tag as TagIcon,
  Trash2,
  X
} from 'lucide-react';
import type {
  AppSettings,
  CreateVaultInput,
  DuplicateGroup,
  MediaFilterCategory,
  MediaItem,
  MediaSortBy,
  OffloadQueueAction,
  ScanProgress,
  SortOrder,
  TagRecord,
  VaultStats,
  VaultWithStatus
} from '@shared/types';
import { ChangeBatchesView } from './components/ChangeBatchesView';
import { ConfirmDialog } from './components/ConfirmDialog';
import { DashboardView } from './components/DashboardView';
import { DuplicatesView } from './components/DuplicatesView';
import { ErrorBoundary } from './components/ErrorBoundary';
import { MediaLibraryView } from './components/MediaLibraryView';
import { OffloadQueueView } from './components/OffloadQueueView';
import { RestoreVerifyView } from './components/RestoreVerifyView';
import { SettingsView } from './components/SettingsView';
import { VaultModal } from './components/VaultModal';
import { useEscClose } from './utils/escManager';
import { renderHighlightedGuideText } from './utils/highlightUiRefs';

type NavSection =
  | 'dashboard'
  | 'library'
  | 'duplicates'
  | 'offload_queue'
  | 'batches'
  | 'verify'
  | 'settings';

const DEFAULT_SETTINGS: AppSettings = {
  themeMode: 'system',
  accentColor: 'blue',
  customAccentHex: '#2563EB',
  liquidGlass: {
    preset: 'standard',
    blurPx: 24,
    opacity: 72,
    saturation: 175,
    specular: 85
  },
  scanConcurrency: 3,
  unbackedReminderDays: 14,
  spotCheckSampleLimit: 20,
  splashDurationMs: 800,
  dotColors: {
    missing: '#F43F5E',
    unbackedUp: '#F59E0B',
    inBatch: '#3B82F6',
    backedUp: '#10B981'
  }
};

function readInitialSettings(): AppSettings {
  try {
    const themeMode = window.localStorage.getItem('mediavault.themeMode');
    const accentColor = window.localStorage.getItem('mediavault.accentColor');
    const customAccentHex = window.localStorage.getItem('mediavault.customAccentHex');
    return {
      ...DEFAULT_SETTINGS,
      themeMode:
        themeMode === 'light' || themeMode === 'dark' || themeMode === 'system'
          ? themeMode
          : DEFAULT_SETTINGS.themeMode,
      accentColor: (accentColor as AppSettings['accentColor']) || DEFAULT_SETTINGS.accentColor,
      customAccentHex:
        customAccentHex && /^#[0-9a-fA-F]{6}$/.test(customAccentHex)
          ? customAccentHex
          : DEFAULT_SETTINGS.customAccentHex
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

const ACTIVE_VAULT_STORAGE_KEY = 'mediavault.activeVaultId';

function readSavedActiveVaultId(): string | null {
  try {
    const id = window.localStorage.getItem(ACTIVE_VAULT_STORAGE_KEY);
    return id && id.trim() ? id : null;
  } catch {
    return null;
  }
}

function saveActiveVaultId(id: string | null) {
  try {
    if (id) {
      window.localStorage.setItem(ACTIVE_VAULT_STORAGE_KEY, id);
    } else {
      window.localStorage.removeItem(ACTIVE_VAULT_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

function cacheThemePreferences(s: AppSettings) {
  try {
    window.localStorage.setItem('mediavault.themeMode', s.themeMode);
    window.localStorage.setItem('mediavault.accentColor', s.accentColor || 'blue');
    if (s.customAccentHex) {
      window.localStorage.setItem('mediavault.customAccentHex', s.customAccentHex);
    }
  } catch {
    // Ignore storage errors
  }
}

const TAG_PALETTE = ['#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#06b6d4'];

const EMPTY_STATS: VaultStats = {
  totalCount: 0,
  photoCount: 0,
  videoCount: 0,
  audioCount: 0,
  fileCount: 0,
  totalBytes: 0,
  localActiveCount: 0,
  localActiveBytes: 0,
  cloudArchivedCount: 0,
  cloudArchivedBytes: 0,
  offloadQueueCount: 0,
  unbackedUpCount: 0,
  unbackedUpBytes: 0,
  inBatchCount: 0,
  backedUpCount: 0,
  missingCount: 0,
  favoriteCount: 0,
  duplicateGroupCount: 0,
  pendingBatchCount: 0,
  lastConfirmedUploadAt: null
};

const IDLE_PROGRESS = (vaultId: string): ScanProgress => ({
  vaultId,
  phase: 'idle',
  totalFiles: 0,
  processedFiles: 0,
  skippedFiles: 0,
  addedFiles: 0,
  updatedFiles: 0,
  movedFiles: 0,
  missingFiles: 0,
  errorFiles: 0
});

export function App() {
  const [vaults, setVaults] = useState<VaultWithStatus[]>([]);
  const [activeVaultId, setActiveVaultId] = useState<string | null>(null);
  const [section, setSection] = useState<NavSection>('dashboard');
  const [displayedSection, setDisplayedSection] = useState<NavSection>('dashboard');
  const sectionRef = useRef<NavSection>('dashboard');
  sectionRef.current = section;
  const [syncSpinning, setSyncSpinning] = useState(false);
  const [showPauseBtn, setShowPauseBtn] = useState(false);
  const [category, setCategory] = useState<MediaFilterCategory>('all');
  const [activeTagId, setActiveTagId] = useState<string | null>(null);
  const [focusMediaId, setFocusMediaId] = useState<string | null>(null);

  const [stats, setStats] = useState<VaultStats>(EMPTY_STATS);
  const [tags, setTags] = useState<TagRecord[]>([]);
  const [mediaItems, setMediaItems] = useState<MediaItem[]>([]);
  const [recentMediaItems, setRecentMediaItems] = useState<MediaItem[]>([]);
  const [mediaTotal, setMediaTotal] = useState(0);
  const [displayedCategory, setDisplayedCategory] = useState<MediaFilterCategory>('all');
  const [displayedTagId, setDisplayedTagId] = useState<string | null>(null);
  const [mediaLoading, setMediaLoading] = useState(false);

  const [duplicateGroups, setDuplicateGroups] = useState<DuplicateGroup[]>([]);
  const [duplicatesLoading, setDuplicatesLoading] = useState(false);

  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [sortBy, setSortBy] = useState<MediaSortBy>('modifiedAt');
  const [sortOrder, setSortOrder] = useState<SortOrder>('desc');
  const mainScrollRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!search.trim()) {
      setDebouncedSearch('');
      return;
    }
    const timer = setTimeout(() => setDebouncedSearch(search), 180);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    mainScrollRef.current?.scrollTo({ top: 0 });
  }, [displayedSection, activeVaultId]);

  const [scanProgress, setScanProgress] = useState<ScanProgress>(IDLE_PROGRESS(''));
  const [settings, setSettings] = useState<AppSettings>(readInitialSettings);
  const [appHydrated, setAppHydrated] = useState(false);
  const [splashLeaving, setSplashLeaving] = useState(false);
  const [splashVisible, setSplashVisible] = useState(true);
  const [showVaultModal, setShowVaultModal] = useState(false);
  const [editingVault, setEditingVault] = useState<VaultWithStatus | null>(null);
  const [removingVault, setRemovingVault] = useState<VaultWithStatus | null>(null);
  const [removingVaultBusy, setRemovingVaultBusy] = useState(false);
  const [deletingTag, setDeletingTag] = useState<TagRecord | null>(null);
  const [deletingTagBusy, setDeletingTagBusy] = useState(false);
  const [loadingMoreMedia, setLoadingMoreMedia] = useState(false);
  const [offloadQueueActions, setOffloadQueueActions] = useState<
    Record<string, OffloadQueueAction>
  >({});
  const [initialVerifyTab, setInitialVerifyTab] = useState<'quick_restore' | null>(null);
  const [visitedVerifyVaultIds, setVisitedVerifyVaultIds] = useState<Set<string>>(() => new Set());
  const [busyVerifyVaultIds, setBusyVerifyVaultIds] = useState<Set<string>>(() => new Set());

  const handleVerifyBusyChange = useCallback((vaultId: string, busy: boolean) => {
    setBusyVerifyVaultIds((prev) => {
      const has = prev.has(vaultId);
      if (busy === has) return prev;
      const next = new Set(prev);
      if (busy) next.add(vaultId);
      else next.delete(vaultId);
      return next;
    });
  }, []);

  const handleConsumeFocusMedia = useCallback(() => {
    setFocusMediaId(null);
  }, []);

  useEffect(() => {
    if (displayedSection === 'verify' && activeVaultId) {
      setVisitedVerifyVaultIds((prev) => {
        if (prev.has(activeVaultId)) return prev;
        const next = new Set(prev);
        next.add(activeVaultId);
        return next;
      });
    }
  }, [displayedSection, activeVaultId]);
  const [sidebarTagInput, setSidebarTagInput] = useState('');
  const [vaultSortMenuOpen, setVaultSortMenuOpen] = useState(false);
  const vaultSortMenuRef = useRef<HTMLDivElement | null>(null);
  const [draggingVaultId, setDraggingVaultId] = useState<string | null>(null);
  const [dragOverVault, setDragOverVault] = useState<{
    id: string;
    position: 'before' | 'after';
  } | null>(null);
  const mediaReqSeqRef = useRef(0);
  const statsReqSeqRef = useRef(0);
  const settingsReqSeqRef = useRef(0);
  const recentReqSeqRef = useRef(0);
  const dupReqSeqRef = useRef(0);
  const lastScanProgressAtRef = useRef(0);

  useEscClose(vaultSortMenuOpen, () => setVaultSortMenuOpen(false));

  useEffect(() => {
    if (!vaultSortMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (vaultSortMenuRef.current && !vaultSortMenuRef.current.contains(e.target as Node)) {
        setVaultSortMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
    };
  }, [vaultSortMenuOpen]);

  const activeVaultIndex = useMemo(
    () => (activeVaultId ? vaults.findIndex((v) => v.id === activeVaultId) : -1),
    [vaults, activeVaultId]
  );

  const activeVault = activeVaultIndex >= 0 ? vaults[activeVaultIndex] : null;

  // Ensure the active vault card is always scrolled cleanly into view (e.g. on refresh/sort)
  useEffect(() => {
    if (!activeVaultId) return;
    const raf = requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(
        `[data-vault-id="${CSS.escape(activeVaultId)}"]`
      );
      el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    return () => cancelAnimationFrame(raf);
  }, [activeVaultId, vaults]);

  const activeTag = useMemo(
    () => tags.find((t) => t.id === displayedTagId) ?? null,
    [tags, displayedTagId]
  );

  // Persist activeVaultId outside state updaters (StrictMode-pure)
  useEffect(() => {
    if (!appHydrated) return;
    saveActiveVaultId(activeVaultId);
  }, [activeVaultId, appHydrated]);

  const loadVaults = useCallback(async () => {
    const list = await window.mediaVault.listVaults();
    setVaults(list);
    setActiveVaultId((prev) =>
      prev && list.some((v) => v.id === prev) ? prev : (list[0]?.id ?? null)
    );
  }, []);

  const loadStatsAndTags = useCallback(async () => {
    if (!activeVault) return;
    const reqId = ++statsReqSeqRef.current;
    const vaultId = activeVault.id;
    const [nextStats, nextTags, queueActions] = await Promise.all([
      window.mediaVault.getVaultStats(vaultId),
      window.mediaVault.listTags(vaultId),
      window.mediaVault.getOffloadQueueActions(vaultId)
    ]);
    if (statsReqSeqRef.current !== reqId) return;
    setStats(nextStats);
    setTags(nextTags);
    setOffloadQueueActions(queueActions);
  }, [activeVault]);

  const loadMedia = useCallback(async () => {
    if (!activeVault) {
      if (sectionRef.current === 'library') {
        setDisplayedSection('library');
      }
      return;
    }
    if (activeVault.lockState !== 'unlocked') {
      setDisplayedCategory(category);
      setDisplayedTagId(activeTagId);
      setMediaItems([]);
      setMediaTotal(0);
      setMediaLoading(false);
      if (sectionRef.current === 'library') {
        setDisplayedSection('library');
      }
      return;
    }

    const reqId = ++mediaReqSeqRef.current;
    const targetCategory = category;
    const targetTagId = activeTagId;
    // Only show loading placeholder if local SQLite query takes > 150ms,
    // eliminating the 1-frame flash when switching sidebar categories or sections.
    const loadingTimer = setTimeout(() => {
      if (mediaReqSeqRef.current === reqId) {
        if (sectionRef.current === 'library') {
          setDisplayedSection('library');
        }
        setDisplayedCategory(targetCategory);
        setDisplayedTagId(targetTagId);
        setMediaLoading(true);
      }
    }, 150);

    try {
      const res = await window.mediaVault.queryMedia({
        vaultId: activeVault.id,
        category: targetTagId ? 'all' : targetCategory,
        tagId: targetTagId,
        search: debouncedSearch,
        sortBy,
        sortOrder,
        limit: 2000,
        offset: 0
      });
      if (mediaReqSeqRef.current === reqId) {
        if (sectionRef.current === 'library') {
          setDisplayedSection('library');
        }
        setDisplayedCategory(targetCategory);
        setDisplayedTagId(targetTagId);
        setMediaItems(res.items);
        setMediaTotal(res.total);
      }
    } finally {
      clearTimeout(loadingTimer);
      if (mediaReqSeqRef.current === reqId) {
        setMediaLoading(false);
      }
    }
  }, [activeVault, category, activeTagId, debouncedSearch, sortBy, sortOrder]);

  const loadMoreMedia = useCallback(async () => {
    if (!activeVault || activeVault.lockState !== 'unlocked') return;
    if (loadingMoreMedia || mediaItems.length >= mediaTotal) return;
    const reqId = mediaReqSeqRef.current;
    setLoadingMoreMedia(true);
    try {
      const res = await window.mediaVault.queryMedia({
        vaultId: activeVault.id,
        category: displayedTagId ? 'all' : displayedCategory,
        tagId: displayedTagId,
        search: debouncedSearch,
        sortBy,
        sortOrder,
        limit: 2000,
        offset: mediaItems.length
      });
      if (mediaReqSeqRef.current === reqId && res.items.length > 0) {
        setMediaItems((prev) => {
          const seen = new Set(prev.map((p) => p.id));
          const appended = res.items.filter((it) => !seen.has(it.id));
          return appended.length > 0 ? [...prev, ...appended] : prev;
        });
        setMediaTotal(res.total);
      }
    } finally {
      setLoadingMoreMedia(false);
    }
  }, [
    activeVault,
    loadingMoreMedia,
    mediaItems.length,
    mediaTotal,
    displayedTagId,
    displayedCategory,
    debouncedSearch,
    sortBy,
    sortOrder
  ]);

  const loadRecentMedia = useCallback(async () => {
    if (!activeVault || activeVault.lockState !== 'unlocked') {
      setRecentMediaItems([]);
      return;
    }

    const reqId = ++recentReqSeqRef.current;
    const res = await window.mediaVault.queryMedia({
      vaultId: activeVault.id,
      category: 'all',
      tagId: null,
      search: '',
      sortBy: 'modifiedAt',
      sortOrder: 'desc',
      limit: 8,
      offset: 0
    });
    if (recentReqSeqRef.current === reqId) {
      setRecentMediaItems(res.items);
    }
  }, [activeVault]);

  const loadDuplicates = useCallback(async () => {
    if (!activeVault || activeVault.lockState !== 'unlocked') {
      setDuplicateGroups([]);
      setDuplicatesLoading(false);
      if (sectionRef.current === 'duplicates') {
        setDisplayedSection('duplicates');
      }
      return;
    }

    const reqId = ++dupReqSeqRef.current;
    const loadingTimer = setTimeout(() => {
      if (dupReqSeqRef.current === reqId) {
        if (sectionRef.current === 'duplicates') {
          setDisplayedSection('duplicates');
        }
        setDuplicatesLoading(true);
      }
    }, 150);

    try {
      const groups = await window.mediaVault.getDuplicateGroups(activeVault.id);
      if (dupReqSeqRef.current === reqId) {
        if (sectionRef.current === 'duplicates') {
          setDisplayedSection('duplicates');
        }
        setDuplicateGroups(groups);
      }
    } finally {
      clearTimeout(loadingTimer);
      if (dupReqSeqRef.current === reqId) {
        setDuplicatesLoading(false);
      }
    }
  }, [activeVault]);

  const refreshAll = useCallback(async () => {
    await Promise.all([loadStatsAndTags(), loadRecentMedia()]);
    if (section === 'duplicates') {
      await loadDuplicates();
    } else {
      await loadMedia();
    }
  }, [loadStatsAndTags, loadRecentMedia, loadDuplicates, loadMedia, section]);

  useEffect(() => {
    let cancelled = false;
    let hideTimer: ReturnType<typeof setTimeout> | null = null;

    const bootstrap = async () => {
      const startedAt = Date.now();
      let targetDurationMs = DEFAULT_SETTINGS.splashDurationMs;
      try {
        const [loadedSettings, loadedVaults] = await Promise.all([
          window.mediaVault.getSettings(),
          window.mediaVault.listVaults()
        ]);
        if (cancelled) return;

        targetDurationMs = loadedSettings.splashDurationMs ?? DEFAULT_SETTINGS.splashDurationMs;
        cacheThemePreferences(loadedSettings);
        setSettings(loadedSettings);
        setVaults(loadedVaults);

        const savedVaultId = readSavedActiveVaultId();
        const initialVault =
          (savedVaultId ? loadedVaults.find((v) => v.id === savedVaultId) : null) ??
          loadedVaults[0] ??
          null;
        if (initialVault) {
          setActiveVaultId(initialVault.id);
          saveActiveVaultId(initialVault.id);
        } else {
          saveActiveVaultId(null);
        }

        const remaining = targetDurationMs - (Date.now() - startedAt);
        if (remaining > 0) {
          await new Promise((r) => setTimeout(r, remaining));
        }
      } finally {
        if (!cancelled) {
          setAppHydrated(true);
          if (targetDurationMs === 0) {
            setSplashVisible(false);
          } else {
            setSplashLeaving(true);
            hideTimer = setTimeout(() => {
              setSplashVisible(false);
            }, 290);
          }
        }
      }
    };

    void bootstrap();
    return () => {
      cancelled = true;
      if (hideTimer) clearTimeout(hideTimer);
    };
  }, []);

  const [resolvedTheme, setResolvedTheme] = useState<'light' | 'dark'>(() => {
    const attr = document.documentElement.dataset.theme;
    return attr === 'dark' ? 'dark' : 'light';
  });

  // Apply light / dark / system theme & accent color to <html> reactively
  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const applyTheme = () => {
      const resolved: 'light' | 'dark' =
        settings.themeMode === 'system'
          ? mediaQuery.matches
            ? 'dark'
            : 'light'
          : settings.themeMode;
      document.documentElement.dataset.theme = resolved;
      setResolvedTheme(resolved);
    };
    applyTheme();
    mediaQuery.addEventListener('change', applyTheme);
    return () => mediaQuery.removeEventListener('change', applyTheme);
  }, [settings.themeMode]);

  useEffect(() => {
    const root = document.documentElement;
    const key = settings.accentColor || 'blue';
    root.dataset.accent = key;

    if (key === 'custom' && /^#[0-9a-fA-F]{6}$/.test(settings.customAccentHex || '')) {
      const hex = settings.customAccentHex;
      let r = parseInt(hex.slice(1, 3), 16);
      let g = parseInt(hex.slice(3, 5), 16);
      let b = parseInt(hex.slice(5, 7), 16);

      // Smart theme-mode contrast fallback:
      // - Dark mode: if custom color HSL lightness < 45%, lift to 55% for legibility on dark glass
      // - Light mode: if custom color HSL lightness > 62%, deepen to 48% for legibility on light glass
      const rf = r / 255;
      const gf = g / 255;
      const bf = b / 255;
      const max = Math.max(rf, gf, bf);
      const min = Math.min(rf, gf, bf);
      let l = (max + min) / 2;
      const needsDarkLift = resolvedTheme === 'dark' && l < 0.45;
      const needsLightDeepen = resolvedTheme === 'light' && l > 0.62;
      if (needsDarkLift || needsLightDeepen) {
        let h = 0;
        let s = 0;
        const d = max - min;
        if (d !== 0) {
          s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
          if (max === rf) h = (gf - bf) / d + (gf < bf ? 6 : 0);
          else if (max === gf) h = (bf - rf) / d + 2;
          else h = (rf - gf) / d + 4;
          h /= 6;
        }
        l = needsDarkLift ? 0.55 : 0.48;
        const hue2rgb = (p: number, q: number, t: number) => {
          let tt = t;
          if (tt < 0) tt += 1;
          if (tt > 1) tt -= 1;
          if (tt < 1 / 6) return p + (q - p) * 6 * tt;
          if (tt < 1 / 2) return q;
          if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
          return p;
        };
        const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
        const p = 2 * l - q;
        r = Math.round(hue2rgb(p, q, h + 1 / 3) * 255);
        g = Math.round(hue2rgb(p, q, h) * 255);
        b = Math.round(hue2rgb(p, q, h - 1 / 3) * 255);
      }

      const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
      const toHex = (cr: number, cg: number, cb: number) =>
        `#${[cr, cg, cb].map((v) => clamp(v).toString(16).padStart(2, '0')).join('')}`;

      const finalHex = toHex(r, g, b);
      const lightHex = toHex(r + (255 - r) * 0.16, g + (255 - g) * 0.16, b + (255 - b) * 0.16);
      const darkHex = toHex(r * 0.84, g * 0.84, b * 0.84);
      const perceivedLuminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;

      root.style.setProperty('--accent', finalHex);
      root.style.setProperty('--accent-light', lightHex);
      root.style.setProperty('--accent-dark', darkHex);
      root.style.setProperty('--accent-rgb', `${r}, ${g}, ${b}`);
      root.style.setProperty(
        '--accent-secondary-rgb',
        `${clamp(r * 0.8 + 30)}, ${clamp(g * 0.85 + 25)}, ${clamp(b * 0.9 + 35)}`
      );
      root.style.setProperty('--accent-on', perceivedLuminance > 0.62 ? '#09090b' : '#ffffff');
    } else {
      root.style.removeProperty('--accent');
      root.style.removeProperty('--accent-light');
      root.style.removeProperty('--accent-dark');
      root.style.removeProperty('--accent-rgb');
      root.style.removeProperty('--accent-secondary-rgb');
      root.style.removeProperty('--accent-on');
    }
  }, [settings.accentColor, settings.customAccentHex, resolvedTheme]);

  // Apply Apple Liquid Glass surface variables reactively
  useEffect(() => {
    const root = document.documentElement;
    const g = settings.liquidGlass ?? DEFAULT_SETTINGS.liquidGlass;
    const alpha = Math.min(1, Math.max(0.4, g.opacity / 100));
    const sidebarAlpha = Math.min(1, Math.max(0.38, alpha - 0.04));
    const toolbarAlpha = Math.min(1, Math.max(0.38, alpha - 0.06));
    const modalAlpha = Math.min(0.98, Math.max(0.74, alpha + 0.14));
    const specular = Math.min(1, Math.max(0, g.specular / 100));

    root.style.setProperty('--glass-blur', `${g.blurPx}px`);
    root.style.setProperty('--glass-alpha', alpha.toFixed(2));
    root.style.setProperty('--glass-sidebar-alpha', sidebarAlpha.toFixed(2));
    root.style.setProperty('--glass-toolbar-alpha', toolbarAlpha.toFixed(2));
    root.style.setProperty('--glass-modal-alpha', modalAlpha.toFixed(2));
    root.style.setProperty('--glass-sat', `${g.saturation}%`);
    root.style.setProperty('--glass-specular', specular.toFixed(2));
  }, [settings.liquidGlass]);

  const handleUpdateSettings = useCallback(async (patch: Partial<AppSettings>) => {
    const reqId = ++settingsReqSeqRef.current;
    const updated = await window.mediaVault.updateSettings(patch);
    if (settingsReqSeqRef.current !== reqId) return;
    cacheThemePreferences(updated);
    setSettings(updated);
  }, []);

  useEffect(() => {
    void loadStatsAndTags();
  }, [loadStatsAndTags]);

  useEffect(() => {
    void loadRecentMedia();
  }, [loadRecentMedia]);

  useEffect(() => {
    if (section === 'duplicates') {
      void loadDuplicates();
    } else if (section === 'library') {
      void loadMedia();
    } else {
      setDisplayedSection(section);
    }
  }, [section, loadMedia, loadDuplicates]);

  const activeVaultIdRef = useRef<string | null>(activeVaultId);
  activeVaultIdRef.current = activeVaultId;
  const refreshAllRef = useRef(refreshAll);
  refreshAllRef.current = refreshAll;
  const loadVaultsRef = useRef(loadVaults);
  loadVaultsRef.current = loadVaults;

  // Subscribe to main-process IPC events once on mount (zero listener churn on filter/search changes)
  useEffect(() => {
    const unsubProgress = window.mediaVault.onScanProgress((progress) => {
      if (progress.vaultId !== activeVaultIdRef.current) return;
      const isTerminal =
        progress.phase === 'completed' ||
        progress.phase === 'paused' ||
        progress.phase === 'error' ||
        progress.phase === 'idle';
      const now = Date.now();
      if (isTerminal || now - lastScanProgressAtRef.current >= 120) {
        lastScanProgressAtRef.current = now;
        setScanProgress(progress);
      }
      if (progress.phase === 'completed' || progress.phase === 'paused') {
        void refreshAllRef.current();
        void loadVaultsRef.current();
      }
    });

    const unsubVault = window.mediaVault.onVaultStatusChanged((updated) => {
      setVaults((prev) => prev.map((v) => (v.id === updated.id ? updated : v)));
      if (updated.id === activeVaultIdRef.current && updated.lockState !== 'unlocked') {
        setMediaItems([]);
        setRecentMediaItems([]);
        setMediaTotal(0);
        setDuplicateGroups([]);
      }
    });

    return () => {
      unsubProgress();
      unsubVault();
    };
  }, []);

  const handleSaveVault = async (input: CreateVaultInput, editId?: string) => {
    if (editId) {
      const updated = await window.mediaVault.updateVault({ ...input, id: editId });
      setVaults((prev) => prev.map((v) => (v.id === updated.id ? updated : v)));
    } else {
      const created = await window.mediaVault.addVault(input);
      setVaults((prev) => [...prev, created]);
      setActiveVaultId(created.id);
      saveActiveVaultId(created.id);
    }
  };

  const handleConfirmRemoveVault = async () => {
    if (!removingVault || removingVaultBusy) return;
    const targetId = removingVault.id;
    setRemovingVaultBusy(true);
    try {
      await window.mediaVault.removeVault(targetId);
      setRemovingVault(null);
      setMediaItems([]);
      setRecentMediaItems([]);
      setMediaTotal(0);
      setDuplicateGroups([]);
      setStats(EMPTY_STATS);
      await loadVaults();
    } finally {
      setRemovingVaultBusy(false);
    }
  };

  const applyVaultOrder = useCallback(async (nextVaults: VaultWithStatus[]) => {
    setVaults(nextVaults);
    await window.mediaVault.reorderVaults(nextVaults.map((v) => v.id));
  }, []);

  const handleSortVaults = (mode: 'unlocked_first' | 'name_asc' | 'name_desc' | 'created_asc') => {
    const stateWeight = (state: VaultWithStatus['lockState']) =>
      state === 'unlocked' ? 0 : state === 'locked' ? 1 : 2;
    const cmpName = (a: VaultWithStatus, b: VaultWithStatus) =>
      a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' });

    const next = [...vaults].sort((a, b) => {
      if (mode === 'unlocked_first') {
        const diff = stateWeight(a.lockState) - stateWeight(b.lockState);
        return diff !== 0 ? diff : cmpName(a, b);
      }
      if (mode === 'name_asc') return cmpName(a, b);
      if (mode === 'name_desc') return cmpName(b, a);
      return a.createdAt.localeCompare(b.createdAt);
    });
    setVaultSortMenuOpen(false);
    void applyVaultOrder(next);
  };

  const handleDropVault = (targetId: string, position: 'before' | 'after') => {
    if (!draggingVaultId || draggingVaultId === targetId) return;
    const fromIdx = vaults.findIndex((v) => v.id === draggingVaultId);
    if (fromIdx < 0) return;
    const next = [...vaults];
    const [moved] = next.splice(fromIdx, 1);
    const targetIdx = next.findIndex((v) => v.id === targetId);
    if (targetIdx < 0) return;
    const insertIdx = position === 'before' ? targetIdx : targetIdx + 1;
    next.splice(insertIdx, 0, moved);
    setDraggingVaultId(null);
    setDragOverVault(null);
    void applyVaultOrder(next);
  };

  const handleStartScan = async (forceRebuild = false) => {
    if (!activeVault) return;
    setSyncSpinning(true);
    try {
      await Promise.all([
        window.mediaVault.startPlainScan(activeVault.id, forceRebuild),
        new Promise((r) => setTimeout(r, 600))
      ]);
    } finally {
      setSyncSpinning(false);
    }
  };

  const handlePauseScan = async () => {
    if (!activeVault) return;
    await window.mediaVault.pausePlainScan(activeVault.id);
  };

  const handleRefreshVault = async (): Promise<VaultWithStatus | null> => {
    if (!activeVault) return null;
    const updated = await window.mediaVault.refreshVaultStatus(activeVault.id);
    setVaults((prev) => prev.map((v) => (v.id === updated.id ? updated : v)));
    return updated;
  };

  const handleToggleFavorite = async (mediaId: string) => {
    const nextFav = await window.mediaVault.toggleFavorite(mediaId);
    setMediaItems((prev) =>
      prev.map((item) => (item.id === mediaId ? { ...item, isFavorite: nextFav } : item))
    );
    await loadStatsAndTags();
  };

  const handleSetMediaTags = async (mediaId: string, tagIds: string[]) => {
    const updatedTags = await window.mediaVault.setMediaTags(mediaId, tagIds);
    setMediaItems((prev) =>
      prev.map((item) => (item.id === mediaId ? { ...item, tags: updatedTags } : item))
    );
    await loadStatsAndTags();
  };

  const handleCreateTag = async (name: string): Promise<TagRecord> => {
    const color = TAG_PALETTE[tags.length % TAG_PALETTE.length];
    const created = await window.mediaVault.createTag(name, color);
    await loadStatsAndTags();
    return created;
  };

  const handleCreateAndAttachTag = async (mediaId: string, name: string) => {
    const created = await handleCreateTag(name);
    const current = mediaItems.find((i) => i.id === mediaId);
    const nextIds = Array.from(new Set([...(current?.tags.map((t) => t.id) ?? []), created.id]));
    await handleSetMediaTags(mediaId, nextIds);
  };

  const handleDeleteTag = async (tagId: string) => {
    await window.mediaVault.deleteTag(tagId);
    if (activeTagId === tagId) {
      setActiveTagId(null);
    }
    await refreshAll();
  };

  const isScanning =
    scanProgress.phase === 'discovering' ||
    scanProgress.phase === 'indexing' ||
    scanProgress.phase === 'finalizing';

  // Only switch to the "Pause" button for genuinely long scans (> 1200ms) so fast incremental
  // syncs never flash a transient Pause button.
  useEffect(() => {
    if (!isScanning) {
      setShowPauseBtn(false);
      return;
    }
    const timer = setTimeout(() => setShowPauseBtn(true), 1200);
    return () => clearTimeout(timer);
  }, [isScanning]);

  useEffect(() => {
    if (!activeVault || scanProgress.phase !== 'completed') return;
    const timer = setTimeout(() => {
      setScanProgress((prev) =>
        prev.phase === 'completed' && prev.vaultId === activeVault.id
          ? IDLE_PROGRESS(activeVault.id)
          : prev
      );
    }, 4500);
    return () => clearTimeout(timer);
  }, [activeVault, scanProgress.phase, scanProgress.message]);

  return (
    <div className="apple-canvas flex h-screen w-screen overflow-hidden text-slate-900">
      {/* Left Glass Sidebar */}
      <aside className="glass-sidebar flex w-60 shrink-0 flex-col">
        <div className="titlebar-drag flex h-12 items-center justify-end gap-1.5 px-4">
          <img src="./app-icon.png" alt="MediaVault" className="h-5 w-5" />
          <span className="text-[12px] font-semibold tracking-tight text-slate-600">MediaVault</span>
        </div>

        {/* Vault Selector */}
        <div className="border-b border-slate-900/6 px-3 pb-2.5">
          <div className="flex items-center justify-between px-1 pb-1.5">
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] font-medium text-slate-500">加密保险库</span>
              {vaults.length > 0 && (
                <span
                  title={
                    activeVaultIndex >= 0
                      ? `当前选中第 ${activeVaultIndex + 1} 个，共 ${vaults.length} 个保险库`
                      : `共 ${vaults.length} 个保险库`
                  }
                  className="rounded-full bg-slate-900/[0.06] px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none tabular-nums text-slate-500"
                >
                  {activeVaultIndex >= 0 ? `${activeVaultIndex + 1}/${vaults.length}` : vaults.length}
                </span>
              )}
            </div>
            <div ref={vaultSortMenuRef} className="relative flex items-center gap-0.5">
              {vaults.length > 1 && (
                <>
                  <button
                    type="button"
                    onClick={() => setVaultSortMenuOpen((v) => !v)}
                    title="排序保险库（也支持直接拖拽卡片）"
                    className={`rounded-lg p-1 transition-colors ${
                      vaultSortMenuOpen
                        ? 'bg-white/85 text-slate-900'
                        : 'text-slate-500 hover:bg-white/70 hover:text-slate-900'
                    }`}
                  >
                    <ArrowUpDown className="h-3.5 w-3.5" />
                  </button>
                  {vaultSortMenuOpen && (
                    <div className="glass-modal absolute right-0 top-full z-40 mt-1.5 w-40 overflow-hidden rounded-xl p-1.5">
                      <button
                        type="button"
                        onClick={() => handleSortVaults('unlocked_first')}
                        className="list-item-interactive flex w-full items-center rounded-lg px-2 py-1.5 text-left text-[12px] text-slate-700 hover:text-slate-900"
                      >
                        已解锁优先
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSortVaults('name_asc')}
                        className="list-item-interactive flex w-full items-center rounded-lg px-2 py-1.5 text-left text-[12px] text-slate-700 hover:text-slate-900"
                      >
                        按名称 A → Z
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSortVaults('name_desc')}
                        className="list-item-interactive flex w-full items-center rounded-lg px-2 py-1.5 text-left text-[12px] text-slate-700 hover:text-slate-900"
                      >
                        按名称 Z → A
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSortVaults('created_asc')}
                        className="list-item-interactive flex w-full items-center rounded-lg px-2 py-1.5 text-left text-[12px] text-slate-700 hover:text-slate-900"
                      >
                        按添加时间
                      </button>
                      <div className="mt-1 border-t border-slate-900/6 px-2 pt-1.5 pb-0.5 text-[10px] text-slate-400">
                        也可直接拖动卡片排序
                      </div>
                    </div>
                  )}
                </>
              )}
              {activeVault && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingVault(activeVault);
                      setShowVaultModal(true);
                    }}
                    title="编辑当前保险库配置"
                    className="rounded-lg p-1 text-slate-500 transition-colors hover:bg-white/70 hover:text-slate-900"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setRemovingVault(activeVault)}
                    title="从应用中移除当前保险库"
                    className="rounded-lg p-1 text-slate-500 transition-colors hover:bg-red-500/12 hover:text-red-600"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  setEditingVault(null);
                  setShowVaultModal(true);
                }}
                title="添加保险库"
                className="rounded-lg p-1 text-slate-500 transition-colors hover:bg-white/70 hover:text-slate-900"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
          {vaults.length > 0 ? (
            <div className="max-h-[150px] space-y-1 overflow-y-auto p-0.5">
              {vaults.map((v) => {
                const isCurrent = v.id === activeVault?.id;
                const isDragging = draggingVaultId === v.id;
                const dropIndicator =
                  dragOverVault && dragOverVault.id === v.id && draggingVaultId !== v.id
                    ? dragOverVault.position
                    : null;
                return (
                  <div key={v.id} data-vault-id={v.id} className="relative">
                    {dropIndicator === 'before' && (
                      <div className="accent-bg pointer-events-none absolute -top-1 left-2 right-2 z-10 h-0.5 rounded-full" />
                    )}
                    <button
                      type="button"
                      draggable={vaults.length > 1}
                      onDragStart={(e) => {
                        setDraggingVaultId(v.id);
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData('text/plain', v.id);
                      }}
                      onDragOver={(e) => {
                        if (!draggingVaultId || draggingVaultId === v.id) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = 'move';
                        const rect = e.currentTarget.getBoundingClientRect();
                        const position =
                          e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                        setDragOverVault((prev) =>
                          prev?.id === v.id && prev.position === position
                            ? prev
                            : { id: v.id, position }
                        );
                      }}
                      onDragLeave={(e) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                          setDragOverVault((prev) => (prev?.id === v.id ? null : prev));
                        }
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        const position =
                          dragOverVault?.id === v.id ? dragOverVault.position : 'after';
                        handleDropVault(v.id, position);
                      }}
                      onDragEnd={() => {
                        setDraggingVaultId(null);
                        setDragOverVault(null);
                      }}
                      onClick={() => {
                        if (v.id !== activeVaultId) {
                          setSearch('');
                          setActiveTagId(null);
                          setFocusMediaId(null);
                        }
                        setActiveVaultId(v.id);
                        saveActiveVaultId(v.id);
                      }}
                      className={`group flex h-[46px] w-full items-center gap-2 rounded-xl border px-2 text-left transition-all ${
                        isCurrent
                          ? 'accent-selected bg-white/85'
                          : 'border-slate-900/8 bg-white/45 hover:border-slate-900/12 hover:bg-white/80'
                      } ${isDragging ? 'opacity-45' : ''}`}
                    >
                      <div
                        className={`relative flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-colors ${
                          isCurrent
                            ? 'accent-soft-bg'
                            : 'bg-slate-900/[0.05] text-slate-500 group-hover:bg-slate-900/[0.08] group-hover:text-slate-700'
                        }`}
                      >
                        {v.lockState === 'unlocked' ? (
                          <LockOpen className="h-3.5 w-3.5" />
                        ) : (
                          <Lock className="h-3.5 w-3.5" />
                        )}
                        <span
                          className={`status-dot absolute -bottom-0.5 -right-0.5 !h-2.5 !w-2.5 ${
                            v.lockState === 'unlocked'
                              ? 'status-dot--unlocked'
                              : v.lockState === 'locked'
                                ? 'status-dot--locked'
                                : 'status-dot--missing'
                          }`}
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`truncate text-[13px] leading-tight ${
                              isCurrent
                                ? 'font-semibold text-slate-900'
                                : 'font-medium text-slate-700 group-hover:text-slate-900'
                            }`}
                          >
                            {v.name}
                          </span>
                          <span
                            className={`shrink-0 rounded-full px-1.5 py-0.5 text-[9.5px] font-medium leading-none ${
                              v.lockState === 'unlocked'
                                ? v.isReadOnlyMount
                                  ? 'bg-emerald-500/12 text-emerald-700'
                                  : 'bg-sky-500/12 text-sky-700'
                                : v.lockState === 'locked'
                                  ? 'bg-amber-500/15 text-amber-700'
                                  : 'bg-red-500/12 text-red-600'
                            }`}
                            title={
                              v.lockState === 'unlocked'
                                ? v.isReadOnlyMount
                                  ? '当前为只读挂载（安全浏览，不会产生 .DS_Store 等写入）'
                                  : '当前为可写挂载（导入文件完成后建议切回只读或锁定）'
                                : undefined
                            }
                          >
                            {v.lockState === 'unlocked'
                              ? v.isReadOnlyMount
                                ? '已解锁 · 只读'
                                : '已解锁 · 可写'
                              : v.lockState === 'locked'
                                ? '已锁定'
                                : '路径异常'}
                          </span>
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[10px] text-slate-400">
                          {v.lockState === 'unlocked' ? v.mountPointPath : '隐私防护中'}
                        </div>
                      </div>
                    </button>
                    {dropIndicator === 'after' && (
                      <div className="accent-bg pointer-events-none absolute -bottom-1 left-2 right-2 z-10 h-0.5 rounded-full" />
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setShowVaultModal(true)}
              className="btn-base btn-secondary w-full"
            >
              <FolderPlus className="h-3.5 w-3.5" />
              添加已有保险库
            </button>
          )}
        </div>

        {/* Navigation Links */}
        <nav className="flex-1 space-y-3.5 overflow-y-auto px-3 py-2.5">
          <div>
            <SidebarItem
              icon={<LayoutDashboard className="h-4 w-4" />}
              label="首页概览"
              active={section === 'dashboard'}
              onClick={() => {
                setSection('dashboard');
                setActiveTagId(null);
              }}
            />
          </div>

          <div>
            <div className="mb-1 px-2 text-[11px] font-medium text-slate-400">媒体库</div>
            <div className="space-y-0.5">
              <SidebarItem
                icon={<Images className="h-4 w-4" />}
                label="全部媒体"
                badge={stats.totalCount}
                active={section === 'library' && !activeTagId && category === 'all'}
                onClick={() => {
                  setSection('library');
                  setActiveTagId(null);
                  setCategory('all');
                }}
              />
              <SidebarItem
                icon={<ImageIcon className="h-4 w-4" />}
                label="图片"
                badge={stats.photoCount}
                active={section === 'library' && !activeTagId && category === 'photos'}
                onClick={() => {
                  setSection('library');
                  setActiveTagId(null);
                  setCategory('photos');
                }}
              />
              <SidebarItem
                icon={<Film className="h-4 w-4" />}
                label="视频"
                badge={stats.videoCount}
                active={section === 'library' && !activeTagId && category === 'videos'}
                onClick={() => {
                  setSection('library');
                  setActiveTagId(null);
                  setCategory('videos');
                }}
              />
              <SidebarItem
                icon={<Music className="h-4 w-4" />}
                label="音频"
                badge={stats.audioCount}
                active={section === 'library' && !activeTagId && category === 'audio'}
                onClick={() => {
                  setSection('library');
                  setActiveTagId(null);
                  setCategory('audio');
                }}
              />
              <SidebarItem
                icon={<FileArchive className="h-4 w-4" />}
                label="文档/压缩包"
                badge={stats.fileCount}
                active={section === 'library' && !activeTagId && category === 'files'}
                onClick={() => {
                  setSection('library');
                  setActiveTagId(null);
                  setCategory('files');
                }}
              />
              <SidebarItem
                icon={<Star className="h-4 w-4" />}
                label="收藏"
                badge={stats.favoriteCount}
                active={section === 'library' && !activeTagId && category === 'favorites'}
                onClick={() => {
                  setSection('library');
                  setActiveTagId(null);
                  setCategory('favorites');
                }}
              />
              <SidebarItem
                icon={<Sparkles className="h-4 w-4" />}
                label="最近新增"
                active={section === 'library' && !activeTagId && category === 'recent'}
                onClick={() => {
                  setSection('library');
                  setActiveTagId(null);
                  setCategory('recent');
                }}
              />
              <SidebarItem
                icon={<Copy className="h-4 w-4" />}
                label="重复文件"
                badge={stats.duplicateGroupCount}
                active={section === 'duplicates'}
                onClick={() => {
                  setSection('duplicates');
                  setActiveTagId(null);
                }}
              />
              <SidebarItem
                icon={<CloudUpload className="h-4 w-4" />}
                label="待备份"
                badge={stats.unbackedUpCount}
                active={section === 'library' && !activeTagId && category === 'unbacked_up'}
                onClick={() => {
                  setSection('library');
                  setActiveTagId(null);
                  setCategory('unbacked_up');
                }}
              />
              <SidebarItem
                icon={<Cloud className="h-4 w-4" />}
                label="已归档"
                badge={stats.cloudArchivedCount}
                active={section === 'library' && !activeTagId && category === 'cloud_archived'}
                onClick={() => {
                  setSection('library');
                  setActiveTagId(null);
                  setCategory('cloud_archived');
                }}
              />
              <SidebarItem
                icon={<FileWarning className="h-4 w-4" />}
                label="缺失文件"
                badge={stats.missingCount}
                active={section === 'library' && !activeTagId && category === 'missing'}
                onClick={() => {
                  setSection('library');
                  setActiveTagId(null);
                  setCategory('missing');
                }}
              />
            </div>
          </div>

          {/* Tags Section */}
          <div>
            <div className="mb-1 flex items-center justify-between px-2">
              <span className="text-[11px] font-medium text-slate-400">标签</span>
            </div>
            <div className="space-y-0.5">
              {tags.map((tag) => (
                <div key={tag.id} className="group flex items-center">
                  <button
                    type="button"
                    onClick={() => {
                      setSection('library');
                      setActiveTagId(tag.id);
                    }}
                    className={`list-item-interactive flex h-8 flex-1 items-center justify-between rounded-xl border px-2.5 text-[13px] font-medium ${
                      section === 'library' && activeTagId === tag.id
                        ? 'sidebar-item-active'
                        : 'border-transparent text-slate-700 hover:text-slate-900'
                    }`}
                  >
                    <span className="flex items-center gap-2 truncate">
                      <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                        <span
                          className="h-2.5 w-2.5 rounded-full"
                          style={{ backgroundColor: tag.color }}
                        />
                      </span>
                      <span className="truncate">{tag.name}</span>
                    </span>
                    {tag.mediaCount > 0 && (
                      <span
                        className={`inline-flex h-[18px] shrink-0 items-center rounded-full px-1.5 text-[11px] font-medium leading-none tabular-nums ${
                          section === 'library' && activeTagId === tag.id
                            ? 'accent-soft-bg'
                            : 'bg-slate-900/6 text-slate-600'
                        }`}
                      >
                        {tag.mediaCount}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    title="删除标签"
                    onClick={() => setDeletingTag(tag)}
                    className="ml-0.5 hidden rounded-lg p-1 text-slate-400 hover:bg-slate-200 hover:text-red-600 group-hover:inline-flex"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
            <form
              className="sidebar-tag-form mt-0.5 flex h-8 items-center gap-2 rounded-xl border border-transparent px-2.5 transition-all"
              onSubmit={(e) => {
                e.preventDefault();
                const trimmed = sidebarTagInput.trim();
                if (!trimmed) return;
                void handleCreateTag(trimmed);
                setSidebarTagInput('');
              }}
            >
              <TagIcon className="h-4 w-4 shrink-0 text-slate-400" />
              <input
                type="text"
                value={sidebarTagInput}
                onChange={(e) => setSidebarTagInput(e.target.value)}
                placeholder="新建标签..."
                className="w-full bg-transparent text-[13px] font-medium text-slate-700 placeholder:text-slate-400 focus:outline-none"
              />
            </form>
          </div>

          <div>
            <div className="mb-1 px-2 text-[11px] font-medium text-slate-400">密文与恢复</div>
            <div className="space-y-0.5">
              <SidebarItem
                icon={<Layers className="h-4 w-4" />}
                label="待执行队列"
                badge={stats.offloadQueueCount}
                active={section === 'offload_queue'}
                onClick={() => {
                  setSection('offload_queue');
                  setActiveTagId(null);
                }}
              />
              <SidebarItem
                icon={<GitCompareArrows className="h-4 w-4" />}
                label="网盘上传批次"
                badge={stats.pendingBatchCount}
                active={section === 'batches'}
                onClick={() => {
                  setSection('batches');
                  setActiveTagId(null);
                }}
              />
              <SidebarItem
                icon={<ShieldCheck className="h-4 w-4" />}
                label="恢复与校验中心"
                running={
                  activeVault
                    ? busyVerifyVaultIds.has(activeVault.id)
                    : busyVerifyVaultIds.size > 0
                }
                runningLabel="校验中"
                active={section === 'verify'}
                onClick={() => {
                  setSection('verify');
                  setActiveTagId(null);
                }}
              />
            </div>
          </div>
        </nav>

        {/* Bottom Settings Entry */}
        <div className="border-t border-slate-900/6 px-3 py-2">
          <SidebarItem
            icon={<SettingsIcon className="h-4 w-4" />}
            label="设置"
            active={section === 'settings'}
            onClick={() => {
              setSection('settings');
              setActiveTagId(null);
            }}
          />
        </div>
      </aside>

      {/* Main Content Column (Full-bleed minimalist macOS layout; overlaid top drag strip) */}
      <div className="relative flex flex-1 flex-col overflow-hidden">
        <div className="titlebar-drag pointer-events-auto absolute inset-x-0 top-0 z-20 h-2.5" />

        <main ref={mainScrollRef} className="flex-1 overflow-y-auto">
          <ErrorBoundary key={`${displayedSection}-${activeVault?.id ?? 'none'}`}>
          {displayedSection === 'settings' ? (
            <SettingsView
              settings={settings}
              vaultCount={vaults.length}
              onUpdateSettings={handleUpdateSettings}
            />
          ) : !appHydrated ? (
            <div className="h-full" />
          ) : !activeVault ? (
            <div className="flex h-full flex-col items-center justify-center p-8 text-center">
              <div className="glass-panel flex max-w-md flex-col items-center rounded-3xl p-8">
                <img src="./app-icon.png" alt="MediaVault" className="h-16 w-16" />
                <h2 className="mt-4 text-[16px] font-semibold text-slate-900">
                  欢迎使用 MediaVault Manager
                </h2>
                <p className="mt-1.5 text-[12px] leading-relaxed text-slate-500">
                  先添加一个已有的 Cryptomator 保险库，即可安全建立加密媒体索引、整理标签与重复文件，并追踪每次加密产生的密文变化。
                </p>
                <button
                  type="button"
                  onClick={() => setShowVaultModal(true)}
                  className="btn-base btn-primary mt-5"
                >
                  <Plus className="h-3.5 w-3.5" />
                  添加 Cryptomator 保险库
                </button>
              </div>
            </div>
          ) : displayedSection === 'dashboard' ? (
            <DashboardView
              vault={activeVault}
              stats={stats}
              recentItems={
                activeVault.lockState === 'unlocked' ? recentMediaItems : []
              }
              isScanning={isScanning}
              syncSpinning={syncSpinning}
              showPauseBtn={showPauseBtn}
              onStartScan={() => void handleStartScan(false)}
              onPauseScan={() => void handlePauseScan()}
              onOpenLibrary={() => {
                setSection('library');
                setActiveTagId(null);
                setCategory('all');
              }}
              onOpenMediaItem={(mediaId) => {
                setSearch('');
                setActiveTagId(null);
                setCategory('all');
                setFocusMediaId(mediaId);
                setSection('library');
              }}
              onOpenDuplicates={() => {
                setSection('duplicates');
                setActiveTagId(null);
              }}
              onOpenBatches={() => {
                setSection('batches');
                setActiveTagId(null);
              }}
              onOpenCloudArchived={() => {
                setSection('library');
                setActiveTagId(null);
                setCategory('cloud_archived');
              }}
              onOpenOffloadQueue={() => {
                setSection('offload_queue');
                setActiveTagId(null);
              }}
              onRevealCipher={() => void window.mediaVault.revealCipherRootInFinder(activeVault.id)}
            />
          ) : displayedSection === 'library' ? (
            <MediaLibraryView
              key={activeVault.id}
              vault={activeVault}
              category={displayedCategory}
              dotColors={settings.dotColors}
              activeTag={activeTag}
              allTags={tags}
              items={mediaItems}
              focusMediaId={focusMediaId}
              onConsumeFocusMedia={handleConsumeFocusMedia}
              total={mediaTotal}
              loading={mediaLoading}
              loadingMore={loadingMoreMedia}
              onLoadMore={loadMoreMedia}
              search={search}
              sortBy={sortBy}
              sortOrder={sortOrder}
              onSearchChange={setSearch}
              onSortByChange={setSortBy}
              onToggleSortOrder={() => setSortOrder((prev) => (prev === 'desc' ? 'asc' : 'desc'))}
              onRefreshStatus={handleRefreshVault}
              isScanning={isScanning}
              syncSpinning={syncSpinning}
              showPauseBtn={showPauseBtn}
              onStartScan={() => handleStartScan(false)}
              onPauseScan={() => void handlePauseScan()}
              onRevealInFinder={(item) =>
                void window.mediaVault.revealMediaInFinder(activeVault.id, item.id)
              }
              onToggleFavorite={handleToggleFavorite}
              onUpdateMediaItem={(updated) => {
                setMediaItems((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
                setRecentMediaItems((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
              }}
              onMoveMediaCompleted={refreshAll}
              onSetMediaTags={handleSetMediaTags}
              onCreateAndAttachTag={handleCreateAndAttachTag}
              onSyncCipherMappings={async () => {
                const res = await window.mediaVault.syncMediaCipherMappings(activeVault.id);
                await loadMedia();
                return res;
              }}
              onDismissMissing={async (mediaIds) => {
                await window.mediaVault.dismissMissingMedia(activeVault.id, mediaIds);
                await refreshAll();
              }}
              offloadQueueActions={offloadQueueActions}
              onAddToOffloadQueue={async (mediaIds) => {
                await window.mediaVault.addToOffloadQueue(activeVault.id, mediaIds, 'offload');
                await loadStatsAndTags();
              }}
              onRemoveFromOffloadQueue={async (mediaIds) => {
                await window.mediaVault.removeFromOffloadQueue(activeVault.id, mediaIds);
                await loadStatsAndTags();
              }}
              onOpenOffloadQueue={() => {
                setSection('offload_queue');
                setActiveTagId(null);
              }}
              onOpenQuickRestore={() => {
                setInitialVerifyTab('quick_restore');
                setSection('verify');
                setActiveTagId(null);
              }}
              onPermanentDeleteLocal={async (mediaIds) => {
                await window.mediaVault.addToOffloadQueue(activeVault.id, mediaIds, 'delete');
                await loadStatsAndTags();
              }}
              onPermanentDeleteCloudOrMissing={async (mediaIds) => {
                await window.mediaVault.permanentlyDeleteCloudOrMissingMedia(
                  activeVault.id,
                  mediaIds
                );
                await refreshAll();
              }}
            />
          ) : displayedSection === 'offload_queue' ? (
            <OffloadQueueView
              key={activeVault.id}
              vault={activeVault}
              onRefreshStatus={handleRefreshVault}
              onQueueChanged={refreshAll}
              onOpenLibrary={() => {
                setSection('library');
                setActiveTagId(null);
                setCategory('all');
              }}
              onOpenCloudArchived={() => {
                setSection('library');
                setActiveTagId(null);
                setCategory('cloud_archived');
              }}
              onOpenMediaItem={(mediaId) => {
                setSearch('');
                setActiveTagId(null);
                setCategory('all');
                setFocusMediaId(mediaId);
                setSection('library');
              }}
              onOpenBatches={() => {
                setSection('batches');
                setActiveTagId(null);
              }}
            />
          ) : displayedSection === 'duplicates' ? (
            <DuplicatesView
              key={activeVault.id}
              vault={activeVault}
              groups={duplicateGroups}
              loading={duplicatesLoading}
              onRefreshStatus={handleRefreshVault}
              onRefreshDuplicates={() => loadDuplicates()}
              onRevealInFinder={(item) =>
                void window.mediaVault.revealMediaInFinder(activeVault.id, item.id)
              }
              onQueueDelete={async (mediaIds) => {
                const count = await window.mediaVault.addToOffloadQueue(
                  activeVault.id,
                  mediaIds,
                  'delete'
                );
                await loadStatsAndTags();
                return count;
              }}
              onOpenOffloadQueue={() => {
                setSection('offload_queue');
                setActiveTagId(null);
              }}
            />
          ) : displayedSection === 'batches' ? (
            <ChangeBatchesView
              key={activeVault.id}
              vault={activeVault}
              onBatchesChanged={refreshAll}
              onRefreshVault={handleRefreshVault}
              onRevealMedia={(item) =>
                void window.mediaVault.revealMediaInFinder(activeVault.id, item.id)
              }
              onOpenMediaItem={(mediaId, lifecycleState) => {
                setSearch('');
                setActiveTagId(null);
                setCategory(lifecycleState === 'missing' ? 'missing' : 'all');
                setFocusMediaId(mediaId);
                setSection('library');
              }}
            />
          ) : null}

          {/* Keep RestoreVerifyView mounted across tab/vault switches so long-running
              verification, spot-check, and cloud-audit tasks continue seamlessly in background */}
          {vaults
            .filter(
              (v) =>
                (v.id === activeVault?.id &&
                  (displayedSection === 'verify' || visitedVerifyVaultIds.has(v.id))) ||
                busyVerifyVaultIds.has(v.id)
            )
            .map((v) => {
              const isVisible = displayedSection === 'verify' && activeVault?.id === v.id;
              return (
                <div key={`verify-${v.id}`} className={isVisible ? '' : 'hidden'}>
                  <RestoreVerifyView
                    vault={v}
                    spotCheckSampleLimit={settings.spotCheckSampleLimit}
                    initialTab={isVisible ? initialVerifyTab : null}
                    onConsumeInitialTab={() => setInitialVerifyTab(null)}
                    onRebuildIndex={() => handleStartScan(true)}
                    onBusyChange={(busy) => handleVerifyBusyChange(v.id, busy)}
                    onDatabaseImported={async () => {
                      await loadVaults();
                      await refreshAll();
                    }}
                  />
                </div>
              );
            })}
          </ErrorBoundary>
        </main>

        {/* Floating Scan Progress / Result Toast (top-right, below toolbar so controls are never blocked) */}
        {activeVault &&
          scanProgress.vaultId === activeVault.id &&
          scanProgress.phase !== 'idle' &&
          scanProgress.message && (
          <div className="glass-modal fixed top-[72px] right-5 z-40 flex max-w-xl items-center gap-3 rounded-2xl border border-slate-900/8 px-4 py-3 text-[12px] text-slate-700 shadow-lg">
            <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-slate-900/[0.06] text-slate-700">
              {isScanning ? (
                <RefreshCw className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2 font-medium leading-snug text-slate-900">
                <span>{scanProgress.message}</span>
                {isScanning && scanProgress.totalFiles > 0 && (
                  <span className="shrink-0 rounded-md bg-slate-900/[0.06] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-slate-700">
                    {scanProgress.processedFiles}/{scanProgress.totalFiles}
                  </span>
                )}
              </div>
              {scanProgress.phase === 'completed' &&
                (scanProgress.addedFiles > 0 ||
                  scanProgress.updatedFiles > 0 ||
                  stats.unbackedUpCount > 0) && (
                  <div className="mt-1 text-[11px] leading-relaxed text-slate-500">
                    {renderHighlightedGuideText(
                      '锁定保险库后可前往「网盘上传批次」生成上传清单'
                    )}
                  </div>
                )}
            </div>
            {isScanning && showPauseBtn ? (
              <button
                type="button"
                onClick={() => void handlePauseScan()}
                className="btn-base btn-secondary h-6 shrink-0 px-2 text-[11px]"
              >
                <Pause className="h-3 w-3" />
                暂停
              </button>
            ) : !isScanning ? (
              <button
                type="button"
                onClick={() => setScanProgress(IDLE_PROGRESS(activeVault.id))}
                title="关闭提示"
                className="shrink-0 rounded-lg p-1 text-slate-400 transition-colors hover:bg-slate-900/6 hover:text-slate-700"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            ) : null}
          </div>
        )}
      </div>

      {showVaultModal && (
        <VaultModal
          initial={editingVault}
          onClose={() => {
            setShowVaultModal(false);
            setEditingVault(null);
          }}
          onSubmit={handleSaveVault}
        />
      )}

      <ConfirmDialog
        open={Boolean(removingVault)}
        tone="danger"
        title={removingVault ? `从应用中移除「${removingVault.name}」？` : ''}
        description="此操作仅会移除 MediaVault Manager 中保存的该保险库配置、媒体索引与密文批次记录，你随时可以重新添加。"
        details={[
          '绝不会删除或修改硬盘上的 Cryptomator 保险库与原始媒体文件',
          '该保险库在本地索引库中的标签关联、收藏与历史批次记录将被清除'
        ]}
        confirmLabel="确认移除"
        busy={removingVaultBusy}
        busyLabel="移除中…"
        onCancel={() => {
          if (!removingVaultBusy) setRemovingVault(null);
        }}
        onConfirm={handleConfirmRemoveVault}
      />

      <ConfirmDialog
        open={Boolean(deletingTag)}
        tone="danger"
        title={deletingTag ? `确认删除标签「${deletingTag.name}」？` : ''}
        description={
          deletingTag && deletingTag.mediaCount > 0
            ? `该标签当前已关联 ${deletingTag.mediaCount} 个媒体文件，删除后将自动解除所有关联。`
            : '删除后该标签将从标签列表中移除，可随时重新创建。'
        }
        details={['仅删除标签记录，不会影响任何媒体文件或密文备份']}
        confirmLabel="确认删除"
        busy={deletingTagBusy}
        busyLabel="删除中…"
        onCancel={() => {
          if (!deletingTagBusy) setDeletingTag(null);
        }}
        onConfirm={async () => {
          if (!deletingTag || deletingTagBusy) return;
          const targetId = deletingTag.id;
          setDeletingTagBusy(true);
          try {
            await handleDeleteTag(targetId);
            setDeletingTag(null);
          } finally {
            setDeletingTagBusy(false);
          }
        }}
      />
      {splashVisible && (
        <div
          aria-hidden={splashLeaving}
          className={`apple-canvas splash-overlay fixed inset-0 z-[100] flex flex-col items-center justify-center ${
            splashLeaving ? 'splash-overlay--leaving' : ''
          }`}
        >
          <div className="splash-stage relative flex flex-col items-center">
            <div className="splash-halo pointer-events-none absolute -top-10 h-44 w-44 rounded-full blur-2xl" />
            <svg
              viewBox="0 0 120 96"
              fill="none"
              className="relative h-20 w-[100px]"
              aria-hidden="true"
            >
              {/* Subtle ghost guide lines */}
              <path
                d="M36 68H26C16.059 68 8 59.941 8 50C8 40.91 14.74 33.393 23.51 32.169C25.33 21.842 34.345 14 45.2 14C48.88 14 52.35 14.902 55.4 16.5C59.78 9.575 67.506 5 76.3 5C89.941 5 101 16.059 101 29.7C101 30.896 100.914 32.072 100.748 33.222C107.303 35.758 112 42.126 112 49.6C112 59.762 103.762 68 93.6 68H84"
                stroke="currentColor"
                strokeOpacity="0.14"
                strokeWidth="4.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <path
                d="M42 47H53.2C54.9 47 56.48 47.88 57.38 49.32L59.42 52.58C60.32 54.02 61.9 54.9 63.6 54.9H78C81.314 54.9 84 57.586 84 60.9V81C84 84.314 81.314 87 78 87H42C38.686 87 36 84.314 36 81V53C36 49.686 38.686 47 42 47Z"
                stroke="currentColor"
                strokeOpacity="0.14"
                strokeWidth="4.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />

              {/* Animated monoline brand mark */}
              <path
                d="M36 68H26C16.059 68 8 59.941 8 50C8 40.91 14.74 33.393 23.51 32.169C25.33 21.842 34.345 14 45.2 14C48.88 14 52.35 14.902 55.4 16.5C59.78 9.575 67.506 5 76.3 5C89.941 5 101 16.059 101 29.7C101 30.896 100.914 32.072 100.748 33.222C107.303 35.758 112 42.126 112 49.6C112 59.762 103.762 68 93.6 68H84"
                pathLength={100}
                stroke="var(--accent)"
                strokeWidth="4.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="splash-stroke-cloud"
              />
              <path
                d="M42 47H53.2C54.9 47 56.48 47.88 57.38 49.32L59.42 52.58C60.32 54.02 61.9 54.9 63.6 54.9H78C81.314 54.9 84 57.586 84 60.9V81C84 84.314 81.314 87 78 87H42C38.686 87 36 84.314 36 81V53C36 49.686 38.686 47 42 47Z"
                pathLength={100}
                stroke="var(--accent)"
                strokeWidth="4.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="splash-stroke-folder"
              />
            </svg>
            <div className="mt-4 text-[16px] font-semibold tracking-[0.02em] text-slate-900">
              MediaVault
            </div>
            <div className="mt-1 text-[11px] font-medium text-slate-400">
              正在加载本地加密索引
            </div>
            <div className="splash-bar-track mt-4 h-[2px] w-28 overflow-hidden rounded-full">
              <div className="splash-bar-fill h-full w-1/2 rounded-full" />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function SidebarItem({
  icon,
  label,
  badge,
  running,
  runningLabel,
  active,
  onClick
}: {
  icon: React.ReactNode;
  label: string;
  badge?: number;
  running?: boolean;
  runningLabel?: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`list-item-interactive flex h-8 w-full items-center justify-between rounded-xl border px-2.5 text-[13px] font-medium ${
        active
          ? 'sidebar-item-active'
          : 'border-transparent text-slate-700 hover:text-slate-900'
      }`}
    >
      <span className="flex items-center gap-2">
        {icon}
        {label}
      </span>
      {running ? (
        <span
          className={`inline-flex h-[18px] shrink-0 items-center gap-1 rounded-full px-1.5 text-[10px] font-medium leading-none ${
            active ? 'bg-white/20 text-current' : 'bg-emerald-500/12 text-emerald-700'
          }`}
        >
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
          {runningLabel ?? '运行中'}
        </span>
      ) : (
        badge !== undefined &&
        badge > 0 && (
          <span
            className={`inline-flex h-[18px] shrink-0 items-center rounded-full px-1.5 text-[11px] font-medium leading-none tabular-nums ${
              active ? 'accent-soft-bg' : 'bg-slate-900/6 text-slate-600'
            }`}
          >
            {badge}
          </span>
        )
      )}
    </button>
  );
}

export default App;
