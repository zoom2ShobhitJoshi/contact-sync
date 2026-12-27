import fs from 'node:fs';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import makeWASocket, {
  DisconnectReason,
  downloadHistory,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  type proto,
  type SignalKeyStore,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import {Boom} from '@hapi/boom';
import pino from 'pino';
import QRCode from 'qrcode';
import {isLid, isPhoneJid, isRealName, jidUser, normalizeJid} from '../shared/jids.js';
import {PHONE_DID_NOT_ANSWER} from '../shared/sync-state.js';
import type {ContactInfo, ConnectionStatus} from '../shared/types.js';
import {
  hasDownloadableMedia,
  messageTimestampMs,
  unwrapMessage,
} from './message-content.js';
import {
  deletePersistedMessages,
  loadAllPersistedMessageChats,
  loadPersistedContacts,
  savePersistedContacts,
  savePersistedMessages,
} from './persist-store.js';
import {authDir, clearAuth, loadSettings} from './settings-store.js';

export type WhatsAppEvents = {
  onStatus: (status: ConnectionStatus) => void;
  onQr: (dataUrl: string | null) => void;
  onContacts: (contacts: ContactInfo[]) => void;
  /** A message the app did not have before, live or from a history batch. */
  onMessage: (message: WAMessage) => void;
  /** Whether WhatsApp is still delivering messages the app has missed. */
  onArriving: (arriving: boolean) => void;
  onError: (message: string) => void;
  /** WhatsApp revealed that a private id belongs to a phone number. */
  onAlias: (lid: string, phoneId: string) => void;
};

/**
 * `older`: more messages arrived. `complete`: the phone has nothing older.
 * `unavailable`: the phone did not answer, so older messages may exist.
 */
export type OlderMessagesResult = 'older' | 'complete' | 'unavailable';

/** proto.HistorySync.HistorySyncType.ON_DEMAND */
const ON_DEMAND_HISTORY = 6;
const HISTORY_PAGE_SIZE = 50;
const HISTORY_TIMEOUT_MS = 20_000;
const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;
/**
 * WhatsApp never says that everything has arrived, so messages count as
 * delivered after this long without more of them.
 */
const QUIET_MS = {
  /** After connecting, if WhatsApp does not report on missed messages at all. */
  connected: 60_000,
  /** After it reports them sent. Baileys may hold some back for another 20 s. */
  reported: 25_000,
  /** After a group of missed messages. */
  missed: 10_000,
  /** After a batch of chat history, which follows linking a computer. */
  history: 30_000,
};
const REUPLOAD_TIMEOUT_MS = 20_000;
/** After this many unanswered requests, stop asking the phone for a while. */
const MAX_UNANSWERED_REUPLOADS = 3;
const REUPLOAD_PAUSE_MS = 5 * 60_000;
/** Baileys can hold events back until more traffic comes; this releases them. */
const FLUSH_EVERY_MS = 5_000;
/** The part of WhatsApp's synced data that holds the address book. */
const ADDRESS_BOOK = 'critical_unblock_low';
const ADDRESS_BOOK_TIMEOUT_MS = 60_000;
const LOOKUP_BATCH_SIZE = 50;
const RECONNECT_MIN_MS = 2_000;
const RECONNECT_MAX_MS = 60_000;

type NameSource = NonNullable<ContactInfo['nameSource']>;

export class WhatsAppClient {
  private sock: WASocket | null = null;
  private keys: SignalKeyStore | null = null;
  /** Ids that WhatsApp's copy of the user's address book has named. */
  private addressBook = new Set<string>();
  private addressBookLoaded = false;
  private historyRead = new Set<string>();
  private contacts = new Map<string, ContactInfo>();
  private messagesByChat = new Map<string, Map<string, WAMessage>>();
  private phoneByLid = new Map<string, string>();
  private historyWaiters = new Set<() => void>();
  private connected = false;
  /** True while WhatsApp is still delivering messages the app has missed. */
  private arriving = false;
  private arrivedAt = 0;
  private arrivingTimer: NodeJS.Timeout | null = null;
  private arrivalWaiters = new Set<() => void>();
  private unansweredReuploads = 0;
  private reuploadsPausedUntil = 0;
  private starting = false;
  private reconnectAttempts = 0;
  private persistTimer: NodeJS.Timeout | null = null;
  /** Chats changed since they were last written to disk. */
  private dirtyChats = new Set<string>();
  /** Chats merged into another id, whose cache files must go. */
  private obsoleteChats = new Set<string>();
  private hydrated = false;

  constructor(
    private readonly events: WhatsAppEvents,
    private readonly quietMs = QUIET_MS,
  ) {}

  listContacts(): ContactInfo[] {
    this.ensureHydrated();
    return [...this.contacts.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The id used for a person everywhere: their phone JID when it is known. */
  canonicalId(jid: string | null | undefined): string {
    const id = normalizeJid(jid);
    return this.phoneByLid.get(id) ?? id;
  }

  isFromContact(msg: WAMessage, contactId: string): boolean {
    const chat = this.canonicalId(msg.key.remoteJid);
    return !msg.key.fromMe && chat !== '' && chat === this.canonicalId(contactId);
  }

  getMessagesForContact(contactId: string): WAMessage[] {
    this.ensureHydrated();
    return [...(this.messagesByChat.get(this.canonicalId(contactId))?.values() ?? [])];
  }

  getMessage(contactId: string, messageId: string): WAMessage | undefined {
    this.ensureHydrated();
    return this.messagesByChat.get(this.canonicalId(contactId))?.get(messageId);
  }

  async start(): Promise<void> {
    if (this.starting) {
      return;
    }
    this.ensureHydrated();
    if (this.sock) {
      // Already connected: refresh contact list for the UI.
      this.publishContacts();
      return;
    }
    this.starting = true;
    this.events.onStatus('connecting');

    try {
      const {state, saveCreds} = await useMultiFileAuthState(authDir());
      const {version} = await fetchLatestBaileysVersion();
      const logger = pino({level: 'silent'});

      const keys = makeCacheableSignalKeyStore(state.keys, logger);

      const sock = makeWASocket({
        version,
        auth: {creds: state.creds, keys},
        logger,
        printQRInTerminal: false,
        syncFullHistory: true,
        markOnlineOnConnect: false,
        shouldSyncHistoryMessage: (history) => {
          void this.learnFromHistory(history);
          return true;
        },
        getMessage: async (key) => {
          const jid = key.remoteJid;
          if (!jid || !key.id) {
            return undefined;
          }
          return this.getMessage(jid, key.id)?.message ?? undefined;
        },
      });
      this.sock = sock;
      this.keys = keys;
      this.listen(sock, saveCreds);
    } catch (err) {
      this.sock = null;
      this.events.onStatus('disconnected');
      this.events.onError(err instanceof Error ? err.message : String(err));
    } finally {
      this.starting = false;
    }
  }

  private listen(sock: WASocket, saveCreds: () => Promise<void>): void {
    let flushTimer: NodeJS.Timeout | undefined;
    sock.ev.on('creds.update', async () => {
      // Never let a closed session write its login back after a reset.
      if (this.sock === sock) {
        await saveCreds();
      }
    });

    sock.ev.on('connection.update', async (update) => {
      if (this.sock !== sock) {
        return;
      }
      const {connection, lastDisconnect, qr} = update;
      if (update.receivedPendingNotifications === false) {
        this.setArriving(true);
      } else if (update.receivedPendingNotifications && this.arriving) {
        this.arrivedAt = 0;
        this.expectMoreFor(this.quietMs.reported);
      }
      if (qr) {
        this.events.onStatus('qr');
        const dataUrl = await QRCode.toDataURL(qr, {margin: 1, width: 280});
        if (this.sock !== sock) {
          return;
        }
        this.events.onQr(dataUrl);
      }
      if (connection === 'open') {
        this.connected = true;
        clearInterval(flushTimer);
        flushTimer = setInterval(() => sock.ev.flush(), FLUSH_EVERY_MS);
        if (this.arriving && !this.arrivingTimer) {
          this.expectMoreFor(this.quietMs.connected);
        }
        this.reconnectAttempts = 0;
        this.unansweredReuploads = 0;
        this.reuploadsPausedUntil = 0;
        this.events.onQr(null);
        this.events.onStatus('ready');
        this.publishContacts();
      }
      if (connection === 'close') {
        const code = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
        clearInterval(flushTimer);
        this.sock = null;
        this.connected = false;
        this.setArriving(false);
        this.events.onQr(null);
        this.flush();
        if (code === DisconnectReason.loggedOut) {
          this.resetLogin();
        } else {
          this.events.onStatus('disconnected');
        }
        const delay = Math.min(
          RECONNECT_MIN_MS * 2 ** this.reconnectAttempts,
          RECONNECT_MAX_MS,
        );
        this.reconnectAttempts += 1;
        setTimeout(() => void this.start(), delay);
      }
    });

    const onContacts = (
      list: Array<{
        id?: string;
        lid?: string;
        jid?: string;
        name?: string;
        notify?: string;
        verifiedName?: string;
      }>,
    ) => {
      for (const c of list) {
        if (!c.id) continue;
        this.learnAliasFrom([c.id, c.lid, c.jid]);
        this.upsertContact(c.id, c.notify || c.verifiedName, 'profile');
        this.upsertContact(c.id, c.name, 'saved');
      }
    };
    const onChats = (
      list: Array<{
        id?: string | null;
        name?: string | null;
        displayName?: string | null;
        lidJid?: string | null;
        pnJid?: string | null;
      }>,
    ) => {
      for (const chat of list) {
        if (!chat.id) continue;
        this.learnAliasFrom([chat.id, chat.lidJid, chat.pnJid]);
        this.upsertContact(chat.id, chat.displayName, 'profile');
        this.upsertContact(chat.id, chat.name, 'saved');
      }
    };

    sock.ev.on('contacts.upsert', (list) => {
      onContacts(list);
      for (const c of list) {
        if (c.name) this.addressBook.add(this.canonicalId(c.id));
      }
      this.publishContacts();
    });
    sock.ev.on('contacts.update', (list) => {
      onContacts(list);
      this.publishContacts();
    });
    sock.ev.on('chats.upsert', (list) => {
      onChats(list);
      this.publishContacts();
    });
    sock.ev.on('chats.update', (list) => {
      onChats(list);
      this.publishContacts();
    });
    sock.ev.on('chats.phoneNumberShare', ({lid, jid}) => {
      this.learnAliasFrom([lid, jid]);
      this.publishContacts();
    });

    sock.ev.on('messaging-history.set', ({messages, contacts, chats, syncType}) => {
      onContacts(contacts ?? []);
      onChats(chats ?? []);
      const missed: WAMessage[] = [];
      for (const msg of messages ?? []) {
        const {remoteJid, id} = msg.key;
        const known = remoteJid && id && this.getMessage(remoteJid, id)?.message;
        this.rememberMessage(msg);
        if (!known) missed.push(msg);
      }
      this.publishContacts();
      this.flush();
      if (syncType === ON_DEMAND_HISTORY) {
        // A running sync asked for these and saves them itself.
        for (const done of [...this.historyWaiters]) done();
      } else if (this.connected && messages?.length) {
        this.setArriving(true);
        this.expectMoreFor(this.quietMs.history);
        for (const msg of missed) this.events.onMessage(msg);
      }
    });

    sock.ev.on('messages.upsert', ({messages, type}) => {
      if (this.arriving && this.connected && type === 'append') {
        this.expectMoreFor(this.quietMs.missed);
      }
      for (const msg of messages) {
        this.rememberMessage(msg);
        this.events.onMessage(msg);
      }
      this.publishContacts();
      this.schedulePersist();
    });

    // Messages that could not be decrypted at first get their content here, and
    // re-uploaded media gets its new location.
    sock.ev.on('messages.update', (updates) => {
      for (const {key, update} of updates) {
        if (!update.message || !key.remoteJid || !key.id) continue;
        const prev = this.getMessage(key.remoteJid, key.id);
        const next = {
          ...prev,
          ...update,
          key: prev?.key ?? key,
          messageTimestamp: update.messageTimestamp ?? prev?.messageTimestamp,
        } as WAMessage;
        this.rememberMessage(next);
        if (prev && !prev.message) {
          this.events.onMessage(next);
        }
      }
      this.schedulePersist();
    });
  }

  /** Unlinks this computer; the close handler then clears the login and shows a new QR. */
  async logout(): Promise<void> {
    const sock = this.sock;
    if (!sock) {
      this.resetLogin();
      await this.start();
      return;
    }
    try {
      await sock.logout();
    } catch {
      // Offline: WhatsApp was not told, but still drop the login locally.
      sock.end(
        new Boom('Logged out locally', {statusCode: DisconnectReason.loggedOut}),
      );
    }
  }

  private resetLogin(): void {
    try {
      clearAuth();
    } catch (err) {
      this.events.onError(
        `Could not remove the old WhatsApp login: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.addressBook.clear();
    this.addressBookLoaded = false;
    this.events.onStatus('logged_out');
  }

  isArriving(): boolean {
    return this.arriving;
  }

  /** Waits until WhatsApp has delivered the messages the app has missed. */
  async waitUntilArrived(signal: AbortSignal): Promise<void> {
    if (!this.arriving || signal.aborted) {
      return;
    }
    let done!: () => void;
    const arrived = new Promise<void>((resolve) => (done = resolve));
    this.arrivalWaiters.add(done);
    signal.addEventListener('abort', done, {once: true});
    await arrived;
    this.arrivalWaiters.delete(done);
    signal.removeEventListener('abort', done);
  }

  /** Keeps `arriving` on for at least this long from now. */
  private expectMoreFor(ms: number): void {
    this.arrivedAt = Math.max(this.arrivedAt, Date.now() + ms);
    if (this.arrivingTimer) clearTimeout(this.arrivingTimer);
    this.arrivingTimer = setTimeout(
      () => {
        this.setArriving(false);
        void this.loadMissingNames();
      },
      this.arrivedAt - Date.now(),
    );
  }

  private setArriving(arriving: boolean): void {
    if (!arriving) {
      if (this.arrivingTimer) clearTimeout(this.arrivingTimer);
      this.arrivingTimer = null;
      this.arrivedAt = 0;
    }
    if (this.arriving === arriving) {
      return;
    }
    this.arriving = arriving;
    this.events.onArriving(arriving);
    if (!arriving) {
      for (const done of [...this.arrivalWaiters]) done();
    }
  }

  /** Names are sent once after linking, and Baileys never asks again if that fails. */
  private async loadMissingNames(): Promise<void> {
    const people = this.listContacts();
    if (this.addressBookLoaded || people.every((c) => isRealName(c.name, c.id))) {
      return;
    }
    try {
      await this.loadAddressBook(!people.some((c) => c.lid));
    } catch (err) {
      console.warn('Could not load contact names:', err);
    }
  }

  /** Loads the address book from WhatsApp again; returns how many names it has. */
  async refreshContacts(): Promise<number> {
    return this.loadAddressBook(true);
  }

  private async loadAddressBook(matchIds: boolean): Promise<number> {
    const {sock, keys} = this;
    if (!sock || !keys || !this.connected) {
      throw new Error('WhatsApp is not connected');
    }
    this.addressBook.clear();
    // Forgetting the version makes WhatsApp send everything, not only changes.
    await keys.set({'app-state-sync-version': {[ADDRESS_BOOK]: null}});
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        sock.resyncAppState([ADDRESS_BOOK], true),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('WhatsApp did not answer. Try again in a minute.')),
            ADDRESS_BOOK_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    sock.ev.flush();
    if (this.addressBook.size === 0) {
      throw new Error(
        'WhatsApp did not send any names. Open WhatsApp on your phone and try again. If that does not help, unlink this computer in Settings and link it again.',
      );
    }
    this.addressBookLoaded = true;
    if (matchIds) {
      await this.matchPrivateIds(sock);
    }
    this.publishContacts();
    return this.addressBook.size;
  }

  /** Finds which saved contacts the chats without a name belong to. */
  private async matchPrivateIds(sock: WASocket): Promise<void> {
    const nameless = () =>
      this.listContacts().some((c) => isLid(c.id) && !isRealName(c.name, c.id));
    const phones = [...this.addressBook].filter(
      (id) => isPhoneJid(id) && !this.contacts.get(id)?.lid,
    );
    for (let i = 0; i < phones.length && nameless(); i += LOOKUP_BATCH_SIZE) {
      try {
        const found = await sock.onWhatsApp(...phones.slice(i, i + LOOKUP_BATCH_SIZE));
        for (const {jid, lid} of found ?? []) {
          if (typeof lid === 'string') this.learnAliasFrom([jid, lid]);
        }
      } catch (err) {
        console.warn('Could not match contacts to chats:', err);
        return;
      }
    }
  }

  /** Reads the list of private ids and phone numbers, which Baileys discards. */
  private async learnFromHistory(
    history: proto.Message.IHistorySyncNotification,
  ): Promise<void> {
    const {directPath} = history;
    if (!directPath || this.historyRead.has(directPath)) {
      return;
    }
    this.historyRead.add(directPath);
    try {
      const {phoneNumberToLidMappings} = await downloadHistory(history, {});
      for (const {pnJid, lidJid} of phoneNumberToLidMappings ?? []) {
        const phoneId = normalizeJid(pnJid);
        const lid = normalizeJid(lidJid);
        if (!isPhoneJid(phoneId) || !isLid(lid)) continue;
        if (this.contacts.has(lid) || this.contacts.has(phoneId)) {
          this.learnAliasFrom([lid, phoneId]);
        } else {
          // Not a contact yet, so remember it without listing them.
          this.phoneByLid.set(lid, phoneId);
        }
      }
      this.publishContacts();
    } catch (err) {
      console.warn('Could not read the phone number list:', err);
    }
  }

  /** Asks the phone to upload media again, because WhatsApp's link to it expired. */
  private async requestReupload(
    sock: WASocket,
    message: WAMessage,
    signal: AbortSignal,
  ): Promise<WAMessage> {
    signal.throwIfAborted();
    // Without this, every expired file would wait in turn for a silent phone.
    if (
      this.unansweredReuploads >= MAX_UNANSWERED_REUPLOADS &&
      Date.now() < this.reuploadsPausedUntil
    ) {
      throw new Error(PHONE_DID_NOT_ANSWER);
    }
    const stop = AbortSignal.any([signal, AbortSignal.timeout(REUPLOAD_TIMEOUT_MS)]);
    const stopped = new Promise<never>((_, reject) => {
      stop.addEventListener('abort', () => reject(new Error(PHONE_DID_NOT_ANSWER)), {
        once: true,
      });
    });
    try {
      const fresh = await Promise.race([sock.updateMediaMessage(message), stopped]);
      this.unansweredReuploads = 0;
      return fresh;
    } catch (err) {
      signal.throwIfAborted();
      if (stop.aborted) {
        this.unansweredReuploads += 1;
        this.reuploadsPausedUntil = Date.now() + REUPLOAD_PAUSE_MS;
      } else {
        // The phone answered that it cannot help with this file.
        this.unansweredReuploads = 0;
      }
      throw err;
    }
  }

  /** Asks the phone for messages older than the oldest one held for this chat. */
  async loadOlderMessages(
    contactId: string,
    signal: AbortSignal,
  ): Promise<OlderMessagesResult> {
    const sock = this.sock;
    const oldest = this.oldestMessage(contactId);
    if (!sock || !oldest) {
      return 'unavailable';
    }
    const before = messageTimestampMs(oldest);

    let settle!: (answered: boolean) => void;
    const answer = new Promise<boolean>((resolve) => (settle = resolve));
    const onAnswer = () => settle(true);
    const onAbort = () => settle(false);
    const timer = setTimeout(() => settle(false), HISTORY_TIMEOUT_MS);
    this.historyWaiters.add(onAnswer);
    signal.addEventListener('abort', onAbort, {once: true});
    try {
      await sock.fetchMessageHistory(HISTORY_PAGE_SIZE, oldest.key, before);
      if (!(await answer)) {
        return 'unavailable';
      }
    } catch {
      return 'unavailable';
    } finally {
      clearTimeout(timer);
      this.historyWaiters.delete(onAnswer);
      signal.removeEventListener('abort', onAbort);
    }
    const now = this.oldestMessage(contactId);
    return now && messageTimestampMs(now) < before ? 'older' : 'complete';
  }

  oldestMessage(contactId: string): WAMessage | undefined {
    let oldest: WAMessage | undefined;
    for (const msg of this.getMessagesForContact(contactId)) {
      const ts = messageTimestampMs(msg);
      if (ts > 0 && (!oldest || ts < messageTimestampMs(oldest))) {
        oldest = msg;
      }
    }
    return oldest;
  }

  /** Streams media to `target`, which only appears once the file is complete. */
  async downloadMessageMedia(
    message: WAMessage,
    target: string,
    signal: AbortSignal,
  ): Promise<void> {
    const sock = this.sock;
    if (!sock) {
      throw new Error('WhatsApp is not connected');
    }
    // A stalled connection ends neither the download nor the sync by itself.
    const idle = new AbortController();
    const stalled = () => idle.abort(new Error('Download timeout'));
    let timer = setTimeout(stalled, DOWNLOAD_IDLE_TIMEOUT_MS);
    const stillAlive = () => {
      clearTimeout(timer);
      timer = setTimeout(stalled, DOWNLOAD_IDLE_TIMEOUT_MS);
    };
    const watch = new Transform({
      transform(chunk, _encoding, done) {
        stillAlive();
        done(null, chunk);
      },
    });
    const either = AbortSignal.any([signal, idle.signal]);
    const temp = `${target}.part`;
    const reuploadRequest = async (msg: WAMessage) => {
      const fresh = await this.requestReupload(sock, msg, signal);
      stillAlive();
      return fresh;
    };
    const open = (msg: WAMessage) =>
      downloadMediaMessage(
        msg,
        'stream',
        {options: {signal: either}},
        {logger: pino({level: 'silent'}), reuploadRequest},
      );
    const content = {...message, message: unwrapMessage(message.message)} as WAMessage;
    try {
      const stream = await open(content).catch(async (err) => {
        // Baileys itself only asks the phone again after a 404 or 410.
        if (err?.response?.status !== 403) {
          throw err;
        }
        return open(await reuploadRequest(content));
      });
      await pipeline(stream, watch, fs.createWriteStream(temp), {signal: either});
      fs.renameSync(temp, target);
    } catch (err) {
      fs.rmSync(temp, {force: true});
      throw idle.signal.aborted ? idle.signal.reason : err;
    } finally {
      clearTimeout(timer);
    }
  }

  private ensureHydrated(): void {
    if (this.hydrated) {
      return;
    }
    this.hydrated = true;
    try {
      this.hydrateFromDisk();
    } catch (err) {
      // A bad cache must not stop WhatsApp from connecting.
      console.error('Could not load the WhatsApp cache:', err);
    }
  }

  private hydrateFromDisk(): void {
    for (const contact of loadPersistedContacts()) {
      this.upsertContact(contact.id, contact.name, contact.nameSource ?? 'profile');
      this.learnAliasFrom([contact.id, contact.lid]);
    }
    for (const state of Object.values(loadSettings().contacts)) {
      const known = this.contacts.get(this.canonicalId(state.contactId));
      if (!known || !isRealName(known.name, known.id)) {
        this.upsertContact(state.contactId, state.contactName, 'profile');
      }
    }
    for (const chat of loadAllPersistedMessageChats()) {
      for (const msg of chat.messages) {
        this.storeMessage(chat.jid, msg);
      }
      // Rewrite once so caches from older builds lose any stored text.
      this.dirtyChats.add(this.canonicalId(chat.jid));
      this.upsertContact(chat.jid);
    }
    this.publishContacts();
  }

  /** Records which phone number a private id belongs to, if both are present. */
  private learnAliasFrom(ids: Array<string | null | undefined>): void {
    const lid = normalizeJid(ids.find(isLid));
    const phoneId = normalizeJid(ids.find(isPhoneJid));
    if (!lid || !phoneId || this.phoneByLid.get(lid) === phoneId) {
      return;
    }
    const lidContact = this.contacts.get(lid);
    const lidMessages = this.messagesByChat.get(lid);
    this.phoneByLid.set(lid, phoneId);

    this.contacts.delete(lid);
    this.upsertContact(phoneId, lidContact?.name, lidContact?.nameSource ?? 'profile', lid);
    this.contacts.get(phoneId)!.lid = lid;

    this.messagesByChat.delete(lid);
    this.dirtyChats.delete(lid);
    this.dirtyChats.add(phoneId);
    this.obsoleteChats.add(lid);
    for (const msg of lidMessages?.values() ?? []) {
      this.storeMessage(phoneId, msg);
    }
    this.schedulePersist();
    this.events.onAlias(lid, phoneId);
  }

  private upsertContact(
    rawId: string,
    name?: string | null,
    source: NameSource = 'profile',
    nameOwnerId = rawId,
  ): void {
    const id = this.canonicalId(rawId);
    if (!isLid(id) && !isPhoneJid(id)) {
      // Groups, status broadcasts, newsletters and so on.
      return;
    }
    const prev = this.contacts.get(id);
    const contact: ContactInfo = prev ?? {
      id,
      name: jidUser(id),
      ...(isPhoneJid(id) ? {phone: jidUser(id)} : {}),
    };
    if (isLid(rawId) && isPhoneJid(id)) {
      contact.lid = normalizeJid(rawId);
    }
    // A profile name never replaces the user's own name for someone.
    const allowed = source === 'saved' || contact.nameSource !== 'saved';
    if (name && allowed && isRealName(name, nameOwnerId)) {
      contact.name = name.trim();
      contact.nameSource = source;
    }
    this.contacts.set(id, contact);
    this.schedulePersist();
  }

  private publishContacts(): void {
    this.events.onContacts(this.listContacts());
  }

  private rememberMessage(msg: WAMessage): void {
    const key = msg.key as WAMessage['key'] & {
      remoteJidAlt?: string | null;
      senderPn?: string | null;
      senderLid?: string | null;
    };
    const jid = key.remoteJid;
    if (!isLid(jid) && !isPhoneJid(jid)) {
      return;
    }
    if (!key.fromMe) {
      // On our own messages the sender fields describe us, not the contact.
      const other = isLid(jid) ? isPhoneJid : isLid;
      this.learnAliasFrom([
        jid,
        [key.remoteJidAlt, key.senderPn, key.senderLid].find(other),
      ]);
      this.upsertContact(jid!, msg.pushName, 'profile');
    }
    this.storeMessage(jid!, msg);
  }

  private storeMessage(jid: string, msg: WAMessage): void {
    const id = msg.key.id;
    if (!id) {
      return;
    }
    const chatId = this.canonicalId(jid);
    let chat = this.messagesByChat.get(chatId);
    if (!chat) {
      chat = new Map();
      this.messagesByChat.set(chatId, chat);
    }
    // Replace empty placeholders and stale media links, never good content.
    if (chat.get(id)?.message && !hasDownloadableMedia(msg)) {
      return;
    }
    chat.set(id, msg);
    this.dirtyChats.add(chatId);
  }

  private schedulePersist(): void {
    if (this.persistTimer) {
      return;
    }
    this.persistTimer = setTimeout(() => this.flush(), 1500);
  }

  /** Writes pending changes now. */
  flush(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    try {
      savePersistedContacts(this.listContacts());
      for (const jid of [...this.dirtyChats]) {
        savePersistedMessages(jid, [...(this.messagesByChat.get(jid)?.values() ?? [])]);
        this.dirtyChats.delete(jid);
      }
      for (const jid of [...this.obsoleteChats]) {
        deletePersistedMessages(jid);
        this.obsoleteChats.delete(jid);
      }
    } catch (err) {
      // Disk trouble must not break the connection; unsaved chats stay dirty.
      console.error('Could not save the WhatsApp cache:', err);
    }
  }
}
