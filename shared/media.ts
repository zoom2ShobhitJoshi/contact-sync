import type {ClassifyInput, MediaKind} from './types.js';

const IMAGE_EXT = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.bmp',
  '.heic',
  '.heif',
  '.tif',
  '.tiff',
]);

const VIDEO_EXT = new Set([
  '.mp4',
  '.mov',
  '.mkv',
  '.avi',
  '.webm',
  '.3gp',
  '.m4v',
]);

const AUDIO_EXT = new Set([
  '.ogg',
  '.opus',
  '.mp3',
  '.m4a',
  '.wav',
  '.aac',
  '.flac',
]);

function extensionOf(fileName?: string): string {
  if (!fileName) {
    return '';
  }
  const i = fileName.lastIndexOf('.');
  if (i < 0) {
    return '';
  }
  return fileName.slice(i).toLowerCase();
}

function mimeMajor(mimeType?: string): string {
  if (!mimeType) {
    return '';
  }
  return mimeType.split('/')[0]?.toLowerCase() ?? '';
}

/**
 * Maps a WhatsApp media message to a local subfolder kind.
 * GIFs (including video-as-GIF) go to photos with stickers and still images.
 */
export function classifyMedia(input: ClassifyInput): MediaKind | null {
  const {messageType, mimeType, fileName, isGif, isVoiceNote} = input;
  const ext = extensionOf(fileName);
  const major = mimeMajor(mimeType);

  if (messageType === 'sticker') {
    return 'photos';
  }

  if (messageType === 'image' || isGif) {
    return 'photos';
  }

  if (messageType === 'video') {
    if (isGif || mimeType === 'image/gif') {
      return 'photos';
    }
    return 'videos';
  }

  if (messageType === 'audio' || isVoiceNote) {
    return 'audio';
  }

  if (messageType === 'document') {
    if (major === 'image' || IMAGE_EXT.has(ext) || mimeType === 'image/gif') {
      return 'photos';
    }
    if (major === 'video' || VIDEO_EXT.has(ext)) {
      return 'videos';
    }
    if (major === 'audio' || AUDIO_EXT.has(ext)) {
      return 'audio';
    }
    return 'documents';
  }

  if (major === 'image' || IMAGE_EXT.has(ext)) {
    return 'photos';
  }
  if (major === 'video' || VIDEO_EXT.has(ext)) {
    return 'videos';
  }
  if (major === 'audio' || AUDIO_EXT.has(ext)) {
    return 'audio';
  }

  return null;
}

/** Prefer WhatsApp's original file name; fall back only when absent. */
export function resolveFileName(
  originalName: string | undefined,
  kind: MediaKind,
  messageId: string,
  mimeType?: string,
): string {
  const trimmed = originalName?.trim();
  if (trimmed) {
    return sanitizeFileName(trimmed);
  }

  const ext = defaultExtension(kind, mimeType);
  return sanitizeFileName(`${messageId}${ext}`);
}

const RESERVED_WINDOWS_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
/** Most file systems allow 255 bytes; leave room for " (12)" and ".part". */
const MAX_NAME_BYTES = 230;

/** Makes a name that is valid as a file or folder on macOS, Windows and Linux. */
export function sanitizeFileName(name: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '_')
    .replace(/[. ]+$/, '');
  const safe = RESERVED_WINDOWS_NAME.test(cleaned) ? `_${cleaned}` : cleaned;
  return limitNameLength(safe || '_');
}

function limitNameLength(name: string): string {
  const bytes = (text: string) => new TextEncoder().encode(text).length;
  if (bytes(name) <= MAX_NAME_BYTES) {
    return name;
  }
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
  const stem = [...name.slice(0, name.length - ext.length)];
  while (stem.length > 1 && bytes(stem.join('') + ext) > MAX_NAME_BYTES) {
    stem.pop();
  }
  return stem.join('') + ext;
}

const EXTENSION_BY_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'video/mp4': '.mp4',
  'video/3gpp': '.3gp',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/amr': '.amr',
  'audio/wav': '.wav',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'text/plain': '.txt',
  'application/msword': '.doc',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
};

function defaultExtension(kind: MediaKind, mimeType?: string): string {
  // Types often carry parameters, e.g. "audio/ogg; codecs=opus".
  const mime = mimeType?.split(';')[0]?.trim().toLowerCase() ?? '';
  const known = EXTENSION_BY_MIME[mime];
  if (known) {
    return known;
  }
  switch (kind) {
    case 'photos':
      return '.jpg';
    case 'videos':
      return '.mp4';
    case 'audio':
      return '.ogg';
    case 'documents':
      return '.bin';
  }
}

export function isReceivedOnOrAfter(
  messageTimestampMs: number,
  startDateIso: string,
): boolean {
  const start = startOfLocalDayMs(startDateIso);
  return messageTimestampMs >= start;
}

/** Interprets YYYY-MM-DD as local midnight. */
export function startOfLocalDayMs(dateIso: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateIso);
  if (!match) {
    throw new Error(`Invalid start date: ${dateIso}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return new Date(year, month - 1, day, 0, 0, 0, 0).getTime();
}
