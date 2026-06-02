import { useMemo } from "react";
import { RunSeries } from "../../types";

interface MiniLineChartProps {
  series?: RunSeries | null;
  className?: string;
}

interface Point {
  x: number;
  y: number;
}

function coerceNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function MiniLineChart({ series, className = "" }: MiniLineChartProps) {
  const { path, points, min, max } = useMemo(() => {
    const xs = series?.t ?? [];
    const ys = (series?.v ?? []).map((value) => coerceNumber(value));
    const pairs = xs
      .map((t, index) => {
        const value = ys[index];
        return value === null ? null : { t, value };
      })
      .filter((item): item is { t: number; value: number } => item !== null);

    if (pairs.length === 0) {
      return { path: "", points: [] as Point[], min: 0, max: 0 };
    }

    const minT = Math.min(...pairs.map((item) => item.t));
    const maxT = Math.max(...pairs.map((item) => item.t));
    const minV = Math.min(...pairs.map((item) => item.value));
    const maxV = Math.max(...pairs.map((item) => item.value));

    const spreadT = maxT - minT || 1;
    const spreadV = maxV - minV || 1;
    const normalized = pairs.map((item) => {
      const x = ((item.t - minT) / spreadT) * 100;
      const y = 40 - (((item.value - minV) / spreadV) * 36 + 2);
      return { x, y };
    });
    const nextPath = normalized
      .map((point, index) => `${index === 0 ? "M" : "L"}${point.x.toFixed(2)},${point.y.toFixed(2)}`)
      .join(" ");

    return { path: nextPath, points: normalized, min: minV, max: maxV };
  }, [series]);

  if (!series || !series.t.length) {
    return (
      <div className={`flex h-36 items-center justify-center rounded-lg border border-theme-border bg-theme-bg text-xs text-theme-text-muted ${className}`}>
        Waiting for samples…
      </div>
    );
  }

  if (!path || points.length === 0) {
    return (
      <div className={`flex h-36 items-center justify-center rounded-lg border border-theme-border bg-theme-bg text-xs text-theme-text-muted ${className}`}>
        No numeric points available for this signal.
      </div>
    );
  }

  const lastPoint = points[points.length - 1];

  return (
    <div className={`rounded-lg border border-theme-border bg-theme-bg p-3 ${className}`}>
      <div className="mb-2 flex items-center justify-between text-[11px] text-theme-text-muted">
        <span>{min.toFixed(2)}</span>
        <span>{max.toFixed(2)}</span>
      </div>
      <svg viewBox="0 0 100 40" className="h-28 w-full overflow-visible" preserveAspectRatio="none" role="img" aria-label="Run signal line chart">
        <path d="M0,38 L100,38" fill="none" className="stroke-theme-border" strokeWidth="0.8" />
        <path d={path} fill="none" className="stroke-theme-text" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx={lastPoint.x} cy={lastPoint.y} r="1.8" className="fill-theme-text" />
      </svg>
    </div>
  );
}
