import {useMemo, useState, type ReactNode} from 'react';
import {FolderOpen, RefreshCw, RotateCcw, Square, X} from 'lucide-react';
import {annotateContactsForPicker, type PickerContact} from '@shared/contact-session';
import {contactLabel, isLid, isRealName} from '@shared/jids';
import {contactFolder, defaultProgress, filterContacts} from '@shared/sync-state';
import type {
  AppSettings,
  ConnectionStatus,
  ContactInfo,
  ContactSyncState,
  SyncProgress,
} from '@shared/types';
import {Wave} from './ConnectScreen';
import {PageHead} from './PageHead';

const PAGE_SIZE = 40;

export interface SyncPageProps {
  settings: AppSettings;
  status: ConnectionStatus;
  /** WhatsApp is still delivering messages, so a sync now would miss some. */
  arriving: boolean;
  contacts: ContactInfo[];
  selected: ContactInfo | null;
  selectedState: ContactSyncState | undefined;
  progress: SyncProgress;
  error: string | null;
  onSelect: (contact: ContactInfo | null) => void;
  onSync: (startDateIso: string | undefined) => void;
  onStop: () => void;
  onRetry: (contact: ContactInfo) => void;
  onPickFolder: () => void;
  onReconnect: () => void;
  refreshing: boolean;
  /** Result of the last contact refresh. */
  refreshNote: {text: string; failed: boolean} | null;
  onRefreshContacts: () => void;
}

export function SyncPage(props: SyncPageProps) {
  const {settings, status, contacts, selected, progress, onSelect} = props;
  const [query, setQuery] = useState('');

  const {synced, fresh} = useMemo(() => {
    const matches = annotateContactsForPicker(filterContacts(contacts, query), settings);
    return {
      synced: matches.filter((c) => c.syncKind === 'synced'),
      fresh: matches.filter((c) => c.syncKind === 'new'),
    };
  }, [contacts, query, settings]);
  const first = synced[0] ?? fresh[0];

  return (
    <>
      <PageHead
        title="Sync"
        text={
          status !== 'ready'
            ? 'Not connected to WhatsApp yet. You can sync once it reconnects.'
            : (props.refreshNote?.text ?? 'Pick a contact to save the media they sent you.')
        }
        error={status === 'ready' && props.refreshNote?.failed ? props.refreshNote.text : null}
        action={
          status !== 'ready' ? (
            <button className="btn btn-outline" type="button" onClick={props.onReconnect}>
              <RefreshCw size={16} /> Reconnect
            </button>
          ) : (
            <button
              className="btn btn-outline"
              type="button"
              disabled={props.refreshing || props.arriving || progress.status === 'running'}
              onClick={props.onRefreshContacts}
            >
              <RefreshCw size={16} />
              {props.refreshing ? 'Loading names…' : 'Refresh contacts'}
            </button>
          )
        }
      />

      <form
        className="search on-hero"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          if (query && first) onSelect(first);
        }}
      >
        <Wave on={progress.status === 'running'} />
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setQuery('');
          }}
          placeholder="Search by name or number"
          aria-label="Search contacts"
        />
        {query && (
          <button
            className="icon-btn"
            type="button"
            aria-label="Clear search"
            onClick={() => setQuery('')}
          >
            <X size={18} />
          </button>
        )}
      </form>

      <div className="board">
        <ContactColumn
          title="Synced"
          contacts={synced}
          settings={settings}
          selected={selected}
          onSelect={onSelect}
          empty={query ? 'No match here.' : 'People you sync will appear here.'}
        />
        <ContactColumn
          key={query}
          title="New"
          contacts={fresh}
          settings={settings}
          selected={selected}
          onSelect={onSelect}
          empty={
            query
              ? 'No match here.'
              : contacts.length === 0
                ? 'No chats yet. Keep the app open for a minute while WhatsApp sends your contacts.'
                : 'Everyone is set up.'
          }
        />
        {selected ? (
          <ContactPanel {...props} key={selected.id} selected={selected} />
        ) : (
          <aside className="panel panel-empty on-hero">
            <h2>No one selected</h2>
            <p>Choose someone from the lists to start.</p>
          </aside>
        )}
      </div>
    </>
  );
}

function ContactColumn({
  title,
  contacts,
  settings,
  selected,
  onSelect,
  empty,
}: {
  title: string;
  contacts: PickerContact[];
  settings: AppSettings;
  selected: ContactInfo | null;
  onSelect: (contact: ContactInfo) => void;
  empty: string;
}) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  return (
    <section className="column" aria-label={title}>
      <div className="column-head">
        <h2>{title}</h2>
        <span className="count">{contacts.length}</span>
      </div>
      <div className="column-list">
        {contacts.length === 0 && <p className="column-empty">{empty}</p>}
        {contacts.slice(0, limit).map((contact) => {
          const state = settings.contacts[contact.id];
          const failed = state?.failures?.length ?? 0;
          return (
            <button
              key={contact.id}
              type="button"
              className="contact"
              aria-pressed={selected?.id === contact.id}
              onClick={() => onSelect(contact)}
            >
              <Avatar name={contactLabel(contact.name, contact.id)} />
              <span className="contact-text">
                <strong>{contactLabel(contact.name, contact.id)}</strong>
                <span className={failed ? 'is-danger' : undefined}>
                  {failed
                    ? `${failed} failed`
                    : state
                      ? `${state.downloadedIds.length} saved`
                      : contactDetail(contact)}
                </span>
              </span>
            </button>
          );
        })}
        {contacts.length > limit && (
          <button
            className="btn btn-ghost"
            type="button"
            onClick={() => setLimit(limit + PAGE_SIZE)}
          >
            Show more
          </button>
        )}
      </div>
    </section>
  );
}

