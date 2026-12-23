// @ts-check
(function() {
    'use strict';

    // Секрет моста на этот запуск. Мост (window.ipc, ZaliAndroidBridge) виден
    // ЛЮБОМУ фрейму вебвью, в том числе песочнице аддона (interface/addons*.js),
    // поэтому Windows/WRY и Android принимают только сообщения с этим полем.
    // Оболочка кладёт его document-start скриптом только в верхний фрейм; здесь он
    // уходит в замыкание и пропадает из window — дочерний фрейм с opaque-origin до
    // замыкания родителя не дотянется. macOS Swift вместо этого проверяет
    // isMainFrame и поле игнорирует.
    const bridgeNonce = window.top === window && typeof window.__ZALI_BRIDGE_NONCE__ === 'string'
        ? window.__ZALI_BRIDGE_NONCE__
        : '';
    try { delete window.__ZALI_BRIDGE_NONCE__; } catch (e) { /* не наше свойство — оставляем */ }

    function serializeWithNonce(payload) {
        let message = payload;
        if (typeof payload === 'string') {
            try { message = JSON.parse(payload); } catch (e) { return payload; }
        }
        if (!bridgeNonce || !message || typeof message !== 'object' || Array.isArray(message)) {
            return typeof payload === 'string' ? payload : JSON.stringify(payload);
        }
        return JSON.stringify({ ...message, bridgeNonce });
    }

    function createNativeBridge() {
        const macBridge = window.webkit?.messageHandlers?.nativeApp || null;
        const wryBridge = window.ipc?.postMessage ? window.ipc : null;
        const webView2Bridge = window.chrome?.webview?.postMessage ? window.chrome.webview : null;
        // Android's WebView.addJavascriptInterface() only exposes plain methods on a
        // named window object (not a .postMessage(obj) pattern that accepts arbitrary
        // JS objects like WKWebView's message handlers) — the native side only ever
        // sees strings, so payloads are always JSON-stringified first, same as wry/webview2.
        const androidBridge = window.ZaliAndroidBridge?.postMessage ? window.ZaliAndroidBridge : null;

        const transport = macBridge
            ? {
                kind: 'webkit',
                postMessage(payload) {
                    macBridge.postMessage(payload);
                    return true;
                },
            }
            : wryBridge
                ? {
                    kind: 'ipc',
                    postMessage(payload) {
                        wryBridge.postMessage(serializeWithNonce(payload));
                        return true;
                    },
                }
                : webView2Bridge
                    ? {
                        kind: 'webview2',
                        postMessage(payload) {
                            webView2Bridge.postMessage(serializeWithNonce(payload));
                            return true;
                        },
                    }
                    : androidBridge
                        ? {
                            kind: 'android',
                            postMessage(payload) {
                                androidBridge.postMessage(serializeWithNonce(payload));
                                return true;
                            },
                        }
                        : null;

        const defaultCaps = macBridge
            ? {
                sendMessage: true,
                sessionSync: true,
                networkConfig: true,
                setKey: true,
                saveMessageCache: true,
                downloadAttachment: true,
                serverHistory: true,
                avatarFetch: true,
                // The shell that serves this JS is the shell that handles it —
                // both ship from the same build, so there is no older-native case.
                editMessage: true,
                tenor: true,
                voice: true,
                windowDrag: true,
            }
            : transport
                ? {
                    sendMessage: true,
                sessionSync: true,
                networkConfig: true,
                setKey: true,
                saveMessageCache: true,
                downloadAttachment: false,
                serverHistory: false,
                // Mobile shells have no EDIT_MESSAGE handler; those fall back to
                // the in-browser WASM path (browserEditMessage).
                editMessage: false,
                tenor: false,
                voice: false,
                    windowDrag: false,
                }
                : {};

        const injectedCaps = window.__ZALI_NATIVE_CAPS__ && typeof window.__ZALI_NATIVE_CAPS__ === 'object'
            ? window.__ZALI_NATIVE_CAPS__
            : {};

        return {
            available: !!transport,
            transport: transport ? transport.kind : 'none',
            supports: { ...defaultCaps, ...injectedCaps },
            postMessage(payload) {
                if (!transport) return false;
                return transport.postMessage(payload);
            },
        };
    }

    window.__ZALI_NATIVE = createNativeBridge();

    // Register the app-shell service worker only in standalone browser/PWA mode — native
    // shells (macOS/Windows) load this HTML via loadHTMLString/a data string with no real
    // origin, where SW registration would be meaningless at best. See web/service-worker.js.
    if (!window.__ZALI_NATIVE?.available && 'serviceWorker' in navigator) {
        window.addEventListener('load', () => {
            // Абсолютный путь: скрипт всегда лежит в корне хоста. Там, где клиент в
            // подкаталоге (msg.zalikus.org/web/), это копия с APP_ROOT = '/web/'.
            navigator.serviceWorker.register('/service-worker.js').catch(() => {});
        });
    }

    // Create the minimal JS-side loader (only interface + styler)
    const loader = new ZaliLoader();

    // Register only frontend modules.
    // Crypto, Net, Bus logic live in the Rust backend (Core crate).
    loader.register(new ZaliStyler());
    loader.register(new ZaliInterface());

    // Initialize all registered modules
    loader.init();

    // Expose loader to window for native iOS/macOS WebView invocation
    window.loader = loader;
    
    // Legacy helper functions that native layer calls directly
    window.receiveMessage = function(...args) {
        if (args.length === 1 && args[0] && typeof args[0] === 'object') {
            loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.RECEIVE_MESSAGE || 'receive_message'}`, args[0]);
            return;
        }
        const [id, sender, receiver, text, attachments, serverId, channelId] = args;
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.RECEIVE_MESSAGE || 'receive_message'}`, { id, sender, receiver, text, attachments, serverId, channelId });
    };
    window.receiveReactionUpdate = function(payload) {
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.REACTION_UPDATED || 'reaction_updated'}`, payload);
    };
    window.receiveMessageDeleted = function(payload) {
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.MESSAGE_DELETED || 'message_deleted'}`, payload);
    };
    window.receiveMessageEdited = function(payload) {
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.MESSAGE_EDITED || 'message_edited'}`, payload);
    };
    window.receiveVoiceEvent = function(payload) {
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.VOICE_EVENT || 'voice_event'}`, payload);
    };
    // Общий приёмник WS-кадров от нативной оболочки. Оболочка зовёт его для
    // всего, что не разобрала сама, и передаёт кадр как есть — разбор целиком
    // на стороне JS (dispatchRealtimeEvent). Так новый тип события с сервера
    // не требует правок в macOS/Windows/Android по отдельности.
    window.receiveRealtimeEvent = function(payload) {
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.REALTIME_EVENT || 'realtime_event'}`, payload);
    };
    window.setUsers = function(users) {
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.SET_USERS || 'set_users'}`, users);
    };
    window.setContacts = function(contacts) {
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.SET_CONTACTS || 'set_contacts'}`, contacts);
    };
    window.setSession = function(session) {
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.SET_SESSION || 'set_session'}`, session);
    };
    window.loadHistory = function(messages) {
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.LOAD_HISTORY || 'load_history'}`, messages);
    };
    window.refreshAfterKey = function() {
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.REFRESH_AFTER_KEY || 'refresh_after_key'}`);
    };
    window.retryPublishKeys = function() {
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.RETRY_PUBLISH_KEYS || 'retry_publish_keys'}`);
    };
    // Carries its payload, unlike retryPublishKeys: the scope decides which keys to
    // republish, and the answer includes historical candidates the sweep never sends.
    window.keyRepublishRequest = function(payload) {
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.KEY_REPUBLISH_REQUEST || 'key_republish_request'}`, payload);
    };
    // macOS зовёт тремя аргументами, Android — одним объектом (в нём ещё `partial`). Раньше объект
    // попадал в serverId, channelId оставался пустым, и история каналов на Android молча
    // отбрасывалась: на телефоне были видны только сообщения, пришедшие вживую.
    window.loadServerHistory = function(serverId, channelId, messages) {
        const payload = serverId && typeof serverId === 'object' ? serverId : { serverId, channelId, messages };
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.LOAD_SERVER_HISTORY || 'load_server_history'}`, payload);
    };
    window.setLoading = function(on) {
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.SET_LOADING || 'set_loading'}`, on);
    };
    window.setConnectionStatus = function(connected) {
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.SET_CONNECTION_STATUS || 'set_connection_status'}`, connected);
    };
    window.avatarUpdated = function(username) {
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.AVATAR_UPDATED || 'avatar_updated'}`, { username, deleted: false });
    };
    window.avatarDeleted = function(username) {
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.AVATAR_UPDATED || 'avatar_updated'}`, { username, deleted: true });
    };
    window.addLog = function(type, msg) {
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.ADD_LOG_ENTRY || 'add_log_entry'}`, { type, msg, ts: new Date().toLocaleTimeString() });
    };

    const hasNativeBridge = !!window.__ZALI_NATIVE?.available;
    if (!hasNativeBridge) {
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.SET_USERS || 'set_users'}`, ['Alice', 'Bob', 'Zalikus']);
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.SET_LOADING || 'set_loading'}`, false);
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.SET_CONNECTION_STATUS || 'set_connection_status'}`, false);
        loader.bus.send(`${'zali_interface'}:${window.ZaliBusEvents?.ADD_LOG_ENTRY || 'add_log_entry'}`, {
            type: 'WARN',
            msg: 'Запущен браузерный режим без native bridge: доступен просмотр интерфейса',
            ts: new Date().toLocaleTimeString()
        });
    }
})();
