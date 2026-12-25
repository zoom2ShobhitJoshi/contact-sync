import {useState} from 'react';
import {FileText, Film, FolderOpen, Image, Mic} from 'lucide-react';
import type {ConnectionStatus} from '@shared/types';
import {StatusLabel} from './Header';

const FOLDERS = [
  {icon: Image, name: 'photos', holds: 'Images, GIFs and stickers'},
  {icon: Film, name: 'videos', holds: 'Videos and round video notes'},
  {icon: FileText, name: 'documents', holds: 'PDF, Office, zip and more'},
  {icon: Mic, name: 'audio', holds: 'Voice notes and audio'},
];

export function SettingsPage({
  rootFolder,
  status,
  busy,
  error,
  onPickFolder,
  onUnlink,
}: {
  rootFolder: string | null;
  status: ConnectionStatus;
  busy: boolean;
  error: string | null;
  onPickFolder: () => void;
  onUnlink: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <div className="page-head">
        <h1>Settings</h1>
        <p>Where files go, and the WhatsApp link on this computer.</p>
      </div>
      {error && <p className="notice notice-error">{error}</p>}
      <div className="stack">
        <section className="card">
          <div className="card-head">
            <div>
              <h2>Sync folder</h2>
              <p className="path">{rootFolder ?? 'No folder chosen yet'}</p>
            </div>
            <button className="btn btn-primary" type="button" onClick={onPickFolder}>
              <FolderOpen size={16} /> {rootFolder ? 'Change' : 'Choose a folder'}
            </button>
          </div>
          <p className="muted">Each contact gets a folder of their own, sorted like this:</p>
          <ul className="folders">
            {FOLDERS.map(({icon: Icon, name, holds}) => (
              <li key={name}>
                <Icon size={20} />
                <strong>{name}</strong>
                <span>{holds}</span>
              </li>
            ))}
          </ul>
        </section>

        <section className="card">
          <div className="card-head">
            <div>
              <h2>WhatsApp</h2>
              <StatusLabel status={status} />
            </div>
            {confirming ? (
              <div className="actions">
                <button
                  className="btn btn-outline"
                  type="button"
                  autoFocus
                  onClick={() => setConfirming(false)}
                >
                  Cancel
                </button>
                <button className="btn btn-danger" type="button" onClick={onUnlink}>
                  Unlink
                </button>
              </div>
            ) : (
              <button
                className="btn btn-outline"
                type="button"
                disabled={busy}
                onClick={() => setConfirming(true)}
              >
                Unlink this computer
              </button>
            )}
          </div>
          <p className="muted">
            {confirming
              ? 'Downloaded files stay. You will need to scan a new QR code to sync again.'
              : 'The link is stored only on this computer. Syncing works while the app is open.'}
          </p>
        </section>
      </div>
    </>
  );
}
