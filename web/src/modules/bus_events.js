// @ts-check
(function() {
    'use strict';

    /**
     * @enum {string}
     */
    const ZaliBusEvents = Object.freeze({
        RECEIVE_MESSAGE: 'receive_message',
        SET_USERS: 'set_users',
        SET_CONTACTS: 'set_contacts',
        SET_SESSION: 'set_session',
        LOAD_HISTORY: 'load_history',
        LOAD_SERVER_HISTORY: 'load_server_history',
        REFRESH_AFTER_KEY: 'refresh_after_key',
        RETRY_PUBLISH_KEYS: 'retry_publish_keys',
        KEY_REPUBLISH_REQUEST: 'key_republish_request',
        SYNC_ACTIVE_CONVERSATION: 'sync_active_conversation',
        SET_LOADING: 'set_loading',
        SET_CONNECTION_STATUS: 'set_connection_status',
        ON_SEND_SUCCESS: 'on_send_success',
        ON_SEND_ERROR: 'on_send_error',
        ON_SEND_PROGRESS: 'on_send_progress',
        ON_DOWNLOAD_PROGRESS: 'on_download_progress',
        REACTION_UPDATED: 'reaction_updated',
        MESSAGE_DELETED: 'message_deleted',
        MESSAGE_EDITED: 'message_edited',
        AVATAR_UPDATED: 'avatar_updated',
        TENOR_RESOLVED: 'tenor_resolved',
        AUTH_RESPONSE: 'auth_response',
        NATIVE_RESPONSE: 'native_response',
        ADD_LOG_ENTRY: 'add_log_entry',
        VOICE_EVENT: 'voice_event',
        // Общий проброс: нативная оболочка отдаёт сюда ЛЮБОЙ типизированный
        // WS-кадр, который не разобрала сама. Нужен, чтобы новый тип события
        // с сервера не требовал правок в трёх оболочках — см. dispatchRealtimeEvent.
        REALTIME_EVENT: 'realtime_event',
        UPDATE_EVENT: 'update_event',
        SCREEN_CAPTURE_FRAME: 'screen_capture_frame',
        SCREEN_CAPTURE_ERROR: 'screen_capture_error',
        // События аддона хаба от оболочки (строки процесса-бэкенда, его выход) —
        // см. onNativeAddonEvent в interface/addons_elevated.js.
        ADDON_EVENT: 'addon_event',
        // Нативный захват микрофона/камеры/экрана (interface/native_media.js):
        // ответы на MEDIA_REQUEST и события потоков — {event, requestId?, stream?, …}.
        MEDIA_EVENT: 'media_event',
        // Галерея внутри приложения на Android (interface/media_sheet.js, MediaGallery.kt):
        // {event: 'list' | 'captured' | 'capture_cancelled' | 'capture_failed', requestId, …}.
        GALLERY_EVENT: 'gallery_event',
    });

    window.ZaliBusEvents = ZaliBusEvents;
})();
