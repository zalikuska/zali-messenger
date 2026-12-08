// Постквантовые конверты ключей (v3) и подписи устройств.
//
// 1. ML-KEM-768 из web/src/interface/pq_kem.js против OpenSSL (Node crypto) байт в
//    байт: открытый ключ из того же сида, разделённый секрет в обе стороны, неявный
//    отказ на испорченном шифротексте. Без поддержки ML-KEM в Node слой пропускается.
// 2. Конверт v3 на настоящем ZaliInterface: кто его открывает, что ломает подпись,
//    закрепление ключей устройств (смена ключа подписи, откат на v2), смешанные версии
//    клиентов, постоянная память уже разобранных конвертов, сброс ключей.
import fs from 'node:fs';
import vm from 'node:vm';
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
async function threw(fn) {
    try { await fn(); return null; } catch (e) { return e; }
}
const same = (a, b) => Buffer.from(a).equals(Buffer.from(b));

console.log('\n== ML-KEM-768 против OpenSSL ==');
{
    const src = fs.readFileSync(new URL('../../web/src/interface/pq_kem.js', import.meta.url), 'utf8');
    const ctx = { crypto: globalThis.crypto, Uint8Array, Uint32Array, Int32Array, Math, Object, Error, Map, String };
    vm.createContext(ctx);
    const M = vm.runInContext(`${src}\nZaliMlKem768`, ctx);

    let shaOk = true;
    for (const len of [0, 1, 71, 72, 73, 135, 136, 137, 167, 168, 169, 600]) {
        const d = nc.randomBytes(len);
        const u = new Uint8Array(d);
        shaOk &&= same(M.sha3_256(u), nc.createHash('sha3-256').update(d).digest());
        shaOk &&= same(M.sha3_512(u), nc.createHash('sha3-512').update(d).digest());
        shaOk &&= same(M.shake128(u, 700), nc.createHash('shake128', { outputLength: 700 }).update(d).digest());
        shaOk &&= same(M.shake256(u, 300), nc.createHash('shake256', { outputLength: 300 }).update(d).digest());
    }
    record('SHA3-256/512 и SHAKE128/256 совпадают с OpenSSL на границах блока', shaOk);

    let nodeHasMlKem = true;
    try { nc.generateKeyPairSync('ml-kem-768'); } catch (e) { nodeHasMlKem = false; }
    if (!nodeHasMlKem) {
        record('ML-KEM в этом Node нет — сверка с OpenSSL пропущена', true, process.versions.openssl);
    } else {
        let ek = 0, toJs = 0, toNode = 0, reject = 0;
        const runs = 100;
        for (let i = 0; i < runs; i++) {
            const seed = nc.randomBytes(64);
            const js = M.keyGenFromSeed(new Uint8Array(seed));
            const priv = nc.createPrivateKey({ key: seed, format: 'raw-seed', asymmetricKeyType: 'ml-kem-768' });
            const pub = nc.createPublicKey(priv);
            if (same(js.publicKey, pub.export({ format: 'raw-public' }))) ek += 1;
            const a = nc.encapsulate(pub);
            if (same(M.decapsulate(js.secretKey, new Uint8Array(a.ciphertext)), a.sharedKey)) toJs += 1;
            const b = M.encapsulate(js.publicKey);
            if (same(nc.decapsulate(priv, Buffer.from(b.ciphertext)), b.sharedKey)) toNode += 1;
            const bad = Buffer.from(a.ciphertext);
            bad[(i * 37) % bad.length] ^= 1 << (i % 8);
            const r = M.decapsulate(js.secretKey, new Uint8Array(bad));
            if (same(r, nc.decapsulate(priv, bad)) && !same(r, a.sharedKey)) reject += 1;
        }
        record('открытый ключ из сида совпадает с OpenSSL', ek === runs, `${ek}/${runs}`);
        record('OpenSSL шифрует → JS открывает', toJs === runs, `${toJs}/${runs}`);
        record('JS шифрует → OpenSSL открывает', toNode === runs, `${toNode}/${runs}`);
        record('испорченный шифротекст: тот же неявный отказ, что у OpenSSL', reject === runs, `${reject}/${runs}`);
    }
    const kp = M.keyGen();
    const badEk = Uint8Array.from(kp.publicKey);
    badEk[0] = 0xff; badEk[1] = 0xff;
    record('открытый ключ с коэффициентом ≥ q отвергается', !!(await threw(() => M.encapsulate(badEk))));
}

