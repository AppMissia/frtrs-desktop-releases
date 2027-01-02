"use strict";

const { contextBridge, ipcRenderer } = require("electron");

/**
 * Zero-Trust preload bridge for FRTRS Desktop (Windows & macOS).
 * Exposes ONLY minimal, explicit IPC methods to https://www.mydreamreal.world.
 */
contextBridge.exposeInMainWorld("frtrsDesktop", {
  isDesktop: true,
  platform: process.platform,
  getInfo: () => ipcRenderer.invoke("frtrs:get-info"),
  checkForUpdates: () => ipcRenderer.invoke("frtrs:check-updates"),
  downloadUpdate: () => ipcRenderer.invoke("frtrs:download-update"),
  installUpdateNow: () => ipcRenderer.invoke("frtrs:install-update"),
  setAutoDownload: (enabled) => ipcRenderer.invoke("frtrs:set-auto-download", Boolean(enabled)),
  dismissUpdate: (version) => ipcRenderer.invoke("frtrs:dismiss-update", version ?? null),
  setAutoLaunch: (enabled) => ipcRenderer.invoke("frtrs:set-auto-launch", Boolean(enabled)),
  setCloseToTray: (enabled) => ipcRenderer.invoke("frtrs:set-close-to-tray", Boolean(enabled)),
  reloadLive: () => ipcRenderer.invoke("frtrs:reload-live"),
  openReleasesPage: () => ipcRenderer.invoke("frtrs:open-releases"),
  toggleFocusHud: (enable) =>
    ipcRenderer.invoke("frtrs:toggle-focus-hud", typeof enable === "boolean" ? enable : null),
  setTimerStatus: (payload) => ipcRenderer.invoke("frtrs:set-timer-status", payload),
  onHudModeChange: (callback) => {
    if (typeof callback !== "function") return () => {};
    const handler = (_event, state) => callback(Boolean(state?.active));
    ipcRenderer.on("frtrs:hud-mode", handler);
    return () => ipcRenderer.removeListener("frtrs:hud-mode", handler);
  },
  onUpdateStatus: (callback) => {
    if (typeof callback !== "function") return () => {};
    const handler = (_event, status) => callback(status);
    ipcRenderer.on("frtrs:update-status", handler);
    return () => ipcRenderer.removeListener("frtrs:update-status", handler);
  },
});
