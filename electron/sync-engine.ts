import fs from 'node:fs';
import path from 'node:path';
import type {WAMessage} from '@whiskeysockets/baileys';
import {startOfLocalDayMs} from '../shared/media.js';
import {buildMediaPath, uniquePath} from '../shared/paths.js';
import {
  contactFolder,
  defaultProgress,
  ensureContactState,
  explainSyncError,
  getContactState,
  getFailures,
  markDownloaded,
  moveContactState,
  needsStartDate,
  recordFailure,
  setStartDate,
  wasDownloaded,
} from '../shared/sync-state.js';
import type {AppSettings, SyncProgress} from '../shared/types.js';
import {messageTimestampMs} from './message-content.js';
import {extractMediaCandidate} from './message-media.js';
import {loadSettings, saveSettings} from './settings-store.js';
import type {WhatsAppClient} from './whatsapp.js';

/** Stops runaway paging if the phone keeps answering with the same history. */
const MAX_HISTORY_PAGES = 500;

export class SyncEngine {
  private progress: SyncProgress = defaultProgress();
  /** Set while a sync, retry or live download is running. */
  private abort: AbortController | null = null;
  private liveQueue: WAMessage[] = [];
  private pendingAliases: Array<{lid: string; phoneId: string}> = [];

  constructor(
    private readonly client: WhatsAppClient,
    private readonly onProgress: (progress: SyncProgress) => void,
    private readonly onSettings: (settings: AppSettings) => void,
  ) {}

  /** Stops the current work. Unsaved items are picked up by the next sync. */
  cancel(): void {
    this.abort?.abort();
  }

  /** Moves a contact's history to their phone id, once nothing is using it. */
  handleAlias(lid: string, phoneId: string): void {
    this.pendingAliases.push({lid, phoneId});
    if (!this.abort) {
      this.applyAliases();
    }
  }

  async syncContact(
    requestedId: string,
    contactName: string,
    startDateIso?: string,
  ): Promise<void> {
    this.assertIdle();
    const contactId = this.client.canonicalId(requestedId);

    let settings = loadSettings();
    requireRootFolder(settings);
    if (startDateIso) {
      startOfLocalDayMs(startDateIso); // throws on a malformed date
    } else if (needsStartDate(settings, contactId)) {
      throw new Error('Pick a start date for the first sync with this contact');
    }
    settings = ensureContactState(settings, contactId, contactName, startDateIso ?? '');
    if (startDateIso) {
      settings = setStartDate(settings, contactId, startDateIso);
    }
    this.save(settings);

    const startIso = getContactState(settings, contactId)!.startDateIso;
    const startMs = startOfLocalDayMs(startIso);

    await this.run(contactId, contactName, 'Scanning messages…', 'Sync failed', async (signal) => {
      await this.waitForMissedMessages(signal);
      // Give WhatsApp a moment to deliver history after reconnect.
      if (this.client.getMessagesForContact(contactId).length === 0) {
        this.update({message: 'Waiting for WhatsApp chat history…'});
        await sleep(2500, signal);
      }
      if (this.client.getMessagesForContact(contactId).length === 0) {
        return 'No messages found for this contact yet. Keep Contact Sync open, open the chat on your phone so WhatsApp syncs history, then tap Start sync again.';
      }

      const reachedStart = await this.loadHistoryBackTo(contactId, startMs, startIso, signal);

      // More messages can arrive while files download, so look again until none do.
      const checked = new Set<string>();
      for (;;) {
        await this.waitForMissedMessages(signal);
        const messages = this.client
          .getMessagesForContact(contactId)
          .filter((m) => this.client.isFromContact(m, contactId))
          .filter((m) => extractMediaCandidate(m) && !checked.has(m.key.id!))
          .sort((a, b) => messageTimestampMs(a) - messageTimestampMs(b));
        if (messages.length === 0) {
          break;
        }
        for (const msg of messages) {
          signal.throwIfAborted();
          checked.add(msg.key.id!);
          await this.processMessage(msg, contactId, startMs, signal);
        }
      }

      const failed = getFailures(loadSettings(), contactId).length;
      const summary = `Done. Downloaded ${this.progress.downloaded}, already saved ${this.progress.skipped}, failed ${failed}.`;
      return reachedStart
        ? summary
        : `${summary} Your phone did not send older messages, so some media since ${startIso} may be missing. Keep WhatsApp open on your phone and sync again.`;
    });
  }