const backend = new SimBackend();
const alice = new Device('alice', backend, { label: 'a1' });
const bob = new Device('bob', backend, { label: 'b1' });
const bob2 = new Device('bob', backend, { label: 'b2' });
await alice.register(); await bob.register(); await bob2.register();
const scope = 'dm:alice:bob';
const secret = 'S3cretConversationKey-pq-00000000000000000000';
const dirDevice = (user, device) => [...device.backend.user(user).devices.values()].find(d => d.deviceId === device.deviceId);

console.log('\n== конверт v3 ==');
{
    const idA = await alice.api.ensureDeviceCryptoIdentity();
    record('устройство публикует ML-KEM, ключ подписи и подпись привязки',
        idA.keyPackage?.pq?.alg === 'ML-KEM-768' && idA.keyPackage?.sig?.publicKey && idA.keyPackage?.binding
            && idA.pqSeed && idA.signingPrivateJwk && idA.keyPackage?.e2ee?.alg === 'ECDH-P-256+A256GCM');
    record('закрытые части не попадают в публикуемый пакет',
        !JSON.stringify(idA.keyPackage).includes(idA.pqSeed) && !JSON.stringify(idA.keyPackage).includes('"d"'));

    const sealed = await alice.api.encryptConversationKeyEnvelope({ scope, key: secret, recipientDevice: dirDevice('bob', bob), peer: 'bob' });
    const parsed = JSON.parse(sealed);
    record('новым устройствам уходит гибридный конверт v3', parsed.version === 3 && parsed.kem && parsed.eph && parsed.signature,
        `version=${parsed.version} alg=${parsed.alg}`);
    record('ключ переписки не лежит в конверте открытым текстом', !sealed.includes(secret));
    const opened = await bob.api.decryptConversationKeyEnvelope(sealed, { attestedSender: 'alice' });
    record('конверт открывается своим устройством', opened.key === secret && opened.scope === scope && opened.version === 3);
    record('другое устройство того же аккаунта его не открывает',
        !!(await threw(() => bob2.api.decryptConversationKeyEnvelope(sealed, { attestedSender: 'alice' }))));

    const tamper = async (patch) => threw(() => bob.api.decryptConversationKeyEnvelope(JSON.stringify({ ...parsed, ...patch }), { attestedSender: 'alice' }));
    const flip = (s) => s.slice(0, 10) + (s[10] === 'A' ? 'B' : 'A') + s.slice(11);
    record('подмена шифротекста ML-KEM отвергается', !!(await tamper({ kem: flip(parsed.kem) })));
    record('подмена эфемерного ключа ECDH отвергается', !!(await tamper({ eph: flip(parsed.eph) })));
    record('подмена scope в заголовке отвергается', !!(await tamper({ scope: 'dm:alice:carol' })));
    record('подмена подписи отвергается', !!(await tamper({ signature: flip(parsed.signature) })));
    record('отправитель в конверте должен совпадать с отправителем по серверу',
        !!(await threw(() => bob.api.decryptConversationKeyEnvelope(sealed, { attestedSender: 'mallory' }))));

    // Конверт, целиком собранный другим ключом подписи под тем же deviceId — то, что
    // мог бы сделать сервер, — после первой встречи отвергается закреплением.
    const forger = new Device('alice', new SimBackend(), { deviceId: alice.deviceId, label: 'forger' });
    await forger.api.ensureDeviceCryptoIdentity();
    const forged = await forger.api.encryptConversationKeyEnvelope({ scope, key: 'forged-key', recipientDevice: dirDevice('bob', bob), peer: 'bob' });
    const forgedErr = await threw(() => bob.api.decryptConversationKeyEnvelope(forged, { attestedSender: 'alice' }));
    record('чужой ключ подписи под знакомым deviceId отвергается', !!forgedErr, forgedErr?.message);
}

