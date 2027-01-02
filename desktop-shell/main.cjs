"use strict";

const path = require("node:path");
const fs = require("node:fs");
const https = require("node:https");
const { fileURLToPath } = require("node:url");
const {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  globalShortcut,
  ipcMain,
  nativeImage,
  shell,
} = require("electron");
const { autoUpdater } = require("electron-updater");

const APP_TITLE = "FRTRS Terminal";
const DEFAULT_APP_URL = "https://www.mydreamreal.world";
const RELEASES_OWNER = process.env.FRTRS_RELEASES_OWNER || "AppMissia";
const RELEASES_REPO = process.env.FRTRS_RELEASES_REPO || "frtrs-desktop-releases";
const RELEASES_PAGE_URL = `https://github.com/${RELEASES_OWNER}/${RELEASES_REPO}/releases/latest`;
const RELEASES_DOWNLOAD_BASE = `https://github.com/${RELEASES_OWNER}/${RELEASES_REPO}/releases/latest/download`;
const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000; // Every 4 hours (daily continuous sync)
const GLOBAL_HOTKEY = "CommandOrControl+Shift+Alt+F";
const HUD_HOTKEY = "Alt+Shift+H";
const HUD_WIDTH = 380;
const HUD_HEIGHT = 264;
const DEFAULT_MIN_WIDTH = 400;
const DEFAULT_MIN_HEIGHT = 620;
const HUD_MIN_WIDTH = 360;
const HUD_MIN_HEIGHT = 220;
const DEFAULT_TRAY_TOOLTIP = `${APP_TITLE} — Командный центр фокуса`;
const IS_MAC = process.platform === "darwin";
const IS_WIN = process.platform === "win32";
const IS_PORTABLE = Boolean(process.env.PORTABLE_EXECUTABLE_FILE);

function compareSemver(remote, local) {
  const parse = (v) =>
    String(v || "0.0.0")
      .replace(/^v/i, "")
      .split("-")[0]
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const a = parse(remote);
  const b = parse(local);
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
  }
  return 0;
}

function parseLatestManifest(yamlText) {
  const text = String(yamlText || "");
  const versionMatch = text.match(/^version:\s*['"]?([0-9]+\.[0-9]+\.[0-9]+[^\s'"]*)['"]?/m);
  const dateMatch = text.match(/^releaseDate:\s*['"]?([^\r\n'"]+)['"]?/m);
  return {
    version: versionMatch ? versionMatch[1].trim() : null,
    releaseDate: dateMatch ? dateMatch[1].trim() : null,
  };
}

function getDirectInstallerAssetName(platform = process.platform, arch = process.arch, portable = IS_PORTABLE) {
  if (platform === "darwin") {
    return arch === "arm64" ? "FRTRS-macOS-arm64.dmg" : "FRTRS-macOS-x64.dmg";
  }
  if (portable) {
    return "FRTRS-Portable.exe";
  }
  return "FRTRS-Setup.exe";
}

function getDirectInstallerUrl(platform = process.platform, arch = process.arch, portable = IS_PORTABLE) {
  return `${RELEASES_DOWNLOAD_BASE}/${getDirectInstallerAssetName(platform, arch, portable)}`;
}

function fetchHttpsText(rawUrl, redirectsLeft = 4) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (err) {
      reject(err);
      return;
    }
    if (parsed.protocol !== "https:") {
      reject(new Error("HTTPS required for update manifest"));
      return;
    }
    const req = https.get(
      parsed.toString(),
      { headers: { "User-Agent": `FRTRS-Desktop/${app.getVersion()}` }, timeout: 10_000 },
      (res) => {
        const code = res.statusCode || 0;
        if (code >= 300 && code < 400 && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, parsed).toString();
          resolve(fetchHttpsText(nextUrl, redirectsLeft - 1));
          return;
        }
        if (code !== 200) {
          res.resume();
          reject(new Error(`HTTP ${code}`));
          return;
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
          if (body.length > 64 * 1024) {
            req.destroy(new Error("Manifest too large"));
          }
        });
        res.on("end", () => resolve(body));
      },
    );
    req.on("timeout", () => req.destroy(new Error("Update check timed out")));
    req.on("error", reject);
  });
}

const ALLOWED_INTERNAL_ORIGINS = new Set([
  "https://www.mydreamreal.world",
  "https://mydreamreal.world",
]);

if (process.env.FRTRS_APP_URL) {
  try {
    ALLOWED_INTERNAL_ORIGINS.add(new URL(process.env.FRTRS_APP_URL).origin);
  } catch {
    /* ignore malformed override */
  }
}