  /** Retries only previously failed downloads for this contact. */
  async retryFailed(requestedId: string, contactName: string): Promise<void> {
    this.assertIdle();
    const contactId = this.client.canonicalId(requestedId);
    const settings = loadSettings();
    requireRootFolder(settings);
    const failures = getFailures(settings, contactId);
    if (failures.length === 0) {
      throw new Error('No failed items to retry for this contact');
    }

    await this.run(
      contactId,
      contactName,
      `Retrying ${failures.length} failed item(s)…`,
      'Retry failed',
      async (signal) => {
        for (const failure of failures) {
          signal.throwIfAborted();
          const msg = this.client.getMessage(contactId, failure.messageId);
          if (msg && extractMediaCandidate(msg)) {
            await this.downloadCandidate(msg, contactId, signal);
            continue;
          }
          this.save(
            recordFailure(loadSettings(), contactId, {
              ...failure,
              error:
                'Message is not in the local WhatsApp session. Open the chat on your phone, then retry.',
              failedAtIso: new Date().toISOString(),
            }),
          );
          this.updateFailures(contactId, `Still failing: ${failure.fileName}`);
        }
        const remaining = getFailures(loadSettings(), contactId).length;
        return remaining === 0
          ? `Retry complete. All ${this.progress.downloaded} failed item(s) downloaded.`
          : `Retry complete. Downloaded ${this.progress.downloaded}, still failing ${remaining}.`;
      },
    );
  }

  /** Queues a live message; it waits for any sync or download in progress. */
  async handleLiveMessage(msg: WAMessage): Promise<void> {
    this.liveQueue.push(msg);
    await this.drainLiveQueue();
  }

  private assertIdle(): void {
    if (this.abort) {
      throw new Error('A sync is already running');
    }
  }

  /** Runs one sync or retry; `work` returns the closing message. */
  private async run(
    contactId: string,
    contactName: string,
    message: string,
    failedMessage: string,
    work: (signal: AbortSignal) => Promise<string>,
  ): Promise<void> {
    const abort = new AbortController();
    this.abort = abort;
    this.progress = {
      ...defaultProgress(),
      status: 'running',
      contactId,
      contactName,
      message,
    };
    this.updateFailures(contactId, message);

    let end: Partial<SyncProgress>;
    try {
      end = {status: 'done', message: await work(abort.signal)};
    } catch (err) {
      end = abort.signal.aborted
        ? {status: 'done', message: `Stopped. Downloaded ${this.progress.downloaded}. Sync again to continue.`}
        : {status: 'error', message: failedMessage, error: errorText(err)};
    } finally {
      this.release();
    }
    const failures = getFailures(loadSettings(), this.client.canonicalId(contactId));
    this.update({...end, currentFile: undefined, failures, failed: failures.length});
    void this.drainLiveQueue();
  }

  private release(): void {
    this.abort = null;
    this.applyAliases();
  }

  private applyAliases(): void {
    const aliases = this.pendingAliases.splice(0);
    const before = loadSettings();
    const after = aliases.reduce(
      (settings, {lid, phoneId}) => moveContactState(settings, lid, phoneId),
      before,
    );
    if (after !== before) {
      this.save(after);
    }
  }

  private async drainLiveQueue(): Promise<void> {
    if (this.abort) {
      // Whoever holds the lock drains the queue when it finishes.
      return;
    }
    const abort = new AbortController();
    this.abort = abort;
    let worked = false;
    let failure: string | undefined;
    try {
      for (let msg = this.liveQueue.shift(); msg; msg = this.liveQueue.shift()) {
        try {
          worked = (await this.processLiveMessage(msg, abort.signal)) || worked;
        } catch (err) {
          worked = true;
          if (abort.signal.aborted) {
            this.liveQueue = [];
          } else {
            failure = errorText(err);
          }
        }
      }
    } finally {
      this.release();
    }
    // Report once for the whole burst, so the UI stays busy until then.
    if (!worked) {
      return;
    }
    if (failure) {
      this.update({status: 'error', error: failure, message: 'Live update failed', currentFile: undefined});
    } else {
      const {failed} = this.progress;
      this.update({
        status: 'done',
        currentFile: undefined,
        message: abort.signal.aborted
          ? 'Stopped. Sync again to continue.'
          : failed > 0
            ? `Live update finished, ${failed} failed`
            : 'Live update saved',
      });
    }
  }

