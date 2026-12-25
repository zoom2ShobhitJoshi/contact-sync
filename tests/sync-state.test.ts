import {describe, expect, it} from 'vitest';
import {
  defaultSettings,
  effectiveStartTimestampMs,
  ensureContactState,
  filterContacts,
  contactFolder,
  markDownloaded,
  moveContactState,
  needsStartDate,
  wasDownloaded,
} from '../shared/sync-state';

describe('sync state', () => {
  it('requires a start date on the first sync for a contact', () => {
    const settings = defaultSettings();
    expect(needsStartDate(settings, 'c1')).toBe(true);
    const withContact = ensureContactState(settings, 'c1', 'Ada', '2024-01-01');
    expect(needsStartDate(withContact, 'c1')).toBe(false);
    expect(withContact.lastContactId).toBe('c1');
  });

  it('remembers downloads per contact and skips duplicates', () => {
    let settings = ensureContactState(defaultSettings(), 'c1', 'Ada', '2024-01-01');
    settings = markDownloaded(settings, 'c1', 'msg-1', 1_700_000_000_000);
    expect(wasDownloaded(settings, 'c1', 'msg-1')).toBe(true);
    expect(wasDownloaded(settings, 'c1', 'msg-2')).toBe(false);
    expect(settings.contacts.c1.lastMessageTimestamp).toBe(1_700_000_000_000);
  });

  it('keeps separate folders/state when switching contacts', () => {
    let settings = ensureContactState(defaultSettings(), 'c1', 'Ada', '2024-01-01');
    settings = markDownloaded(settings, 'c1', 'msg-a', 100);
    settings = ensureContactState(settings, 'c2', 'Grace', '2024-02-01');
    expect(needsStartDate(settings, 'c2')).toBe(false);
    expect(wasDownloaded(settings, 'c1', 'msg-a')).toBe(true);
    expect(wasDownloaded(settings, 'c2', 'msg-a')).toBe(false);
    expect(settings.lastContactId).toBe('c2');
  });

  it('resumes after the last message timestamp on later runs', () => {
    let settings = ensureContactState(defaultSettings(), 'c1', 'Ada', '2024-06-15');
    settings = markDownloaded(settings, 'c1', 'msg-1', 1_000);
    const ts = effectiveStartTimestampMs(settings.contacts.c1);
    expect(ts).toBe(1_001);
  });

  it('gives two people with the same name separate folders', () => {
    let settings = ensureContactState(defaultSettings(), '1@s.whatsapp.net', 'Mum', '2024-01-01');
    settings = ensureContactState(settings, '2@s.whatsapp.net', 'mum', '2024-01-01');
    expect(contactFolder(settings, '1@s.whatsapp.net', 'Mum')).toBe('Mum');
    expect(contactFolder(settings, '2@s.whatsapp.net', 'mum')).toBe('mum (2)');
  });

  it('keeps the folder when a contact is renamed, including older saved state', () => {
    let settings = ensureContactState(defaultSettings(), 'c1', 'Ada', '2024-01-01');
    delete settings.contacts.c1.folderName;
    settings = ensureContactState(settings, 'c1', 'Ada Lovelace', '2024-01-01');
    expect(settings.contacts.c1).toMatchObject({contactName: 'Ada Lovelace', folderName: 'Ada'});
  });

  it('merges history when two ids turn out to be one person', () => {
    let settings = ensureContactState(defaultSettings(), 'pn', 'Ada', '2024-05-01');
    settings = markDownloaded(settings, 'pn', 'a', 1);
    settings = ensureContactState(settings, 'lid', 'Ada', '2024-02-01');
    settings = markDownloaded(settings, 'lid', 'b', 2);
    settings = moveContactState(settings, 'lid', 'pn');
    expect(Object.keys(settings.contacts)).toEqual(['pn']);
    expect(settings.lastContactId).toBe('pn');
    expect(settings.contacts.pn).toMatchObject({
      contactId: 'pn',
      folderName: 'Ada',
      startDateIso: '2024-02-01',
      downloadedIds: ['a', 'b'],
    });
    expect(moveContactState(settings, 'lid', 'pn')).toBe(settings);
  });

  it('filters contacts by name or phone for the dropdown search', () => {
    const list = filterContacts(
      [
        {id: '1', name: 'Ada Lovelace', phone: '1555'},
        {id: '2', name: 'Grace Hopper', phone: '1999'},
      ],
      'hop',
    );
    expect(list.map((c) => c.name)).toEqual(['Grace Hopper']);
  });
});