console.log('\n== закрепление ключей и откат на v2 ==');
{
    // Подмена ML-KEM в справочнике устройств без подписи владельца.
    const real = dirDevice('bob', bob);
    const swapped = { ...real, keyPackage: { ...real.keyPackage, pq: { ...real.keyPackage.pq, publicKey: JSON.parse(JSON.stringify(dirDevice('bob', bob2).keyPackage.pq.publicKey)) } } };
    const swapErr = await threw(() => alice.api.encryptConversationKeyEnvelope({ scope, key: secret, recipientDevice: swapped, peer: 'bob' }));
    record('чужой ML-KEM в справочнике без подписи владельца — отказ, а не тихий откат на v2', !!swapErr, swapErr?.message);

    // Справочник «забыл» постквантовые ключи уже знакомого устройства.
    const stripped = { ...real, keyPackage: { ...real.keyPackage } };
    delete stripped.keyPackage.pq; delete stripped.keyPackage.sig; delete stripped.keyPackage.binding;
    const downErr = await threw(() => alice.api.encryptConversationKeyEnvelope({ scope, key: secret, recipientDevice: stripped, peer: 'bob' }));
    record('знакомое устройство без ключа подписи — откат, конверт v2 ему не шлётся', !!downErr, downErr?.message);

    // Неподписанный v2 от устройства, которое уже подписывало конверты. Его кладёт в
    // ящик bob «сервер»: подпись не нужна, отправителя проставляет он сам.
    const legacy = new Device('alice', new SimBackend(), { deviceId: alice.deviceId, label: 'legacy' });
    legacy.api.ensureDevicePqKeys = async (identity) => identity;
    const plant = async (key) => {
        const sealed = await legacy.api.encryptConversationKeyEnvelope({ scope, key, recipientDevice: stripped, peer: 'bob' });
        backend.envelopes.push({
            envelopeId: `env_planted_${backend.envelopes.length}`, sender: 'alice', recipient: 'bob',
            recipientDeviceId: bob.deviceId, senderDeviceId: alice.deviceId, keyId: '', scope,
            encryptedKey: sealed, createdAt: new Date().toISOString(),
        });
        return JSON.parse(sealed).version;
    };
    bob.api.saveStoredConversationKeys({ [scope]: 'known-before-upgrade' });
    record('(старый клиент шлёт v2)', await plant('known-before-upgrade') === 2);
    const failsBefore = bob.logs.length;
    await bob.syncEnvelopes();
    record('старый v2 того же устройства с уже известным ключом не считается атакой',
        !bob.logs.slice(failsBefore).some(l => /без подписи/.test(l.msg)));
    await plant('planted-by-server');
    await bob.syncEnvelopes();
    record('новый ключ через неподписанный v2 от подписывающего устройства не принимается',
        !bob.candidatesFor(scope).includes('planted-by-server') && bob.activeKeyFor(scope) === 'known-before-upgrade',
        `candidates=${bob.candidatesFor(scope).length}`);
    record('и об этом остаётся предупреждение в журнале', bob.logs.some(l => /без подписи/.test(l.msg)));
}

console.log('\n== смешанные версии клиентов ==');
{
    const b2 = new SimBackend();
    const modern = new Device('alice', b2, { label: 'modern' });
    const old = new Device('bob', b2, { label: 'old' });
    // Клиент до обновления: без своих постквантовых ключей и без закреплений чужих.
    old.api.ensureDevicePqKeys = async (identity) => identity;
    old.api.verifiedDevicePqKeys = async () => null;
    old.api.checkAndPinDevice = () => ({ ok: true, pinned: false });
    old.api.loadDevicePins = () => ({});
    await modern.register(); await old.register();
    const toOld = await modern.api.encryptConversationKeyEnvelope({ scope, key: secret, recipientDevice: dirDevice('bob', old), peer: 'bob' });
    record('старому клиенту уходит v2', JSON.parse(toOld).version === 2);
    const openedOld = await old.api.decryptConversationKeyEnvelope(toOld, { attestedSender: 'alice' });
    record('и он его открывает', openedOld.key === secret);
    const fromOld = await old.api.encryptConversationKeyEnvelope({ scope, key: secret, recipientDevice: dirDevice('alice', modern), peer: 'alice' });
    const openedNew = await modern.api.decryptConversationKeyEnvelope(fromOld, { attestedSender: 'bob' });
    record('новый клиент принимает v2 от устройства, которое никогда не подписывало', JSON.parse(fromOld).version === 2 && openedNew.key === secret);

    // Ключи личных переписок теперь выводятся из ключей аккаунтов (dm_keys.js):
    // собеседнику без ключа аккаунта новый клиент не шлёт ничего — «обновите приложение».
    modern.api.showToast = () => {}; modern.api.updateAccountKeyNotice = () => {};
    const sentBefore = b2.envelopes.length;
    const key = await modern.resolve({ peer: 'bob' });
    record('новый клиент старому ключ переписки не придумывает и не шлёт',
        key === '' && b2.envelopes.length === sentBefore);
}