const ALLOWED_AUTH_HOST_PATTERNS = [
  // Our own project only: anyone can open a page on another *.supabase.co address.
  /^ogaoleyuaemxxwieptrg\.supabase\.co$/i,
  /^accounts\.google\.com$/i,
  /^oauth\.telegram\.org$/i,
  /^appleid\.apple\.com$/i,
];

function isAllowedInternalUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return ALLOWED_INTERNAL_ORIGINS.has(parsed.origin);
  } catch {
    return false;
  }
}

const OFFLINE_PAGE = path.join(__dirname, "offline.html");

function isOfflinePage(rawUrl) {
  try {
    return path.relative(OFFLINE_PAGE, fileURLToPath(rawUrl)) === "";
  } catch {
    return false;
  }
}

function isAllowedAuthPopupUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    return ALLOWED_AUTH_HOST_PATTERNS.some((re) => re.test(parsed.hostname));
  } catch {
    return false;
  }
}

function openExternalSafe(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:" || parsed.protocol === "http:" || parsed.protocol === "mailto:") {
      void shell.openExternal(parsed.toString());
    }
  } catch {
    /* block non-URL / unsafe protocol schemes (file:, javascript:, cmd:, etc.) */
  }
}

const settingsPath = () => path.join(app.getPath("userData"), "frtrs-desktop-settings.json");

function loadDesktopSettings() {
  const defaults = {
    width: 1380,
    height: 880,
    x: undefined,
    y: undefined,
    isMaximized: false,
    closeToTray: true,
    autoDownloadUpdates: true,
    updateChannel: "stable",
    dismissedVersion: null,
  };
  try {
    const raw = fs.readFileSync(settingsPath(), "utf8");
    const parsed = JSON.parse(raw);
    return {
      width: typeof parsed.width === "number" && parsed.width >= 900 ? parsed.width : defaults.width,
      height: typeof parsed.height === "number" && parsed.height >= 640 ? parsed.height : defaults.height,
      x: typeof parsed.x === "number" ? parsed.x : undefined,
      y: typeof parsed.y === "number" ? parsed.y : undefined,
      isMaximized: Boolean(parsed.isMaximized),
      closeToTray: parsed.closeToTray !== false,
      autoDownloadUpdates: parsed.autoDownloadUpdates !== false,
      updateChannel: parsed.updateChannel === "beta" ? "beta" : "stable",
      dismissedVersion: typeof parsed.dismissedVersion === "string" ? parsed.dismissedVersion : null,
    };
  } catch {
    return defaults;
  }
}

function saveDesktopSettings(patch) {
  try {
    const merged = { ...loadDesktopSettings(), ...patch };
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify(merged, null, 2), "utf8");
  } catch {
    /* ignore disk write failure */
  }
}

// Single-instance lock: prevent duplicate FRTRS windows on Windows & macOS
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let mainWindow = null;
let tray = null;
let isQuitting = false;
let isFocusHudActive = false;
let isTimerActive = false;
let isTimerPaused = false;
let preHudBounds = null;
let preHudWasMaximized = false;
let updateCheckTimer = null;
let lastUpdateStatus = {
  state: "idle",
  version: app.getVersion(),
  availableVersion: null,
  percent: 0,
  bytesPerSecond: 0,
  transferredBytes: 0,
  totalBytes: 0,
  installMode: IS_PORTABLE ? "external-download" : "auto",
  downloadUrl: getDirectInstallerUrl(),
  releaseDate: null,
  message: "",
  checkedAt: null,
};

function broadcastUpdateStatus(next) {
  lastUpdateStatus = {
    ...lastUpdateStatus,
    ...next,
    version: app.getVersion(),
  };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("frtrs:update-status", lastUpdateStatus);
    if (!isTimerActive) {
      if (lastUpdateStatus.state === "downloading") {
        mainWindow.setProgressBar?.(Math.max(0.02, Math.min(1, (lastUpdateStatus.percent || 0) / 100)));
      } else {
        mainWindow.setProgressBar?.(-1);
      }
    }
  }
  if (IS_MAC && app.dock?.setBadge) {
    const showBadge =
      lastUpdateStatus.state === "downloaded" ||
      (lastUpdateStatus.state === "available" && lastUpdateStatus.installMode === "external-download");
    app.dock.setBadge(showBadge ? "1" : "");
  }
  refreshTrayMenu();
}

function getAppStartUrl(routePath = "/") {
  const base = (process.env.FRTRS_APP_URL || DEFAULT_APP_URL).replace(/\/+$/, "");
  return `${base}${routePath.startsWith("/") ? routePath : `/${routePath}`}`;
}

