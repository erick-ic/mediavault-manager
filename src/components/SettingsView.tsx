import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Cpu,
  FolderOpen,
  Info,
  Loader2,
  Monitor,
  Moon,
  Palette,
  RotateCcw,
  ShieldCheck,
  Sun,
  Trash2
} from 'lucide-react';
import type {
  AccentColorKey,
  AppRuntimeInfo,
  AppSettings,
  GlassPreset,
  LiquidGlassSettings,
  StatusDotColors,
  ThemeMode
} from '@shared/types';
import { RecommendedSlider } from './RecommendedSlider';

// High-clarity modern semantic indicator defaults (Linear / Raycast / Figma / Vercel)
const DEFAULT_DOT_COLORS: StatusDotColors = {
  missing: '#F43F5E',
  unbackedUp: '#F59E0B',
  inBatch: '#3B82F6',
  backedUp: '#10B981'
};

// 9-color clockwise high-luminance spectrum
const COLOR_PRESETS = [
  '#F43F5E', // 珊瑚朱红 (Rose 500)
  '#F97316', // 活力暖橙 (Orange 500)
  '#F59E0B', // 琥珀金黄 (Amber 500)
  '#10B981', // 翡翠薄荷 (Emerald 500)
  '#06B6D4', // 赛博青蓝 (Cyan 500)
  '#3B82F6', // 晴空蔚蓝 (Blue 500)
  '#6366F1', // 线性靛紫 (Indigo 500)
  '#8B5CF6', // 电光幻紫 (Violet 500)
  '#EC4899'  // 霓虹洋粉 (Pink 500)
];

const DOT_ITEMS: Array<{ key: keyof StatusDotColors; label: string; desc: string }> = [
  { key: 'missing', label: '缺失文件', desc: '本地已删除或找不到的媒体文件' },
  { key: 'unbackedUp', label: '待备份', desc: '尚未纳入任何加密变更批次的新增/修改媒体' },
  { key: 'inBatch', label: '待上传百度网盘', desc: '已生成密文批次，等待你上传并确认' },
  { key: 'backedUp', label: '已上传百度网盘', desc: '已确认上传至百度网盘并完成索引联动' }
];

interface SettingsViewProps {
  settings: AppSettings;
  vaultCount: number;
  onUpdateSettings: (patch: Partial<AppSettings>) => Promise<void>;
}

const GLASS_PRESETS: Array<{
  key: Exclude<GlassPreset, 'custom'>;
  label: string;
  desc: string;
  values: Omit<LiquidGlassSettings, 'preset'>;
}> = [
  {
    key: 'minimal',
    label: '极简实色',
    desc: '关闭模糊，清晰高对比',
    values: { blurPx: 0, opacity: 96, saturation: 100, specular: 20 }
  },
  {
    key: 'subtle',
    label: '轻盈磨砂',
    desc: '柔和半透，克制护眼',
    values: { blurPx: 14, opacity: 84, saturation: 140, specular: 55 }
  },
  {
    key: 'standard',
    label: '标准液态',
    desc: '平衡通透的苹果毛玻璃',
    values: { blurPx: 24, opacity: 72, saturation: 175, specular: 85 }
  },
  {
    key: 'crystal',
    label: '晶莹通透',
    desc: '高折射 visionOS 质感',
    values: { blurPx: 36, opacity: 56, saturation: 210, specular: 100 }
  }
];

