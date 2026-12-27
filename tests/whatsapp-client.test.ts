import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {Readable} from 'node:stream';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {WAMessage} from '@whiskeysockets/baileys';

const fake = vi.hoisted(() => ({
  sockets: [] as Array<{
    ev: import('node:events').EventEmitter;
    logout: () => Promise<void>;
    end: (err: unknown) => void;
  }>,
  downloads: 0,
  stall: false,
  /** Status the server answers with until the phone uploads the media again. */
  expired: 0,
  /** Undefined: the phone never answers. */
  reupload: undefined as undefined | (() => void),
  reuploadRequests: 0,
  addressBook: [] as Array<{id: string; name: string; lid?: string}>,
  lidByPhone: {} as Record<string, string>,
  lookups: [] as string[][],
  /** Settings the app passed to Baileys. */
  config: null as null | {shouldSyncHistoryMessage: (msg: {directPath?: string}) => boolean},
  history: null as null | ((key: {id: string}, ts: number) => void),
}));

vi.mock('@whiskeysockets/baileys', () => ({
  default: (config: never) => {
    fake.config = config;
    const held: unknown[] = [];
    const ev = Object.assign(new EventEmitter(), {
      // Like Baileys, address book events stay held back until a flush.
      flush: () => {
        for (const list of held.splice(0)) ev.emit('contacts.upsert', list);
      },
    });
    const end = (error: unknown) =>
      ev.emit('connection.update', {connection: 'close', lastDisconnect: {error}});
    const sock = {
      ev,
      end,
      updateMediaMessage: async (msg: unknown) => {
        fake.reuploadRequests += 1;
        if (!fake.reupload) return new Promise(() => {});
        fake.reupload();
        return msg;
      },
      resyncAppState: async () => {
        if (fake.addressBook.length) held.push(fake.addressBook);
      },
      onWhatsApp: async (...jids: string[]) => {
        fake.lookups.push(jids);
        return jids.map((jid) => ({jid, exists: true, lid: fake.lidByPhone[jid]}));
      },
      logout: async () => {
        throw new Error('Connection Closed');
      },
      fetchMessageHistory: async (_count: number, key: {id: string}, ts: number) => {
        if (!fake.history) throw new Error('offline');
        fake.history(key, ts);
      },
    };
    fake.sockets.push(sock);
    return sock;
  },
  DisconnectReason: {loggedOut: 401},
  downloadHistory: async () => ({
    phoneNumberToLidMappings: Object.entries(fake.lidByPhone).map(([pnJid, lidJid]) => ({
      pnJid,
      lidJid,
    })),
  }),
  downloadMediaMessage: async () => {
    fake.downloads += 1;
    await new Promise((r) => setTimeout(r, 5));
    if (fake.expired) {
      throw Object.assign(new Error(`Request failed with status code ${fake.expired}`), {
        response: {status: fake.expired},
      });
    }
    if (fake.stall) {
      return new Readable({read() {}});
    }
    return Readable.from([Buffer.from('da'), Buffer.from('ta')]);
  },
  fetchLatestBaileysVersion: async () => ({version: [1]}),
  makeCacheableSignalKeyStore: () => ({set: async () => {}}),
  useMultiFileAuthState: async () => ({state: {creds: {}, keys: {}}, saveCreds() {}}),
}));

import {
  loadPersistedMessages,
  savePersistedMessages,
  setCacheRootForTests,
} from '../electron/persist-store';
import {
  authDir,
  loadSettings,
  resetSettingsCacheForTests,
  saveSettings,
} from '../electron/settings-store';
import {SyncEngine} from '../electron/sync-engine';
import {WhatsAppClient} from '../electron/whatsapp';
import {defaultSettings, ensureContactState} from '../shared/sync-state';
import type {ContactInfo, SyncProgress} from '../shared/types';

const ADA = '15551110001@s.whatsapp.net';

function photo(id: string, key = {}, messageTimestamp = 1_800_000_000): WAMessage {
  return {
    key: {remoteJid: ADA, id, fromMe: false, ...key},
    messageTimestamp,
    message: {
      imageMessage: {
        url: 'https://example.test/x',
        mimetype: 'image/jpeg',
        mediaKey: new Uint8Array([1, 2, 3]),
        caption: 'secret caption',
        contextInfo: {quotedMessage: {conversation: 'secret quote'}},
      },
    },
  } as unknown as WAMessage;
}

