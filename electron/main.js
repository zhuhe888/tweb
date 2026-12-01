// TG 本地演示版 — Electron 主进程
// 职责：起一个只绑 127.0.0.1 的静态服务器托管 tweb dist，再用窗口加载。
// 固定端口 = 固定 origin，localStorage/IndexedDB 里的本地数据跨启动保留。
const {app, BrowserWindow, Menu, shell} = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 17321;
const DIST_DIR = path.join(__dirname, 'dist');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.txt': 'text/plain; charset=utf-8'
};

function startServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        let urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
        if(urlPath === '/') urlPath = '/index.html';
        let filePath = path.join(DIST_DIR, urlPath);
        if(!filePath.startsWith(DIST_DIR)) {
          res.writeHead(403); res.end(); return;
        }
        if(!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
          filePath = path.join(DIST_DIR, 'index.html'); // SPA 兜底
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME[ext] || 'application/octet-stream',
          'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400'
        });
        fs.createReadStream(filePath).pipe(res);
      } catch(err) {
        res.writeHead(500); res.end();
      }
    });
    server.on('error', reject);
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

let mainWindow = null;

async function createWindow() {
  await startServer();
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 420,
    minHeight: 480,
    title: 'Telegram 本地演示版',
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    }
  });
  Menu.setApplicationMenu(null);
  mainWindow.webContents.setWindowOpenHandler(({url}) => {
    if(/^https?:\/\//.test(url) && !url.startsWith(`http://127.0.0.1:${PORT}`)) {
      shell.openExternal(url);
      return {action: 'deny'};
    }
    return {action: 'allow'};
  });
  mainWindow.loadURL(`http://127.0.0.1:${PORT}/`);
}

const gotLock = app.requestSingleInstanceLock();
if(!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if(mainWindow) {
      if(mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  app.whenReady().then(createWindow).catch((err) => {
    console.error('startup failed', err);
    app.quit();
  });
  app.on('window-all-closed', () => app.quit());
}
