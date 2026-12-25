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
  history: null as null | ((key: {id: string}, ts: number) => void),
}));

vi.mock('@whiskeysockets/baileys', () => ({
  default: () => {
    const ev = new EventEmitter();
    const end = (error: unknown) =>
      ev.emit('connection.update', {connection: 'close', lastDisconnect: {error}});
    const sock = {
      ev,
      end,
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
  downloadMediaMessage: async () => {
    fake.downloads += 1;
    await new Promise((r) => setTimeout(r, 5));
    if (fake.stall) {
      return new Readable({read() {}});
    }
    return Readable.from([Buffer.from('da'), Buffer.from('ta')]);
  },
  fetchLatestBaileysVersion: async () => ({version: [1]}),
  makeCacheableSignalKeyStore: (keys: unknown) => keys,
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
  let last: SyncProgress;
  let contacts: ContactInfo[];

  beforeEach(() => {
    root = path.join(path.dirname(authDir()), 'case');
    fs.mkdirSync(root, {recursive: true});
    setCacheRootForTests(path.join(root, 'cache'));
    fake.sockets.length = 0;
    fake.downloads = 0;
    fake.stall = false;
    fake.history = null;
    contacts = [];
    statuses = [];
    progress = [];
    client = new WhatsAppClient({
      onStatus: (s) => statuses.push(s),
      onQr: () => {},
      onContacts: (list) => (contacts = list),
      onMessage: (m) => void engine.handleLiveMessage(m),
      onError: () => {},
      onAlias: (lid, phoneId) => engine.handleAlias(lid, phoneId),
    });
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
