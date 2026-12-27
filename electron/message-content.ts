import type {proto, WAMessage} from '@whiskeysockets/baileys';

export function unwrapMessage(message?: proto.IMessage | null): proto.IMessage | null {
  if (!message) {
    return null;
  }
  if (message.ephemeralMessage?.message) {
    return unwrapMessage(message.ephemeralMessage.message);
  }
  if (message.viewOnceMessage?.message) {
    return unwrapMessage(message.viewOnceMessage.message);
  }
  if (message.viewOnceMessageV2?.message) {
    return unwrapMessage(message.viewOnceMessageV2.message);
  }
  if (message.viewOnceMessageV2Extension?.message) {
    return unwrapMessage(message.viewOnceMessageV2Extension.message);
  }
  if (message.documentWithCaptionMessage?.message) {
    return unwrapMessage(message.documentWithCaptionMessage.message);
  }
  // Files sent together as a group.
  if (message.associatedChildMessage?.message) {
    return unwrapMessage(message.associatedChildMessage.message);
  }
  return message;
}

const MEDIA_TYPES = [
  'imageMessage',
  'stickerMessage',
  'videoMessage',
  'ptvMessage',
  'audioMessage',
  'documentMessage',
] as const;

const BYTE_FIELDS = ['mediaKey', 'fileSha256', 'fileEncSha256'];
const NUMBER_FIELDS = ['fileLength', 'mediaKeyTimestamp'];
const PLAIN_FIELDS = ['url', 'directPath', 'mimetype', 'fileName', 'gifPlayback', 'ptt'];

/**
 * Reduces a message to what is needed to download its media later.
 * Returns null for anything without media, and drops captions, quoted text and
 * thumbnails, so conversation text never reaches the disk cache.
 */
export function toStoredMedia(msg: WAMessage): WAMessage | null {
  const content = unwrapMessage(msg.message);
  const type = MEDIA_TYPES.find((t) => content?.[t]);
  if (!content || !type) {
    return null;
  }
  const media = content[type] as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  for (const field of PLAIN_FIELDS) {
    if (media[field] != null) kept[field] = media[field];
  }
  for (const field of NUMBER_FIELDS) {
    if (media[field] != null) kept[field] = Number(media[field]);
  }
  for (const field of BYTE_FIELDS) {
    const value = media[field];
    if (value != null) {
      kept[field] =
        typeof value === 'string'
          ? value
          : Buffer.from(value as Uint8Array).toString('base64');
    }
  }
  return {
    key: msg.key,
    messageTimestamp: Number(msg.messageTimestamp ?? 0),
    message: {[type]: kept},
  } as WAMessage;
}

/** Restores the binary fields that were stored as base64. */
export function fromStoredMedia(msg: WAMessage): WAMessage {
  const content = unwrapMessage(msg.message);
  for (const type of MEDIA_TYPES) {
    const media = content?.[type] as Record<string, unknown> | null | undefined;
    if (!media) continue;
    for (const field of BYTE_FIELDS) {
      const value = media[field];
      if (typeof value === 'string') {
        media[field] = Buffer.from(value, 'base64');
      }
    }
  }
  return msg;
}

/** True when the message holds everything needed to fetch its media. */
export function hasDownloadableMedia(msg: WAMessage): boolean {
  const content = unwrapMessage(msg.message);
  return MEDIA_TYPES.some((type) => {
    const media = content?.[type];
    return Boolean(media?.mediaKey?.length && (media.url || media.directPath));
  });
}

export function messageTimestampMs(msg: WAMessage): number {
  const n = Number(msg.messageTimestamp ?? 0);
  return n > 1e12 ? n : n * 1000;
}
