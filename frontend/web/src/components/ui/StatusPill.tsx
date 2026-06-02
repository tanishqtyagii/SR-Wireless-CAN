import { FlashStatus, RunStatus, VcuState } from '../../types';

type PillStatus = VcuState | FlashStatus | RunStatus;

interface StatusPillProps {
  status: PillStatus;
  className?: string;
  size?: 'sm' | 'md';
}

export function StatusPill({ status, className = "", size = "md" }: StatusPillProps) {
  let bg = "bg-gray-100 border-gray-200 dark:bg-zinc-800 dark:border-zinc-700";
  let text = "text-gray-800 dark:text-zinc-200";
  let dot = "bg-gray-500";
  let label = status.replace(/_/g, ' ').toUpperCase();

  switch (status) {
    case 'idle':
    case 'success':
      bg = "bg-green-100 border-green-300 dark:bg-emerald-950/40 dark:border-emerald-800/60";
      text = "text-green-800 dark:text-emerald-300";
      dot = "bg-green-500";
      break;
    case 'bootloading':
    case 'pending':
    case 'starting':
      bg = "bg-yellow-100 border-yellow-300 dark:bg-amber-950/40 dark:border-amber-800/60";
      text = "text-yellow-800 dark:text-amber-300";
      dot = "bg-yellow-500 animate-pulse";
      break;
    case 'bootloaded':
      bg = "bg-teal-100 border-teal-300 dark:bg-teal-950/40 dark:border-teal-800/60";
      text = "text-teal-800 dark:text-teal-300";
      dot = "bg-teal-500";
      label = "BOOTLOADED";
      break;
    case 'flashing':
    case 'running':
      bg = "bg-blue-100 border-blue-300 dark:bg-blue-950/40 dark:border-blue-800/60";
      text = "text-blue-800 dark:text-blue-300";
      dot = "bg-blue-500 animate-pulse";
      break;
    case 'stopped':
      bg = "bg-slate-100 border-slate-300 dark:bg-slate-900/60 dark:border-slate-700";
      text = "text-slate-800 dark:text-slate-300";
      dot = "bg-slate-500";
      break;
    case 'error':
    case 'failed':
      bg = "bg-red-100 border-red-300 dark:bg-red-950/40 dark:border-red-800/60";
      text = "text-red-800 dark:text-red-300";
      dot = "bg-red-500";
      break;
  }

  const sizeClasses = size === 'sm'
    ? "px-2 py-0.5 text-[10px]"
    : "px-2.5 py-1 text-xs";

  return (
    <span className={`inline-flex items-center gap-1.5 font-bold border rounded-sm tracking-wide ${bg} ${text} ${sizeClasses} ${className}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${dot}`}></span>
      {label}
    </span>
  );
}
