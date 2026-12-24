/* 정다움 국어 학습 플래너 · 웹 푸시 서비스 워커
 * - 푸시를 받으면 알림을 띄우고, 알림을 누르면 이미 열려 있는 탭을 포커스하거나 앱을 엽니다.
 */
const DEFAULT_TITLE = '안민정 선생님 피드백';
const DEFAULT_BODY = '새 피드백이 도착했어요. 앱에서 확인해 보세요.';

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function readPushData(event) {
  const fallback = { title: DEFAULT_TITLE, body: DEFAULT_BODY, url: self.registration.scope };
  if (!event.data) return fallback;
  try {
    const parsed = event.data.json();
    if (parsed && typeof parsed === 'object') {
      return Object.assign({}, fallback, parsed);
    }
  } catch (e) {
    try {
      const text = event.data.text();
      if (text) return Object.assign({}, fallback, { body: text });
    } catch (e2) {}
  }
  return fallback;
}

self.addEventListener('push', (event) => {
  const data = readPushData(event);
  const options = {
    body: data.body || DEFAULT_BODY,
    icon: './icon-512.png',
    badge: './favicon.png',
    tag: data.tag || ('jd-feedback-' + (data.comment_id || Date.now())),
    renotify: true,
    vibrate: [120, 60, 120],
    data: {
      url: data.url || self.registration.scope,
      comment_id: data.comment_id || null
    }
  };
  event.waitUntil(self.registration.showNotification(data.title || DEFAULT_TITLE, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || self.registration.scope;

  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      const clientUrl = client.url || '';
      if (clientUrl.indexOf(self.registration.scope) === 0) {
        if ('focus' in client) {
          try { return await client.focus(); } catch (e) {}
        }
      }
    }
    if (self.clients.openWindow) {
      return self.clients.openWindow(target);
    }
    return undefined;
  })());
});