console.log('\n== память разобранных конвертов и сброс ==');
{
    const b3 = new SimBackend();
    const a = new Device('alice', b3, { label: 'a' });
    const b = new Device('bob', b3, { label: 'b' });
    await a.register(); await b.register();
    // Старые случайные ключи лежат в конвертах и читаются как прежде (история).
    await a.api.publishConversationKeyEnvelopes({ recipient: 'bob', scope, key: 'LegacyRandomKeyLegacyRandomKeyLeg', reason: 'test' });
    await b.syncEnvelopes();
    const key = b.activeKeyFor(scope);

    const identityRaw = b.sandbox.localStorage.getItem(b.api.deviceIdentityStorageKey());
    const relaunch = () => {
        const d = new Device('bob', b3, { deviceId: b.deviceId, sandbox: b.sandbox, label: 'b' });
        b.sandbox.localStorage.setItem(d.api.deviceIdentityStorageKey(), identityRaw);
        let opens = 0;
        const orig = d.api.decryptConversationKeyEnvelope.bind(d.api);
        d.api.decryptConversationKeyEnvelope = async (...args) => { opens += 1; return orig(...args); };
        return { d, opens: () => opens };
    };
    const r1 = relaunch();
    await r1.d.syncEnvelopes();
    record('после перезапуска уже разобранные конверты не открываются заново', r1.opens() === 0 && r1.d.activeKeyFor(scope) === key,
        `opens=${r1.opens()}`);

    const r2 = relaunch();
    r2.d.api.saveStoredConversationKeys({});
    await r2.d.syncEnvelopes();
    record('стёртое хранилище ключей: конверты открываются заново и ключ возвращается', r2.opens() > 0 && r2.d.activeKeyFor(scope) === key,
        `opens=${r2.opens()}`);
    record('в памяти лежит отпечаток, а не сам ключ',
        !String(b.sandbox.localStorage.getItem(b.api.openedEnvelopeStampsStorageKey()) || '').includes(key));

    const before = await a.api.ensureDeviceCryptoIdentity();
    await a.api.resetEncryptionKeys();
    const after = await a.api.ensureDeviceCryptoIdentity();
    record('сброс ключей меняет ECDH и ML-KEM, но не ключ подписи',
        after.keyPackage.sig.publicKey === before.keyPackage.sig.publicKey
            && after.keyPackage.pq.publicKey !== before.keyPackage.pq.publicKey
            && JSON.stringify(after.keyPackage.e2ee.publicJwk) !== JSON.stringify(before.keyPackage.e2ee.publicJwk));
    a.backend.registerDevice('alice', { deviceId: after.deviceId, label: 'a', revoked: false, keyPackage: after.keyPackage });
    const fresh = await a.api.encryptConversationKeyEnvelope({ scope, key: 'after-reset', recipientDevice: dirDevice('bob', b), peer: 'bob' });
    const reopened = await b.api.decryptConversationKeyEnvelope(fresh, { attestedSender: 'alice' });
    record('собеседник принимает конверты устройства после его сброса ключей', reopened.key === 'after-reset');
}

