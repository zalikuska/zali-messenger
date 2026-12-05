// --- ZaliAttachmentStore: байты вложений браузера/PWA в IndexedDB. ---
//
// Зачем не localStorage: квота там маленькая (~5 МБ на origin в WKWebView), и фото
// по одному не помещаются. Из-за этого в PWA на iPhone после каждого запуска все фото
// заново качались с сервера, а при обрыве загрузки оставались серой карточкой. IndexedDB
// держит Blob без base64 и с квотой на порядки больше.
//
// Ключ — тот же, что у attachmentStorageKey() (id#позиция#имя). Значение —
// { blob, at } (at — время записи; старые записи — голый Blob, считаются самыми старыми).
// База ограничена (MAX_ENTRIES / MAX_BYTES): раз за запуск, после первой записи,
// самые старые записи сверх лимита удаляются — иначе она росла бы без конца.
// Все методы не бросают исключений: при отсутствии IndexedDB, отказе квоты или
// заблокированной базе они отдают false/null, и вызывающий код просто качает заново.

(function () {
    const DB_NAME = 'zali_attachment_bytes_v1';
    const STORE = 'bytes';
    const MAX_ENTRIES = 3000;
    const MAX_BYTES = 512 * 1024 * 1024;
    let dbPromise = null;
    let pruneScheduled = false;

    function blobOf(value) {
        if (value instanceof Blob) return value;
        return value && value.blob instanceof Blob ? value.blob : null;
    }

    function open() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve) => {
            if (!window.indexedDB) { resolve(null); return; }
            let request;
            try {
                request = window.indexedDB.open(DB_NAME, 1);
            } catch (e) {
                resolve(null);
                return;
            }
            request.onupgradeneeded = () => {
                const db = request.result;
                if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
            };
            request.onsuccess = () => {
                const db = request.result;
                // Чужое удаление базы (сброс данных в другой вкладке) не должно висеть
                // из-за нашего открытого соединения: отпускаем его и забываем.
                db.onversionchange = () => { db.close(); dbPromise = null; };
                resolve(db);
            };
            request.onerror = () => resolve(null);
            request.onblocked = () => resolve(null);
        }).then((db) => {
            // Не открылась — не запоминаем отказ: следующая запись попробует снова.
            if (!db) dbPromise = null;
            return db;
        });
        return dbPromise;
    }

    // Ключи, записанные в этом сеансе, и когда. Сборщик мусора (storage.js) их не трогает:
    // байты пишутся раньше, чем сообщение получает в ленте свой серверный id
    // (своё отправленное ждёт finalizePendingMessage), и такой ключ ещё ни на что не ссылается.
    const recentPuts = new Map();

    function recentlyPut(key, withinMs = 10 * 60 * 1000) {
        const at = recentPuts.get(key);
        return !!at && Date.now() - at < withinMs;
    }

    async function put(key, blob) {
        if (!key || !(blob instanceof Blob)) return false;
        recentPuts.set(key, Date.now());
        const db = await open();
        if (!db) return false;
        return new Promise((resolve) => {
            try {
                const tx = db.transaction(STORE, 'readwrite');
                tx.objectStore(STORE).put({ blob, at: Date.now() }, key);
                tx.oncomplete = () => {
                    if (!pruneScheduled) {
                        pruneScheduled = true;
                        setTimeout(() => { void prune(); }, 5000);
                    }
                    resolve(true);
                };
                tx.onerror = () => resolve(false);
                tx.onabort = () => resolve(false);
            } catch (e) {
                resolve(false);
            }
        });
    }

    async function get(key) {
        if (!key) return null;
        const db = await open();
        if (!db) return null;
        return new Promise((resolve) => {
            try {
                const request = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
                request.onsuccess = () => resolve(blobOf(request.result));
                request.onerror = () => resolve(null);
            } catch (e) {
                resolve(null);
            }
        });
    }

    // Все ключи базы (всех аккаунтов): сборщик мусора сам отбирает свои.
    async function keys() {
        const db = await open();
        if (!db) return [];
        return new Promise((resolve) => {
            try {
                const request = db.transaction(STORE, 'readonly').objectStore(STORE).getAllKeys();
                request.onsuccess = () => resolve(Array.from(request.result || [], String));
                request.onerror = () => resolve([]);
            } catch (e) {
                resolve([]);
            }
        });
    }

    async function remove(key) {
        if (!key) return false;
        const db = await open();
        if (!db) return false;
        return new Promise((resolve) => {
            try {
                const tx = db.transaction(STORE, 'readwrite');
                tx.objectStore(STORE).delete(key);
                tx.oncomplete = () => resolve(true);
                tx.onerror = () => resolve(false);
                tx.onabort = () => resolve(false);
            } catch (e) {
                resolve(false);
            }
        });
    }

    // Полное удаление базы при сбросе локальных данных. Соединение закрываем
    // сами, иначе удаление блокируется открытым handle этой же вкладки.
    function destroy() {
        const pending = dbPromise;
        dbPromise = null;
        if (pending) pending.then((db) => { try { db?.close(); } catch (e) {} });
        try {
            if (window.indexedDB) window.indexedDB.deleteDatabase(DB_NAME);
        } catch (e) { /* IndexedDB недоступен — удалять нечего */ }
    }

    // Удаляет самые старые записи, пока база не уложится в лимиты. Обходит все
    // значения курсором — только размеры и время, Blob'ы при этом не читаются.
    async function prune() {
        const db = await open();
        if (!db) return 0;
        const rows = await new Promise((resolve) => {
            const out = [];
            try {
                const request = db.transaction(STORE, 'readonly').objectStore(STORE).openCursor();
                request.onsuccess = () => {
                    const cursor = request.result;
                    if (!cursor) { resolve(out); return; }
                    const value = cursor.value;
                    const blob = blobOf(value);
                    out.push({ key: cursor.key, at: value instanceof Blob ? 0 : Number(value?.at || 0), size: blob ? blob.size : 0 });
                    cursor.continue();
                };
                request.onerror = () => resolve(out);
            } catch (e) {
                resolve(out);
            }
        });
        let total = rows.reduce((n, r) => n + r.size, 0);
        let count = rows.length;
        if (count <= MAX_ENTRIES && total <= MAX_BYTES) return 0;
        rows.sort((a, b) => a.at - b.at);
        const drop = [];
        for (const row of rows) {
            if (count <= MAX_ENTRIES && total <= MAX_BYTES) break;
            drop.push(row.key);
            count -= 1;
            total -= row.size;
        }
        return new Promise((resolve) => {
            try {
                const tx = db.transaction(STORE, 'readwrite');
                const store = tx.objectStore(STORE);
                for (const key of drop) store.delete(key);
                tx.oncomplete = () => resolve(drop.length);
                tx.onerror = () => resolve(0);
                tx.onabort = () => resolve(0);
            } catch (e) {
                resolve(0);
            }
        });
    }

    window.ZaliAttachmentStore = { put, get, prune, keys, delete: remove, destroy, recentlyPut };
})();
