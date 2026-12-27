import {describe, expect, it} from 'vitest';
import {annotateContactsForPicker} from '../shared/contact-session';
import {contactLabel, jidsMatch, normalizeJid} from '../shared/jids';
import {defaultSettings} from '../shared/sync-state';

describe('jidsMatch', () => {
  it('matches identical jids', () => {
    expect(jidsMatch('1555@s.whatsapp.net', '1555@s.whatsapp.net')).toBe(true);
  });

  it('matches the legacy phone host', () => {
    expect(jidsMatch('15551234567@s.whatsapp.net', '15551234567@c.us')).toBe(true);
  });

  it('never treats equal digits in a private id as the same person', () => {
    expect(jidsMatch('15551234567@s.whatsapp.net', '15551234567@lid')).toBe(false);
  });

  it('matches device-suffixed users', () => {
    expect(jidsMatch('1555:12@s.whatsapp.net', '1555@s.whatsapp.net')).toBe(true);
  });

  it('does not match different people', () => {
    expect(jidsMatch('111@s.whatsapp.net', '222@s.whatsapp.net')).toBe(false);
  });

  it('normalizes case and whitespace', () => {
    expect(normalizeJid(' 1555@S.WhatsApp.Net ')).toBe('1555@s.whatsapp.net');
  });
});

describe('names on screen', () => {
  it('never shows a raw private id', () => {
    expect(contactLabel('83746529103847', '83746529103847@lid')).toBe('Unnamed contact');
    expect(contactLabel('15551110001', '15551110001@s.whatsapp.net')).toBe('+15551110001');
    expect(contactLabel('Ada', '83746529103847@lid')).toBe('Ada');
  });

  it('lists named people first and unnamed ones last', () => {
    const people = [
      {id: '1@lid', name: '1'},
      {id: '15551110001@s.whatsapp.net', name: '15551110001'},
      {id: '2@lid', name: 'Zoe'},
    ];
    expect(annotateContactsForPicker(people, defaultSettings()).map((c) => c.id)).toEqual([
      '2@lid',
      '15551110001@s.whatsapp.net',
      '1@lid',
    ]);
  });
});
