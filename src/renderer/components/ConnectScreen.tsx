import {RefreshCw} from 'lucide-react';
import type {ConnectionStatus} from '@shared/types';
import {Brand, StatusLabel} from './Header';

export function ConnectScreen({
  status,
  qr,
  error,
  onRefresh,
}: {
  status: ConnectionStatus;
  qr: string | null;
  error: string | null;
  onRefresh: () => void;
}) {
  return (
    <div className="connect on-hero">
      <div className="drag-strip" />
      <main className="connect-inner">
        <div>
          <Brand />
          <h1>Keep every file they send.</h1>
          <p className="connect-lead">
            Save the photos, videos, documents and voice notes one WhatsApp contact
            sends you, straight to a folder on this computer.
          </p>
          <svg className="dots" aria-hidden focusable="false">
            <line x1="4" y1="4" x2="100%" y2="4" className="dot-run" />
          </svg>
          <ol className="steps">
            <li>Open WhatsApp on your phone</li>
            <li>Go to Settings, then Linked devices</li>
            <li>Tap Link a device and scan this code</li>
          </ol>
        </div>

        <div className="connect-side">
          <div className="qr">
            {qr ? (
              <img key={qr} src={qr} alt="QR code to link WhatsApp" className="land" />
            ) : (
              <Wave on />
            )}
          </div>
          <div className="connect-status">
            <StatusLabel status={status} />
            <button className="btn btn-outline" type="button" onClick={onRefresh}>
              <RefreshCw size={16} /> Refresh
            </button>
          </div>
          <p className="connect-error is-danger" role="status">
            {error}
          </p>
        </div>
      </main>
    </div>
  );
}

export function Wave({on}: {on: boolean}) {
  return (
    <span className="wave" data-on={on} aria-hidden>
      {Array.from({length: 7}, (_, i) => (
        <i key={i} />
      ))}
    </span>
  );
}
