// Выводимые ключи личных переписок (web/src/interface/dm_keys.js, server/src/dm_kem.rs,
// docs/DM_DERIVED_KEYS.md) на настоящем ZaliInterface поверх SimBackend.
//
// Главный инвариант: ключ направления A→B у A (любое его устройство) и у B (любое его
// устройство) один и тот же, и для этого не нужно ни одного конверта, ни одной записи
// в реестре, ни облачного хранилища — только открытые ключи аккаунтов и одна строка
// шифротекста ML-KEM на пару версий.
import nc from 'node:crypto';
import { SimBackend } from './lib/sim_backend.mjs';
import { Device } from './lib/device.mjs';

let failures = 0;
let count = 0;
function record(name, ok, detail = '') {
    count += 1;
    if (!ok) failures += 1;
    process.stdout.write(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}

// `capability: false` — клиент 0.2b100–0.2b106: ключ аккаунта публикует, а флага
// `dm-derived-v1` не ставит (выводимых ключей не знает).
async function setupAccount(dev, { previous = null, capability = true } = {}) {
    const remote = await dev.api.fetchOwnAccountBundle();
    const { payload, state } = await dev.api.buildAccountKeyUpdate({
        owner: dev.user, vaultKey: new Uint8Array(nc.randomBytes(32)), previous, expectedRevision: Number(remote?.revision || 0),
    });
    const saved = await dev.api.putAccountBundle(payload);
    state.revision = saved.revision;
    dev.api.saveAccountState(state);
    if (capability) await dev.api.publishDmCapability(); // как postAuthSetup
    return state;
}

function quiet(dev) {
    dev.api.showToast = () => {};
    dev.api.updateAccountKeyNotice = () => {};
    return dev;
}

// Второе устройство того же аккаунта: та же связка (как после входа), своё хранилище.
function sibling(dev, label) {
    const twin = quiet(new Device(dev.user, dev.backend, { label }));
    twin.api.saveAccountState(dev.api.loadAccountState());
    dev.backend.attach(twin);
    return twin;
}

const keyCalls = (b) => b.calls.filter(c => /key-envelopes|conversation-keys|vault/.test(c.path));
const scope = 'dm:alice:bob';

console.log('\n== две стороны, по два устройства, ни одного конверта ==');
{
    const b = new SimBackend();
    const alice = quiet(new Device('alice', b, { label: 'a-mac' }));
    const bob = quiet(new Device('bob', b, { label: 'b-mac' }));
    b.attach(alice); b.attach(bob);
    await setupAccount(alice); await setupAccount(bob);
    const alicePhone = sibling(alice, 'a-phone');
    const bobPhone = sibling(bob, 'b-phone');
    b.calls.length = 0;

    const sendA = await alice.resolve({ peer: 'bob' });
    record('отправитель сразу получает ключ, без ожидания собеседника', !!sendA && sendA.length === 43);
    record('шифротекст ML-KEM записан на сервер одной строкой', b.dmKem.size === 1 && b.dmKem.has('alice|bob|1|1'));
    const sendA2 = await alicePhone.resolve({ peer: 'bob' });
    record('второе устройство отправителя выводит тот же ключ само', sendA2 === sendA);
    record('...и пишет тот же шифротекст (детерминированная инкапсуляция)', b.dmKem.size === 1);

    await b.flushPushes();
    record('пуш dm_kem_available выводит ключ у получателя до первого сообщения',
        bob.api.derivedDmKeysFrom(scope, 'alice')[0] === sendA && bobPhone.api.derivedDmKeysFrom(scope, 'alice')[0] === sendA);

    const sendB = await bob.resolve({ peer: 'alice' });
    await b.flushPushes();
    record('встречное направление — свой ключ, не равный первому', !!sendB && sendB !== sendA);
    record('отправитель второго направления читает свои сообщения со второго устройства',
        (await bobPhone.api.refreshIncomingDmKeys('alice', { force: true }), bobPhone.api.derivedDmKeysFrom(scope, 'bob')[0] === sendB));
    record('alice читает bob на обоих устройствах',
        alice.api.derivedDmKeysFrom(scope, 'bob')[0] === sendB && alicePhone.api.derivedDmKeysFrom(scope, 'bob')[0] === sendB);
    record('ни одного запроса к конвертам, реестру и хранилищу', keyCalls(b).length === 0,
        keyCalls(b).map(c => `${c.method} ${c.path}`).join(', '));
    record('ключ отправки — ключ scope для оболочек, кандидаты «!dk» идут первыми',
        (() => {
            const map = alice.api.dmNativeKeyOverlay({ [scope]: 'legacy-random', 'alt:dm:alice:bob:Zold': 'Zold' });
            const alts = Object.keys(map).filter(k => k.startsWith(`alt:${scope}:`)).sort();
            return map[scope] === sendA && alts[0].startsWith(`alt:${scope}:!dk:`) && Object.values(map).includes('legacy-random');
        })());
    record('getStoredConversationKey отдаёт выведенный ключ, а не старый случайный', alice.api.getStoredConversationKey(scope) === sendA);
    record('сообщение помечается key_version 3', alice.api.constructor.DM_DERIVED_KEY_VERSION === 3);

    // Повторное разрешение — ноль сетевых запросов, кроме справочника по истечении кэша.
    b.calls.length = 0;
    await alice.resolve({ peer: 'bob' });
    record('повторное разрешение не ходит в сеть', b.calls.length === 0, b.calls.map(c => c.path).join(', '));

    // Новое устройство bob: связка после входа — и вся переписка читается сама.
    const bobNew = sibling(bob, 'b-new');
    await bobNew.api.refreshIncomingDmKeys('alice', { force: true });
    record('новое устройство получателя выводит оба направления без участия alice',
        bobNew.api.derivedDmKeysFrom(scope, 'alice')[0] === sendA && bobNew.api.derivedDmKeysFrom(scope, 'bob')[0] === sendB);

    // Подмена шифротекста сервером: ключ получателя расходится — сообщения просто не
    // откроются, ключ отправителя сервер этим не узнаёт.
    const bForged = new SimBackend();
    const a2 = quiet(new Device('alice', bForged, { label: 'a' })); const b2 = quiet(new Device('bob', bForged, { label: 'b' }));
    bForged.attach(a2); bForged.attach(b2);
    await setupAccount(a2); await setupAccount(b2);
    const real = await a2.resolve({ peer: 'bob' });
    const forgedCt = Buffer.from(nc.randomBytes(1088)).toString('base64');
    await b2.api.refreshIncomingDmKeys('alice', { rows: [{ sender: 'alice', senderVersion: 1, recipientVersion: 1, ciphertext: forgedCt }] });
    record('подменённый шифротекст даёт другой ключ, а не ключ отправителя',
        b2.api.derivedDmKeysFrom(scope, 'alice')[0] && b2.api.derivedDmKeysFrom(scope, 'alice')[0] !== real);
}

console.log('\n== собеседник без ключа аккаунта: «обновите приложение» ==');
{
    const b = new SimBackend();
    const alice = quiet(new Device('alice', b, { label: 'a' }));
    const dave = quiet(new Device('dave', b, { label: 'd' }));
    await alice.register(); await dave.register();
    await setupAccount(alice);
    b.calls.length = 0;
    const key = await alice.resolve({ peer: 'dave' });
    record('ключ не придумывается', key === '');
    record('причина — старый клиент у собеседника', alice.api.dmKeyBlockFor('dave') === 'peer-legacy');
    record('текст про обновление приложения', /обновить приложение/.test(alice.api.dmKeyBlockText('peer-legacy')));
    record('и ни одного конверта или заявки в реестр', keyCalls(b).length === 0, keyCalls(b).map(c => `${c.method} ${c.path}`).join(', '));
    record('прежний случайный ключ не используется для отправки',
        (() => {
            const stored = alice.api.loadStoredConversationKeys();
            stored['dm:alice:dave'] = 'legacy-random-key';
            alice.api.saveStoredConversationKeys(stored);
            return alice.api.getStoredConversationKey('dm:alice:dave') === '';
        })());

    await setupAccount(dave);
    alice.api.invalidateAccountKeysCache('dave');
    const after = await alice.resolve({ peer: 'dave' });
    record('собеседник обновился — ключ выводится, блокировка снята', !!after && !alice.api.dmKeyBlockFor('dave'));

    // Клиент 0.2b100–0.2b106: ключ аккаунта есть, выводимых ключей он не знает.
    const frank = quiet(new Device('frank', b, { label: 'f' }));
    b.attach(frank);
    await setupAccount(frank, { capability: false });
    b.calls.length = 0;
    const toOld = await alice.resolve({ peer: 'frank' });
    record('ключ аккаунта без флага dm-derived-v1 — тоже «обновите приложение»',
        toOld === '' && alice.api.dmKeyBlockFor('frank') === 'peer-legacy');
    record('и шифротекст ему не публикуется', !b.calls.some(c => c.path === '/api/dm-kem' && c.method === 'PUT'));
    await frank.api.publishDmCapability();
    const fresh = await alice.api.resolveDerivedDmKey('frank', { reason: 'test', fresh: true });
    record('обновился (флаг появился) — ключ выводится', !!fresh.key && !alice.api.dmKeyBlockFor('frank'));
    alice.api.setDmKeyBlock('frank', 'peer-key-changed');
    record('при блокировке «ключ сменился» вычисленный ключ отправки не отдаётся',
        alice.api.getStoredConversationKey('dm:alice:frank') === '');
    alice.api.setDmKeyBlock('frank', 'network');
    record('а при сбое сети — отдаётся (ключ верен, пока версии те же)',
        alice.api.getStoredConversationKey('dm:alice:frank') === fresh.key);
    alice.api.setDmKeyBlock('frank', '');

    const lonely = quiet(new Device('erin', new SimBackend(), { label: 'e' }));
    const none = await lonely.resolve({ peer: 'bob' });
    record('свои ключи аккаунта не открыты — отдельная причина', none === '' && lonely.api.dmKeyBlockFor('bob') === 'own-key-missing');
}

console.log('\n== ротация ключа аккаунта ==');
{
    const b = new SimBackend();
    const alice = quiet(new Device('alice', b, { label: 'a' }));
    const bob = quiet(new Device('bob', b, { label: 'b' }));
    b.attach(alice); b.attach(bob);
    await setupAccount(alice); await setupAccount(bob);
    const v1 = await alice.resolve({ peer: 'bob' });
    await b.flushPushes();

    await setupAccount(bob, { previous: bob.api.loadAccountState() });
    await alice.api.handleAccountKeyChanged({ owner: 'bob', version: 2 });
    alice.api.S.current = 'bob';
    const v2 = await alice.api.resolveDerivedDmKey('bob', { fresh: true });
    record('новая версия ключа собеседника — новый ключ отправки', !!v2.key && v2.key !== v1);
    record('шифротекст записан на новую пару версий', b.dmKem.has('alice|bob|1|2'));
    await b.flushPushes();
    record('собеседник выводит ключ для новой пары версий', bob.api.derivedDmKeysFrom(scope, 'alice').includes(v2.key));
    record('старый ключ остаётся у собеседника для истории', bob.api.derivedDmKeysFrom(scope, 'alice').includes(v1));

    // Своя ротация: прежний ключ отправки больше не выдаётся как текущий.
    await setupAccount(alice, { previous: alice.api.loadAccountState() });
    record('после своей ротации прежний ключ отправки не используется',
        alice.api.getStoredConversationKey(scope) === '');
    const v3 = await alice.resolve({ peer: 'bob' });
    record('...а новый выводится на версию 2', !!v3 && ![v1, v2.key].includes(v3) && b.dmKem.has('alice|bob|2|2'));

    // Подмена ключа собеседника (без подписи прежним) — писать нельзя до подтверждения.
    const forger = quiet(new Device('bob', new SimBackend(), { label: 'forger' }));
    const { payload } = await forger.api.buildAccountKeyUpdate({ owner: 'bob', vaultKey: new Uint8Array(32), version: 3 });
    b.accountKeys.get('bob').push({ version: 3, publicKey: payload.publicKey });
    alice.api.invalidateAccountKeysCache('bob');
    const blocked = await alice.api.resolveDerivedDmKey('bob', { fresh: true });
    record('ключ собеседника сменился без подписи — ключ не выводится', blocked.key === '' && blocked.error === 'peer-key-changed');
    record('шифротекст на подменённый ключ не публикуется', ![...b.dmKem.keys()].some(id => id.endsWith('|3')));
}

console.log('\n== регистр логинов и нестабильная сеть ==');
{
    // Регистр: «Alice» и «alice» — одна переписка и один ключ на обеих сторонах.
    const b = new SimBackend();
    const alice = quiet(new Device('Alice', b, { label: 'A' }));
    const bob = quiet(new Device('bob', b, { label: 'b' }));
    b.attach(alice); b.attach(bob);
    alice.api.myName = () => 'Alice';
    await setupAccount(alice); await setupAccount(bob);
    const k = await alice.resolve({ peer: 'BOB' });
    await b.flushPushes();
    record('логины в разном регистре — один scope и один ключ',
        !!k && bob.api.derivedDmKeysFrom('dm:alice:bob', 'alice')[0] === k);

    // 30% запросов падают: ключ не придумывается взамен и сходится повторами.
    const flaky = new SimBackend({ failRate: 0.3, rng: (() => { let x = 7; return () => ((x = (x * 48271) % 2147483647) / 2147483647); })() });
    const fa = quiet(new Device('alice', flaky, { label: 'fa' }));
    const fb = quiet(new Device('bob', flaky, { label: 'fb' }));
    flaky.attach(fa); flaky.attach(fb);
    flaky.opts.failRate = 0;
    await setupAccount(fa); await setupAccount(fb);
    flaky.opts.failRate = 0.3;
    let ka = '', kb = '';
    for (let i = 0; i < 12 && !(ka && kb && fb.api.derivedDmKeysFrom(scope, 'alice')[0] === ka && fa.api.derivedDmKeysFrom(scope, 'bob')[0] === kb); i++) {
        fa.api.invalidateAccountKeysCache(); fb.api.invalidateAccountKeysCache();
        ka = (await fa.api.resolveDerivedDmKey('bob', { fresh: true })).key || ka;
        kb = (await fb.api.resolveDerivedDmKey('alice', { fresh: true })).key || kb;
        await flaky.flushPushes();
        await fa.api.refreshIncomingDmKeys('bob', { force: true });
        await fb.api.refreshIncomingDmKeys('alice', { force: true });
    }
    record('при 30% сбоев оба направления сходятся без конвертов',
        !!ka && !!kb && fb.api.derivedDmKeysFrom(scope, 'alice')[0] === ka && fa.api.derivedDmKeysFrom(scope, 'bob')[0] === kb,
        `failures=${flaky.failures}`);
}

console.log('\n== переписка с собой ==');
{
    const b = new SimBackend();
    const solo = quiet(new Device('solo', b, { label: 's1' }));
    await setupAccount(solo);
    const k = await solo.resolve({ peer: 'solo' });
    const twin = sibling(solo, 's2');
    record('ключ выводится без шифротекста на сервере', !!k && b.dmKem.size === 0);
    record('второе своё устройство выводит тот же', (await twin.resolve({ peer: 'solo' })) === k);
}

console.log(`\n${failures === 0 ? 'OK' : 'FAILURES: ' + failures} (${count} checks)\n`);
process.exit(failures === 0 ? 0 : 1);
