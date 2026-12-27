import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeTheme,
} from 'electron';
import {defaultProgress, defaultSettings} from '../shared/sync-state.js';
import type {
  AppSettings,
  ConnectionStatus,
  ContactInfo,
  SyncProgress,
} from '../shared/types.js';
import {loadSettings, saveSettings} from './settings-store.js';
import {SyncEngine} from './sync-engine.js';
import {WhatsAppClient} from './whatsapp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function appIconPath(): string | undefined {
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(__dirname, '../../build/icons/icon.ico'),
          path.join(__dirname, '../../build/icons/icon.png'),
        ]
      : [
          path.join(__dirname, '../../build/icons/icon.png'),
          path.join(__dirname, '../../build/icons/icon-256.png'),
        ];
  return candidates.find((p) => fs.existsSync(p));
}

let mainWindow: BrowserWindow | null = null;
let status: ConnectionStatus = 'disconnected';
let qrDataUrl: string | null = null;
let arriving = false;
let contacts: ContactInfo[] = [];
let settings: AppSettings = defaultSettings();
let progress: SyncProgress = defaultProgress();

const client = new WhatsAppClient({
  onStatus: (next) => {
    status = next;
    mainWindow?.webContents.send('wa:status', next);
  },
  onQr: (dataUrl) => {
    qrDataUrl = dataUrl;
    mainWindow?.webContents.send('wa:qr', dataUrl);
  },
  onContacts: (list) => {
    contacts = list;
    mainWindow?.webContents.send('wa:contacts', list);
  },
  onMessage: (msg) => {
    void syncEngine.handleLiveMessage(msg);
  },
  onArriving: (next) => {
    arriving = next;
    mainWindow?.webContents.send('wa:arriving', next);
  },
  onAlias: (lid, phoneId) => {
    syncEngine.handleAlias(lid, phoneId);
  },
  onError: (message) => {
    progress = {...progress, status: 'error', error: message, message};
    mainWindow?.webContents.send('sync:progress', progress);
  },
});

const syncEngine = new SyncEngine(
  client,
  (next) => {
    progress = next;
    mainWindow?.webContents.send('sync:progress', next);
  },
  (next) => {
    settings = next;
    mainWindow?.webContents.send('settings:updated', next);
  },
);

function createWindow(): void {
  const icon = appIconPath();
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 840,
    minWidth: 720,
    minHeight: 560,
    title: 'Contact Sync',
    // Avoids a white flash before the page paints.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#03110d' : '#06291f',
    ...(process.platform === 'darwin'
      ? {titleBarStyle: 'hiddenInset' as const, trafficLightPosition: {x: 20, y: 26}}
      : {}),
    ...(icon ? {icon} : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // The app never opens other pages, so refuse any attempt to.
  mainWindow.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../../dist/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerIpc(): void {
  ipcMain.handle('settings:get', () => {
    settings = loadSettings();
    return settings;
  });

  ipcMain.handle('settings:pick-root', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: 'Choose sync root folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    settings = {...loadSettings(), rootFolder: result.filePaths[0]};
    saveSettings(settings);
    mainWindow?.webContents.send('settings:updated', settings);
    return settings.rootFolder;
  });

  ipcMain.handle('wa:status', () => status);
  ipcMain.handle('wa:qr', () => qrDataUrl);
  ipcMain.handle('wa:arriving', () => arriving);
  ipcMain.handle('wa:contacts', () => contacts);
  ipcMain.handle('sync:progress', () => progress);

  ipcMain.handle('wa:start', async () => {
    await client.start();
  });

  ipcMain.handle('wa:refresh-contacts', () => client.refreshContacts());

  ipcMain.handle('wa:logout', async () => {
    await client.logout();
  });

  ipcMain.handle(
    'sync:start',
    async (
      _event,
      payload: {contactId: string; contactName: string; startDateIso?: string},
    ) => {
      await syncEngine.syncContact(
        payload.contactId,
        payload.contactName,
        payload.startDateIso,
      );
    },
  );

  ipcMain.handle('sync:cancel', () => syncEngine.cancel());

  ipcMain.handle(
    'sync:retry-failed',
    async (
      _event,
      payload: {contactId: string; contactName: string},
    ) => {
      await syncEngine.retryFailed(payload.contactId, payload.contactName);
    },
  );
}

app.setName('Contact Sync');
if (process.platform === 'win32') {
  app.setAppUserModelId('com.contactsync.app');
}

// Two copies would fight over the same WhatsApp login and settings file.
if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    } else if (app.isReady()) {
      createWindow();
    }
  });
  app.on('before-quit', () => client.flush());
  void app.whenReady().then(launch);
} else {
  app.quit();
}

function launch(): void {
  const dockIcon = appIconPath();
  if (process.platform === 'darwin' && app.dock != null && dockIcon != null) {
    try {
      app.dock.setIcon(dockIcon);
    } catch (err) {
      console.warn('Could not set dock icon:', err);
    }
  }
  settings = loadSettings();
  registerIpc();
  // Start WhatsApp first so cached contacts/messages hydrate before the UI loads.
  void client.start();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