function resolveIconPath() {
  if (IS_MAC) {
    const macPng = path.join(__dirname, "build", "icon.png");
    if (fs.existsSync(macPng)) return macPng;
  }
  const ico = path.join(__dirname, "build", "icon.ico");
  if (fs.existsSync(ico)) return ico;
  const png = path.join(__dirname, "build", "tray.png");
  if (fs.existsSync(png)) return png;
  return undefined;
}

function focusMainWindow(routePath) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
  }
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
  if (routePath) {
    void mainWindow.loadURL(getAppStartUrl(routePath));
  }
}

function applyFocusHudMode(enable) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const next = typeof enable === "boolean" ? enable : !isFocusHudActive;

  if (next && !isFocusHudActive) {
    preHudWasMaximized = Boolean(mainWindow.isMaximized?.());
    if (preHudWasMaximized) mainWindow.unmaximize?.();
    preHudBounds = mainWindow.getBounds?.() || null;
    mainWindow.setMinimumSize?.(HUD_MIN_WIDTH, HUD_MIN_HEIGHT);
    mainWindow.setAlwaysOnTop?.(true, "floating");
    mainWindow.setSize?.(HUD_WIDTH, HUD_HEIGHT);
  } else if (!next && isFocusHudActive) {
    mainWindow.setAlwaysOnTop?.(false);
    mainWindow.setMinimumSize?.(DEFAULT_MIN_WIDTH, DEFAULT_MIN_HEIGHT);
    if (preHudBounds) {
      mainWindow.setBounds?.(preHudBounds);
    } else {
      mainWindow.setSize?.(1380, 880);
    }
    if (preHudWasMaximized) mainWindow.maximize?.();
    preHudBounds = null;
    preHudWasMaximized = false;
  }

  isFocusHudActive = next;
  if (mainWindow.isMinimized?.()) mainWindow.restore?.();
  if (!mainWindow.isVisible?.()) mainWindow.show?.();
  mainWindow.focus?.();
  mainWindow.webContents.send("frtrs:hud-mode", { active: next });
  refreshTrayMenu();
  return next;
}

function sendTimerAction(action) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  mainWindow.webContents.send("frtrs:timer-action", { action });
  return true;
}

function syncWindowsThumbar() {
  if (!IS_WIN || !mainWindow || mainWindow.isDestroyed()) return;
  if (typeof mainWindow.setThumbarButtons !== "function") return;
  try {
    const pngPath = path.join(__dirname, "build", "tray.png");
    const btnIcon = fs.existsSync(pngPath)
      ? nativeImage.createFromPath(pngPath).resize({ width: 16, height: 16 })
      : nativeImage.createEmpty();
    mainWindow.setThumbarButtons([
      {
        tooltip: isTimerActive ? "Пауза Deep Work" : "Старт Deep Work",
        icon: btnIcon,
        click: () => sendTimerAction("toggle"),
      },
      {
        tooltip: "+15 мин к спринту",
        icon: btnIcon,
        click: () => sendTimerAction("extend15"),
      },
    ]);
  } catch {
    /* ignore thumbar error */
  }
}

function showSprintNotification(rawPayload) {
  const payload = rawPayload && typeof rawPayload === "object" ? rawPayload : {};
  const title =
    typeof payload.title === "string" && payload.title.trim()
      ? payload.title.replace(/[\r\n]+/g, " ").trim().slice(0, 80)
      : "FRTRS · Сессия фокуса завершена";
  const body =
    typeof payload.body === "string" && payload.body.trim()
      ? payload.body.replace(/[\r\n]+/g, " ").trim().slice(0, 180)
      : "Отличная работа! Сделайте короткий перерыв или зафиксируйте победу.";

  if (Notification.isSupported()) {
    const note = new Notification({ title, body });
    note.on("click", () => focusMainWindow("/deep-work"));
    note.show();
    return true;
  }
  return false;
}

