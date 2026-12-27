import {isLid, isRealName, jidsMatch, jidUser, normalizeJid} from './jids.js';
import type {AppSettings, ContactInfo, ContactSyncState} from './types.js';
import {ensureContactState, filterContacts, needsStartDate} from './sync-state.js';

/** Whether a picker contact already has sync state on this computer. */
export type ContactSyncKind = 'synced' | 'new';

export interface PickerContact extends ContactInfo {
  syncKind: ContactSyncKind;
}

/** Find saved sync state even when the id is written differently. */
export function findContactSyncState(
  settings: AppSettings,
  contactId: string,
): ContactSyncState | undefined {
  const direct = settings.contacts[contactId];
  if (direct?.startDateIso) {
    return direct;
  }
  for (const state of Object.values(settings.contacts)) {
    if (jidsMatch(state.contactId, contactId) && state.startDateIso) {
      return state;
    }
  }
  return direct;
}

/**
 * Synced = already hydrated / has a saved start date (resume).
 * New = never synced here yet (needs a start date before Start sync).
 */
export function contactSyncKind(
  settings: AppSettings,
  contactId: string,
): ContactSyncKind {
  const state = findContactSyncState(settings, contactId);
  return state?.startDateIso ? 'synced' : 'new';
}

/** Tag and sort contacts: synced people first, and people without a name last. */
export function annotateContactsForPicker(
  contacts: ContactInfo[],
  settings: AppSettings,
): PickerContact[] {
  return contacts
    .map((contact) => ({
      ...contact,
      syncKind: contactSyncKind(settings, contact.id),
    }))
    .sort((a, b) => {
      if (a.syncKind !== b.syncKind) {
        return a.syncKind === 'synced' ? -1 : 1;
      }
      const rank = (c: ContactInfo) =>
        isRealName(c.name, c.id) ? 0 : isLid(c.id) ? 2 : 1;
      return rank(a) - rank(b) || a.name.localeCompare(b.name);
    });
}

/**
 * Merge live WhatsApp contacts with contacts remembered from prior syncs /
 * disk cache so the second launch still has a usable dropdown.
 */
export function mergeKnownContacts(
  liveContacts: ContactInfo[],
  savedContactStates: Record<string, ContactSyncState>,
  cachedContacts: ContactInfo[] = [],
): ContactInfo[] {
  const byId = new Map<string, ContactInfo>();

  const put = (contact: ContactInfo) => {
    const id = normalizeJid(contact.id);
    if (!id) {
      return;
    }
    const prev = byId.get(id);
    byId.set(id, {
      id,
      name: contact.name?.trim() || prev?.name || id.replace(/@.*/, ''),
      phone: contact.phone || prev?.phone || (isLid(id) ? undefined : jidUser(id)),
      ...(contact.lid || prev?.lid ? {lid: contact.lid ?? prev?.lid} : {}),
    });
  };

  for (const c of cachedContacts) {
    put(c);
  }
  for (const state of Object.values(savedContactStates)) {
    put({
      id: state.contactId,
      name: state.contactName,
    });
  }
  for (const c of liveContacts) {
    put(c);
  }

  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Search helper used by the contact dropdown. */
export function searchContactsForPicker(
  contacts: ContactInfo[],
  query: string,
): ContactInfo[] {
  return filterContacts(contacts, query);
}

/**
 * Second-run flow: user picks a contact that may be new or previously synced.
 */
export function beginSyncForSelectedContact(
  settings: AppSettings,
  contact: ContactInfo,
  startDateIso?: string,
): {settings: AppSettings; requiresStartDate: boolean} {
  const requiresStartDate = needsStartDate(settings, contact.id);
  if (requiresStartDate) {
    if (!startDateIso) {
      throw new Error('Pick a start date for the first sync with this contact');
    }
    return {
      settings: ensureContactState(
        settings,
        contact.id,
        contact.name,
        startDateIso,
      ),
      requiresStartDate: true,
    };
  }
  const existing = settings.contacts[contact.id]!;
  return {
    settings: ensureContactState(
      settings,
      contact.id,
      contact.name,
      existing.startDateIso,
    ),
    requiresStartDate: false,
  };
}

export function emptyHistoryMessage(): string {
  return (
    'No messages found for this contact yet. Keep Contact Sync open, open the chat on your phone so WhatsApp syncs history, then tap Start sync again.'
  );
}
