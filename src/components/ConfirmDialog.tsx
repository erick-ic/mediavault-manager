import React from 'react';
import { AlertTriangle, Check, CheckCircle2, Info, ShieldAlert, X } from 'lucide-react';
import { useEscRetain } from '../utils/escManager';

export type ConfirmDialogTone = 'danger' | 'warning' | 'primary' | 'success';

interface ConfirmDialogProps {
  open: boolean;
  tone?: ConfirmDialogTone;
  title: string;
  description: string;
  details?: string[];
  confirmLabel?: string;
  cancelLabel?: string;
  busy?: boolean;
  busyLabel?: string;
  children?: React.ReactNode;
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
}

const TONE_CONFIG: Record<
  ConfirmDialogTone,
  {
    iconBg: string;
    icon: React.ReactNode;
    confirmBtnClass: string;
  }
> = {
  danger: {
    iconBg: 'bg-red-500/12 text-red-600',
    icon: <ShieldAlert className="h-5 w-5" />,
    confirmBtnClass: 'btn-danger'
  },
  warning: {
    iconBg: 'bg-amber-500/15 text-amber-600',
    icon: <AlertTriangle className="h-5 w-5" />,
    confirmBtnClass: 'btn-primary'
  },
  primary: {
    iconBg: 'accent-soft-bg',
    icon: <Info className="h-5 w-5" />,
    confirmBtnClass: 'btn-primary'
  },
  success: {
    iconBg: 'bg-emerald-500/12 text-emerald-600',
    icon: <CheckCircle2 className="h-5 w-5" />,
    confirmBtnClass: 'btn-primary'
  }
};

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  open,
  tone = 'warning',
  title,
  description,
  details,
  confirmLabel = '确认执行',
  cancelLabel = '取消',
  busy = false,
  busyLabel = '处理中...',
  children,
  onCancel,
  onConfirm
}) => {
  useEscRetain(open);

  if (!open) return null;

  const cfg = TONE_CONFIG[tone];

  return (
    <div
      onClick={() => {
        if (!busy) onCancel();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 p-4 backdrop-blur-md"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        className="glass-modal w-full max-w-md rounded-2xl p-6"
      >
        <div className="flex items-start gap-3.5">
          <div
            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${cfg.iconBg}`}
          >
            {cfg.icon}
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-[15px] font-semibold text-slate-900">{title}</h3>
            <p className="mt-1.5 text-[12px] leading-relaxed text-slate-600">{description}</p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-900/5 hover:text-slate-700 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {details && details.length > 0 && (
          <ul className="mt-4 space-y-1.5 rounded-xl border border-slate-900/8 bg-white/60 px-3.5 py-2.5 text-[11px] leading-relaxed text-slate-600">
            {details.map((line, i) => (
              <li key={i} className="flex items-start gap-1.5">
                <span className="mt-0.5 text-slate-400">•</span>
                <span>{line}</span>
              </li>
            ))}
          </ul>
        )}

        {children && <div className="mt-4">{children}</div>}

        <div className="mt-5 flex items-center justify-center gap-4 border-t border-slate-900/[0.06] pt-4">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="btn-base btn-secondary min-w-[104px] justify-center px-4"
          >
            <X className="h-3.5 w-3.5" />
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void onConfirm()}
            className={`btn-base ${cfg.confirmBtnClass} min-w-[120px] justify-center px-4`}
          >
            <Check className="h-3.5 w-3.5" />
            {busy ? busyLabel : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
};