const ACCENT_OPTIONS: Array<{
  key: Exclude<AccentColorKey, 'custom'>;
  label: string;
  source: string;
  hex: string;
  rgb: string;
}> = [
  { key: 'ink', label: '极简黑白', source: 'Vercel / Framer', hex: '#18181B', rgb: '24, 24, 27' },
  { key: 'blue', label: '经典系统蓝', source: 'Apple HIG', hex: '#007AFF', rgb: '0, 122, 255' },
  { key: 'indigo', label: '线性靛紫', source: 'Linear / Stripe', hex: '#5E6AD2', rgb: '94, 106, 210' },
  { key: 'violet', label: '矢量电光紫', source: 'Figma / Framer', hex: '#7C3AED', rgb: '124, 58, 237' },
  { key: 'klein', label: '克莱因深蓝', source: 'Arc / Raycast', hex: '#2563EB', rgb: '37, 99, 235' },
  { key: 'emerald', label: '薄荷碧青', source: 'Supabase / Tailwind', hex: '#10B981', rgb: '16, 185, 129' },
  { key: 'cyan', label: '赛博青蓝', source: 'Tailwind / Webflow', hex: '#06B6D4', rgb: '6, 182, 212' },
  { key: 'orange', label: '爱马仕暖橙', source: 'Raycast / Blender', hex: '#F97316', rgb: '249, 115, 22' },
  { key: 'pink', label: '霓虹洋红', source: 'Figma / Dribbble', hex: '#EC4899', rgb: '236, 72, 153' },
  { key: 'rose', label: '珊瑚朱红', source: 'Figma Coral / Asana', hex: '#F43F5E', rgb: '244, 63, 94' },
  { key: 'slate', label: '冷调岩灰', source: 'macOS Pro / Notion', hex: '#475569', rgb: '71, 85, 105' }
];

const THEME_OPTIONS: Array<{
  mode: ThemeMode;
  label: string;
  desc: string;
  icon: React.ReactNode;
}> = [
  {
    mode: 'light',
    label: '白天（浅色）',
    desc: '通透明亮的苹果磨砂浅色玻璃',
    icon: <Sun className="h-5 w-5 text-amber-500" />
  },
  {
    mode: 'dark',
    label: '黑夜（深色）',
    desc: '深邃护眼的黑曜石暗夜玻璃',
    icon: <Moon className="h-5 w-5 text-slate-600" />
  },
  {
    mode: 'system',
    label: '跟随系统',
    desc: '自动跟随 macOS 外观实时切换',
    icon: <Monitor className="accent-text h-5 w-5" />
  }
];

