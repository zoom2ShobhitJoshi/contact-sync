import fs from 'node:fs';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import {Boom} from '@hapi/boom';
import pino from 'pino';
import QRCode from 'qrcode';
import {isLid, isPhoneJid, jidUser, normalizeJid} from '../shared/jids.js';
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
  onMessage: (message: WAMessage) => void;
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
const RECONNECT_MIN_MS = 2_000;
const RECONNECT_MAX_MS = 60_000;

type NameSource = NonNullable<ContactInfo['nameSource']>;

export class WhatsAppClient {
  private sock: WASocket | null = null;
  private contacts = new Map<string, ContactInfo>();
  private messagesByChat = new Map<string, Map<string, WAMessage>>();
  private phoneByLid = new Map<string, string>();
  private historyWaiters = new Set<() => void>();
  private starting = false;
  private reconnectAttempts = 0;
  private persistTimer: NodeJS.Timeout | null = null;
  /** Chats changed since they were last written to disk. */
  private dirtyChats = new Set<string>();
  /** Chats merged into another id, whose cache files must go. */
  private obsoleteChats = new Set<string>();
  private hydrated = false;

  constructor(private readonly events: WhatsAppEvents) {}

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

      const sock = makeWASocket({
        version,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        logger,
        printQRInTerminal: false,
        syncFullHistory: true,
        markOnlineOnConnect: false,
        getMessage: async (key) => {
          const jid = key.remoteJid;
          if (!jid || !key.id) {
            return undefined;
          }
          return this.getMessage(jid, key.id)?.message ?? undefined;
        },
      });
      this.sock = sock;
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
      if (qr) {
        this.events.onStatus('qr');
        const dataUrl = await QRCode.toDataURL(qr, {margin: 1, width: 280});
        if (this.sock !== sock) {
          return;
        }
        this.events.onQr(dataUrl);
      }
      if (connection === 'open') {
        this.reconnectAttempts = 0;
        this.events.onQr(null);
        this.events.onStatus('ready');
        this.publishContacts();
      }
      if (connection === 'close') {
        const code = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
        this.sock = null;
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
        lidJid?: string | null;
        pnJid?: string | null;
      }>,
    ) => {
      for (const chat of list) {
        if (!chat.id) continue;
        this.learnAliasFrom([chat.id, chat.lidJid, chat.pnJid]);
        this.upsertContact(chat.id, chat.name, 'saved');
      }
    };

    sock.ev.on('contacts.upsert', (list) => {
      onContacts(list);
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
      for (const msg of messages ?? []) {
        this.rememberMessage(msg);
      }
      this.publishContacts();
      this.flush();
      if (syncType === ON_DEMAND_HISTORY) {
        for (const done of [...this.historyWaiters]) done();
      }
    });

    sock.ev.on('messages.upsert', ({messages}) => {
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
    this.events.onStatus('logged_out');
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
    const watch = new Transform({
      transform(chunk, _encoding, done) {
        clearTimeout(timer);
        timer = setTimeout(stalled, DOWNLOAD_IDLE_TIMEOUT_MS);
        done(null, chunk);
      },
    });
    const either = AbortSignal.any([signal, idle.signal]);
    const temp = `${target}.part`;
    try {
      const stream = await downloadMediaMessage(
        {...message, message: unwrapMessage(message.message)} as WAMessage,
        'stream',
        {options: {signal: either}},
        {
          logger: pino({level: 'silent'}),
          reuploadRequest: sock.updateMediaMessage,
        },
      );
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

/** False for raw ids and bare numbers standing in for a missing name. */
function isRealName(name: string, id: string): boolean {
  const trimmed = name.trim();
  return (
    trimmed !== '' &&
    !/@(s\.whatsapp\.net|lid|c\.us)$/i.test(trimmed) &&
    trimmed.replace(/[\s+()-]/g, '') !== jidUser(id)
  );
}
