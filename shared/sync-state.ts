import type {
  AppSettings,
  ContactSyncState,
  SyncFailure,
  SyncProgress,
} from './types.js';
import {jidUser} from './jids.js';
import {contactFolderName} from './paths.js';

export function defaultSettings(): AppSettings {
  return {
    rootFolder: null,
    lastContactId: null,
    contacts: {},
  };
}

export function defaultProgress(): SyncProgress {
  return {
    status: 'idle',
    scanned: 0,
    downloaded: 0,
    skipped: 0,
    failed: 0,
    failures: [],
  };
}

export function getContactState(
  settings: AppSettings,
  contactId: string,
): ContactSyncState | undefined {
  return settings.contacts[contactId];
}

export function needsStartDate(settings: AppSettings, contactId: string): boolean {
  const state = settings.contacts[contactId];
  return !state?.startDateIso;
}

/**
 * Folder for a contact: the stored one, or a new one that no other contact uses.
 */
export function contactFolder(
  settings: AppSettings,
  contactId: string,
  contactName: string,
): string {
  const existing = settings.contacts[contactId];
  if (existing?.folderName) {
    return existing.folderName;
  }
  // State from older versions has no folderName; its files are under contactName.
  const base = contactFolderName(existing?.contactName ?? contactName, contactId);
  const taken = Object.values(settings.contacts).some((other) => {
    if (other.contactId === contactId) {
      return false;
    }
    const folder =
      other.folderName ??
      (existing ? undefined : contactFolderName(other.contactName, other.contactId));
    return folder?.toLowerCase() === base.toLowerCase();
  });
  return taken ? contactFolderName(`${base} (${jidUser(contactId)})`, contactId) : base;
}

export function setStartDate(
  settings: AppSettings,
  contactId: string,
  startDateIso: string,
): AppSettings {
  const existing = settings.contacts[contactId];
  if (!existing) {
    return settings;
  }
  return {
    ...settings,
    contacts: {...settings.contacts, [contactId]: {...existing, startDateIso}},
  };
}

/** Moves sync state to a contact's other id, merging if both have history. */
export function moveContactState(
  settings: AppSettings,
  fromId: string,
  toId: string,
): AppSettings {
  const from = settings.contacts[fromId];
  const lastContactId =
    settings.lastContactId === fromId ? toId : settings.lastContactId;
  if (!from) {
    return lastContactId === settings.lastContactId
      ? settings
      : {...settings, lastContactId};
  }
  const {[fromId]: _moved, ...rest} = settings.contacts;
  const to = rest[toId];
  const downloadedIds = [...new Set([...(to?.downloadedIds ?? []), ...from.downloadedIds])];
  const done = new Set(downloadedIds);
  const failures = new Map(
    [...(from.failures ?? []), ...(to?.failures ?? [])]
      .filter((f) => !done.has(f.messageId))
      .map((f) => [f.messageId, f]),
  );
  const merged: ContactSyncState = {
    ...from,
    ...to,
    contactId: toId,
    folderName: to
      ? contactFolder(settings, toId, to.contactName)
      : contactFolder(settings, fromId, from.contactName),
    startDateIso:
      [from.startDateIso, to?.startDateIso].filter(Boolean).sort()[0] ?? '',
    lastMessageTimestamp:
      Math.max(from.lastMessageTimestamp ?? 0, to?.lastMessageTimestamp ?? 0) ||
      undefined,
    lastSyncedAtIso: [from.lastSyncedAtIso, to?.lastSyncedAtIso]
      .filter(Boolean)
      .sort()
      .at(-1),
    downloadedIds,
    failures: [...failures.values()],
  };
  return {...settings, lastContactId, contacts: {...rest, [toId]: merged}};
}

export function ensureContactState(
  settings: AppSettings,
  contactId: string,
  contactName: string,
  startDateIso: string,
): AppSettings {
  const existing = settings.contacts[contactId];
  const folderName = contactFolder(settings, contactId, contactName);
  const next: ContactSyncState = existing
    ? {
        ...existing,
        contactName,
        folderName,
        startDateIso: existing.startDateIso || startDateIso,
        failures: existing.failures ?? [],
      }
    : {
        contactId,
        contactName,
        folderName,
        startDateIso,
        downloadedIds: [],
        failures: [],
      };

  return {
    ...settings,
    lastContactId: contactId,
    contacts: {
      ...settings.contacts,
      [contactId]: next,
    },
  };
}

