// Note — service worker tối thiểu (để cài được thành app). Luôn lấy dữ liệu mới từ máy chủ.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => { /* để trình duyệt tự tải */ });
