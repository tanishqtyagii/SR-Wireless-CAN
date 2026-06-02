interface LiveIndicatorProps {
  live: boolean;
  liveLabel?: string;
  idleLabel?: string;
  className?: string;
}

export function LiveIndicator({
  live,
  liveLabel = "Live",
  idleLabel = "Idle",
  className = "",
}: LiveIndicatorProps) {
  return (
    <span
      className={`inline-flex items-center gap-2 rounded-full border px-2.5 py-1 text-[10px] font-bold uppercase tracking-[0.18em] ${
        live
          ? "border-emerald-400/40 bg-emerald-500/10 text-emerald-300"
          : "border-theme-border bg-theme-panel text-theme-text-muted"
      } ${className}`}
    >
      <span className={`h-2 w-2 rounded-full ${live ? "bg-emerald-400 animate-pulse" : "bg-theme-text-muted/50"}`} />
      {live ? liveLabel : idleLabel}
    </span>
  );
}
