'use strict';

// Desktop-Mitteilungen und Badge-Zähler. Unter macOS zeigt das System
// Mitteilungen nur für signierte Apps (siehe docs/UNSIGNED-BUILDS.md).

const { Notification, app, ipcMain } = require('electron');

// Gemeinsame Abhängigkeiten aus main.js — gesetzt durch init()
let addLogEntry, getMainWindow, getNotificationIconPath, store;

function init(ctx) {
  ({ addLogEntry, getMainWindow, getNotificationIconPath, store } = ctx);
}

// ============ NOTIFICATION FUNCTIONS ============

// v2.3.0: Updated to use notification icon with transparent background
function showNotification(title, body, onClick = null) {
  if (!Notification.isSupported()) {
    console.log('Notifications not supported');
    return;
  }

  const notification = new Notification({
    title,
    body,
    icon: getNotificationIconPath(),
    silent: store.get('appSettings.notificationSound', true) === false
  });

  if (onClick) {
    notification.on('click', onClick);
  }
  // v9.0 (Electron ≥42): macOS zeigt Mitteilungen nur noch für code-signierte
  // Apps (UNNotification). Bei unsignierten Builds einmal erklären statt still
  // zu scheitern — die Ungelesen-Zahl im Dock funktioniert weiterhin.
  notification.on('failed', (_event, error) => {
    if (notificationFailureLogged) return;
    notificationFailureLogged = true;
    console.warn('[Notification] Anzeige fehlgeschlagen:', error);
    addLogEntry('app_start', 'Systemmitteilungen nicht verfügbar',
      process.platform === 'darwin'
        ? 'macOS zeigt Mitteilungen nur für signierte Apps an (siehe docs/UNSIGNED-BUILDS.md). Die Ungelesen-Zahl im Dock funktioniert weiterhin.'
        : String(error || ''));
  });

  notification.show();
  return notification;
}
let notificationFailureLogged = false;

function updateBadgeCount(count) {
  try {
    if (process.platform === 'darwin') {
      app.dock?.setBadge(count > 0 ? String(count) : '');
    } else if (process.platform === 'linux') {
      // Seit Electron 44 unter Linux wirkungslos (Unity-API entfernt) —
      // die Ungelesen-Zahl steht zusätzlich im Fenstertitel
      if (app.setBadgeCount) {
        app.setBadgeCount(count);
      }
    }
    // Windows: kein natives Zahlen-Badge — der Fenstertitel zeigt den Zähler.
  } catch (e) {
    console.warn('[Badge] update error:', e.message);
  }
}


// === NOTIFICATIONS ===
ipcMain.handle('notification:show', async (event, { title, body }) => {
  const settings = store.get('appSettings', {});
  if (settings.notificationsEnabled === false) {
    return { success: false, reason: 'disabled' };
  }
  
  showNotification(title, body, () => {
    if (getMainWindow()) {
      getMainWindow().show();
      getMainWindow().focus();
    }
  });
  return { success: true };
});

ipcMain.handle('notification:setBadge', async (event, count) => {
  updateBadgeCount(count);
  return { success: true };
});

module.exports = { init, showNotification };