describe('WhatsApp client and live sync', () => {
  let root: string;
  let statuses: string[];
  let engine: SyncEngine;
  let client: WhatsAppClient;
  let progress: string[];
  let arriving: boolean[];
  let last: SyncProgress;
  let contacts: ContactInfo[];

  beforeEach(() => {
    root = path.join(path.dirname(authDir()), 'case');
    fs.mkdirSync(root, {recursive: true});
    setCacheRootForTests(path.join(root, 'cache'));
    fake.sockets.length = 0;
    fake.downloads = 0;
    fake.stall = false;
    fake.expired = 0;
    fake.reupload = undefined;
    fake.reuploadRequests = 0;
    fake.history = null;
    fake.addressBook = [];
    fake.lidByPhone = {};
    fake.lookups = [];
    contacts = [];
    statuses = [];
    progress = [];
    arriving = [];
    client = new WhatsAppClient({
      onStatus: (s) => statuses.push(s),
      onQr: () => {},
      onContacts: (list) => (contacts = list),
      onMessage: (m) => void engine.handleLiveMessage(m),
      onError: () => {},
      onArriving: (next) => arriving.push(next),
      onAlias: (lid, phoneId) => engine.handleAlias(lid, phoneId),
    }, {connected: 400, reported: 60, missed: 40, history: 80});
    engine = new SyncEngine(client, (p) => {
        last = p;
        progress.push(p.status);
      }, () => {});
    saveSettings({
      ...ensureContactState(defaultSettings(), ADA, 'Ada', '2020-01-01'),
      rootFolder: root,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    setCacheRootForTests(null);
    fs.rmSync(root, {recursive: true, force: true});
  });

  async function closeWith(statusCode: number): Promise<void> {
    vi.useFakeTimers();
    fake.sockets[0]!.end({output: {statusCode}});
    await vi.advanceTimersByTimeAsync(2100);
    vi.useRealTimers();
    await vi.waitFor(() => expect(fake.sockets).toHaveLength(2));
  }

  it('reconnects after the restart WhatsApp forces once a QR is scanned', async () => {
    await client.start();
    await closeWith(515);
    expect(statuses).not.toContain('logged_out');
  });

  it('counts saved media again on a resync, but never media from before the start date', async () => {
    await client.start();
    const old = Date.parse('2019-06-01') / 1000;
    fake.sockets[0]!.ev.emit('messaging-history.set', {
      contacts: [],
      chats: [],
      messages: [photo('too-old', {}, old), photo('a'), photo('b')],
    });
    await engine.syncContact(ADA, 'Ada');
    expect(last).toMatchObject({status: 'done', scanned: 2, downloaded: 2, skipped: 0});
    await engine.syncContact(ADA, 'Ada');
    expect(last).toMatchObject({status: 'done', scanned: 2, downloaded: 0, skipped: 2});
    expect(last.message).toContain('already saved 2');
    expect(fake.downloads).toBe(2);
  });

  it('reconnects even when the cache cannot be written', async () => {
    const blocked = path.join(root, 'blocked');
    fs.writeFileSync(blocked, '');
    setCacheRootForTests(blocked);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await client.start();
    await closeWith(515);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it('drops the old login and offers a new link after the phone unlinks it', async () => {
    fs.mkdirSync(authDir(), {recursive: true});
    fs.writeFileSync(path.join(authDir(), 'creds.json'), '{}');
    await client.start();
    await closeWith(401);
    expect(statuses).toContain('logged_out');
    expect(fs.existsSync(path.join(authDir(), 'creds.json'))).toBe(false);
  });

  it('keeps the login on an ordinary disconnect', async () => {
    fs.mkdirSync(authDir(), {recursive: true});
    fs.writeFileSync(path.join(authDir(), 'creds.json'), '{}');
    await client.start();
    await closeWith(428);
    expect(fs.existsSync(path.join(authDir(), 'creds.json'))).toBe(true);
  });

  it('clears the login when unlinking while offline', async () => {
    fs.mkdirSync(authDir(), {recursive: true});
    await client.start();
    vi.useFakeTimers();
    await client.logout();
    expect(fs.existsSync(authDir())).toBe(false);
    await vi.advanceTimersByTimeAsync(2100);
  });

  it('saves every photo in a burst, staying busy until the last one', async () => {
    await client.start();
    const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
    fake.sockets[0]!.ev.emit('messages.upsert', {messages: ids.map((id) => photo(id))});
    await vi.waitFor(() =>
      expect(loadSettings().contacts[ADA]!.downloadedIds).toEqual(ids),
    );
    await vi.waitFor(() => expect(progress.at(-1)).toBe('done'));
    expect(progress.filter((s) => s === 'done')).toHaveLength(1);
  });

  it('saves a photo that arrives during a manual sync', async () => {
    await client.start();
    fake.sockets[0]!.ev.emit('messaging-history.set', {messages: [photo('old')]});
    const sync = engine.syncContact(ADA, 'Ada');
    fake.sockets[0]!.ev.emit('messages.upsert', {messages: [photo('live')]});
    await sync;
    await vi.waitFor(() =>
      expect(loadSettings().contacts[ADA]!.downloadedIds).toEqual(['old', 'live']),
    );
    expect(fake.downloads).toBe(2);
  });

  it('never writes message text to disk but keeps media downloadable', () => {
    savePersistedMessages(ADA, [
      {key: {remoteJid: ADA, id: 't'}, message: {conversation: 'secret text'}} as WAMessage,
      {
        ...photo('wrapped'),
        message: {ephemeralMessage: {message: photo('x').message}},
      } as WAMessage,
      photo('p'),
    ]);
    const dir = path.join(root, 'cache', 'messages');
    const raw = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
    expect(raw.join()).not.toContain('secret');

    const loaded = loadPersistedMessages(ADA);
    expect(loaded.map((m) => m.key.id)).toEqual(['wrapped', 'p']);
    for (const m of loaded) {
      expect(m.message?.imageMessage?.mediaKey).toEqual(Buffer.from([1, 2, 3]));
    }
    // A second save/load cycle must not corrupt the keys.
    savePersistedMessages(ADA, loaded);
    expect(loadPersistedMessages(ADA)).toEqual(loaded);
  });

  const LID = '83746529103847@lid';
  const emit = (event: string, payload: unknown) =>
    fake.sockets[0]!.ev.emit(event, payload);
  const ids = () => loadSettings().contacts[ADA]!.downloadedIds;
  const files = (kind = 'photos') => fs.readdirSync(path.join(root, 'Ada', kind)).sort();

  it('saves media from a chat that uses the private id of a known contact', async () => {
    await client.start();
    emit('messages.upsert', {messages: [photo('lid1', {remoteJid: LID, senderPn: ADA})]});
    // Later messages may carry only the private id.
    emit('messages.upsert', {messages: [photo('lid2', {remoteJid: LID})]});
    await vi.waitFor(() => expect(ids()).toEqual(['lid1', 'lid2']));
    expect(contacts.map((c) => [c.id, c.lid])).toEqual([[ADA, LID]]);
  });

  it('moves an earlier sync made under the private id to the phone contact', async () => {
    saveSettings({
      ...ensureContactState(defaultSettings(), LID, 'Ada', '2020-01-01'),
      rootFolder: root,
    });
    await client.start();
    emit('messages.upsert', {messages: [photo('one', {remoteJid: LID})]});
    await vi.waitFor(() => expect(loadSettings().contacts[LID]!.downloadedIds).toEqual(['one']));
    client.flush();
    emit('contacts.upsert', [{id: ADA, lid: LID, name: 'Ada'}]);
    expect(Object.keys(loadSettings().contacts)).toEqual([ADA]);
    expect(ids()).toEqual(['one']);
    client.flush();
    expect(fs.readdirSync(path.join(root, 'cache', 'messages'))).toEqual([
      '15551110001_s.whatsapp.net.json',
    ]);
  });

  it('does not learn an alias from our own messages', async () => {
    await client.start();
    emit('messages.upsert', {
      messages: [photo('mine', {remoteJid: LID, fromMe: true, senderPn: '1999@s.whatsapp.net'})],
    });
    expect(client.canonicalId(LID)).toBe(LID);
  });

  it('keeps the best known name', async () => {
    await client.start();
    const name = () => contacts.find((c) => c.id === ADA)?.name;
    emit('contacts.upsert', [{id: ADA, name: 'Ada Saved', notify: 'ada~'}]);
    expect(name()).toBe('Ada Saved');
    emit('chats.upsert', [{id: ADA}]);
    emit('chats.upsert', [{id: ADA, name: ADA}]);
    emit('contacts.update', [{id: ADA, notify: 'new nickname'}]);
    expect(name()).toBe('Ada Saved');
    emit('contacts.update', [{id: ADA, name: 'Ada Renamed'}]);
    expect(name()).toBe('Ada Renamed');
  });

  it('saves round video notes', async () => {
    await client.start();
    const msg = photo('round');
    msg.message = {ptvMessage: {...msg.message!.imageMessage, mimetype: 'video/mp4'}} as never;
    emit('messages.upsert', {messages: [msg]});
    await vi.waitFor(() => expect(ids()).toEqual(['round']));
    expect(files('videos')).toEqual(['round.mp4']);
  });

  it('saves documents however WhatsApp wraps them', async () => {
    await client.start();
    const pdf = (name: string) => ({
      documentMessage: {
        ...photo('x').message!.imageMessage,
        mimetype: 'application/pdf',
        fileName: `${name}.pdf`,
      },
    });
    const send = (id: string, message: unknown) => ({...photo(id), message}) as WAMessage;
    emit('messaging-history.set', {
      messages: [
        send('plain', pdf('plain')),
        send('caption', {documentWithCaptionMessage: {message: pdf('caption')}}),
        send('vanishing', {
          ephemeralMessage: {message: {documentWithCaptionMessage: {message: pdf('vanishing')}}},
        }),
        send('grouped', {associatedChildMessage: {message: pdf('grouped')}}),
      ],
    });
    await engine.syncContact(ADA, 'Ada');
    expect(files('documents')).toEqual([
      'caption.pdf',
      'grouped.pdf',
      'plain.pdf',
      'vanishing.pdf',
    ]);
  });

  it('replaces undecryptable placeholders, from either event', async () => {
    await client.start();
    const empty = (id: string) => ({...photo(id), message: undefined});
    emit('messages.upsert', {messages: [empty('a'), empty('b')]});
    emit('messages.upsert', {messages: [photo('a')]});
    emit('messages.update', [{key: photo('b').key, update: {message: photo('b').message}}]);
    await vi.waitFor(() => expect(ids()).toEqual(['a', 'b']));
    // An edited caption carries no media and must not wipe what we have.
    emit('messages.update', [{key: photo('a').key, update: {message: {conversation: 'x'}}}]);
    expect(client.getMessage(ADA, 'a')?.message?.imageMessage).toBeTruthy();
  });

  it('asks the phone for older messages back to the start date', async () => {
    await client.start();
    emit('messaging-history.set', {messages: [photo('new')]});
    const asked: Array<[string, number]> = [];
    const pages = [[photo('older', {}, 1_700_000_000)], [photo('oldest', {}, 1_500_000_000)]];
    fake.history = (key, ts) => {
      asked.push([key.id, ts]);
      setTimeout(() => emit('messaging-history.set', {messages: pages.shift(), syncType: 6}), 1);
    };
    await engine.syncContact(ADA, 'Ada');
    expect(asked).toEqual([
      ['new', 1_800_000_000_000],
      ['older', 1_700_000_000_000],
    ]);
    expect(ids()).toEqual(['older', 'new']);
    expect(last.message).not.toMatch(/may be missing/);
  });

  it('says so when older messages could not be loaded', async () => {
    await client.start();
    emit('messaging-history.set', {messages: [photo('new')]});
    await engine.syncContact(ADA, 'Ada');
    expect(last.message).toMatch(/Downloaded 1.*may be missing/);
  });

  it('lets the start date move earlier', async () => {
    await client.start();
    emit('messaging-history.set', {messages: [photo('old', {}, 1_500_000_000), photo('new')]});
    await engine.syncContact(ADA, 'Ada');
    expect(ids()).toEqual(['new']);
    await engine.syncContact(ADA, 'Ada', '2010-01-01');
    expect(ids()).toEqual(['new', 'old']);
  });

  it('stops a stuck download without recording a failure or leaving a partial file', async () => {
    await client.start();
    fake.stall = true;
    emit('messaging-history.set', {messages: [photo('stuck')]});
    const sync = engine.syncContact(ADA, 'Ada');
    await vi.waitFor(() => expect(files()).toEqual(['stuck.jpg.part']));
    engine.cancel();
    await sync;
    expect(last).toMatchObject({status: 'done', failed: 0});
    expect(last.message).toMatch(/Stopped/);
    expect(files()).toEqual([]);
  });

  it('asks the phone for a new copy when the link expired with a 403', async () => {
    await client.start();
    fake.expired = 403;
    fake.reupload = () => (fake.expired = 0);
    emit('messaging-history.set', {messages: [photo('expired')]});
    await engine.syncContact(ADA, 'Ada');
    expect(last).toMatchObject({downloaded: 1, failed: 0});
    expect(files()).toEqual(['expired.jpg']);
  });

  it('explains when the phone no longer has the file', async () => {
    await client.start();
    fake.expired = 403;
    fake.reupload = () => {
      throw new Error('Media re-upload failed by device (NOT_FOUND)');
    };
    emit('messaging-history.set', {messages: ['a', 'b', 'c', 'd', 'e'].map((id) => photo(id))});
    await engine.syncContact(ADA, 'Ada');
    expect(last.failed).toBe(5);
    expect(last.failures![0]!.error).toMatch(/no longer available/);
    // An answer, even a no, means the phone is there: keep asking.
    expect(fake.reuploadRequests).toBe(5);
  });

  it('stops asking a phone that does not answer, so the sync still ends', async () => {
    await client.start();
    fake.expired = 403;
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const abort = new AbortController();
      setTimeout(() => abort.abort(), 10);
      return abort.signal;
    });
    emit('messaging-history.set', {messages: ['a', 'b', 'c', 'd', 'e'].map((id) => photo(id))});
    await engine.syncContact(ADA, 'Ada');
    timeout.mockRestore();
    expect(last).toMatchObject({status: 'done', failed: 5});
    expect(last.failures!.every((f) => /phone did not answer/.test(f.error))).toBe(true);
    expect(fake.reuploadRequests).toBe(3);
  });

  it('can be stopped while waiting for the phone', async () => {
    await client.start();
    fake.expired = 403;
    emit('messaging-history.set', {messages: [photo('a')]});
    const sync = engine.syncContact(ADA, 'Ada');
    await vi.waitFor(() => expect(fake.reuploadRequests).toBe(1));
    engine.cancel();
    await sync;
    expect(last).toMatchObject({status: 'done', failed: 0});
  });

  it('waits for messages sent while the app was closed before syncing', async () => {
    await client.start();
    emit('connection.update', {connection: 'connecting', receivedPendingNotifications: false});
    emit('messaging-history.set', {messages: [photo('known')]});
    emit('connection.update', {connection: 'open'});
    const sync = engine.syncContact(ADA, 'Ada');
    await new Promise((r) => setTimeout(r, 50));
    expect(last.message).toMatch(/Getting new messages/);
    emit('messaging-history.set', {messages: [photo('missed')]});
    emit('connection.update', {receivedPendingNotifications: true});
    await sync;
    expect(last.message).toMatch(/Downloaded 2/);
    expect(ids().sort()).toEqual(['known', 'missed']);
  });

  const connect = () => {
    emit('connection.update', {connection: 'connecting', receivedPendingNotifications: false});
    emit('connection.update', {connection: 'open'});
  };

  it('collects batches that arrive late, in one sync', async () => {
    await client.start();
    connect();
    const sync = engine.syncContact(ADA, 'Ada');
    emit('messaging-history.set', {messages: [photo('first')]});
    emit('connection.update', {receivedPendingNotifications: true});
    await new Promise((r) => setTimeout(r, 15));
    emit('messages.upsert', {type: 'append', messages: [photo('second')]});
    await new Promise((r) => setTimeout(r, 15));
    emit('messaging-history.set', {messages: [photo('third')]});
    await sync;
    expect(last.message).toMatch(/Downloaded 3, already saved 0/);
    expect(arriving).toEqual([true, false]);
  });

  it('saves missed files that arrive after a sync, without another press', async () => {
    await client.start();
    connect();
    emit('connection.update', {receivedPendingNotifications: true});
    await vi.waitFor(() => expect(arriving).toEqual([true, false]));
    emit('messaging-history.set', {messages: [photo('late'), photo('old', {}, 1_500_000_000)]});
    expect(arriving.at(-1)).toBe(true);
    await vi.waitFor(() => expect(ids()).toEqual(['late']));
    await vi.waitFor(() => expect(arriving.at(-1)).toBe(false));
    // The same batch again must not download anything twice.
    emit('messaging-history.set', {messages: [photo('late')]});
    await vi.waitFor(() => expect(arriving.at(-1)).toBe(false));
    expect(fake.downloads).toBe(1);
  });

  it('stops waiting for messages when WhatsApp says nothing or disconnects', async () => {
    await client.start();
    connect();
    await vi.waitFor(() => expect(arriving).toEqual([true, false]));
    connect();
    expect(client.isArriving()).toBe(true);
    vi.useFakeTimers();
    fake.sockets[0]!.end({output: {statusCode: 428}});
    expect(client.isArriving()).toBe(false);
  });

  const list = () => contacts.map((c) => [c.id, c.name, c.lid]);

  it('loads missing names from the address book by itself', async () => {
    await client.start();
    const nameless = [photo('a'), photo('b', {remoteJid: LID})];
    emit('messaging-history.set', {messages: nameless.map((m) => ({...m, pushName: undefined}))});
    expect(list()).toContainEqual([LID, '83746529103847', undefined]);
    fake.addressBook = [{id: ADA, name: 'Ada Saved'}];
    fake.lidByPhone = {[ADA]: LID};
    connect();
    emit('connection.update', {receivedPendingNotifications: true});
    // The chat under a private id turns out to be hers too.
    await vi.waitFor(() => expect(list()).toEqual([[ADA, 'Ada Saved', LID]]));
    expect(fake.lookups).toEqual([[ADA]]);
  });

  it('refreshes contacts, including people without a chat', async () => {
    await client.start();
    await expect(client.refreshContacts()).rejects.toThrow(/not connected/);
    connect();
    await expect(client.refreshContacts()).rejects.toThrow(/did not send any names/);
    fake.addressBook = [
      {id: ADA, name: 'Ada Saved', lid: LID},
      {id: '15552220002@s.whatsapp.net', name: 'Grace'},
    ];
    expect(await client.refreshContacts()).toBe(2);
    expect(list()).toEqual([
      [ADA, 'Ada Saved', LID],
      ['15552220002@s.whatsapp.net', 'Grace', undefined],
    ]);
    // Everyone has a name, so there is nothing to look up.
    expect(fake.lookups).toEqual([]);
  });

  it('uses the phone number list that comes with the history', async () => {
    await client.start();
    emit('messaging-history.set', {messages: [photo('a', {remoteJid: LID})]});
    fake.lidByPhone = {[ADA]: LID, '15553330003@s.whatsapp.net': '555@lid'};
    fake.config!.shouldSyncHistoryMessage({directPath: '/history'});
    await vi.waitFor(() => expect(list()).toEqual([[ADA, 'Ada', LID]]));
    // A listed person appears, under their number, only once they have a chat.
    emit('messages.upsert', {messages: [photo('c', {remoteJid: '555@lid'})]});
    expect(contacts.find((c) => c.lid === '555@lid')?.id).toBe('15553330003@s.whatsapp.net');
  });

  it('refuses to sync into a missing folder', async () => {
    saveSettings({...loadSettings(), rootFolder: path.join(root, 'unplugged')});
    await client.start();
    await expect(engine.syncContact(ADA, 'Ada')).rejects.toThrow(/sync folder is missing/);
    expect(fs.existsSync(path.join(root, 'unplugged'))).toBe(false);
  });

  it('recovers settings from the backup when the file is damaged', () => {
    const file = path.join(path.dirname(authDir()), 'settings.json');
    saveSettings(loadSettings());
    fs.writeFileSync(file, '{"rootFolder":"/x","conta');
    resetSettingsCacheForTests();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(loadSettings().contacts[ADA]).toBeTruthy();
    log.mockRestore();
    expect(fs.existsSync(path.join(path.dirname(file), 'settings.damaged.json'))).toBe(true);
  });
});