export function markDownloaded(
  settings: AppSettings,
  contactId: string,
  messageId: string,
  messageTimestampMs: number,
): AppSettings {
  const existing = settings.contacts[contactId];
  if (!existing) {
    throw new Error(`No sync state for contact ${contactId}`);
  }
  if (existing.downloadedIds.includes(messageId)) {
    return clearFailure(settings, contactId, messageId);
  }

  const downloadedIds = [...existing.downloadedIds, messageId];
  const lastMessageTimestamp = Math.max(
    existing.lastMessageTimestamp ?? 0,
    messageTimestampMs,
  );

  return {
    ...settings,
    contacts: {
      ...settings.contacts,
      [contactId]: {
        ...existing,
        downloadedIds,
        lastMessageTimestamp,
        lastSyncedAtIso: new Date().toISOString(),
        failures: (existing.failures ?? []).filter((f) => f.messageId !== messageId),
      },
    },
  };
}

export function getFailures(settings: AppSettings, contactId: string): SyncFailure[] {
  return settings.contacts[contactId]?.failures ?? [];
}

export function recordFailure(
  settings: AppSettings,
  contactId: string,
  failure: SyncFailure,
): AppSettings {
  const existing = settings.contacts[contactId];
  if (!existing) {
    throw new Error(`No sync state for contact ${contactId}`);
  }
  const others = (existing.failures ?? []).filter((f) => f.messageId !== failure.messageId);
  return {
    ...settings,
    contacts: {
      ...settings.contacts,
      [contactId]: {
        ...existing,
        failures: [...others, failure],
      },
    },
  };
}

export function clearFailure(
  settings: AppSettings,
  contactId: string,
  messageId: string,
): AppSettings {
  const existing = settings.contacts[contactId];
  if (!existing) {
    return settings;
  }
  return {
    ...settings,
    contacts: {
      ...settings.contacts,
      [contactId]: {
        ...existing,
        failures: (existing.failures ?? []).filter((f) => f.messageId !== messageId),
      },
    },
  };
}

export const PHONE_DID_NOT_ANSWER =
  'The link to this file expired and your phone did not answer. Open WhatsApp on your phone, then retry.';

/** Turns raw download errors into short user-facing reasons. */
export function explainSyncError(raw: string): string {
  const text = raw.trim();
  const lower = text.toLowerCase();

  if (text === PHONE_DID_NOT_ANSWER) {
    return text;
  }

  if (lower.includes('enoent')) {
    return 'The sync folder is missing. Reconnect the drive or choose another folder.';
  }

  if (
    /\b(403|404|410)\b/.test(lower) ||
    lower.includes('re-upload') ||
    lower.includes('not found') ||
    lower.includes('no longer available') ||
    lower.includes('media not available') ||
    lower.includes('gone') ||
    lower.includes('expired')
  ) {
    return 'Media is no longer available on WhatsApp or on your phone (often too old or deleted).';
  }

  if (
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('timeout') ||
    lower.includes('network') ||
    lower.includes('socket') ||
    lower.includes('fetch failed')
  ) {
    return 'Network or connection problem — try again.';
  }

  if (lower.includes('enospc') || lower.includes('no space')) {
    return 'Not enough disk space to save this file.';
  }

  if (
    lower.includes('eacces') ||
    lower.includes('eperm') ||
    lower.includes('erofs') ||
    lower.includes('permission')
  ) {
    return 'Permission denied writing to the sync folder.';
  }

  return text || 'Unknown download error';
}

export function wasDownloaded(
  settings: AppSettings,
  contactId: string,
  messageId: string,
): boolean {
  return settings.contacts[contactId]?.downloadedIds.includes(messageId) ?? false;
}

export function effectiveStartTimestampMs(state: ContactSyncState): number {
  if (state.lastMessageTimestamp != null && state.lastMessageTimestamp > 0) {
    // Resume after the last saved message (exclusive of already processed).
    return state.lastMessageTimestamp + 1;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(state.startDateIso);
  if (!match) {
    throw new Error(`Invalid start date: ${state.startDateIso}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return new Date(year, month - 1, day, 0, 0, 0, 0).getTime();
}

export function filterContacts(
  contacts: {id: string; name: string; phone?: string}[],
  query: string,
): {id: string; name: string; phone?: string}[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return contacts.slice().sort((a, b) => a.name.localeCompare(b.name));
  }
  return contacts
    .filter((c) => {
      const hay = `${c.name} ${c.phone ?? ''} ${c.id}`.toLowerCase();
      return hay.includes(q);
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
