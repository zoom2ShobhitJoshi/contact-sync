/**
 * Normalize WhatsApp JIDs: lower case, no device suffix (`:12`), and the legacy
 * `@c.us` host rewritten to `@s.whatsapp.net`.
 */
export function normalizeJid(jid: string | null | undefined): string {
  if (!jid) {
    return '';
  }
  const [user = '', host] = jid.trim().toLowerCase().split('@');
  const bareUser = user.split(':')[0] ?? '';
  if (host === undefined) {
    return bareUser;
  }
  return `${bareUser}@${host === 'c.us' ? 's.whatsapp.net' : host}`;
}

export function jidUser(jid: string | null | undefined): string {
  return normalizeJid(jid).split('@')[0] ?? '';
}

/** LIDs are private ids; their digits are unrelated to the phone number. */
export function isLid(jid: string | null | undefined): boolean {
  return normalizeJid(jid).endsWith('@lid');
}

export function isPhoneJid(jid: string | null | undefined): boolean {
  return normalizeJid(jid).endsWith('@s.whatsapp.net');
}

/**
 * True when two JIDs are the same address. A phone JID and a LID never match
 * here: only WhatsApp can say which LID belongs to which phone number.
 */
export function jidsMatch(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const left = normalizeJid(a);
  return left !== '' && left === normalizeJid(b);
}

/** False for raw ids and bare numbers standing in for a missing name. */
export function isRealName(name: string, id: string): boolean {
  const trimmed = name.trim();
  return (
    trimmed !== '' &&
    !/@(s\.whatsapp\.net|lid|c\.us)$/i.test(trimmed) &&
    trimmed.replace(/[\s+()-]/g, '') !== jidUser(id)
  );
}

/** What to call someone on screen: a name, else their number, never a raw id. */
export function contactLabel(name: string, id: string): string {
  if (isRealName(name, id)) {
    return name;
  }
  return isLid(id) ? 'Unnamed contact' : `+${jidUser(id)}`;
}