  /** Returns whether the message had media that this contact's sync covers. */
  private async processLiveMessage(msg: WAMessage, signal: AbortSignal): Promise<boolean> {
    const settings = loadSettings();
    const contactId = settings.lastContactId;
    if (!contactId || !settings.rootFolder || !this.client.isFromContact(msg, contactId)) {
      return false;
    }
    const state = getContactState(settings, contactId);
    const candidate = extractMediaCandidate(msg);
    if (
      !state?.startDateIso ||
      !candidate ||
      wasDownloaded(settings, contactId, candidate.messageId) ||
      // A sync just tried it; the Failed page offers another go.
      state.failures?.some((f) => f.messageId === candidate.messageId) ||
      candidate.timestampMs < startOfLocalDayMs(state.startDateIso)
    ) {
      return false;
    }
    if (this.progress.contactId !== contactId) {
      this.progress = {...defaultProgress(), contactId, contactName: state.contactName};
    }
    requireRootFolder(settings);
    await this.processMessage(msg, contactId, startOfLocalDayMs(state.startDateIso), signal);
    return true;
  }

  private async waitForMissedMessages(signal: AbortSignal): Promise<void> {
    if (this.client.isArriving()) {
      this.update({
        message: 'Getting new messages from WhatsApp…',
        currentFile: undefined,
      });
      await this.client.waitUntilArrived(signal);
    }
    signal.throwIfAborted();
  }

  /** Pages back through the chat. Returns false if older messages may be missing. */
  private async loadHistoryBackTo(
    contactId: string,
    startMs: number,
    startIso: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    for (let page = 0; page < MAX_HISTORY_PAGES; page += 1) {
      signal.throwIfAborted();
      const oldest = this.client.oldestMessage(contactId);
      if (oldest && messageTimestampMs(oldest) < startMs) {
        return true;
      }
      this.update({message: `Asking your phone for messages back to ${startIso}…`});
      const result = await this.client.loadOlderMessages(contactId, signal);
      if (result !== 'older') {
        signal.throwIfAborted();
        return result === 'complete';
      }
    }
    return false;
  }

  private async processMessage(
    msg: WAMessage,
    contactId: string,
    startMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    const candidate = extractMediaCandidate(msg);
    if (!candidate || candidate.timestampMs < startMs) {
      return;
    }
    this.update({status: 'running', scanned: this.progress.scanned + 1});
    if (wasDownloaded(loadSettings(), contactId, candidate.messageId)) {
      this.update({skipped: this.progress.skipped + 1});
      return;
    }
    await this.downloadCandidate(msg, contactId, signal);
  }

  private async downloadCandidate(
    msg: WAMessage,
    contactId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const candidate = extractMediaCandidate(msg);
    if (!candidate) {
      return;
    }
    this.update({
      currentFile: candidate.fileName,
      message: `Downloading ${candidate.fileName}…`,
    });

    const settings = loadSettings();
    // An unplugged drive must stop the sync, not fail every file in turn.
    const root = requireRootFolder(settings);
    const {dir, fullPath} = buildMediaPath(
      root,
      contactFolder(settings, contactId, getContactState(settings, contactId)!.contactName),
      contactId,
      candidate.kind,
      candidate.fileName,
    );

    try {
      fs.mkdirSync(dir, {recursive: true});
      const target = uniquePath(fullPath, (p) => fs.existsSync(p));
      await this.client.downloadMessageMedia(msg, target, signal);
      this.save(
        markDownloaded(loadSettings(), contactId, candidate.messageId, candidate.timestampMs),
      );
      this.update({
        downloaded: this.progress.downloaded + 1,
        currentFile: path.basename(target),
      });
      this.updateFailures(contactId);
    } catch (err) {
      signal.throwIfAborted();
      const error = explainSyncError(errorText(err));
      this.save(
        recordFailure(loadSettings(), contactId, {
          messageId: candidate.messageId,
          fileName: candidate.fileName,
          kind: candidate.kind,
          error,
          failedAtIso: new Date().toISOString(),
        }),
      );
      this.updateFailures(contactId, error);
    }
  }

  private save(settings: AppSettings): void {
    saveSettings(settings);
    this.onSettings(settings);
  }

  private update(change: Partial<SyncProgress>): void {
    this.progress = {...this.progress, ...change};
    this.onProgress(this.progress);
  }

  private updateFailures(contactId: string, message = this.progress.message): void {
    const failures = getFailures(loadSettings(), contactId);
    this.update({failures, failed: failures.length, message});
  }
}

function requireRootFolder(settings: AppSettings): string {
  const root = settings.rootFolder;
  if (!root) {
    throw new Error('Choose a root folder before syncing');
  }
  if (!fs.existsSync(root)) {
    throw new Error(
      `The sync folder is missing: ${root}. Reconnect the drive or choose another folder.`,
    );
  }
  return root;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      {once: true},
    );
  });
}