function ContactPanel({
  settings,
  status,
  arriving,
  selected,
  selectedState,
  progress,
  error,
  onSync,
  onStop,
  onRetry,
  onPickFolder,
}: SyncPageProps & {selected: ContactInfo}) {
  const label = contactLabel(selected.name, selected.id);
  const savedDate = selectedState?.startDateIso ?? '';
  const [startDate, setStartDate] = useState(savedDate);
  const running = progress.status === 'running';
  // Counts belong to one contact; never show another person's.
  const mine = progress.contactId === selected.id;
  const stats = mine ? progress : defaultProgress();
  const failed = selectedState?.failures?.length ?? 0;
  const receiving = status === 'ready' && arriving;

  let action: ReactNode;
  if (running) {
    action = (
      <button className="btn btn-outline btn-big" type="button" onClick={onStop}>
        <Square size={16} fill="currentColor" />
        <span>
          {mine || !progress.contactName || !progress.contactId
            ? 'Stop'
            : `Stop syncing ${contactLabel(progress.contactName, progress.contactId)}`}
        </span>
      </button>
    );
  } else if (!settings.rootFolder) {
    action = (
      <button className="btn btn-accent btn-big" type="button" onClick={onPickFolder}>
        <FolderOpen size={18} /> Choose a folder
      </button>
    );
  } else {
    action = (
      <button
        className="btn btn-accent btn-big"
        type="button"
        disabled={status !== 'ready' || arriving || !startDate}
        onClick={() => onSync(startDate === savedDate ? undefined : startDate)}
      >
        {receiving ? 'Getting new messages…' : 'Start sync'}
      </button>
    );
  }

  const isError = Boolean(error) || stats.status === 'error';
  let message = error ?? stats.message;
  if (!error && stats.status === 'error' && stats.error) {
    message = `${stats.message}: ${stats.error}`;
  } else if (receiving && !running && !isError) {
    message =
      'WhatsApp is still sending messages, so newer files may not be saved yet. You can sync once they have all arrived.';
  } else if (!message) {
    message = !settings.rootFolder
      ? 'First, choose the folder to save files in.'
      : startDate
        ? 'Press Start sync to save new files.'
        : 'Pick the first day to save files from.';
  }

  return (
    <aside className="panel on-hero" aria-label={label}>
      <div className="panel-head">
        <Avatar name={label} large />
        <div>
          <h2>{label}</h2>
          <p>
            {selectedState?.lastSyncedAtIso
              ? `Last saved ${formatDateTime(selectedState.lastSyncedAtIso)}`
              : 'Not synced yet'}
          </p>
        </div>
      </div>

      <label className="field">
        Save media received since
        <input
          type="date"
          value={startDate}
          max={todayIso()}
          disabled={running}
          onChange={(event) => setStartDate(event.target.value)}
        />
      </label>

      {action}
      <div className="bar" aria-hidden>
        {((running && mine) || (receiving && !running)) && <i className="slide-bar" />}
      </div>
      <p className={isError ? 'panel-message is-danger' : 'panel-message'} role="status">
        {message}
      </p>

      <dl className="stats">
        <Stat label="Saved now" value={stats.downloaded} />
        <Stat label="Checked" value={stats.scanned} />
        <Stat label="Already saved" value={stats.skipped} />
        <Stat label="Failed" value={failed} danger={failed > 0} />
      </dl>

      {failed > 0 && (
        <button
          className="btn btn-outline"
          type="button"
          disabled={running || arriving || status !== 'ready'}
          onClick={() => onRetry(selected)}
        >
          <RotateCcw size={16} /> Retry {failed} failed
        </button>
      )}

      {settings.rootFolder && (
        <p className="panel-path">
          <FolderOpen size={14} />
          <span className="codes">…/{contactFolder(settings, selected.id, selected.name)}/</span>
        </p>
      )}
    </aside>
  );
}

/** The line under a name that has not been synced yet. */
function contactDetail(contact: ContactInfo): string {
  if (!isRealName(contact.name, contact.id)) {
    return isLid(contact.id) ? 'WhatsApp did not share who this is' : 'No name saved';
  }
  return contact.phone ? `+${contact.phone}` : 'WhatsApp contact';
}

function Stat({label, value, danger}: {label: string; value: number; danger?: boolean}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd className={danger ? 'is-danger' : undefined}>{value.toLocaleString()}</dd>
    </div>
  );
}

export function Avatar({name, large}: {name: string; large?: boolean}) {
  const words = name.trim().split(/\s+/);
  const letters = [words[0], words.length > 1 ? words.at(-1) : undefined]
    .map((word) => (word && /^\p{L}/u.test(word) ? [...word][0] : ''))
    .join('')
    .toUpperCase();
  return (
    <span className={large ? 'avatar avatar-large' : 'avatar'} aria-hidden>
      {letters || '#'}
    </span>
  );
}

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'});
}

/** Today in local time, as the date input expects. */
function todayIso(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
