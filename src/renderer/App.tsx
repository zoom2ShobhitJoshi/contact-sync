import {useEffect, useMemo, useRef, useState} from 'react';
import type {MediaSyncApi} from '@shared/api';
import {findContactSyncState, mergeKnownContacts} from '@shared/contact-session';
import {defaultProgress, defaultSettings} from '@shared/sync-state';
import type {
  AppSettings,
  ConnectionStatus,
  ContactInfo,
  SyncProgress,
} from '@shared/types';
import {errorMessage, getApi} from './api';
import {ConnectScreen} from './components/ConnectScreen';
import {FailedPage} from './components/FailedPage';
import {Header, type Page} from './components/Header';
import {SettingsPage} from './components/SettingsPage';
import {SyncPage} from './components/SyncPage';
import {DesktopOnly} from './DesktopOnly';

export function App() {
  const api = getApi();
  if (!api) {
    return <DesktopOnly />;
  }
  return <AppMain api={api} />;
}

function AppMain({api}: {api: MediaSyncApi}) {
  const [loaded, setLoaded] = useState(false);
  const [page, setPage] = useState<Page>('sync');
  const [settings, setSettings] = useState<AppSettings>(defaultSettings());
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  /** True from the moment WhatsApp asks for a new link until it is linked. */
  const [needsLink, setNeedsLink] = useState(false);
  const [qr, setQr] = useState<string | null>(null);
  const [arriving, setArriving] = useState(false);
  const [contacts, setContacts] = useState<ContactInfo[]>([]);
  const [selected, setSelected] = useState<ContactInfo | null>(null);
  const [progress, setProgress] = useState<SyncProgress>(defaultProgress());
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNote, setRefreshNote] = useState<{text: string; failed: boolean} | null>(null);
  // The last contact is restored once at launch, never over the user's own choice.
  const restoredContact = useRef(false);

  useEffect(() => {
    let alive = true;
    const onStatus = (next: ConnectionStatus) => {
      setStatus(next);
      if (next === 'ready') setNeedsLink(false);
      if (next === 'qr' || next === 'logged_out') setNeedsLink(true);
    };
    (async () => {
      const [s, st, q, a, c, p] = await Promise.all([
        api.getSettings(),
        api.getStatus(),
        api.getQr(),
        api.getArriving(),
        api.getContacts(),
        api.getProgress(),
      ]);
      if (!alive) return;
      setSettings(s);
      onStatus(st);
      setQr(q);
      setArriving(a);
      setContacts(c);
      setProgress(p);
      setLoaded(true);
      await api.startWhatsApp();
    })().catch((err) => {
      if (!alive) return;
      setLoaded(true);
      setError(errorMessage(err));
    });

    const offs = [
      api.onSettings(setSettings),
      api.onStatus(onStatus),
      api.onQr(setQr),
      api.onArriving(setArriving),
      api.onContacts(setContacts),
      api.onProgress(setProgress),
    ];
    return () => {
      alive = false;
      offs.forEach((off) => off());
    };
  }, [api]);

  const knownContacts = useMemo(
    () => mergeKnownContacts(contacts, settings.contacts),
    [contacts, settings.contacts],
  );

  useEffect(() => {
    if (!restoredContact.current && settings.lastContactId) {
      const match = knownContacts.find((c) => c.id === settings.lastContactId);
      if (match) {
        restoredContact.current = true;
        setSelected(match);
      }
    }
  }, [knownContacts, settings.lastContactId]);

  // Follow renames, and private ids that turn out to be a known phone contact.
  useEffect(() => {
    if (!selected) return;
    const match =
      knownContacts.find((c) => c.id === selected.id) ??
      knownContacts.find((c) => c.lid === selected.id);
    if (match && (match.id !== selected.id || match.name !== selected.name)) {
      setSelected(match);
    }
  }, [knownContacts, selected]);

  const failedStates = useMemo(
    () => Object.values(settings.contacts).filter((s) => s.failures?.length),
    [settings.contacts],
  );
  const failedCount = failedStates.reduce((sum, s) => sum + s.failures!.length, 0);

  /** Runs an action and shows its error, if any. */
  async function run(action: () => Promise<unknown>) {
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  const reconnect = () => void run(() => api.startWhatsApp());
  const refreshContacts = () =>
    void run(async () => {
      setRefreshing(true);
      setRefreshNote(null);
      try {
        const count = await api.refreshContacts();
        setRefreshNote({
          text: `Loaded ${count.toLocaleString()} contact names.`,
          failed: false,
        });
      } catch (err) {
        setRefreshNote({text: errorMessage(err), failed: true});
      } finally {
        setRefreshing(false);
      }
    });
  const pickFolder = () => void run(() => api.setRootFolder());
  const retry = (contact: {id: string; name: string}) =>
    void run(() => api.retryFailed({contactId: contact.id, contactName: contact.name}));

  if (!loaded) {
    return <div className="connect on-hero" />;
  }
  if (needsLink || (status !== 'ready' && knownContacts.length === 0)) {
    return <ConnectScreen status={status} qr={qr} error={error} onRefresh={reconnect} />;
  }

  return (
    <>
      <Header
        page={page}
        onPage={(next) => {
          setError(null);
          setPage(next);
          window.scrollTo(0, 0);
        }}
        status={status}
        arriving={arriving}
        failedCount={failedCount}
      />
      <main className="page" key={page}>
        {page === 'sync' && (
          <SyncPage
            settings={settings}
            status={status}
            arriving={arriving}
            contacts={knownContacts}
            selected={selected}
            selectedState={
              selected ? findContactSyncState(settings, selected.id) : undefined
            }
            progress={progress}
            error={error}
            onSelect={(contact) => {
              restoredContact.current = true;
              setError(null);
              setSelected(contact);
            }}
            onSync={(startDateIso) => {
              if (!selected) return;
              void run(() =>
                api.syncContact({
                  contactId: selected.id,
                  contactName: selected.name,
                  startDateIso,
                }),
              );
            }}
            onStop={() => void run(() => api.cancelSync())}
            onRetry={retry}
            onPickFolder={pickFolder}
            onReconnect={reconnect}
            refreshing={refreshing}
            refreshNote={refreshNote}
            onRefreshContacts={refreshContacts}
          />
        )}
        {page === 'failed' && (
          <FailedPage
            states={failedStates}
            canRetry={status === 'ready' && progress.status !== 'running'}
            error={error}
            onRetry={retry}
          />
        )}
        {page === 'settings' && (
          <SettingsPage
            rootFolder={settings.rootFolder}
            status={status}
            busy={progress.status === 'running'}
            error={error}
            onPickFolder={pickFolder}
            onUnlink={() => {
              setPage('sync');
              void run(() => api.logout());
            }}
          />
        )}
      </main>
    </>
  );
}