function applyTimerStatus(rawPayload) {
  const payload = rawPayload && typeof rawPayload === "object" ? rawPayload : {};
  const active = Boolean(payload.active);
  const paused = Boolean(payload.paused);
  const stateChanged = active !== isTimerActive || paused !== isTimerPaused;
  isTimerActive = active;
  isTimerPaused = paused;
  const formattedTime =
    typeof payload.formattedTime === "string"
      ? payload.formattedTime.replace(/[\r\n]+/g, " ").trim().slice(0, 16)
      : "";
  const task =
    typeof payload.task === "string"
      ? payload.task.replace(/[\r\n]+/g, " ").trim().slice(0, 72)
      : "";
  const rawProgress =
    typeof payload.progress === "number" && Number.isFinite(payload.progress)
      ? payload.progress
      : -1;
  const progress = active ? Math.max(0, Math.min(1, rawProgress)) : -1;

  if (mainWindow && !mainWindow.isDestroyed()) {
    const title =
      active && formattedTime
        ? `⏱ ${formattedTime}${task ? ` · ${task}` : ""} — ${APP_TITLE}`
        : APP_TITLE;
    mainWindow.setTitle?.(title);
    mainWindow.setProgressBar?.(progress);
  }
  if (tray) {
    const tip =
      active && formattedTime
        ? `⏱ ${formattedTime}${task ? ` · ${task}` : ""} | ${APP_TITLE}`.slice(0, 120)
        : DEFAULT_TRAY_TOOLTIP;
    tray.setToolTip(tip);
    if (typeof tray.setTitle === "function") {
      tray.setTitle(active && formattedTime ? ` ${formattedTime}` : "");
    }
  }
  if (stateChanged) {
    syncWindowsThumbar();
    refreshTrayMenu();
  }
  return true;
}

function createMainWindow() {
  const saved = loadDesktopSettings();
  const iconPath = resolveIconPath();

  mainWindow = new BrowserWindow({
    title: APP_TITLE,
    width: saved.width,
    height: saved.height,
    x: saved.x,
    y: saved.y,
    minWidth: 400,
    minHeight: 620,
    backgroundColor: "#0B0F17",
    show: false,
    autoHideMenuBar: !IS_MAC,
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: true,
    },
  });

  if (saved.isMaximized) {
    mainWindow.maximize();
  }

  // Identify desktop runtime cleanly in User-Agent while keeping Chromium compatibility
  const ua = mainWindow.webContents.getUserAgent();
  mainWindow.webContents.setUserAgent(`${ua} FRTRS-Desktop/${app.getVersion()}`);

  mainWindow.once("ready-to-show", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.webContents.send("frtrs:update-status", lastUpdateStatus);
    }
  });

  // Persist window geometry across sessions
  const persistBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed() || isFocusHudActive) return;
    const isMaximized = mainWindow.isMaximized();
    if (!isMaximized) {
      const b = mainWindow.getBounds();
      saveDesktopSettings({
        width: b.width,
        height: b.height,
        x: b.x,
        y: b.y,
        isMaximized: false,
      });
    } else {
      saveDesktopSettings({ isMaximized: true });
    }
  };

  mainWindow.on("resize", persistBounds);
  mainWindow.on("move", persistBounds);
  mainWindow.on("maximize", persistBounds);
  mainWindow.on("unmaximize", persistBounds);

  // Minimize to System Tray / macOS Menu Bar on close when closeToTray is enabled
  mainWindow.on("close", (event) => {
    const settings = loadDesktopSettings();
    if (!isQuitting && settings.closeToTray && tray) {
      event.preventDefault();
      mainWindow.hide();
      return;
    }
    persistBounds();
  });

  // Zero-Trust navigation guard: keep FRTRS inside app, allow OAuth popups, open external in default browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedInternalUrl(url)) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          autoHideMenuBar: !IS_MAC,
          backgroundColor: "#0B0F17",
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }
    if (isAllowedAuthPopupUrl(url)) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 520,
          height: 680,
          autoHideMenuBar: !IS_MAC,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }
    openExternalSafe(url);
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (isAllowedInternalUrl(url) || isAllowedAuthPopupUrl(url)) return;
    if (isOfflinePage(url)) return;
    event.preventDefault();
    openExternalSafe(url);
  });

  // Show sleek native offline screen when internet is disconnected
  mainWindow.webContents.on("did-fail-load", (_event, errorCode, _desc, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    if (errorCode === -3) return; // ERR_ABORTED (normal route redirects)
    if (validatedURL && validatedURL.startsWith("file://")) return;
    void mainWindow.loadFile(OFFLINE_PAGE);
  });

  void mainWindow.loadURL(getAppStartUrl("/"));
}

function buildMacApplicationMenu() {
  if (!IS_MAC || typeof Menu.setApplicationMenu !== "function") return;
  const menu = Menu.buildFromTemplate([
    {
      label: APP_TITLE,
      submenu: [
        { role: "about", label: `О ${APP_TITLE}` },
        {
          label: "Проверить обновления (GitHub)...",
          click: () => {
            void checkForGitHubUpdates(true);
          },
        },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide", label: `Скрыть ${APP_TITLE}` },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        {
          label: `Выход из ${APP_TITLE}`,
          accelerator: "Command+Q",
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        {
          label: "Обновить интерфейс",
          accelerator: "Command+R",
          click: () => {
            focusMainWindow();
            mainWindow?.webContents.reloadIgnoringCache();
          },
        },
        {
          label: "Focus HUD (Поверх всех окон)",
          accelerator: HUD_HOTKEY,
          click: () => applyFocusHudMode(),
        },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Window",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        { type: "separator" },
        { role: "front" },
      ],
    },
  ]);
  Menu.setApplicationMenu(menu);
}

