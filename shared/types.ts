export type MediaKind = 'photos' | 'videos' | 'documents' | 'audio';

export type ConnectionStatus =
  | 'disconnected'
  | 'qr'
  | 'connecting'
  | 'ready'
  | 'logged_out';

export interface ContactInfo {
  id: string;
  name: string;
  phone?: string;
  /** WhatsApp's private id for the same person, once known. */
  lid?: string;
  /** `saved` is the user's own address-book name; `profile` is what the contact chose. */
  nameSource?: 'saved' | 'profile';
}

export interface SyncFailure {
  messageId: string;
  fileName: string;
  kind: MediaKind;
  error: string;
  failedAtIso: string;
}

export interface ContactSyncState {
  contactId: string;
  contactName: string;
  /** Fixed once chosen, so renaming a contact never splits their files. */
  folderName?: string;
  startDateIso: string;
  lastSyncedAtIso?: string;
  lastMessageTimestamp?: number;
  downloadedIds: string[];
  /** Media that failed to download; kept until a retry succeeds. */
  failures?: SyncFailure[];
}

export interface AppSettings {
  rootFolder: string | null;
  lastContactId: string | null;
  contacts: Record<string, ContactSyncState>;
}

export interface SyncProgress {
  status: 'idle' | 'running' | 'done' | 'error';
  contactId?: string;
  contactName?: string;
  /** Media since the start date; older media is not counted. */
  scanned: number;
  downloaded: number;
  /** Media that an earlier sync already saved. */
  skipped: number;
  failed: number;
  currentFile?: string;
  message?: string;
  error?: string;
  /** Per-file failures for the active contact (persisted across runs). */
  failures?: SyncFailure[];
}

export interface MediaCandidate {
  messageId: string;
  timestampMs: number;
  kind: MediaKind;
  fileName: string;
  mimeType?: string;
}

export interface ClassifyInput {
  messageType:
    | 'image'
    | 'video'
    | 'audio'
    | 'document'
    | 'sticker'
    | 'unknown';
  mimeType?: string;
  fileName?: string;
  isGif?: boolean;
  isVoiceNote?: boolean;
}
