import { ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";

interface AppHeaderProps {
  operatorName?: string;
  onSwitchOperator?: () => void;
  right?: ReactNode;
}

const NAV_ITEMS = [
  { label: "FLASH", path: "/" },
  { label: "LIBRARY", path: "/library" },
  { label: "DBC", path: "/dbc" },
  { label: "RUNS", path: "/runs" },
];

export function AppHeader({ operatorName, onSwitchOperator, right }: AppHeaderProps) {
  const navigate = useNavigate();
  const location = useLocation();

  return (
    <header className="flex justify-between items-center shrink-0 gap-4">
      <div className="flex items-center gap-4 min-w-0">
        <img src="/branding/spartan-logo.png" alt="Spartan Racing" className="h-10 w-auto object-contain shrink-0" />
        <nav className="flex items-center gap-1 border border-theme-border bg-theme-panel rounded-full p-1 overflow-x-auto">
          {NAV_ITEMS.map((item) => {
            const active = location.pathname === item.path;
            return (
              <button
                key={item.path}
                onClick={() => navigate(item.path)}
                className={`px-4 py-1 text-xs font-bold tracking-wide rounded-full transition-colors whitespace-nowrap ${
                  active ? "bg-theme-text text-theme-bg" : "text-theme-text-muted hover:text-theme-text"
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>
      </div>
      <div className="flex items-center gap-3 shrink-0">
        {operatorName && onSwitchOperator && (
          <button
            onClick={onSwitchOperator}
            title="Switch operator"
            className="flex items-center gap-2 border border-theme-border bg-theme-panel hover:bg-theme-panel-hover px-3 py-1.5 rounded-full transition-colors shadow-sm"
          >
            <span className="text-xs font-semibold text-theme-text">{operatorName}</span>
            <svg className="w-3 h-3 text-theme-text-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M8.25 9V5.25A2.25 2.25 0 0 1 10.5 3h6a2.25 2.25 0 0 1 2.25 2.25v13.5A2.25 2.25 0 0 1 16.5 21h-6a2.25 2.25 0 0 1-2.25-2.25V15" />
              <path strokeLinecap="round" strokeLinejoin="round" d="M15 12H3m0 0 3.75-3.75M3 12l3.75 3.75" />
            </svg>
          </button>
        )}
        {right}
      </div>
    </header>
  );
}
