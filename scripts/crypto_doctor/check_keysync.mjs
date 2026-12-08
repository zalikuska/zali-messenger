// Conversation-key synchronisation, end to end, on the real client code.
//
// Личные переписки сюда больше не входят: их ключи выводятся из ключей аккаунтов
// (web/src/interface/dm_keys.js) без конвертов, реестра и сходимости — их проверяет
// check_dm_keys.mjs. Здесь остались каналы, хранилище ключей и облачный vault
// (через него новые устройства получают старые случайные ключи для истории).
//
// The invariant is not "a key exists" — every broken state in this project's
// history had keys, several of them. It is:
//
//   every message ever sent in a scope must remain decryptable by every device
//   of every participant
//
// which is what "перебрано ключей 16 (ни один не подошёл)" violates. A message is
// modelled as the key its sender's device was actively using at that moment; a
// device can read it if that key is in its candidate pool (active + alt:).
import { SimBackend } from './lib/sim_backend.mjs';
import { Device } from './lib/device.mjs';

let failures = 0;
const results = [];
function record(name, ok, detail = '') {
    results.push({ name, ok });
    if (!ok) failures += 1;
    process.stdout.write(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}

function mulberry32(seed) {
    return function () {
        seed |= 0; seed = seed + 0x6D2B79F5 | 0;
        let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
        t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
        return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
}

// Background publishing is fire-and-forget by design (a chat must open without
// waiting for the network), so the harness has to let those tasks land.
const settle = async (backend, rounds = 6) => {
    for (let i = 0; i < rounds; i++) {
        await new Promise(r => setTimeout(r, 20));
        // Where the WebSocket would fire: republish nudges reach the devices that
        // actually hold the key. Skipping this would test a crippled system.
        if (backend) await backend.flushPushes();
    }
};

/** Everyone re-resolves and re-syncs until nothing changes — the convergence step. */
async function converge(backend, devices, scopeArgs, rounds = 4) {
    for (let i = 0; i < rounds; i++) {
        for (const d of devices) {
            await d.resolve({ ...scopeArgs(d), reason: `converge${i}` });
            await d.syncEnvelopes(`converge${i}`);
        }
        await settle(backend, 3);
    }
}

/**
 * Why a device cannot read a message: was an envelope carrying that key ever
 * sealed to it, and did the publish that should have created one fail? Without
 * this a failure only says "unreadable", which is the symptom every one of these
 * bugs shares and tells you nothing about which mechanism broke.
 */
function diagnose(backend, device, key, scope) {
    const scoped = backend.canonicalScope(scope);
    const sealed = backend.envelopes.filter(e =>
        e.recipientDeviceId === device.deviceId && e.scope === scoped).length;
    const failedPublishes = device.traces.filter(t => /publishConversationKeyEnvelopes failed/.test(t)).length;
    return `envelopesForDevice=${sealed} failedPublishesByThisDevice=${failedPublishes} candidates=${device.candidatesFor(scope).length}`;
}

/**
 * What the real client does when a message will not decrypt: ask the holders to
 * republish, then pick up the answer. Modelled explicitly so the checks measure
 * "can the user ever read this", not just "was it readable on the first try".
 */
async function recoverUnreadable(backend, devices, messages, scope, rounds = 3) {
    for (let i = 0; i < rounds; i++) {
        let asked = false;
        for (const d of devices) {
            const missing = messages.some(m => !d.canDecrypt(scope, m.key));
            if (!missing) continue;
            asked = true;
            d.api._republishAskedAt = null; // the cooldown is not what is under test
            await d.api.requestKeyRepublishForDecryptFailure(scope);
        }
        if (!asked) return;
        await settle(backend, 3);
        for (const d of devices) await d.syncEnvelopes('after-republish');
    }
}

/**
 * A device must never lose the ability to read what IT sent. This needs no
 * network, no peer and no recovery — the key was in its own store — so it is the
 * one property that must hold unconditionally, and the one that catches an
 * adoption path silently dropping the key it is replacing.
 */
function cannotReadOwnHistory(messages, devices, scope) {
    const bad = [];
    for (const msg of messages) {
        if (!msg.sender) continue;
        if (!msg.sender.canDecrypt(scope, msg.key)) {
            bad.push(`${msg.sender.user}/${msg.sender.opts.label || msg.sender.deviceId} cannot read its own msg#${msg.n}`);
        }
    }
    return bad;
}

/** Reports which (device, message) pairs cannot be read. */
function unreadable(messages, devices, scope) {
    const bad = [];
    for (const msg of messages) {
        for (const d of devices) {
            if (!d.canDecrypt(scope, msg.key)) {
                bad.push(`${d.user}/${d.deviceId} cannot read msg#${msg.n} from ${msg.from}`);
            }
        }
    }
    return bad;
}

console.log('\n== key store: switching the active key ==');
{
    // Direct, deterministic check on the store operation itself. The end-to-end
    // scenarios cannot see this reliably: once the republish path offers every
    // candidate, a peer hands the dropped key straight back and the loss is
    // repaired before any assertion runs. The guarantee is that it is never lost
    // in the first place — a device must not need the network to read its own
    // history.
    const backend = new SimBackend();
    const d = new Device('alice', backend);
    await d.register();
    const scope = 'dm:alice:bob';
    const first = 'FirstKey-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const second = 'SecondKey-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const third = 'ThirdKey-cccccccccccccccccccccccccccccccc';

    const store = {};
    d.api.setActiveConversationKey(store, scope, first);
    d.api.setActiveConversationKey(store, scope, second);
    let candidates = d.api.conversationKeyCandidates(store, scope);
    record('switching the active key keeps the previous one as a candidate',
        store[scope] === second && candidates.includes(first) && candidates.includes(second),
        `active=${String(store[scope]).slice(0, 9)} candidates=${candidates.length}`);

    d.api.setActiveConversationKey(store, scope, third);
    candidates = d.api.conversationKeyCandidates(store, scope);
    record('every key ever active for a scope stays decryptable',
        [first, second, third].every(k => candidates.includes(k)),
        `candidates=${candidates.length} of 3`);

    const before = JSON.stringify(store);
    d.api.setActiveConversationKey(store, scope, third);
    record('re-selecting the current key changes nothing', JSON.stringify(store) === before);
}

console.log('\n== channel: three members ==');
{
    const backend = new SimBackend();
    backend.setServerMembers('srv1', ['alice', 'bob', 'carol']);
    const a = new Device('alice', backend);
    const b = new Device('bob', backend);
    const c = new Device('carol', backend);
    await a.register(); await b.register(); await c.register();
    const args = { serverId: 'srv1', channelId: 'chan1' };
    const scope = 'server:srv1:chan1';

    const envelopesBefore = backend.envelopes.length;
    const messages = [];
    let n = 0;
    for (const d of [a, b, c]) {
        const key = await d.resolve({ ...args, reason: 't' });
        await settle(backend);
        messages.push({ n: ++n, from: d.user, key });
    }

    // Ключ канала выводится из scope, а не разыгрывается и не согласуется. Значит
    // сходиться не с чем и нечему: три участника обязаны получить один и тот же
    // ключ сразу, ДО всякого converge/recover — именно это раньше и ломалось, когда
    // канал жил на случайном ключе и веере конвертов.
    const firstKeys = messages.map(m => m.key);
    record('every member derives the same channel key on first resolve',
        new Set(firstKeys).size === 1 && firstKeys.every(Boolean),
        firstKeys.map(k => String(k).slice(0, 8)).join(' '));
    record('deriving a channel key claims nothing in the canonical registry',
        ![...backend.registry.keys()].some(k => String(k).startsWith('server:')),
        `registry=${[...backend.registry.keys()].join(',') || '(empty)'}`);
    record('deriving a channel key sends no key envelopes',
        backend.envelopes.length === envelopesBefore,
        `envelopes ${envelopesBefore} -> ${backend.envelopes.length}`);
    const badImmediately = unreadable(messages, [a, b, c], scope);
    record('every member reads every channel message with no recovery at all',
        badImmediately.length === 0, badImmediately.join('; '));

    await converge(backend, [a, b, c], () => args, 5);
    await recoverUnreadable(backend, [a, b, c], messages, scope);
    const keys = [a, b, c].map(d => d.activeKeyFor(scope));
    record('all three members converge on one active channel key',
        new Set(keys).size === 1, keys.map(k => k.slice(0, 8)).join(' '));
    const bad = unreadable(messages, [a, b, c], scope);
    record('every member reads every channel message sent before convergence',
        bad.length === 0, bad.join('; '));
}

console.log('\n== a key event re-reads history exactly when it can help ==');
{
    const backend = new SimBackend();
    backend.user('alice'); backend.user('bob');
    const d = new Device('alice', backend, { deviceId: 'dev_reload' });
    await d.register();
    const api = d.api;

    record('a conversation that was never loaded is always re-read',
        api.keyChangeCanRevealMore({ peer: 'bob' }) === true,
        'an empty store is not evidence that everything is fine');

    api.S.chats.bob = [
        { id: 'm1', sender: 'bob', receiver: 'alice', text: 'обычное сообщение', timestamp: '1' },
    ];
    record('a fully readable conversation is not re-read',
        api.keyChangeCanRevealMore({ peer: 'bob' }) === false);

    // Native shells: the unreadable message is present as a placeholder.
    for (const placeholder of [
        '🔒 Сообщение зашифровано другим ключом',
        '🔑 Получение ключа…',
        'Не удалось расшифровать сообщение: нет E2E-ключа для этой переписки',
    ]) {
        api.S.chats.bob = [
            { id: 'm1', sender: 'bob', receiver: 'alice', text: 'обычное сообщение', timestamp: '1' },
            { id: 'm2', sender: 'bob', receiver: 'alice', text: placeholder, timestamp: '2' },
        ];
        record(`a placeholder forces a re-read — ${placeholder.slice(0, 24)}`,
            api.keyChangeCanRevealMore({ peer: 'bob' }) === true);
    }

    // Browser: the unreadable message is ABSENT, so placeholders cannot speak for it.
    api.S.chats.bob = [
        { id: 'm1', sender: 'bob', receiver: 'alice', text: 'обычное сообщение', timestamp: '1' },
    ];
    api.markBrowserDecryptGap({ peer: 'bob' });
    record('a message the browser dropped forces a re-read',
        api.keyChangeCanRevealMore({ peer: 'bob' }) === true,
        'it never reached the store, so nothing else can report it');
    api.clearBrowserDecryptGap({ peer: 'bob' });
    record('...and stops forcing one once the load repaired it',
        api.keyChangeCanRevealMore({ peer: 'bob' }) === false);

    // Channels use a different store; the same rules must hold there.
    const args = { serverId: 'srv1', channelId: 'chan1' };
    record('an unloaded channel is always re-read',
        api.keyChangeCanRevealMore(args) === true);
    api.S.serverChats['srv1:chan1'] = [
        { id: 'c1', sender: 'bob', receiver: 'chan1', text: '🔑 Получение ключа…', timestamp: '1' },
    ];
    record('a channel placeholder forces a re-read',
        api.keyChangeCanRevealMore(args) === true);
    api.S.serverChats['srv1:chan1'] = [
        { id: 'c1', sender: 'bob', receiver: 'chan1', text: 'обычное сообщение', timestamp: '1' },
    ];
    record('a readable channel is not re-read',
        api.keyChangeCanRevealMore(args) === false);
}

console.log('\n== cloud vault: an account\'s own devices ==');
{
    // The vault is the only channel that carries an account's FULL key set — the
    // republish sweep deliberately sends the active key per scope and nothing else —
    // so a second device recovering an incomplete vault has no other way back to the
    // keys it is missing.
    const backend = new SimBackend();
    backend.user('alice'); backend.user('bob'); backend.user('carol');
    const PASS = 'vault-passphrase';

    const a1 = new Device('alice', backend, { vaultPassphrase: PASS, deviceId: 'dev_vault_a1' });
    await a1.register();

    a1.api.saveStoredConversationKeys({ 'dm:alice:bob': 'VaultKeyOneVaultKeyOneVaultKeyOne' });
    await a1.api.syncCloudVaultPackage({ passphrase: PASS, reason: 'first' });

    // A key created AFTER the first publish. This is the case that silently never
    // reached the cloud: the skip was decided by "is the newest event mine?", which
    // is true forever once we have published once, instead of by "does the newest
    // event already contain what I hold?".
    const stored = a1.api.loadStoredConversationKeys();
    stored['dm:alice:carol'] = 'VaultKeyTwoVaultKeyTwoVaultKeyTwo';
    a1.api.saveStoredConversationKeys(stored);
    await a1.api.syncCloudVaultPackage({ passphrase: PASS, reason: 'second' });

    const a2 = new Device('alice', backend, { vaultPassphrase: PASS, deviceId: 'dev_vault_a2' });
    await a2.register();
    await a2.api.syncCloudVaultPackage({ passphrase: PASS, reason: 'recover' });
    const recovered = a2.api.loadStoredConversationKeys();

    record('a key created after the first vault publish still reaches the cloud',
        recovered['dm:alice:carol'] === 'VaultKeyTwoVaultKeyTwoVaultKeyTwo',
        `recoveredScopes=${Object.keys(recovered).join(',') || 'none'}`);
    record('the original key set survives the later publish',
        recovered['dm:alice:bob'] === 'VaultKeyOneVaultKeyOneVaultKeyOne');

    // Idempotence: with nothing new to say, a sync must not append another event.
    const before = backend.vault.length;
    await a1.api.syncCloudVaultPackage({ passphrase: PASS, reason: 'noop' });
    record('a sync with nothing new to publish does not append an event',
        backend.vault.length === before, `events ${before} -> ${backend.vault.length}`);
}

console.log(`\n${failures === 0 ? 'OK' : 'FAILURES: ' + failures} (${results.length} checks)\n`);
process.exit(failures === 0 ? 0 : 1);
