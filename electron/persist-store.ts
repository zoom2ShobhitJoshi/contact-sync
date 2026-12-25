import fs from 'node:fs';
import path from 'node:path';
import type {WAMessage} from '@whiskeysockets/baileys';
import {app} from 'electron';
import type {ContactInfo} from '../shared/types.js';
import {normalizeJid} from '../shared/jids.js';
import {writeFileAtomic} from './atomic-file.js';
import {fromStoredMedia, messageTimestampMs, toStoredMedia} from './message-content.js';

const MAX_MESSAGES_PER_CHAT = 8_000;

interface MessageFile {
  jid: string;
  messages: WAMessage[];
}

let cacheRootOverride: string | null = null;

/** Test helper — point cache at a temp folder without Electron. */
export function setCacheRootForTests(root: string | null): void {
  cacheRootOverride = root;
}

function dataRoot(): string {
  if (cacheRootOverride) {
    return cacheRootOverride;
  }
  return path.join(app.getPath('userData'), 'wa-cache');
}

function contactsPath(): string {
  return path.join(dataRoot(), 'contacts.json');
}

function messagesDir(): string {
  return path.join(dataRoot(), 'messages');
}

function safeFileName(jid: string): string {
  return normalizeJid(jid).replace(/[^a-z0-9._-]+/gi, '_');
}

export function loadPersistedContacts(): ContactInfo[] {
  const file = contactsPath();
  if (!fs.existsSync(file)) {
    return [];
  }
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as ContactInfo[];
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export function savePersistedContacts(contacts: ContactInfo[]): void {
  writeFileAtomic(contactsPath(), JSON.stringify(contacts, null, 2));
}

export function loadPersistedMessages(jid: string): WAMessage[] {
  const file = path.join(messagesDir(), `${safeFileName(jid)}.json`);
  if (!fs.existsSync(file)) {
    return [];
  }
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as MessageFile | WAMessage[];
    const messages = Array.isArray(raw) ? raw : raw.messages;
    return Array.isArray(messages) ? messages.map(fromStoredMedia) : [];
  } catch {
    return [];
  }
}

/** Saves only downloadable media references; message text is never written. */
export function savePersistedMessages(jid: string, messages: WAMessage[]): void {
  const dir = messagesDir();
  const file = path.join(dir, `${safeFileName(jid)}.json`);
  const media = messages
    .map(toStoredMedia)
    .filter((m): m is WAMessage => m !== null)
    // History arrives out of order; sort so the limit drops the oldest.
    .sort((a, b) => messageTimestampMs(a) - messageTimestampMs(b))
    .slice(-MAX_MESSAGES_PER_CHAT);
  if (media.length === 0 && !fs.existsSync(file)) {
    return;
  }
  const payload: MessageFile = {jid: normalizeJid(jid), messages: media};
  writeFileAtomic(file, JSON.stringify(payload));
}

export function deletePersistedMessages(jid: string): void {
  fs.rmSync(path.join(messagesDir(), `${safeFileName(jid)}.json`), {force: true});
}

/** Loads every cached chat file as [jid, messages]. */
export function loadAllPersistedMessageChats(): Array<{jid: string; messages: WAMessage[]}> {
  const dir = messagesDir();
  if (!fs.existsSync(dir)) {
    return [];
  }
  const out: Array<{jid: string; messages: WAMessage[]}> = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) {
      continue;
    }
    const file = path.join(dir, name);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as MessageFile | WAMessage[];
      if (Array.isArray(raw)) {
        out.push({
          jid: name.replace(/\.json$/, ''),
          messages: raw.map(fromStoredMedia),
        });
      } else if (raw?.jid && Array.isArray(raw.messages)) {
        out.push({
          jid: normalizeJid(raw.jid),
          messages: raw.messages.map(fromStoredMedia),
        });
      }
    } catch {
      // skip corrupt files
    }
  }
  return out;
}