console.log('\n== окно v2 закрыто (LEGACY_ENVELOPE_V2_UNTIL_MS прошёл) ==');
{
    const b4 = new SimBackend();
    const modern = new Device('alice', b4, { label: 'modern' });
    const old = new Device('bob', b4, { label: 'old' });
    const fresh = new Device('bob', b4, { label: 'fresh' });
    old.api.ensureDevicePqKeys = async (identity) => identity;
    old.api.verifiedDevicePqKeys = async () => null;
    old.api.checkAndPinDevice = () => ({ ok: true, pinned: false });
    old.api.loadDevicePins = () => ({});
    await modern.register(); await old.register(); await fresh.register();
    const toasts = [];
    modern.api.showToast = (t) => toasts.push(t);
    const Z = modern.api.constructor;
    const realCutoff = Z.LEGACY_ENVELOPE_V2_UNTIL_MS;
    const freshClock = () => { modern.api._serverClock = null; };
    record('дата окна задана и ещё не наступила (в этом релизе v2 работает)',
        await modern.api.legacyEnvelopesAllowed() && Number.isFinite(realCutoff));

    // Часы устройства переведены назад: по ним до даты час, а по серверу она прошла.
    Z.LEGACY_ENVELOPE_V2_UNTIL_MS = Date.now() + 3600e3;
    b4.opts.clockOffsetMs = 2 * 3600e3; freshClock();
    const spoofErr = await threw(() => modern.api.encryptConversationKeyEnvelope({ scope, key: secret, recipientDevice: dirDevice('bob', old), peer: 'bob' }));
    record('перевод часов устройства назад окно не продлевает: решает время сервера', spoofErr?.code === 'needs_update', spoofErr?.message);
    // Сервер «живёт в прошлом», а часы устройства уже после даты — тоже закрыто.
    Z.LEGACY_ENVELOPE_V2_UNTIL_MS = Date.now() - 1;
    b4.opts.clockOffsetMs = -2 * 3600e3; freshClock();
    record('сервер не продлевает окно, если по часам устройства дата прошла', !(await modern.api.legacyEnvelopesAllowed()));
    // Время сервера недоступно — закрыто.
    Z.LEGACY_ENVELOPE_V2_UNTIL_MS = Date.now() + 3600e3;
    b4.opts.clockOffsetMs = 0; freshClock();
    const realHandle = b4.handle.bind(b4);
    b4.handle = async (c, d, path, o) => String(path).startsWith('/api/time') ? b4._res(404, 'not found') : realHandle(c, d, path, o);
    record('нет времени сервера (старый сервер, сеть) — окно закрыто', !(await modern.api.legacyEnvelopesAllowed()));
    b4.handle = realHandle; freshClock();
    record('оба времени до даты — v2 работает', await modern.api.legacyEnvelopesAllowed()
        && JSON.parse(await modern.api.encryptConversationKeyEnvelope({ scope, key: secret, recipientDevice: dirDevice('bob', old), peer: 'bob' })).version === 2);
    const timeCalls = b4.calls.filter(c => c.path === '/api/time').length;
    for (let i = 0; i < 5; i++) await modern.api.legacyEnvelopesAllowed();
    record('время сервера спрашивается не на каждый конверт', b4.calls.filter(c => c.path === '/api/time').length === timeCalls,
        `запросов /api/time: ${b4.calls.filter(c => c.path === '/api/time').length}`);
    toasts.length = 0; modern.api._needsUpdateWarned = new Set();
    // v2 от старого клиента, записанный ДО даты, — проверим, что после даты он тоже не принят.
    const beforeCutoff = await old.api.encryptConversationKeyEnvelope({ scope, key: secret, recipientDevice: dirDevice('alice', modern), peer: 'alice' });

    Z.LEGACY_ENVELOPE_V2_UNTIL_MS = Date.now() - 1; freshClock();
    const sealErr = await threw(() => modern.api.encryptConversationKeyEnvelope({ scope, key: secret, recipientDevice: dirDevice('bob', old), peer: 'bob' }));
    record('устройству без пост-квантовых ключей v2 больше не запечатывается', sealErr?.code === 'needs_update', sealErr?.message);
    await threw(() => modern.api.encryptConversationKeyEnvelope({ scope, key: secret, recipientDevice: dirDevice('bob', old), peer: 'bob' }));
    record('отправитель видит одно предупреждение «нужно обновить», без повторов',
        toasts.length === 1 && /bob/.test(toasts[0].title) && toasts[0].tone === 'warning', JSON.stringify(toasts.map(t => t.title)));
    const openErr = await threw(() => modern.api.decryptConversationKeyEnvelope(beforeCutoff, { attestedSender: 'bob' }));
    record('v2 не вскрывается и записанный до даты: дату ставит сервер, ему не верим', openErr?.code === 'needs_update', openErr?.message);
    const v3 = await modern.api.encryptConversationKeyEnvelope({ scope, key: secret, recipientDevice: dirDevice('bob', fresh), peer: 'bob' });
    record('обновлённым устройствам v3 идёт как прежде', JSON.parse(v3).version === 3
        && (await fresh.api.decryptConversationKeyEnvelope(v3, { attestedSender: 'alice' })).key === secret);

    const key = 'LegacyAfterCutoffLegacyAfterCutof';
    await modern.api.publishConversationKeyEnvelopes({ recipient: 'bob', scope, key, reason: 'test' }).catch(() => {});
    await fresh.syncEnvelopes(); await old.syncEnvelopes();
    record('после даты конверт доходит до нового устройства bob, до старого — нет, рассылка не ломается',
        !!key && fresh.activeKeyFor(scope) === key && old.activeKeyFor(scope) !== key);
    record('в конвертах на сервере после даты нет ни одного v2',
        b4.envelopes.filter(e => e.sender === 'alice').every(e => JSON.parse(e.encryptedKey).version !== 2),
        b4.envelopes.map(e => JSON.parse(e.encryptedKey).version).join(','));
}

console.log(`\n${failures === 0 ? 'OK' : 'FAILURES: ' + failures} (${count} checks)\n`);
process.exit(failures === 0 ? 0 : 1);
