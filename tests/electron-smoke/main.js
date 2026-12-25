// Runs the compiled main-process code inside real Electron. Unit tests cannot
// catch module-loading problems that only exist there.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {app, BrowserWindow} from 'electron';

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'contact-sync-smoke-'));
app.setPath('userData', userData);

async function main() {
  await checkStorage();
  await checkWindow();
}

async function checkStorage() {
  const store = await import('../../dist-electron/electron/persist-store.js');
  await import('../../dist-electron/electron/sync-engine.js');
  const jid = '15551110001@s.whatsapp.net';
  const contacts = [{id: jid, name: 'Ada', phone: '15551110001'}];
  store.savePersistedContacts(contacts);
  assert.deepEqual(store.loadPersistedContacts(), contacts);
  store.savePersistedMessages(jid, [
    {key: {remoteJid: jid, id: 'm1'}, message: {imageMessage: {url: 'x'}}},
  ]);
  assert.equal(store.loadPersistedMessages(jid).length, 1);
  assert.ok(fs.existsSync(path.join(userData, 'wa-cache', 'contacts.json')));
}

/** The built page must work with the sandboxed preload and its security policy. */
async function checkWindow() {
  const root = path.join(import.meta.dirname, '../..');
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: path.join(root, 'dist-electron/electron/preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const blocked = [];
  window.webContents.on('console-message', ({message}) => {
    if (/Content Security Policy/i.test(message)) blocked.push(message);
  });
  await window.loadFile(path.join(root, 'dist/index.html'));
  const page = await window.webContents.executeJavaScript(`
    (async () => {
      // The interface appears once its first requests to the app settle.
      for (let i = 0; i < 100 && !document.querySelector('.brand'); i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const fonts = await document.fonts.load('16px "Hanken Grotesk Variable"');
      return {
        api: typeof window.mediaSync?.cancelSync,
        text: document.body.innerText,
        fonts: fonts.length,
      };
    })()
  `);
  assert.equal(page.api, 'function');
  assert.match(page.text, /Contact Sync/);
  assert.ok(page.fonts > 0, 'the bundled font did not load');
  assert.deepEqual(blocked, []);
}

let code = 1;
const timeout = setTimeout(() => app.exit(1), 30_000);
app
  .whenReady()
  .then(main)
  .then(() => {
    code = 0;
    console.log('Electron smoke test passed');
  })
  .catch((err) => console.error('Electron smoke test failed:', err))
  .finally(() => {
    clearTimeout(timeout);
    try {
      fs.rmSync(userData, {recursive: true, force: true});
    } catch {
      // Windows keeps the profile locked while Electron runs; leave it in temp.
    }
    app.exit(code);
  });
