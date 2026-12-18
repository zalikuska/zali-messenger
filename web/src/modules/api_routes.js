// @ts-check
(function() {
    'use strict';

    const API_VERSION_PREFIX = '/api';
    const apiRoute = (path) => `${API_VERSION_PREFIX}${path}`;

    const API_ROUTES = Object.freeze({
        devices: {
            list: apiRoute('/devices'),
            activity: apiRoute('/devices/activity'),
            byId: (id) => apiRoute(`/devices/${encodeURIComponent(id)}`),
            approve: apiRoute('/devices/approve'),
            publicByUser: (username) => apiRoute(`/users/${encodeURIComponent(username)}/devices`),
        },
        presence: apiRoute('/presence'),
        // Время сервера: окно конвертов v2 решается по нему, а не по часам устройства.
        time: apiRoute('/time'),
        vault: {
            events: apiRoute('/vault/events'),
        },
        keyEnvelopes: {
            // account — отдать и конверты, адресованные аккаунту (v4, account_keys.js).
            // after — только конверты не старше этой отметки (createdAt из ответа): курсор клиента.
            list: (deviceId = '', { account = false, after = '' } = {}) => apiRoute(`/key-envelopes${deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : ''}${account ? `${deviceId ? '&' : '?'}account=1` : ''}${after ? `${deviceId || account ? '&' : '?'}after=${encodeURIComponent(after)}` : ''}`),
            base: apiRoute('/key-envelopes'),
        },
        conversationKeys: {
            republish: apiRoute('/conversation-keys/republish'),
        },
        historyTickets: apiRoute('/history-tickets'),
        voice: {
            turnCredentials: apiRoute('/voice/turn-credentials'),
        },
        discover: {
            servers: apiRoute('/discover/servers'),
        },
        // Выбор GIF: сервер отдаёт только ключ KLIPY (server/src/gifs.rs).
        gifs: {
            config: apiRoute('/gifs/config'),
        },
        auth: {
            me: apiRoute('/auth/me'),
            register: apiRoute('/auth/register'),
            login: apiRoute('/auth/login'),
            refresh: apiRoute('/auth/refresh'),
            wsTicket: apiRoute('/auth/ws-ticket'),
            password: apiRoute('/auth/password'),
            // Почта аккаунта и сброс пароля по ней (server/src/account_email.rs).
            emailConfig: apiRoute('/auth/email/config'),
            email: apiRoute('/auth/email'),
            emailResend: apiRoute('/auth/email/resend'),
            emailConfirm: apiRoute('/auth/email/confirm'),
            emailPending: apiRoute('/auth/email/pending'),
            passwordReset: apiRoute('/auth/password-reset'),
            passwordResetVerify: apiRoute('/auth/password-reset/verify'),
            passwordResetComplete: apiRoute('/auth/password-reset/complete'),
            // Вход без пароля на сервере (account_keys.js, docs/ACCOUNT_KEYS_PLAN.md).
            params: (username) => apiRoute(`/auth/params?username=${encodeURIComponent(username)}`),
            upgrade: apiRoute('/auth/upgrade'),
        },
        account: {
            keyBundle: apiRoute('/account/key-bundle'),
            keysOf: (username) => apiRoute(`/users/${encodeURIComponent(username)}/account-keys`),
            // Шифротексты ML-KEM выводимых ключей личных переписок (dm_keys.js, server/src/dm_kem.rs).
            dmKem: apiRoute('/dm-kem'),
            dmKemFrom: (sender) => apiRoute(`/dm-kem?sender=${encodeURIComponent(sender)}`),
            // Флаги клиента: `dm-derived-v1` — умеет выводимые ключи личек.
            capabilities: apiRoute('/account/capabilities'),
        },
        // «Восстановить переписку» через собеседника (server/src/history_recovery.rs).
        historyRecovery: {
            base: apiRoute('/history-recovery'),
            fulfill: (id) => apiRoute(`/history-recovery/${encodeURIComponent(id)}/fulfill`),
        },
        contacts: {
            list: apiRoute('/contacts'),
            byUsername: (username) => apiRoute(`/contacts/${encodeURIComponent(username)}`),
        },
        users: {
            search: (query) => apiRoute(`/users?q=${encodeURIComponent(query)}`),
            suggest: (query, limit = 6) => apiRoute(`/users/suggest?q=${encodeURIComponent(query)}&limit=${encodeURIComponent(limit)}`),
        },
        avatar: {
            base: apiRoute('/avatar'),
            byUsername: (username) => apiRoute(`/avatar/${encodeURIComponent(username)}`),
        },
        invites: {
            join: (code) => apiRoute(`/invites/${encodeURIComponent(code)}/join`),
        },
        messages: {
            // `inlineArchives`: небольшие архивы прямо в ответе (server/src/messages.rs).
            direct: (user, { inlineArchives = false, limit = 0, offset = 0, since = '' } = {}) => apiRoute(`/messages/${encodeURIComponent(user)}?${[limit ? `limit=${limit}&offset=${offset}` : '', inlineArchives ? 'inlineArchives=true' : '', since ? `since=${encodeURIComponent(since)}` : ''].filter(Boolean).join('&')}`.replace(/\?$/, '')),
            reaction: (id) => apiRoute(`/message/${encodeURIComponent(id)}/reaction`),
            remove: (id) => apiRoute(`/message/${encodeURIComponent(id)}`),
            edit: (id) => apiRoute(`/message/${encodeURIComponent(id)}`),
            download: (id) => apiRoute(`/download/${encodeURIComponent(id)}`),
            upload: apiRoute('/upload'),
        },
        spaces: {
            create: apiRoute('/spaces'),
        },
        servers: {
            list: apiRoute('/servers'),
            join: apiRoute('/servers/join'),
            byId: (serverId) => apiRoute(`/servers/${encodeURIComponent(serverId)}`),
            channels: (serverId) => apiRoute(`/servers/${encodeURIComponent(serverId)}/channels`),
            channel: (serverId, channelId) => apiRoute(`/servers/${encodeURIComponent(serverId)}/channels/${encodeURIComponent(channelId)}`),
            channelMessages: (serverId, channelId, limit, offset, { inlineArchives = false } = {}) => apiRoute(`/servers/${encodeURIComponent(serverId)}/channels/${encodeURIComponent(channelId)}/messages?limit=${limit}&offset=${offset}${inlineArchives ? '&inlineArchives=true' : ''}`),
            assets: (serverId, kind) => apiRoute(`/servers/${encodeURIComponent(serverId)}/assets/${kind}`),
            members: (serverId) => apiRoute(`/servers/${encodeURIComponent(serverId)}/members`),
            member: (serverId, username) => apiRoute(`/servers/${encodeURIComponent(serverId)}/members/${encodeURIComponent(username)}`),
            membership: (serverId) => apiRoute(`/servers/${encodeURIComponent(serverId)}/membership`),
            roles: (serverId) => apiRoute(`/servers/${encodeURIComponent(serverId)}/roles`),
            role: (serverId, roleId) => apiRoute(`/servers/${encodeURIComponent(serverId)}/roles/${encodeURIComponent(roleId)}`),
            invites: (serverId) => apiRoute(`/servers/${encodeURIComponent(serverId)}/invites`),
            permissions: (serverId, channelId) => apiRoute(`/servers/${encodeURIComponent(serverId)}/channels/${encodeURIComponent(channelId)}/permissions`),
            treasury: (serverId) => apiRoute(`/servers/${encodeURIComponent(serverId)}/treasury`),
            treasuryDeposit: (serverId) => apiRoute(`/servers/${encodeURIComponent(serverId)}/treasury/deposit`),
            treasuryPayout: (serverId) => apiRoute(`/servers/${encodeURIComponent(serverId)}/treasury/payout`),
        },
        // Значок сайта из ссылки профиля: сервер тянет и кэширует (favicons.rs).
        // Обложка игры из истории профиля (game_art.rs, SteamGridDB через сервер).
        gameArt: (name) => apiRoute(`/game-art/${encodeURIComponent(name)}`),
        favicon: (host) => apiRoute(`/favicon/${encodeURIComponent(host)}`),
        profiles: {
            byUsername: (username) => apiRoute(`/profile/${encodeURIComponent(username)}`),
            update: apiRoute('/profile'),
            comments: (username) => apiRoute(`/profile/${encodeURIComponent(username)}/comments`),
            comment: (id) => apiRoute(`/profile/comments/${encodeURIComponent(id)}`),
            autographs: (username, status = 'approved') => apiRoute(`/profile/${encodeURIComponent(username)}/autographs?status=${encodeURIComponent(status)}`),
            autographModeration: (id) => apiRoute(`/profile/autographs/${encodeURIComponent(id)}`),
            follow: (username) => apiRoute(`/profile/${encodeURIComponent(username)}/follow`),
            followers: (username) => apiRoute(`/profile/${encodeURIComponent(username)}/followers`),
        },
        friends: {
            list: apiRoute('/friends'),
            byUsername: (username) => apiRoute(`/friends/${encodeURIComponent(username)}`),
            requests: apiRoute('/friends/requests'),
            request: (id) => apiRoute(`/friends/requests/${encodeURIComponent(id)}`),
        },
        coins: {
            balance: apiRoute('/coins/balance'),
            distribution: apiRoute('/coins/distribution'),
            transfer: apiRoute('/coins/transfer'),
            transferReceipt: (id) => apiRoute(`/coins/transfers/${encodeURIComponent(id)}`),
            gifts: apiRoute('/coins/gifts'),
            giftsLookup: (ids) => apiRoute(`/coins/gifts?ids=${ids.map(encodeURIComponent).join(',')}`),
            myGifts: apiRoute('/coins/gifts/mine'),
            giftClaim: (id) => apiRoute(`/coins/gifts/${encodeURIComponent(id)}/claim`),
            giftCancel: (id) => apiRoute(`/coins/gifts/${encodeURIComponent(id)}/cancel`),
            managedTreasuries: apiRoute('/coins/treasuries/managed'),
            serverPayouts: apiRoute('/coins/server-payouts'),
        },
        hub: {
            tiles: apiRoute('/hub'),
            pack: (digest) => apiRoute(`/hub/pack/${encodeURIComponent(digest)}`),
        },
        events: {
            join: (id) => apiRoute(`/events/${encodeURIComponent(id)}/join`),
            state: (id, top) => apiRoute(`/events/${encodeURIComponent(id)}/state${top ? `?top=${encodeURIComponent(top)}` : ''}`),
            add: (id) => apiRoute(`/events/${encodeURIComponent(id)}/add`),
            send: (id) => apiRoute(`/events/${encodeURIComponent(id)}/send`),
        },
        referral: {
            overview: apiRoute('/referral'),
            claim: apiRoute('/referral/claim'),
        },
        raffles: {
            base: apiRoute('/raffles'),
            lookup: (ids) => apiRoute(`/raffles?ids=${ids.map(encodeURIComponent).join(',')}`),
            mine: apiRoute('/raffles/mine'),
            join: (id) => apiRoute(`/raffles/${encodeURIComponent(id)}/join`),
            cancel: (id) => apiRoute(`/raffles/${encodeURIComponent(id)}/cancel`),
        },
        diagnostics: {
            decryptFailure: apiRoute('/diagnostics/decrypt-failure'),
            // Общие отчёты (вручную и при сбоях) — diagnostic_reports.js.
            report: apiRoute('/diagnostics/report'),
        },
        // «Сообщить об ошибке»: текст + картинки — bug_report.js.
        bugReports: {
            submit: apiRoute('/bug-reports'),
        },
    });

    window.ZaliApiRoutes = API_ROUTES;
})();
