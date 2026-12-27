import {useLayoutEffect, useRef, useState, type CSSProperties} from 'react';
import {Moon, Sun} from 'lucide-react';
import type {ConnectionStatus} from '@shared/types';
import logoUrl from '../assets/logo.svg';
import {toggleTheme, useIsDark} from '../theme';

export type Page = 'sync' | 'failed' | 'settings';

const PAGES: Array<{key: Page; label: string}> = [
  {key: 'sync', label: 'Sync'},
  {key: 'failed', label: 'Failed'},
  {key: 'settings', label: 'Settings'},
];

const STATUS_LABEL: Record<ConnectionStatus, string> = {
  ready: 'Connected',
  qr: 'Scan QR code',
  connecting: 'Connecting…',
  logged_out: 'Logged out',
  disconnected: 'Disconnected',
};

export function Header({
  page,
  onPage,
  status,
  arriving,
  failedCount,
}: {
  page: Page;
  onPage: (page: Page) => void;
  status: ConnectionStatus;
  arriving: boolean;
  failedCount: number;
}) {
  return (
    <header className="topbar on-hero">
      <div className="topbar-inner">
        <Brand />
        {/* Beside the brand, so its changing length moves nothing else. */}
        <StatusLabel status={status} arriving={arriving} />
        <Nav page={page} onPage={onPage} failedCount={failedCount} />
        <ThemeToggle />
      </div>
    </header>
  );
}

export function Brand() {
  return (
    <span className="brand">
      <img src={logoUrl} width={32} height={32} alt="" />
      Contact Sync
    </span>
  );
}

export function StatusLabel({
  status,
  arriving = false,
}: {
  status: ConnectionStatus;
  arriving?: boolean;
}) {
  const receiving = status === 'ready' && arriving;
  return (
    <span className="status" role="status">
      <i className="status-dot" data-status={receiving ? 'connecting' : status} />
      {receiving ? 'Getting messages…' : STATUS_LABEL[status]}
    </span>
  );
}

/** The pill glides to the new page: its front edge leads and the back catches up. */
function Nav({
  page,
  onPage,
  failedCount,
}: {
  page: Page;
  onPage: (page: Page) => void;
  failedCount: number;
}) {
  const navRef = useRef<HTMLElement>(null);
  const lastLeft = useRef<number | null>(null);
  const [pill, setPill] = useState<CSSProperties>({opacity: 0});

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const place = () => {
      const active = nav.querySelector<HTMLElement>('[aria-current="page"]');
      if (!active) return;
      const left = active.offsetLeft;
      const before = lastLeft.current;
      const goingRight = before !== null && left > before;
      lastLeft.current = left;
      const ease = 'cubic-bezier(.3, 1.1, .5, 1)';
      setPill({
        left,
        right: nav.offsetWidth - left - active.offsetWidth,
        transition:
          before === null || before === left
            ? 'none'
            : `left ${goingRight ? 420 : 220}ms ${ease}, right ${goingRight ? 220 : 420}ms ${ease}`,
      });
    };
    place();
    // Labels change width when the font loads or the failed count changes.
    const observer = new ResizeObserver(place);
    observer.observe(nav);
    return () => observer.disconnect();
  }, [page]);

  return (
    <nav className="nav" aria-label="Main" ref={navRef}>
      <span className="nav-pill" style={pill} aria-hidden />
      {PAGES.map(({key, label}) => (
        <button
          key={key}
          type="button"
          aria-current={key === page ? 'page' : undefined}
          onClick={() => onPage(key)}
        >
          {label}
          {key === 'failed' && failedCount > 0 && (
            <span className="nav-badge">{failedCount > 99 ? '99+' : failedCount}</span>
          )}
        </button>
      ))}
    </nav>
  );
}

export function ThemeToggle() {
  const dark = useIsDark();
  return (
    <button
      type="button"
      role="switch"
      aria-checked={dark}
      aria-label="Dark mode"
      className="theme-toggle"
      onClick={toggleTheme}
    >
      <span className="theme-knob">{dark ? <Moon size={16} /> : <Sun size={16} />}</span>
    </button>
  );
}
