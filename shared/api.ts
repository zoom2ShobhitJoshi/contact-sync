import type {
  AppSettings,
  ConnectionStatus,
  ContactInfo,
  SyncProgress,
} from './types.js';

export interface MediaSyncApi {
  getSettings: () => Promise<AppSettings>;
  setRootFolder: () => Promise<string | null>;
  getStatus: () => Promise<ConnectionStatus>;
  getQr: () => Promise<string | null>;
  /** Whether WhatsApp is still delivering messages the app has missed. */
  getArriving: () => Promise<boolean>;
  getContacts: () => Promise<ContactInfo[]>;
  getProgress: () => Promise<SyncProgress>;
  startWhatsApp: () => Promise<void>;
  /** Loads the address book again; resolves to the number of names in it. */
  refreshContacts: () => Promise<number>;
  logout: () => Promise<void>;
  syncContact: (payload: {
    contactId: string;
    contactName: string;
    startDateIso?: string;
  }) => Promise<void>;
  retryFailed: (payload: {
    contactId: string;
    contactName: string;
  }) => Promise<void>;
  /** Stops the sync or live download in progress. */
  cancelSync: () => Promise<void>;
  onStatus: (cb: (status: ConnectionStatus) => void) => () => void;
  onQr: (cb: (dataUrl: string | null) => void) => () => void;
  onArriving: (cb: (arriving: boolean) => void) => () => void;
  onContacts: (cb: (contacts: ContactInfo[]) => void) => () => void;
  onProgress: (cb: (progress: SyncProgress) => void) => () => void;
  onSettings: (cb: (settings: AppSettings) => void) => () => void;
}
