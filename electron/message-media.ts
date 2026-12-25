import type {WAMessage} from '@whiskeysockets/baileys';
import {classifyMedia, resolveFileName} from '../shared/media.js';
import type {ClassifyInput, MediaCandidate, MediaKind} from '../shared/types.js';
import {messageTimestampMs, unwrapMessage} from './message-content.js';

export function extractMediaCandidate(msg: WAMessage): MediaCandidate | null {
  const content = unwrapMessage(msg.message);
  if (!content) {
    return null;
  }

  const messageId = msg.key.id;
  if (!messageId) {
    return null;
  }

  let input: ClassifyInput | null = null;
  let fileName: string | undefined;
  let mimeType: string | undefined;

  if (content.imageMessage) {
    mimeType = content.imageMessage.mimetype ?? undefined;
    fileName =
      (content.imageMessage as {fileName?: string | null}).fileName ?? undefined;
    input = {
      messageType: 'image',
      mimeType,
      fileName,
      isGif: mimeType === 'image/gif',
    };
  } else if (content.stickerMessage) {
    mimeType = content.stickerMessage.mimetype ?? 'image/webp';
    input = {messageType: 'sticker', mimeType};
  } else if (content.videoMessage || content.ptvMessage) {
    // ptvMessage is a round video note.
    const video = (content.videoMessage ?? content.ptvMessage)!;
    mimeType = video.mimetype ?? undefined;
    fileName = (video as {fileName?: string | null}).fileName ?? undefined;
    input = {
      messageType: 'video',
      mimeType,
      fileName,
      isGif: Boolean(video.gifPlayback),
    };
  } else if (content.audioMessage) {
    mimeType = content.audioMessage.mimetype ?? undefined;
    input = {
      messageType: 'audio',
      mimeType,
      isVoiceNote: Boolean(content.audioMessage.ptt),
    };
  } else if (content.documentMessage) {
    mimeType = content.documentMessage.mimetype ?? undefined;
    fileName = content.documentMessage.fileName ?? undefined;
    input = {
      messageType: 'document',
      mimeType,
      fileName,
    };
  }

  if (!input) {
    return null;
  }

  const kind = classifyMedia(input);
  if (!kind) {
    return null;
  }

  return {
    messageId,
    timestampMs: messageTimestampMs(msg),
    kind,
    fileName: resolveFileName(fileName, kind, messageId, mimeType),
    mimeType,
  };
}

export function kindLabel(kind: MediaKind): string {
  return kind;
}
