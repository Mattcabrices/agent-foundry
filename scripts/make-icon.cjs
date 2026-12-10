// Renders build/icon.png (512x512) with Electron: run `npx electron scripts/make-icon.cjs`.
const { app, BrowserWindow } = require('electron');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const html = `<html><body style="margin:0;background:transparent">
<div style="width:512px;height:512px;border-radius:112px;background:linear-gradient(145deg,#26282f,#15161a);display:grid;place-items:center;box-shadow:inset 0 0 0 6px #2f323a">
  <div style="width:250px;height:250px;transform:rotate(45deg);border-radius:36px;background:linear-gradient(145deg,#f0a07a,#d9693c)"></div>
</div></body></html>`;
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 512, height: 512, show: false, frame: false, transparent: true, webPreferences: { offscreen: true } });
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await new Promise((r) => setTimeout(r, 500));
  const img = await win.webContents.capturePage({ x: 0, y: 0, width: 512, height: 512 });
  writeFileSync(join(__dirname, '..', 'build', 'icon.png'), img.resize({ width: 512, height: 512 }).toPNG());
  app.exit(0);
});
