// ClassMate Service Worker — Phase 3C Web Push Foundation
// Served from: /sw.js (Vite copies public/ files as-is to dist root)
// This file must NOT contain any secrets, VAPID private keys, or hard-coded timetable data.

const CLASSMATE_APP_URL = self.location.origin;
const DIAGNOSTICS_CHANNEL = 'classmate-push-diagnostics';

function broadcastDiagnostic(message) {
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(DIAGNOSTICS_CHANNEL);
      ch.postMessage(message);
      ch.close();
    }
  } catch {
    // Ignore BroadcastChannel errors
  }
}

// ---------------------------------------------------------------------------
// Install — activate immediately so the SW takes over without waiting
// ---------------------------------------------------------------------------
self.addEventListener('install', () => {
  self.skipWaiting();
});

// ---------------------------------------------------------------------------
// Activate — claim existing clients immediately
// ---------------------------------------------------------------------------
self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// ---------------------------------------------------------------------------
// Fetch — pass-through listener to satisfy PWA installability requirements
// ---------------------------------------------------------------------------
self.addEventListener('fetch', () => {
  // Pass-through: allows browser default handling without network interception
});

// ---------------------------------------------------------------------------
// Push — receive a push message from the server
//
// Expected payload JSON shape (all fields optional with sensible fallbacks):
// {
//   "title": "ClassMate — Upcoming Class",
//   "body": "OOPS starts in 10 minutes. Mr. Dhaneshwar Kumar • Room 204",
//   "url": "/"
// }
// ---------------------------------------------------------------------------
self.addEventListener('push', (event) => {
  let data = {};

  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        data = parsed;
      } else if (parsed != null) {
        data = { body: String(parsed) };
      }
    } catch {
      try {
        data = { body: event.data.text() };
      } catch {
        data = {};
      }
    }
  }

  const title = data.title || 'ClassMate';
  const traceId = data.traceId || null;
  const tag = data.tag || `classmate-push-${Date.now()}`;
  const options = {
    body: data.body || 'You have a new reminder from ClassMate.',
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag,
    renotify: false,
    data: {
      url: data.url || '/',
      traceId,
    },
    requireInteraction: false,
  };

  broadcastDiagnostic({
    type: 'SW_PUSH_RECEIVED',
    traceId,
    tag,
    timestamp: new Date().toISOString(),
  });

  event.waitUntil(
    self.registration
      .showNotification(title, options)
      .then(() => {
        broadcastDiagnostic({
          type: 'SW_NOTIFICATION_SHOWN',
          traceId,
          ok: true,
          timestamp: new Date().toISOString(),
        });
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[ClassMate SW] showNotification failed:', msg);
        broadcastDiagnostic({
          type: 'SW_NOTIFICATION_SHOWN',
          traceId,
          ok: false,
          error: msg,
          timestamp: new Date().toISOString(),
        });
      })
  );
});

// ---------------------------------------------------------------------------
// Notification Click — open or focus the ClassMate app window
// ---------------------------------------------------------------------------
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const rawUrl = (event.notification.data && event.notification.data.url) || '/';
  const targetUrl = new URL(rawUrl, CLASSMATE_APP_URL).href;
  const targetOrigin = new URL(targetUrl).origin;

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then(async (clientList) => {
        for (const client of clientList) {
          try {
            if (new URL(client.url).origin === targetOrigin && 'focus' in client) {
              if (client.url !== targetUrl && 'navigate' in client) {
                await client.navigate(targetUrl);
              }
              return client.focus();
            }
          } catch {
            // Ignore malformed client URLs
          }
        }
        if (self.clients.openWindow) {
          return self.clients.openWindow(targetUrl);
        }
      })
  );
});

