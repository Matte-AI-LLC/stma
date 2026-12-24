// Public, static scripts. No session data, cache of decisions, or notification
// actions. The page is the only place a signed-in user can act.
export const inboxWorker = String.raw`
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
const destination = item =>
  item && ['source', 'question', 'delivery'].includes(item.kind) &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(item.ref)
    ? '/app/inbox/' + item.kind + '/' + item.ref + '?from=alert' : '/app/inbox';
self.addEventListener('push', event => {
  let item;
  try { item = event.data.json(); } catch {}
  event.waitUntil(self.registration.showNotification('STMA', {
    body: 'A decision needs your attention. Open your inbox to review it.',
    icon: '/app/inbox/icon-512.png',
    tag: destination(item),
    data: item && { kind: item.kind, ref: item.ref }
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow(destination(event.notification.data)));
});
`;

export const alertClient = String.raw`
(() => {
  const button = document.querySelector('#inbox-alert-toggle');
  const status = document.querySelector('#inbox-alert-status');
  if (!button || !status) return;
  let on = button.dataset.enabled === 'yes';
  const supports = window.isSecureContext && 'serviceWorker' in navigator &&
    'PushManager' in window && 'Notification' in window;
  if (!supports && !on) {
    status.textContent = 'Use a browser with Web Push. On iPhone or iPad, add Inbox to your Home Screen and open it there.';
    button.disabled = true;
    return;
  }
  const post = async (action, body = {}) => {
    const r = await fetch('/app/inbox/alerts/' + action, {
      method: 'POST', credentials: 'same-origin', redirect: 'error',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    if (!r.ok) throw Error();
    return r.json();
  };
  const bytes = key => {
    const data = key.replace(/-/g, '+').replace(/_/g, '/');
    return Uint8Array.from(atob(data.padEnd(Math.ceil(data.length / 4) * 4, '=')), c => c.charCodeAt(0));
  };
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      if (on) {
        await post('off');
        on = false;
        status.textContent = 'Alerts are off for this session.';
        try {
          const registration = await navigator.serviceWorker.getRegistration('/app/inbox');
          const current = await registration?.pushManager.getSubscription();
          if (current) await current.unsubscribe();
        } catch {}
      } else {
        if (await Notification.requestPermission() !== 'granted') {
          status.textContent = 'Alerts are off. Allow notifications for this site in browser settings to enable them.';
          return;
        }
        status.textContent = 'Connecting this browser…';
        const { publicKey } = await post('key');
        const registration = await navigator.serviceWorker.register('/app/inbox/worker.js', { scope: '/app/inbox' });
        await Promise.race([navigator.serviceWorker.ready, new Promise((_, reject) => setTimeout(reject, 15000))]);
        const old = await registration.pushManager.getSubscription();
        if (old) await old.unsubscribe();
        const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(publicKey) });
        try {
          await post('on', subscription.toJSON());
        } catch (error) {
          await subscription.unsubscribe();
          throw error;
        }
        on = true;
        status.textContent = 'Alerts are on until sign-out or expiry. You can turn them off here.';
      }
    } catch {
      status.textContent = 'Could not change alerts. Refresh to check the current setting or open Inbox directly.';
    } finally {
      document.querySelector('#inbox-alert-label').textContent = 'Decision alerts · ' + (on ? 'On' : 'Off');
      button.textContent = on ? 'Turn off alerts' : 'Enable alerts on this browser';
      button.disabled = false;
    }
  });
})();
`;
