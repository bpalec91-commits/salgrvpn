import { app, BrowserWindow, dialog } from 'electron';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const PORT = 4173;
let backend;
let closing = false;

async function hash(path) {
  try { return createHash('sha256').update(await readFile(path)).digest('hex'); } catch { return null; }
}

async function corePath() {
  const executable = process.platform === 'win32' ? 'sing-box.exe' : 'sing-box';
  const bundled = join(process.resourcesPath, 'sing-box', executable);
  if (process.platform !== 'linux') return bundled;
  const directory = join(app.getPath('userData'), 'bin');
  const installed = join(directory, executable);
  if (await hash(installed) !== await hash(bundled)) {
    await mkdir(directory, { recursive: true });
    await copyFile(bundled, installed);
    await chmod(installed, 0o755);
  }
  return installed;
}

async function createWindow() {
  const appRoot = app.getAppPath();
  process.env.PORT = String(PORT);
  process.env.SALGR_APP_ROOT = appRoot;
  process.env.SALGR_DATA_ROOT = app.getPath('userData');
  process.env.SING_BOX_PATH = await corePath();

  backend = await import(pathToFileURL(join(appRoot, 'server.js')).href);
  const window = new BrowserWindow({
    width: 1240,
    height: 800,
    minWidth: 380,
    minHeight: 640,
    title: 'SalgrVPN',
    backgroundColor: '#0b1020',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  window.removeMenu();
  await window.loadURL(`http://127.0.0.1:${PORT}`);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => BrowserWindow.getAllWindows()[0]?.focus());
  app.whenReady().then(createWindow).catch(error => {
    dialog.showErrorBox('SalgrVPN', `Не удалось запустить приложение:\n${error.message}`);
    app.quit();
  });
}

app.on('window-all-closed', async () => {
  if (closing) return;
  closing = true;
  try { await backend?.shutdown(); } finally { app.quit(); }
});