export const SettingsView: React.FC<SettingsViewProps> = ({
  settings,
  vaultCount,
  onUpdateSettings
}) => {
  const [info, setInfo] = useState<AppRuntimeInfo | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [cacheState, setCacheState] = useState<'idle' | 'clearing' | 'done'>('idle');
  const [cacheResultText, setCacheResultText] = useState<string | null>(null);
  const [resetSpinning, setResetSpinning] = useState(false);
  const [glassResetSpinning, setGlassResetSpinning] = useState(false);

  // Optimistic local state for smooth slider/color dragging with 160ms debounced SQLite writes
  const [glassDraft, setGlassDraft] = useState<LiquidGlassSettings>(
    settings.liquidGlass ?? { preset: 'standard', blurPx: 24, opacity: 72, saturation: 175, specular: 85 }
  );
  const [customAccentDraft, setCustomAccentDraft] = useState(settings.customAccentHex || '#2563EB');
  const [dotColorsDraft, setDotColorsDraft] = useState<StatusDotColors>(settings.dotColors);
  const toastTimerRef = useRef<number | null>(null);
  const cacheResetTimerRef = useRef<number | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const pendingPatchRef = useRef<Partial<AppSettings>>({});

  useEffect(() => {
    setGlassDraft(
      settings.liquidGlass ?? { preset: 'standard', blurPx: 24, opacity: 72, saturation: 175, specular: 85 }
    );
  }, [settings.liquidGlass]);

  useEffect(() => {
    setCustomAccentDraft(settings.customAccentHex || '#2563EB');
  }, [settings.customAccentHex]);

  useEffect(() => {
    setDotColorsDraft(settings.dotColors);
  }, [settings.dotColors]);

  useEffect(() => {
    let cancelled = false;
    void window.mediaVault.getAppInfo().then((data) => {
      if (!cancelled) setInfo(data);
    });
    return () => {
      cancelled = true;
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      if (cacheResetTimerRef.current !== null) window.clearTimeout(cacheResetTimerRef.current);
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        const pending = pendingPatchRef.current;
        if (Object.keys(pending).length > 0) {
          pendingPatchRef.current = {};
          void onUpdateSettings(pending);
        }
      }
    };
  }, [onUpdateSettings]);

  const scheduleDebouncedUpdate = (patch: Partial<AppSettings>) => {
    pendingPatchRef.current = { ...pendingPatchRef.current, ...patch };
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      const toFlush = pendingPatchRef.current;
      pendingPatchRef.current = {};
      if (Object.keys(toFlush).length > 0) {
        void onUpdateSettings(toFlush);
      }
    }, 160);
  };

  const updateGlassField = (field: 'blurPx' | 'opacity' | 'saturation' | 'specular', value: number) => {
    const next: LiquidGlassSettings = { ...glassDraft, preset: 'custom', [field]: value };
    setGlassDraft(next);
    // Live-preview CSS variables immediately without waiting for SQLite roundtrip
    const root = document.documentElement;
    const alpha = Math.min(1, Math.max(0.4, next.opacity / 100));
    root.style.setProperty('--glass-blur', `${next.blurPx}px`);
    root.style.setProperty('--glass-alpha', alpha.toFixed(2));
    root.style.setProperty('--glass-sidebar-alpha', Math.max(0.36, alpha - 0.04).toFixed(2));
    root.style.setProperty('--glass-toolbar-alpha', Math.max(0.34, alpha - 0.06).toFixed(2));
    root.style.setProperty('--glass-modal-alpha', Math.min(0.96, alpha + 0.14).toFixed(2));
    root.style.setProperty('--glass-sat', `${next.saturation}%`);
    root.style.setProperty('--glass-specular', Math.min(1, Math.max(0, next.specular / 100)).toFixed(2));
    scheduleDebouncedUpdate({ liquidGlass: next });
  };

  const showToast = (text: string) => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    setFeedback(text);
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setFeedback((prev) => (prev === text ? null : prev));
    }, 2600);
  };

  const handleClearCache = async () => {
    if (cacheState === 'clearing') return;
    setCacheState('clearing');
    setCacheResultText(null);
    const [evicted] = await Promise.all([
      window.mediaVault.clearThumbnailMemoryCache(),
      new Promise((r) => setTimeout(r, 600))
    ]);
    const text = evicted > 0 ? `已清空（释放 ${evicted} 项）` : '已清空（当前无残留）';
    setCacheResultText(text);
    setCacheState('done');
    showToast(`内存缩略图缓存${text}`);
    if (cacheResetTimerRef.current !== null) window.clearTimeout(cacheResetTimerRef.current);
    cacheResetTimerRef.current = window.setTimeout(() => {
      cacheResetTimerRef.current = null;
      setCacheState('idle');
    }, 2400);
  };

  const handleOpenDataDir = async () => {
    await window.mediaVault.openAppDataDir();
  };

  return (
    <div className="mx-auto max-w-6xl space-y-5 p-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-[20px] font-semibold tracking-tight text-slate-900">设置</h1>
          <p className="mt-0.5 text-[12px] text-slate-500">
            自定义外观主题、扫描性能、备份提醒与本地隐私缓存维护，所有设置均加密保存。
          </p>
        </div>
        {feedback && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/12 px-3 py-1 text-[12px] font-medium text-emerald-700 ring-1 ring-emerald-500/25">
            <CheckCircle2 className="h-3.5 w-3.5" />
            {feedback}
          </span>
        )}
      </div>

      {/* 1. Appearance & Theme */}
      <section className="glass-panel rounded-2xl p-5">
        <div className="flex items-center gap-2">
          <Palette className="h-4 w-4 text-slate-500" />
          <h2 className="text-[14px] font-semibold text-slate-900">外观与主题</h2>
        </div>
        <p className="mt-1 text-[12px] text-slate-500">
          同步影响应用界面与 macOS 原生文件选择对话框外观。
        </p>

        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
          {THEME_OPTIONS.map((opt) => {
            const active = settings.themeMode === opt.mode;
            return (
              <button
                key={opt.mode}
                type="button"
                onClick={async () => {
                  await onUpdateSettings({ themeMode: opt.mode });
                  showToast(`已切换为「${opt.label}」主题`);
                }}
                className={`glass-card-interactive flex flex-col items-start rounded-xl border p-4 text-left ${
                  active ? 'accent-selected' : 'border-slate-200/80'
                }`}
              >
                <div className="flex w-full items-center justify-between">
                  <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-slate-500/10">
                    {opt.icon}
                  </div>
                  {active && (
                    <span className="accent-pill-active rounded-full px-2 py-0.5 text-[10px] font-medium">
                      当前使用
                    </span>
                  )}
                </div>
                <div className="mt-3 text-[13px] font-semibold text-slate-900">{opt.label}</div>
                <div className="mt-0.5 text-[11px] text-slate-500">{opt.desc}</div>
              </button>
            );
          })}
        </div>

        {/* Industry-Standard Accent Color Palette */}
        <div className="mt-5 border-t border-slate-900/6 pt-4">
          <div className="flex items-center justify-between">
            <div>
              <div className="text-[13px] font-medium text-slate-900">主题强调色（Accent Color）</div>
              <div className="text-[11px] text-slate-500">
                参照 Apple HIG、Figma、Linear 等设计工具高频配色，实时统一主按钮、侧边栏高亮与首页视觉光效。
              </div>
            </div>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            {ACCENT_OPTIONS.map((opt) => {
              const active = (settings.accentColor || 'blue') === opt.key;
              return (
                <button
                  key={opt.key}
                  type="button"
                  onClick={async () => {
                    await onUpdateSettings({ accentColor: opt.key });
                    showToast(`主题强调色已切换为「${opt.label}」`);
                  }}
                  style={
                    active
                      ? {
                          borderColor: 'var(--accent)',
                          borderWidth: '1.5px',
                          backgroundColor: 'rgba(var(--accent-rgb), 0.08)'
                        }
                      : undefined
                  }
                  className={`glass-card-interactive flex items-center gap-3 rounded-xl border px-3 py-2.5 text-left ${
                    active
                      ? 'shadow-xs'
                      : 'border-slate-200/80'
                  }`}
                >
                  <span
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full"
                    style={
                      opt.key === 'ink'
                        ? {
                            background: 'linear-gradient(135deg, #18181B 50%, #F4F4F5 50%)',
                            boxShadow:
                              'inset 0 0 0 1px rgba(0, 0, 0, 0.14), 0 0 0 3px rgba(148, 163, 184, 0.2)'
                          }
                        : {
                            background: `linear-gradient(145deg, rgba(255,255,255,0.22) 0%, rgba(255,255,255,0) 48%), ${opt.hex}`,
                            boxShadow: `inset 0 0 0 1px rgba(0, 0, 0, 0.08), 0 0 0 3px rgba(${opt.rgb}, 0.15)`
                          }
                    }
                  >
                    {active && (
                      <Check
                        className={`h-3.5 w-3.5 drop-shadow-xs ${
                          opt.key === 'ink' ? 'text-white' : 'text-white'
                        }`}
                        style={
                          opt.key === 'ink'
                            ? { filter: 'drop-shadow(0 1px 2px rgba(0,0,0,0.85))' }
                            : undefined
                        }
                      />
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12px] font-semibold text-slate-900">
                      {opt.label}
                    </div>
                    <div className="truncate font-mono text-[10px] text-slate-400">
                      {opt.source}
                    </div>
                  </div>
                </button>
              );
            })}

            {/* 12th Card: Custom Accent Color Picker */}
            <label
              style={
                settings.accentColor === 'custom'
                  ? {
                      borderColor: 'var(--accent)',
                      borderWidth: '1.5px',
                      backgroundColor: 'rgba(var(--accent-rgb), 0.08)'
                    }
                  : undefined
              }
              className={`glass-card-interactive flex cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 text-left ${
                settings.accentColor === 'custom'
                  ? 'shadow-xs'
                  : 'border-slate-200/80'
              }`}
              title="点击自由选取任意自定义主题强调色"
            >
              <span
                className="relative flex h-6 w-6 shrink-0 items-center justify-center overflow-hidden rounded-full"
                style={{
                  background:
                    settings.accentColor === 'custom'
                      ? `linear-gradient(145deg, rgba(255,255,255,0.22) 0%, rgba(255,255,255,0) 48%), ${settings.customAccentHex}`
                      : 'conic-gradient(from 0deg, #ff3b30, #ff9500, #ffcc00, #34c759, #007aff, #af52de, #ff2d55, #ff3b30)',
                  boxShadow:
                    settings.accentColor === 'custom'
                      ? 'inset 0 0 0 1px rgba(0, 0, 0, 0.08), 0 0 0 3px rgba(var(--accent-rgb), 0.15)'
                      : 'inset 0 0 0 1px rgba(0, 0, 0, 0.08), 0 0 0 3px rgba(148, 163, 184, 0.16)'
                }}
              >
                {settings.accentColor === 'custom' && (
                  <Check
                    className="h-3.5 w-3.5 drop-shadow-xs"
                    style={{ color: 'var(--accent-on)' }}
                  />
                )}
                <input
                  type="color"
                  aria-label="自定义主题强调色"
                  value={customAccentDraft}
                  onChange={(e) => {
                    const hex = e.target.value.toUpperCase();
                    setCustomAccentDraft(hex);
                    scheduleDebouncedUpdate({
                      accentColor: 'custom',
                      customAccentHex: hex
                    });
                  }}
                  className="absolute inset-0 cursor-pointer opacity-0"
                />
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[12px] font-semibold text-slate-900">自定义配色</div>
                <div className="truncate font-mono text-[10px] text-slate-400">
                  {settings.accentColor === 'custom'
                    ? (settings.customAccentHex || '#2563EB').toUpperCase()
                    : '自由取色'}
                </div>
              </div>
            </label>
          </div>
        </div>

        {/* Apple Liquid Glass Material Presets & Manual Tuning */}
        <div className="mt-5 border-t border-slate-900/6 pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-medium text-slate-900">
                  苹果液态玻璃材质（Liquid Glass）
                </span>
                {settings.liquidGlass?.preset === 'custom' && (
                  <span className="accent-soft-badge rounded-full px-2 py-0.5 text-[10px] font-medium">
                    自定义参数
                  </span>
                )}
              </div>
              <div className="text-[11px] text-slate-500">
                可一键套用预设，或拖动下方滑块实时微调全站毛玻璃模糊、通透度、色彩折射与边缘高光。
              </div>
            </div>
            <button
              type="button"
              disabled={glassResetSpinning}
              onClick={async () => {
                setGlassResetSpinning(true);
                try {
                  await Promise.all([
                    onUpdateSettings({
                      liquidGlass: {
                        preset: 'standard',
                        blurPx: 24,
                        opacity: 72,
                        saturation: 175,
                        specular: 85
                      }
                    }),
                    new Promise((r) => setTimeout(r, 600))
                  ]);
                  showToast('已恢复标准液态玻璃效果');
                } finally {
                  setGlassResetSpinning(false);
                }
              }}
              className="btn-base btn-secondary h-7 px-2.5 text-[11px]"
            >
              <RotateCcw className={`h-3 w-3 ${glassResetSpinning ? 'animate-spin' : ''}`} />
              {glassResetSpinning ? '恢复中...' : '恢复标准'}
            </button>
          </div>

          <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            {GLASS_PRESETS.map((p) => {
              const active = (settings.liquidGlass?.preset ?? 'standard') === p.key;
              return (
                <button
                  key={p.key}
                  type="button"
                  onClick={async () => {
                    await onUpdateSettings({
                      liquidGlass: { preset: p.key, ...p.values }
                    });
                    showToast(`已切换为「${p.label}」材质`);
                  }}
                  className={`glass-card-interactive flex flex-col items-start rounded-xl border px-3 py-2.5 text-left ${
                    active ? 'accent-selected' : 'border-slate-200/80'
                  }`}
                >
                  <div className="flex w-full items-center justify-between gap-1">
                    <span className="text-[12px] font-semibold text-slate-900">{p.label}</span>
                    {active && <Check className="accent-text h-3.5 w-3.5 shrink-0" />}
                  </div>
                  <span className="mt-0.5 text-[10.5px] text-slate-500">{p.desc}</span>
                </button>
              );
            })}
          </div>

          <div className="mt-3.5 grid grid-cols-1 gap-x-5 gap-y-3 rounded-xl border border-slate-900/6 bg-white/45 p-3.5 sm:grid-cols-2">
            <RecommendedSlider
              label="磨砂模糊度"
              value={glassDraft.blurPx}
              min={0}
              max={44}
              step={2}
              recommended={24}
              unit=" px"
              onChange={(blurPx) => updateGlassField('blurPx', blurPx)}
            />

            <RecommendedSlider
              label="表面不透明度"
              value={glassDraft.opacity}
              min={40}
              max={100}
              step={2}
              recommended={72}
              unit="%"
              onChange={(opacity) => updateGlassField('opacity', opacity)}
            />

            <RecommendedSlider
              label="折射色彩饱和度"
              value={glassDraft.saturation}
              min={100}
              max={240}
              step={5}
              recommended={175}
              unit="%"
              onChange={(saturation) => updateGlassField('saturation', saturation)}
            />

            <RecommendedSlider
              label="边缘高光强度"
              value={glassDraft.specular}
              min={0}
              max={100}
              step={5}
              recommended={85}
              unit="%"
              onChange={(specular) => updateGlassField('specular', specular)}
            />
          </div>
        </div>

        {/* Media Card Status Dot Colors */}
        <div className="mt-5 border-t border-slate-900/6 pt-4">
          <div className="flex items-center justify-between">
            <div>
              <div className="text-[13px] font-medium text-slate-900">媒体卡片左上角状态圆点配色</div>
              <div className="text-[11px] text-slate-500">
                自定义图库中不同状态媒体的左上角圆点颜色，支持预设色板与自由取色。
              </div>
            </div>
            <button
              type="button"
              disabled={resetSpinning}
              onClick={async () => {
                setResetSpinning(true);
                try {
                  await Promise.all([
                    onUpdateSettings({ dotColors: { ...DEFAULT_DOT_COLORS } }),
                    new Promise((r) => setTimeout(r, 600))
                  ]);
                  showToast('已恢复默认圆点配色');
                } finally {
                  setResetSpinning(false);
                }
              }}
              className="btn-base btn-secondary h-7 px-2.5 text-[11px]"
            >
              <RotateCcw className={`h-3 w-3 ${resetSpinning ? 'animate-spin' : ''}`} />
              {resetSpinning ? '恢复中...' : '恢复默认'}
            </button>
          </div>

          <div className="mt-3 divide-y divide-slate-100">
            {DOT_ITEMS.map((item) => {
              const currentHex = settings.dotColors[item.key];
              return (
                <div
                  key={item.key}
                  className="list-row-interactive -mx-2 flex flex-wrap items-center justify-between gap-3 rounded-lg px-2 py-2.5"
                >
                  <div className="flex items-center gap-2.5">
                    <span
                      className="h-3 w-3 shrink-0 rounded-full"
                      style={{
                        backgroundColor: currentHex,
                        border: '1.5px solid rgba(255, 255, 255, 0.92)',
                        boxShadow: '0 1px 3px rgba(0, 0, 0, 0.25)'
                      }}
                    />
                    <div>
                      <div className="text-[12px] font-medium text-slate-900">{item.label}</div>
                      <div className="text-[11px] text-slate-500">{item.desc}</div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {COLOR_PRESETS.map((hex) => {
                      const selected = currentHex.toLowerCase() === hex.toLowerCase();
                      return (
                        <button
                          key={hex}
                          type="button"
                          title={hex}
                          onClick={() =>
                            void onUpdateSettings({
                              dotColors: { ...settings.dotColors, [item.key]: hex }
                            })
                          }
                          className={`h-4 w-4 rounded-full transition-transform hover:scale-115 ${
                            selected ? 'dot-swatch-selected' : 'dot-swatch-idle'
                          }`}
                          style={{ backgroundColor: hex }}
                        />
                      );
                    })}
                    <label
                      title="自定义取色"
                      className="ml-1 inline-flex h-6 items-center gap-1 rounded-lg border border-slate-200/80 bg-white/70 px-1.5 text-[10px] font-mono text-slate-600 cursor-pointer"
                    >
                      <input
                        type="color"
                        aria-label={`${item.label}状态圆点自定义颜色`}
                        value={dotColorsDraft[item.key] || currentHex}
                        onChange={(e) => {
                          const nextDots = { ...dotColorsDraft, [item.key]: e.target.value };
                          setDotColorsDraft(nextDots);
                          scheduleDebouncedUpdate({ dotColors: nextDots });
                        }}
                        className="h-3.5 w-3.5 cursor-pointer border-0 bg-transparent p-0"
                      />
                      {currentHex.toUpperCase()}
                    </label>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Startup Splash Duration */}
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-slate-900/6 pt-4">
          <div>
            <div className="text-[13px] font-medium text-slate-900">启动动画时长</div>
            <div className="text-[11px] text-slate-500">
              控制应用启动时线条过渡动画的停留时长，关闭后在索引就绪时即刻进入主界面。
            </div>
          </div>
          <select
            value={settings.splashDurationMs ?? 800}
            onChange={async (e) => {
              const val = Number(e.target.value);
              await onUpdateSettings({ splashDurationMs: val });
              showToast(val === 0 ? '已关闭启动动画停留' : `启动动画时长已设为 ${(val / 1000).toFixed(1)} 秒`);
            }}
            className="glass-input h-8 w-40 px-2.5 text-[12px]"
          >
            <option value={0}>关闭（极速直达）</option>
            <option value={500}>0.5 秒（轻快）</option>
            <option value={800}>0.8 秒（推荐）</option>
            <option value={1000}>1.0 秒（标准）</option>
            <option value={1500}>1.5 秒（舒缓）</option>
          </select>
        </div>
      </section>

      {/* 2. Scan & Backup Preferences */}
      <section className="glass-panel rounded-2xl p-5">
        <div className="flex items-center gap-2">
          <Cpu className="h-4 w-4 text-slate-500" />
          <h2 className="text-[14px] font-semibold text-slate-900">扫描性能与备份提醒</h2>
        </div>

        <div className="mt-4 divide-y divide-slate-100">
          <div className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0">
            <div>
              <div className="text-[13px] font-medium text-slate-900">明文索引扫描并发数</div>
              <div className="text-[11px] text-slate-500">
                Cryptomator 虚拟挂载卷建议设为 2–3 并发，兼顾扫描速度与挂载稳定性。
              </div>
            </div>
            <select
              value={settings.scanConcurrency}
              onChange={async (e) => {
                const val = Number(e.target.value);
                await onUpdateSettings({ scanConcurrency: val });
                showToast(`扫描并发数已更新为 ${val}`);
              }}
              className="glass-input h-8 w-36 px-2.5 text-[12px]"
            >
              <option value={1}>1 并发（最稳）</option>
              <option value={2}>2 并发</option>
              <option value={3}>3 并发（推荐）</option>
              <option value={4}>4 并发</option>
              <option value={6}>6 并发（高速）</option>
            </select>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div>
              <div className="text-[13px] font-medium text-slate-900">长期未备份提醒周期</div>
              <div className="text-[11px] text-slate-500">
                超过设定天数未确认上传百度网盘时，在首页提示关注备份状态。
              </div>
            </div>
            <select
              value={settings.unbackedReminderDays}
              onChange={async (e) => {
                const val = Number(e.target.value);
                await onUpdateSettings({ unbackedReminderDays: val });
                showToast(val === 0 ? '已关闭长期未备份提醒' : `提醒周期已设为 ${val} 天`);
              }}
              className="glass-input h-8 w-36 px-2.5 text-[12px]"
            >
              <option value={7}>每 7 天</option>
              <option value={14}>每 14 天（推荐）</option>
              <option value={30}>每 30 天</option>
              <option value={60}>每 60 天</option>
              <option value={0}>关闭提醒</option>
            </select>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 py-3 last:pb-0">
            <div>
              <div className="text-[13px] font-medium text-slate-900">恢复后媒体抽查默认数量</div>
              <div className="text-[11px] text-slate-500">
                在「恢复与校验中心」执行解锁后媒体可读性抽查时的默认抽样上限。
              </div>
            </div>
            <select
              value={settings.spotCheckSampleLimit}
              onChange={async (e) => {
                const val = Number(e.target.value);
                await onUpdateSettings({ spotCheckSampleLimit: val });
                showToast(`抽查默认样本数已设为 ${val} 份`);
              }}
              className="glass-input h-8 w-36 px-2.5 text-[12px]"
            >
              <option value={10}>10 份</option>
              <option value={20}>20 份（推荐）</option>
              <option value={50}>50 份</option>
              <option value={100}>100 份</option>
            </select>
          </div>
        </div>
      </section>

      {/* 3. Privacy & Cache Maintenance */}
      <section className="glass-panel rounded-2xl p-5">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-4 w-4 text-slate-500" />
          <h2 className="text-[14px] font-semibold text-slate-900">隐私与本地加密数据</h2>
        </div>

        <div className="mt-3 space-y-1.5 text-[12px] text-slate-600">
          <div>• 密钥托管：macOS Keychain（Electron safeStorage）</div>
          <div>• 索引存储：SQLCipher AES-256 整库加密 + AES-256-GCM 加密缩略图</div>
          <div>• 缓存隔离：本应用进程已禁用 Chromium 磁盘 HTTP 缓存，锁定保险库自动清空内存缓存</div>
          <div>• 应用数据目录：仅存放本软件自身加密索引与缩略图，用于隐私自查、查看缓存占用或彻底卸载清理</div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            disabled={cacheState === 'clearing'}
            onClick={() => void handleClearCache()}
            className={`btn-base ${cacheState === 'done' ? 'btn-primary' : 'btn-secondary'}`}
          >
            {cacheState === 'clearing' ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                正在清空缓存...
              </>
            ) : cacheState === 'done' ? (
              <>
                <CheckCircle2 className="h-3.5 w-3.5" />
                {cacheResultText ?? '已清空'}
              </>
            ) : (
              <>
                <Trash2 className="h-3.5 w-3.5" />
                立即清空内存缩略图缓存
              </>
            )}
          </button>
          <button
            type="button"
            onClick={() => void handleOpenDataDir()}
            className="btn-base btn-secondary"
          >
            <FolderOpen className="h-3.5 w-3.5" />
            查看应用数据目录
          </button>
        </div>
      </section>

      {/* 4. About */}
      <section className="glass-panel rounded-2xl p-5">
        <div className="flex items-center gap-3.5">
          <img src="./app-icon.png" alt="MediaVault" className="h-12 w-12 shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 className="text-[14px] font-semibold text-slate-900">MediaVault Manager</h2>
              <span className="rounded-full bg-slate-500/12 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                v{info?.appVersion ?? '0.1.0'}
              </span>
            </div>
            <p className="mt-0.5 text-[12px] text-slate-500">
              面向个人用户的本地加密媒体资产管理与 Cryptomator 密文变更联动工具 · 已绑定 {vaultCount} 个保险库
            </p>
            {info?.dataDir && (
              <p className="mt-1 truncate font-mono text-[11px] text-slate-400">
                <Info className="mr-1 inline h-3 w-3" />
                数据目录：{info.dataDir}
              </p>
            )}
          </div>
        </div>
      </section>
    </div>
  );
};
