import React from 'react';

/**
 * Highlights inline UI button / navigation references enclosed in Chinese corner brackets `「...」`
 * using a subtle monochrome pill + bold weight that adapts cleanly to light/dark & all accent themes.
 */
export function renderHighlightedGuideText(text: string): React.ReactNode {
  const parts = text.split(/(「[^」]+」)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('「') && part.endsWith('」') && part.length > 2) {
      const label = part.slice(1, -1);
      return (
        <strong
          key={idx}
          className="mx-0.5 inline rounded-md bg-slate-900/[0.06] px-1.5 py-0.5 font-semibold text-slate-900"
        >
          {label}
        </strong>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}
