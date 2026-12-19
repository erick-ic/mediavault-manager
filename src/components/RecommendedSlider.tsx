import React from 'react';

interface RecommendedSliderProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  recommended: number;
  unit?: string;
  onChange: (nextValue: number) => void;
}

export const RecommendedSlider: React.FC<RecommendedSliderProps> = ({
  label,
  value,
  min,
  max,
  step,
  recommended,
  unit = '',
  onChange
}) => {
  const span = max - min || 1;
  const valuePct = Math.min(100, Math.max(0, ((value - min) / span) * 100));
  const recPct = Math.min(100, Math.max(0, ((recommended - min) / span) * 100));
  const recCoveredByFill = valuePct >= recPct;
  const thumbOnRecommended = Math.abs(valuePct - recPct) < 1.5;

  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between text-[11.5px]">
        <span className="font-medium text-slate-700">{label}</span>
        <span className="font-mono text-slate-500">
          {value}
          {unit}
        </span>
      </div>

      <div className="relative flex h-5 items-center select-none">
        {/* Track Background */}
        <div className="slider-track relative h-[5px] w-full rounded-full">
          {/* Active Fill */}
          <div
            className="accent-bg absolute left-0 top-0 h-full rounded-full"
            style={{ width: `${valuePct}%` }}
          />

          {/* Vertical Recommended Detent Tick directly on the Track (hidden cleanly when thumb sits on it) */}
          {!thumbOnRecommended && (
            <span
              aria-hidden="true"
              style={{
                left: `${recPct}%`,
                backgroundColor: recCoveredByFill
                  ? 'var(--accent-on)'
                  : 'rgba(var(--accent-rgb), 0.78)'
              }}
              className="pointer-events-none absolute top-1/2 h-[11px] w-[3px] -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors"
            />
          )}

          {/* Custom Ring Thumb (Light & Dark theme aware via .slider-thumb) */}
          <span
            aria-hidden="true"
            style={{ left: `${valuePct}%` }}
            className="slider-thumb pointer-events-none absolute top-1/2 z-10 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full transition-transform"
          />
        </div>

        {/* Native Range Input overlay for full drag / click / keyboard accessibility */}
        <input
          type="range"
          aria-label={label}
          min={min}
          max={max}
          step={step}
          value={value}
          title={`当前 ${value}${unit} · 推荐 ${recommended}${unit}`}
          onChange={(e) => onChange(Number(e.target.value))}
          className="absolute inset-0 z-20 h-full w-full cursor-pointer opacity-0"
        />
      </div>
    </div>
  );
};