function refreshTrayMenu() {
  if (!tray) return;
  const settings = loadDesktopSettings();
  const autoLaunch = app.getLoginItemSettings().openAtLogin;

  const updateLabel =
    lastUpdateStatus.state === "downloaded"
      ? `🚀 Установить обновление v${lastUpdateStatus.availableVersion || "new"}`
      : lastUpdateStatus.state === "downloading"
        ? `⏳ Скачивание обновления (${Math.round(lastUpdateStatus.percent)}%)...`
        : lastUpdateStatus.state === "available"
          ? `⬇️ Скачать обновление v${lastUpdateStatus.availableVersion || "new"}`
          : "🔄 Проверить обновления (GitHub)";

  const reloadAccel = IS_MAC ? "⌘R" : "Ctrl+R";
  const autoLaunchLabel = IS_MAC ? "Запускать при входе в macOS" : "Запускать вместе с Windows";
  const closeToTrayLabel = IS_MAC
    ? "Сворачивать в строку меню при закрытии"
    : "Сворачивать в трей при закрытии";

  const contextMenu = Menu.buildFromTemplate([
    {
      label: `${APP_TITLE} v${app.getVersion()}`,
      enabled: false,
    },
    { type: "separator" },
    {
      label: "🎯 Открыть Центр Исполнения",
      click: () => focusMainWindow("/?tab=day"),
    },
    {
      label: isTimerActive ? "⏸ Пауза Deep Work" : isTimerPaused ? "▶️ Продолжить Deep Work" : "▶️ Старт Deep Work",
      click: () => sendTimerAction("toggle"),
    },
    {
      label: "➕ Добавить +15 мин к спринту",
      click: () => sendTimerAction("extend15"),
    },
    {
      label: "☕ Перерыв 5 мин",
      click: () => sendTimerAction("break5"),
    },
    {
      label: "⚡ Запустить 25 мин Deep Work",
      click: () => focusMainWindow("/deep-work?seconds=1500&autostart=true"),
    },
    {
      label: "📌 Focus HUD (Поверх всех окон · Alt+Shift+H)",
      type: "checkbox",
      checked: isFocusHudActive,
      click: () => applyFocusHudMode(),
    },
    {
      label: "🧭 Стратегия и План Цели",
      click: () => focusMainWindow("/goal-plan"),
    },
    { type: "separator" },
    {
      label: updateLabel,
      click: () => {
        if (lastUpdateStatus.state === "downloaded") {
          isQuitting = true;
          autoUpdater.quitAndInstall(false, true);
        } else if (lastUpdateStatus.state === "available") {
          void downloadAvailableUpdate();
        } else {
          void checkForGitHubUpdates(true);
        }
      },
    },
    {
      label: `♻️ Обновить интерфейс с сервера (${reloadAccel})`,
      click: () => {
        focusMainWindow();
        mainWindow?.webContents.reloadIgnoringCache();
      },
    },
    { type: "separator" },
    {
      label: "Автозагрузка обновлений в фоне",
      type: "checkbox",
      checked: settings.autoDownloadUpdates,
      click: (item) => {
        saveDesktopSettings({ autoDownloadUpdates: item.checked });
        autoUpdater.autoDownload = item.checked;
        refreshTrayMenu();
      },
    },
    {
      label: autoLaunchLabel,
      type: "checkbox",
      checked: autoLaunch,
      click: (item) => {
        try {
          app.setLoginItemSettings({ openAtLogin: item.checked });
        } catch {
          /* ignore */
        }
        refreshTrayMenu();
      },
    },
    {
      label: closeToTrayLabel,
      type: "checkbox",
      checked: settings.closeToTray,
      click: (item) => {
        saveDesktopSettings({ closeToTray: item.checked });
        refreshTrayMenu();
      },
    },
    { type: "separator" },
    {
      label: "Выход из FRTRS",
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(contextMenu);
}

function createTray() {
  const pngPath = path.join(__dirname, "build", "tray.png");
  const iconSize = IS_MAC ? 18 : 20;
  const icon = fs.existsSync(pngPath)
    ? nativeImage.createFromPath(pngPath).resize({ width: iconSize, height: iconSize })
    : nativeImage.createEmpty();

  tray = new Tray(icon);
  tray.setToolTip(DEFAULT_TRAY_TOOLTIP);
  if (!IS_MAC) {
    tray.on("click", () => focusMainWindow());
    tray.on("double-click", () => focusMainWindow());
  }
  refreshTrayMenu();
}

async function fetchGitHubManifestFallback() {
  const manifestName = IS_MAC ? "latest-mac.yml" : "latest.yml";
  const manifestUrl = `${RELEASES_DOWNLOAD_BASE}/${manifestName}`;
  const rawYaml = await fetchHttpsText(manifestUrl);
  const parsed = parseLatestManifest(rawYaml);
  const checkedAt = new Date().toISOString();

  if (!parsed.version) {
    throw new Error("Некорректный манифест релиза GitHub");
  }

  if (compareSemver(parsed.version, app.getVersion()) > 0) {
    const downloadUrl = getDirectInstallerUrl();
    broadcastUpdateStatus({
      state: "available",
      availableVersion: parsed.version,
      percent: 0,
      bytesPerSecond: 0,
      transferredBytes: 0,
      totalBytes: 0,
      installMode: "external-download",
      downloadUrl,
      releaseDate: parsed.releaseDate,
      message: `Доступна новая версия v${parsed.version} — нажмите для загрузки установщика`,
      checkedAt,
    });
    return lastUpdateStatus;
  }

  broadcastUpdateStatus({
    state: "up-to-date",
    availableVersion: null,
    percent: 0,
    bytesPerSecond: 0,
    transferredBytes: 0,
    totalBytes: 0,
    installMode: IS_PORTABLE || IS_MAC ? "external-download" : "auto",
    downloadUrl: getDirectInstallerUrl(),
    releaseDate: parsed.releaseDate,
    message: "Установлена самая свежая версия с GitHub",
    checkedAt,
  });
  return lastUpdateStatus;
}

async function checkForGitHubUpdates(manual = false) {
  if (!app.isPackaged) {
    broadcastUpdateStatus({
      state: "up-to-date",
      message: IS_MAC
        ? "Dev-режим: автообновление активно в установленном FRTRS Terminal.app"
        : "Dev-режим: автообновление активно в установленном FRTRS-Setup.exe",
      checkedAt: new Date().toISOString(),
    });
    return lastUpdateStatus;
  }

  broadcastUpdateStatus({
    state: "checking",
    message: "Проверка обновлений на GitHub...",
    checkedAt: new Date().toISOString(),
  });

  // Portable Windows builds cannot self-patch via NSIS — check manifest & offer 1-click direct download
  if (IS_PORTABLE) {
    try {
      return await fetchGitHubManifestFallback();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      broadcastUpdateStatus({
        state: "error",
        message: manual ? `Не удалось проверить GitHub: ${msg.slice(0, 120)}` : "",
        checkedAt: new Date().toISOString(),
      });
      return lastUpdateStatus;
    }
  }

  try {
    const settings = loadDesktopSettings();
    autoUpdater.autoDownload = settings.autoDownloadUpdates;
    await autoUpdater.checkForUpdates();
  } catch (err) {
    // Graceful fallback (especially for unsigned macOS Squirrel.Mac signature validation)
    try {
      return await fetchGitHubManifestFallback();
    } catch {
      const msg = err instanceof Error ? err.message : String(err);
      broadcastUpdateStatus({
        state: "error",
        message: manual ? `Не удалось проверить GitHub: ${msg.slice(0, 120)}` : "",
        checkedAt: new Date().toISOString(),
      });
    }
  }
  return lastUpdateStatus;
}

async function downloadAvailableUpdate() {
  if (lastUpdateStatus.installMode === "external-download") {
    openExternalSafe(lastUpdateStatus.downloadUrl || getDirectInstallerUrl());
    return true;
  }
  if (!app.isPackaged) return false;
  try {
    broadcastUpdateStatus({
      state: "downloading",
      percent: Math.max(1, lastUpdateStatus.percent || 0),
      message: `Запуск загрузки обновления v${lastUpdateStatus.availableVersion || ""}...`,
    });
    if (typeof autoUpdater.downloadUpdate === "function") {
      await autoUpdater.downloadUpdate();
      return true;
    }
  } catch {
    // On unsigned macOS builds Squirrel.Mac may reject auto-download: fall back seamlessly to direct .dmg
    const fallbackUrl = lastUpdateStatus.downloadUrl || getDirectInstallerUrl();
    broadcastUpdateStatus({
      state: "available",
      installMode: "external-download",
      downloadUrl: fallbackUrl,
      message: `Скачайте установщик v${lastUpdateStatus.availableVersion || "new"} напрямую с GitHub`,
    });
    openExternalSafe(fallbackUrl);
    return true;
  }
  return false;
}

function configureAutoUpdater() {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;
  const saved = loadDesktopSettings();
  autoUpdater.autoDownload = saved.autoDownloadUpdates;
  autoUpdater.allowPrerelease = saved.updateChannel === "beta";

  autoUpdater.setFeedURL({
    provider: "github",
    owner: RELEASES_OWNER,
    repo: RELEASES_REPO,
    releaseType: "release",
  });

  autoUpdater.on("checking-for-update", () => {
    broadcastUpdateStatus({
      state: "checking",
      message: "Проверка обновлений FRTRS на GitHub...",
      checkedAt: new Date().toISOString(),
    });
  });

  autoUpdater.on("update-available", (info) => {
    const ver = info?.version || null;
    const autoDl = loadDesktopSettings().autoDownloadUpdates;
    broadcastUpdateStatus({
      state: "available",
      availableVersion: ver,
      percent: 0,
      bytesPerSecond: 0,
      transferredBytes: 0,
      totalBytes: 0,
      installMode: IS_PORTABLE ? "external-download" : "auto",
      downloadUrl: getDirectInstallerUrl(),
      releaseDate: info?.releaseDate || null,
      message: autoDl
        ? `Найдена новая версия v${ver || ""} — скачиваем в фоне...`
        : `Найдена новая версия v${ver || ""} — нажмите «Скачать»`,
    });
  });

  autoUpdater.on("download-progress", (progress) => {
    const pct = typeof progress?.percent === "number" ? progress.percent : 0;
    broadcastUpdateStatus({
      state: "downloading",
      percent: pct,
      bytesPerSecond: typeof progress?.bytesPerSecond === "number" ? progress.bytesPerSecond : 0,
      transferredBytes: typeof progress?.transferred === "number" ? progress.transferred : 0,
      totalBytes: typeof progress?.total === "number" ? progress.total : 0,
      message: `Загрузка обновления: ${Math.round(pct)}%`,
    });
  });

  autoUpdater.on("update-downloaded", (info) => {
    const ver = info?.version || "";
    broadcastUpdateStatus({
      state: "downloaded",
      availableVersion: ver || null,
      percent: 100,
      installMode: "auto",
      message: `Обновление v${ver} готово к установке`,
    });

    if (Notification.isSupported()) {
      const note = new Notification({
        title: `FRTRS Terminal v${ver} готов`,
        body: "Нажмите, чтобы перезапустить и мгновенно применить обновление с GitHub.",
      });
      note.on("click", () => {
        isQuitting = true;
        autoUpdater.quitAndInstall(false, true);
      });
      note.show();
    }
  });

  autoUpdater.on("update-not-available", () => {
    broadcastUpdateStatus({
      state: "up-to-date",
      availableVersion: null,
      percent: 0,
      bytesPerSecond: 0,
      transferredBytes: 0,
      totalBytes: 0,
      message: "Установлена самая свежая версия с GitHub",
      checkedAt: new Date().toISOString(),
    });
  });

  autoUpdater.on("error", (err) => {
    const msg = err?.message ? String(err.message) : "";
    // Unsigned macOS Squirrel.Mac signature error: gracefully switch to direct DMG download mode
    if (IS_MAC && /code signature|signature|could not get code signature/i.test(msg)) {
      const ver = lastUpdateStatus.availableVersion;
      if (ver) {
        broadcastUpdateStatus({
          state: "available",
          installMode: "external-download",
          downloadUrl: getDirectInstallerUrl(),
          message: `Доступна версия v${ver} для macOS — нажмите, чтобы скачать .dmg`,
        });
        return;
      }
    }
    broadcastUpdateStatus({
      state: "error",
      message: msg ? msg.slice(0, 120) : "Ошибка проверки обновлений",
    });
  });
}

/** Sign-in pages of other companies open in the same window: only FRTRS may command the program. */
function handleFromApp(channel, listener) {
  ipcMain.handle(channel, (event, ...args) => {
    const page = event.senderFrame?.url ?? "";
    if (!isAllowedInternalUrl(page) && !isOfflinePage(page)) {
      throw new Error(`${channel} refused: the page is not FRTRS`);
    }
    return listener(event, ...args);
  });
}

function registerIpcHandlers() {
  handleFromApp("frtrs:get-info", () => {
    const settings = loadDesktopSettings();
    return {
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      isPackaged: app.isPackaged,
      isPortable: IS_PORTABLE,
      releasesUrl: RELEASES_PAGE_URL,
      hotkey: GLOBAL_HOTKEY,
      autoLaunch: app.getLoginItemSettings().openAtLogin,
      closeToTray: settings.closeToTray,
      autoDownloadUpdates: settings.autoDownloadUpdates,
      updateChannel: settings.updateChannel,
      dismissedVersion: settings.dismissedVersion,
      updateStatus: lastUpdateStatus,
    };
  });

  handleFromApp("frtrs:check-updates", () => checkForGitHubUpdates(true));

  handleFromApp("frtrs:download-update", () => downloadAvailableUpdate());

  handleFromApp("frtrs:install-update", () => {
    if (lastUpdateStatus.state === "downloaded") {
      isQuitting = true;
      autoUpdater.quitAndInstall(false, true);
      return true;
    }
    if (
      lastUpdateStatus.state === "available" &&
      lastUpdateStatus.installMode === "external-download"
    ) {
      openExternalSafe(lastUpdateStatus.downloadUrl || getDirectInstallerUrl());
      return true;
    }
    return false;
  });

  handleFromApp("frtrs:set-auto-download", (_event, enabled) => {
    const safeEnabled = Boolean(enabled);
    saveDesktopSettings({ autoDownloadUpdates: safeEnabled });
    autoUpdater.autoDownload = safeEnabled;
    refreshTrayMenu();
    return safeEnabled;
  });

  handleFromApp("frtrs:set-update-channel", (_event, channel) => {
    const safeChannel = channel === "beta" ? "beta" : "stable";
    saveDesktopSettings({ updateChannel: safeChannel });
    autoUpdater.allowPrerelease = safeChannel === "beta";
    refreshTrayMenu();
    return safeChannel;
  });

  handleFromApp("frtrs:dismiss-update", (_event, version) => {
    const safeVersion = typeof version === "string" && version.trim() ? version.trim().slice(0, 32) : null;
    saveDesktopSettings({ dismissedVersion: safeVersion });
    return safeVersion;
  });

  handleFromApp("frtrs:set-auto-launch", (_event, enabled) => {
    const safeEnabled = Boolean(enabled);
    try {
      app.setLoginItemSettings({ openAtLogin: safeEnabled });
    } catch {
      /* ignore */
    }
    refreshTrayMenu();
    return app.getLoginItemSettings().openAtLogin;
  });

  handleFromApp("frtrs:set-close-to-tray", (_event, enabled) => {
    const safeEnabled = Boolean(enabled);
    saveDesktopSettings({ closeToTray: safeEnabled });
    refreshTrayMenu();
    return safeEnabled;
  });

  handleFromApp("frtrs:reload-live", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      void mainWindow.loadURL(getAppStartUrl("/"));
      return true;
    }
    return false;
  });

  handleFromApp("frtrs:open-releases", () => {
    openExternalSafe(RELEASES_PAGE_URL);
    return true;
  });

  handleFromApp("frtrs:toggle-focus-hud", (_event, enable) =>
    applyFocusHudMode(typeof enable === "boolean" ? enable : undefined),
  );

  handleFromApp("frtrs:set-timer-status", (_event, payload) => applyTimerStatus(payload));

  handleFromApp("frtrs:notify-sprint", (_event, payload) => showSprintNotification(payload));
}

app.on("second-instance", () => {
  focusMainWindow();
});

app.on("activate", () => {
  focusMainWindow();
});

app.whenReady().then(() => {
  if (IS_WIN) {
    app.setAppUserModelId("world.mydreamreal.frtrs");
  }

  configureAutoUpdater();
  registerIpcHandlers();
  buildMacApplicationMenu();
  createMainWindow();
  createTray();

  // Register global summon hotkey (Ctrl+Shift+Alt+F / Cmd+Shift+Alt+F)
  try {
    globalShortcut.register(GLOBAL_HOTKEY, () => {
      if (mainWindow && mainWindow.isVisible() && mainWindow.isFocused()) {
        mainWindow.hide();
      } else {
        focusMainWindow();
      }
    });
  } catch {
    /* ignore if another app owns this shortcut */
  }

  // Register global Focus HUD hotkey (Alt+Shift+H)
  try {
    globalShortcut.register(HUD_HOTKEY, () => {
      applyFocusHudMode();
    });
  } catch {
    /* ignore if another app owns this shortcut */
  }

  // Initial GitHub update check 10s after boot, then automatically every 4 hours (continuous daily updates)
  setTimeout(() => {
    void checkForGitHubUpdates(false);
  }, 10_000);

  updateCheckTimer = setInterval(() => {
    void checkForGitHubUpdates(false);
  }, UPDATE_CHECK_INTERVAL_MS);
});

app.on("before-quit", () => {
  isQuitting = true;
  if (updateCheckTimer) clearInterval(updateCheckTimer);
});

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
