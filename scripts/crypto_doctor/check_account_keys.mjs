// Ключи аккаунта и вход без пароля на сервере (docs/ACCOUNT_KEYS_PLAN.md).
//
// 1. Rust/WASM-модуль (crypto/kdf_wasm → pq_kdf_wasm.js) против эталонов: Argon2id против
//    OpenSSL (Node crypto.argon2Sync) и JS-запасного пути, ML-KEM-768 против OpenSSL и JS.
// 2. Вывод ключей входа: authKey ≠ vaultKey, NFC, нижняя граница и «не слабее прежнего».
// 3. Связка: DEK-обёртки привязаны к владельцу, ключ восстановления с опечатками.
// 4. Конверт v4 на настоящем ZaliInterface поверх SimBackend: новое устройство получает
//    ключ без конверта на себя, подброшенное сервером устройство — ничего, подменённый
//    ключ аккаунта ловится закреплением, подписанная ротация принимается молча.
import fs from 'node:fs';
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
const root = new URL('../../web/src/interface/', import.meta.url);
const read = (f) => fs.readFileSync(new URL(f, root), 'utf8');

console.log('\n== Rust/WASM: Argon2id и ML-KEM-768 ==');
{
    const { K, D } = new Function(`${read('pq_kem.js')}\n${read('pq_kdf_wasm.js')}\n${read('pq_kdf.js')}\nreturn { K: ZaliMlKem768, D: ZaliKdf };`)();
    record('ML-KEM переключается на WASM после самопроверки', await D.enableNativeMlKem() && K.impl() === 'wasm');

    const hasArgon = typeof nc.argon2Sync === 'function';
    const cases = [
        { t: 2, m: 19456, p: 1, pw: 'correct horse', salt: nc.randomBytes(16) },
        { t: 3, m: 65536, p: 1, pw: 'пароль-ünïcödé', salt: nc.randomBytes(16) },
        { t: 1, m: 8192, p: 2, pw: '', salt: nc.randomBytes(32) },
    ];
    let wasmOk = 0, wasmImpl = true;
    for (const c of cases) {
        const r = await D.argon2idAsync(new TextEncoder().encode(c.pw), new Uint8Array(c.salt), { t: c.t, m: c.m, p: c.p, dkLen: 32 });
        wasmImpl &&= r.impl === 'wasm';
        if (!hasArgon) continue;
        const ref = nc.argon2Sync('argon2id', { message: Buffer.from(c.pw), nonce: c.salt, parallelism: c.p, tagLength: 32, memory: c.m, passes: c.t });
        if (same(r.key, ref)) wasmOk += 1;
    }
    record('Argon2id идёт через WASM', wasmImpl);
    if (hasArgon) record('Argon2id WASM совпадает с OpenSSL', wasmOk === cases.length, `${wasmOk}/${cases.length}`);
    else record('crypto.argon2Sync в этом Node нет — сверка с OpenSSL пропущена', true, process.version);

    const small = { t: 2, m: 64, p: 1 };
    const salt = new Uint8Array(nc.randomBytes(16));
    const js = D.argon2id(new TextEncoder().encode('fallback'), salt, { ...small, dkLen: 32 });
    const wasm = await D.argon2idAsync(new TextEncoder().encode('fallback'), salt, { ...small, dkLen: 32 });
    record('запасной JS-путь Argon2id совпадает с WASM', same(js, wasm.key));

    let nodeHasMlKem = true;
    try { nc.generateKeyPairSync('ml-kem-768'); } catch (e) { nodeHasMlKem = false; }
    let toWasm = 0, fromWasm = 0, ekSame = 0, jsSame = 0;
    const runs = 40;
    for (let i = 0; i < runs; i++) {
        const seed = nc.randomBytes(64);
        const w = K.keyGenFromSeed(new Uint8Array(seed));
        const j = K.js.keyGenFromSeed(new Uint8Array(seed));
        if (same(w.publicKey, j.publicKey) && same(w.secretKey, j.secretKey)) jsSame += 1;
        if (!nodeHasMlKem) continue;
        const priv = nc.createPrivateKey({ key: seed, format: 'raw-seed', asymmetricKeyType: 'ml-kem-768' });
        const pub = nc.createPublicKey(priv);
        if (same(w.publicKey, pub.export({ format: 'raw-public' }))) ekSame += 1;
        const a = nc.encapsulate(pub);
        if (same(K.decapsulate(w.secretKey, new Uint8Array(a.ciphertext)), a.sharedKey)) toWasm += 1;
        const b = K.encapsulate(w.publicKey);
        if (same(nc.decapsulate(priv, Buffer.from(b.ciphertext)), b.sharedKey)) fromWasm += 1;
    }
    record('ML-KEM WASM: ключи из сида совпадают с JS', jsSame === runs, `${jsSame}/${runs}`);
    if (nodeHasMlKem) {
        record('ML-KEM WASM: открытый ключ совпадает с OpenSSL', ekSame === runs, `${ekSame}/${runs}`);
        record('ML-KEM: OpenSSL шифрует → WASM открывает', toWasm === runs, `${toWasm}/${runs}`);
        record('ML-KEM: WASM шифрует → OpenSSL открывает', fromWasm === runs, `${fromWasm}/${runs}`);
    }
    const kp = K.keyGen();
    const badEk = Uint8Array.from(kp.publicKey); badEk[0] = 0xff; badEk[1] = 0xff;
    record('WASM отвергает открытый ключ с коэффициентом ≥ q', !K.publicKeyIsValid(badEk) && !!(await threw(() => K.encapsulate(badEk))));
    const badDk = Uint8Array.from(kp.secretKey); badDk[2400 - 40] ^= 1;
    record('WASM отвергает закрытый ключ с чужим H(ek)', !!(await threw(() => K.decapsulate(badDk, K.encapsulate(kp.publicKey).ciphertext))));
    const ct = Uint8Array.from(K.encapsulate(kp.publicKey).ciphertext); ct[3] ^= 4;
    record('неявный отказ WASM совпадает с JS', same(K.decapsulate(kp.secretKey, ct), K.js.decapsulate(kp.secretKey, ct)));
}

const backend = new SimBackend();
const alice = new Device('alice', backend, { label: 'a1' });
const bob = new Device('bob', backend, { label: 'b1' });
await alice.register(); await bob.register();

console.log('\n== ключи входа ==');
{
    const api = alice.api;
    const params = { scheme: 'derived-v1', kdf: 'argon2id', m: 19456, t: 2, p: 1, salt: api.b64uFromBytes(new Uint8Array(nc.randomBytes(16))) };
    const k1 = await api.deriveLoginKeys('Пароль-é', params);
    const k2 = await api.deriveLoginKeys('Пароль-é', params);
    record('пароль нормализуется в NFC (é одним символом и двумя — один ключ)', k1.authKey === k2.authKey);
    record('authKey и vaultKey разные', !same(api.bytesFromB64u(k1.authKey), k1.vaultKey));
    record('authKey — 32 байта base64url', api.bytesFromB64u(k1.authKey).length === 32 && !/[+/=]/.test(k1.authKey));
    const k3 = await api.deriveLoginKeys('Пароль-é', { ...params, salt: api.b64uFromBytes(new Uint8Array(nc.randomBytes(16))) });
    record('другая соль — другой authKey', k3.authKey !== k1.authKey);

    record('параметры ниже нижней границы отвергаются',
        !!(await threw(() => api.checkAuthParams('alice', { ...params, m: 4096 }))));
    record('чужой алгоритм отвергается', !!(await threw(() => api.checkAuthParams('alice', { ...params, kdf: 'pbkdf2' }))));
    api.rememberAuthKdf('alice', { scheme: 'derived-v1', m: 65536, t: 3, p: 1 });
    record('параметры слабее запомненных отвергаются', !!(await threw(() => api.checkAuthParams('alice', params))));
    record('вход «по-старому» для переведённого аккаунта отвергается',
        !!(await threw(() => api.checkAuthParams('alice', { scheme: 'password' }))));
    record('прежние или более сильные параметры принимаются',
        !(await threw(() => api.checkAuthParams('alice', { ...params, m: 65536, t: 3 }))));
    record('политика пароля: короткий, равный логину, частый',
        !!api.localPasswordPolicyError('alice', 'short') && !!api.localPasswordPolicyError('alice12345', 'alice12345')
            && !!api.localPasswordPolicyError('alice', 'password') && !api.localPasswordPolicyError('alice', 'длинный-пароль-1'));
}

console.log('\n== пароль не уходит на сервер ==');
{
    const api = alice.api;
    const pw = 'Секретный-пароль-42';
    const reg = await api.prepareAuthRequest('register', 'alice', pw);
    record('регистрация: в теле нет пароля, есть authKey и ключ аккаунта',
        !JSON.stringify(reg.body).includes(pw) && reg.body.authScheme === 'derived-v1' && reg.body.password !== pw
            && !!reg.body.account?.publicKey && !!reg.body.kdf?.salt);
    backend.authParams = { alice: { scheme: 'derived-v1', kdf: 'argon2id', ...reg.body.kdf } };
    const login = await api.prepareAuthRequest('login', 'alice', pw);
    record('вход: в теле authKey той же соли, пароля нет',
        !JSON.stringify(login.body).includes(pw) && login.body.password === reg.body.password && login.body.authScheme === 'derived-v1');
    record('вход на старый сервер (нет /auth/params) — пароль, как раньше',
        (await api.prepareAuthRequest('login', 'bob', pw)).body.password === pw);
    backend.authParams = { alice: { scheme: 'password' } };
    record('переведённый аккаунт: сервер просит пароль — вход отменён до отправки',
        !!(await threw(() => api.prepareAuthRequest('login', 'alice', pw))));
    backend.authParams = null;
}

console.log('\n== связка и ключ восстановления ==');
{
    const api = alice.api;
    const vaultKey = new Uint8Array(nc.randomBytes(32));
    const { payload, state } = await api.buildAccountKeyUpdate({ owner: 'alice', vaultKey });
    const dek = await api.unwrapDek(vaultKey, payload.wrapVault, 'alice', 'vault');
    const keys = await api.openAccountBundle(dek, 'alice', payload.bundle);
    record('связка открывается своим DEK и содержит закрытые части', !!keys[1]?.sigPrivateJwk && !!keys[1]?.pqSeed && same(dek, api.bytesFromB64u(state.dek)));
    record('обёртка DEK чужого владельца не открывается', !!(await threw(() => api.unwrapDek(vaultKey, payload.wrapVault, 'mallory', 'vault'))));
    record('связка под чужим владельцем не открывается', !!(await threw(() => api.openAccountBundle(dek, 'mallory', payload.bundle))));
    record('обёртка vault не открывается как recovery', !!(await threw(() => api.unwrapDek(vaultKey, payload.wrapVault, 'alice', 'recovery'))));
    record('закрытых частей нет в публикуемом ключе', !JSON.stringify(payload.publicKey).includes(keys[1].pqSeed) && !JSON.stringify(payload.publicKey).includes('"d"'));

    const rk = await api.generateRecoveryKey();
    record('ключ восстановления: 8 групп по 4', /^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/.test(rk), rk);
    const e1 = await api.parseRecoveryKey(rk);
    const messy = rk.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o').replace(/1/g, 'l');
    record('регистр, пробелы и O/0, I/L/1 не мешают', same(await api.parseRecoveryKey(messy), e1));
    const typo = rk.slice(0, 5) + (rk[5] === 'A' ? 'B' : 'A') + rk.slice(6);
    record('опечатка ловится контрольной суммой', !!(await threw(() => api.parseRecoveryKey(typo))));
    const kek = await api.recoveryKek(rk);
    const wrapped = await api.wrapDek(kek, dek, 'alice', 'recovery');
    record('DEK открывается ключом восстановления', same(await api.unwrapDek(await api.recoveryKek(messy), wrapped, 'alice', 'recovery'), dek));
}

// Ключ аккаунта на устройстве + подпись устройства этим ключом, как после входа.
async function setupAccount(dev, { previous = null } = {}) {
    const remote = await dev.api.fetchOwnAccountBundle();
    const { payload, state } = await dev.api.buildAccountKeyUpdate({
        owner: dev.user, vaultKey: new Uint8Array(nc.randomBytes(32)), previous, expectedRevision: Number(remote?.revision || 0),
    });
    const saved = await dev.api.putAccountBundle(payload);
    state.revision = saved.revision;
    dev.api.saveAccountState(state);
    return state;
}
async function registerSigned(dev) {
    await dev.api.ensureDeviceCryptoIdentity();
    const identity = await dev.api.ensureDeviceAccountSignature(dev.api.loadDeviceIdentity());
    dev.backend.registerDevice(dev.user, { deviceId: identity.deviceId, label: identity.label, revoked: false, keyPackage: identity.keyPackage });
    return identity;
}
const scope = 'dm:alice:bob';
const accountRows = (b, user) => b.envelopes.filter(e => e.recipient === user && e.recipientDeviceId === 'account');

console.log('\n== конверт v4 ==');
{
    await setupAccount(alice); await setupAccount(bob);
    await registerSigned(alice); await registerSigned(bob);
    // Новые ключи личных переписок выводятся (dm_keys.js, check_dm_keys.mjs); v4 остаётся
    // форматом уже записанных конвертов — проверяем его прямой рассылкой.
    const key = 'AccountEnvelopeKeyAccountEnvelope';
    await alice.api.publishConversationKeyEnvelopes({ recipient: 'bob', scope, key, reason: 'test' });
    const rows = accountRows(backend, 'bob');
    record('ключ переписки уходит одним конвертом аккаунту', rows.length >= 1 && JSON.parse(rows[0].encryptedKey).version === 4,
        `rows=${rows.length}`);
    record('сервер записал отправителем аккаунт', rows.every(r => r.senderDeviceId === 'account:alice'));
    record('устройствам, подписанным аккаунтом, отдельные конверты не нужны',
        !backend.envelopes.some(e => e.recipient === 'bob' && e.recipientDeviceId === bob.deviceId));
    record('ключ переписки не лежит в конверте открытым текстом', !rows[0].encryptedKey.includes(key));
    await bob.syncEnvelopes();
    record('получатель открывает v4 ключом аккаунта', bob.activeKeyFor(scope) === key);

    // Новое устройство bob: ключ аккаунта пришёл со связкой — и история читается
    // сразу, без конверта на это устройство и без участия alice.
    const bobPhone = new Device('bob', backend, { label: 'b-phone' });
    bobPhone.api.saveAccountState(bob.api.loadAccountState());
    await registerSigned(bobPhone);
    await bobPhone.syncEnvelopes();
    record('новое устройство читает переписку сразу, без конверта на себя', bobPhone.activeKeyFor(scope) === key);

    // Устройство, которое сервер дописал в справочник bob без подписи аккаунта.
    const injected = new Device('bob', backend, { label: 'injected' });
    await injected.register();
    alice.api.invalidateAccountKeysCache('bob');
    await alice.api.publishConversationKeyEnvelopes({ recipient: 'bob', scope, key, reason: 'test' }).catch(() => {});
    record('подброшенному сервером устройству ключ не уходит',
        !backend.envelopes.some(e => e.recipientDeviceId === injected.deviceId));
    record('...и об этом есть след в журнале', alice.traces.some(t => /skip unsigned new device/.test(t) && t.includes(injected.deviceId)));

    const parsed = JSON.parse(rows[0].encryptedKey);
    const flip = (s) => s.slice(0, 10) + (s[10] === 'A' ? 'B' : 'A') + s.slice(11);
    record('подмена подписи v4 отвергается',
        !!(await threw(() => bob.api.decryptConversationKeyEnvelope(JSON.stringify({ ...parsed, signature: flip(parsed.signature) }), { attestedSender: 'alice' }))));
    record('подмена шифротекста ML-KEM в v4 отвергается',
        !!(await threw(() => bob.api.decryptConversationKeyEnvelope(JSON.stringify({ ...parsed, kem: flip(parsed.kem) }), { attestedSender: 'alice' }))));
    record('v4 от имени другого отправителя отвергается',
        !!(await threw(() => bob.api.decryptConversationKeyEnvelope(rows[0].encryptedKey, { attestedSender: 'mallory' }))));
    const safetyA = await alice.api.safetyNumberWith('bob');
    const safetyB = await bob.api.safetyNumberWith('alice');
    record('код безопасности одинаков у обоих: 12 групп по 5 цифр',
        safetyA && safetyB && safetyA.groups.join('') === safetyB.groups.join('') && safetyA.groups.length === 12 && safetyA.groups.every(g => /^\d{5}$/.test(g)));
}

console.log('\n== закрепление ключа аккаунта ==');
{
    // Подписанная ротация (отзыв устройства): новая версия подписана прежней.
    const before = (await alice.api.accountKeysOf('bob', { fresh: true })).current.version;
    await setupAccount(bob, { previous: bob.api.loadAccountState() });
    alice.api.invalidateAccountKeysCache('bob');
    const rotated = await alice.api.accountKeysOf('bob');
    record('подписанная прежним ключом ротация принимается молча', rotated.status === 'ok' && rotated.current.version === before + 1);

    // Сервер подменяет ключ bob: новая версия без подписи прежней.
    const forgerBackend = new SimBackend();
    const forger = new Device('bob', forgerBackend, { label: 'forger' });
    const { payload } = await forger.api.buildAccountKeyUpdate({ owner: 'bob', vaultKey: new Uint8Array(32), version: rotated.current.version + 1 });
    backend.accountKeys.get('bob').push({ version: payload.publicKey.version, publicKey: payload.publicKey });
    alice.api.invalidateAccountKeysCache('bob');
    const changed = await alice.api.accountKeysOf('bob');
    record('ключ без подписи прежним — статус «сменился»', changed.status === 'changed');
    record('предупреждение в журнале и в состоянии интерфейса',
        alice.logs.some(l => /сменился без подписи/.test(l.msg)) && !!alice.api.S.accountKeyChanged?.bob);
    const route = await alice.api.accountEnvelopeRoute('bob', [...backend.user('bob').devices.values()]);
    record('пока не подтверждено, конверт аккаунту не уходит', route.account === null && route.status === 'changed');
    const confirmed = await alice.api.confirmAccountKeyChange('bob');
    record('после подтверждения человеком ключ принят', confirmed.status === 'ok' && !alice.api.S.accountKeyChanged?.bob);

    // Сервер перестал показывать ключ, который уже закреплён.
    const carolBackend = new SimBackend();
    const viewer = new Device('alice', carolBackend, { label: 'viewer' });
    const carol = new Device('carol', carolBackend, { label: 'c' });
    await viewer.register(); await carol.register();
    await setupAccount(viewer); await setupAccount(carol);
    await viewer.api.accountKeysOf('carol');
    carolBackend.accountKeys.delete('carol');
    viewer.api.invalidateAccountKeysCache('carol');
    record('закреплённый ключ пропал из справочника — «скрыт», а не «нет ключа»',
        (await viewer.api.accountKeysOf('carol')).status === 'withheld');
}

console.log('\n== смешанные клиенты ==');
{
    const b = new SimBackend();
    const modern = new Device('alice', b, { label: 'modern' });
    const legacy = new Device('dave', b, { label: 'legacy' });
    await modern.register(); await legacy.register();
    await setupAccount(modern); await registerSigned(modern);
    modern.api.showToast = () => {}; modern.api.updateAccountKeyNotice = () => {};
    record('личная переписка с собеседником без ключа аккаунта не начинается — «обновите приложение»',
        (await modern.resolve({ peer: 'dave' })) === '' && modern.api.dmKeyBlockFor('dave') === 'peer-legacy');
    const key = 'LegacyDeviceKeyLegacyDeviceKeyLeg';
    await modern.api.publishConversationKeyEnvelopes({ recipient: 'dave', scope: 'dm:alice:dave', key, reason: 'test' });
    record('собеседнику без ключа аккаунта — конверт на устройство, как раньше',
        b.envelopes.some(e => e.recipient === 'dave' && e.recipientDeviceId === legacy.deviceId) && !accountRows(b, 'dave').length);
    await legacy.syncEnvelopes();
    record('и он его открывает', legacy.activeKeyFor('dm:alice:dave') === key);

    // dave перешёл на ключи аккаунта: его старое неподписанное устройство уже знакомо
    // alice — ему конверт по-прежнему уходит; новое неподписанное — нет.
    await setupAccount(legacy);
    modern.api.invalidateAccountKeysCache('dave');
    const stranger = new Device('dave', b, { label: 'stranger' });
    await stranger.register();
    const route = await modern.api.accountEnvelopeRoute('dave', [...b.user('dave').devices.values()]);
    record('знакомое неподписанное устройство остаётся в рассылке', route.devices.some(d => d.deviceId === legacy.deviceId));
    record('новое неподписанное устройство в неё не попадает', !route.devices.some(d => d.deviceId === stranger.deviceId));
}

console.log('\n== сброс пароля: связка не стирается молча ==');
{
    const b = new SimBackend();
    const erin = new Device('erin', b, { label: 'e1' });
    await erin.register();
    const api = erin.api;
    const queue = { prompt: [], confirm: [] };
    const asked = { prompt: [], confirm: [] };
    api.promptAction = async (o) => { asked.prompt.push(o); return queue.prompt.shift() ?? null; };
    api.confirmAction = async (o) => { asked.confirm.push(o); return queue.confirm.shift() ?? false; };
    api.showToast = () => {};

    async function seed(withRecovery = true) {
        b.accountBundles.delete('erin'); b.accountKeys.delete('erin');
        api.clearAccountState();
        const oldVault = new Uint8Array(nc.randomBytes(32));
        const rk = withRecovery ? await api.generateRecoveryKey() : null;
        const { payload, state } = await api.buildAccountKeyUpdate({ owner: 'erin', vaultKey: oldVault, recoveryKey: rk, expectedRevision: 0 });
        await api.putAccountBundle(payload);
        api.clearAccountState();
        return { rk, state, before: { ...b.accountBundles.get('erin') } };
    }
    const prepared = () => ({ params: { scheme: 'derived-v1', m: 19456, t: 2, p: 1 }, keys: { vaultKey: new Uint8Array(nc.randomBytes(32)) } });

    // Ключ не ввели и решение отложили — связка (и обёртка восстановления) целы.
    let { rk, state: original, before } = await seed();
    let prep = prepared();
    let res = await api.finishResetWithAccount(prep, '');
    record('сброс без ключа восстановления не выпускает новый ключ сам', res.pending && !res.state
        && b.accountBundles.get('erin').bundle === before.bundle);
    queue.prompt.push(''); queue.confirm.push(false);
    await api.resolvePendingLockedBundle();
    const after = b.accountBundles.get('erin');
    record('отказ от новых ключей оставляет связку и ключ восстановления', after.bundle === before.bundle
        && after.wrapRecovery === before.wrapRecovery && after.keyVersion === before.keyVersion && !!api.S.accountKeyLocked);
    record('...и человека спросили про ключ восстановления, потом про новые ключи',
        asked.prompt.length === 1 && asked.confirm.length === 1);

    // Позже ключ восстановления вводят после входа — связка открывается, версия та же.
    api.deferLockedAccountBundle(prep.keys.vaultKey, after);
    const wrongKey = await api.generateRecoveryKey();
    queue.prompt.push(wrongKey, rk);
    asked.prompt.length = 0;
    const restored = await api.resolvePendingLockedBundle();
    record('чужой ключ восстановления: переспросили с причиной', asked.prompt.length === 2 && /не подходит/.test(asked.prompt[1].message));
    record('ключ восстановления после входа открывает прежнюю связку', restored?.keyVersion === original.keyVersion
        && restored.keys[original.keyVersion].public.sig === original.keys[original.keyVersion].public.sig);
    const dekAfter = await api.unwrapDek(prep.keys.vaultKey, b.accountBundles.get('erin').wrapVault, 'erin', 'vault');
    record('...и перезавёрнута новым паролем', same(dekAfter, api.bytesFromB64u(original.dek)));

    // Введённый при сбросе ключ восстановления срабатывает сразу.
    ({ rk, state: original } = await seed());
    res = await api.finishResetWithAccount(prepared(), rk);
    record('ключ восстановления, введённый при сбросе, срабатывает сразу', res.restored && res.state.keyVersion === original.keyVersion);

    // Согласие на новые ключи: новая версия, обёртка восстановления снята.
    ({ before } = await seed());
    prep = prepared();
    await api.finishResetWithAccount(prep, '');
    queue.prompt.push(''); queue.confirm.push(true);
    const replaced = await api.resolvePendingLockedBundle();
    const row = b.accountBundles.get('erin');
    record('новые ключи — только с согласия: версия +1', replaced?.keyVersion === before.keyVersion + 1 && row.keyVersion === before.keyVersion + 1);
    record('старая обёртка восстановления снята, а не оставлена мёртвой', row.wrapRecovery === null && replaced.recovery === false);

    // Вход ключом, а связка заперта: решение откладывается до интерфейса.
    ({ before } = await seed(false));
    b.authParams = null;
    const locked = await api.completeAccountLogin({ scheme: 'derived-v1', params: { scheme: 'derived-v1', m: 19456, t: 2, p: 1 }, vaultKey: new Uint8Array(nc.randomBytes(32)) }, 'x');
    record('вход в запертую связку не стирает её', locked.locked && b.accountBundles.get('erin').bundle === before.bundle && !!api._pendingLockedBundle);
}

console.log('\n== ключ сменили на другом устройстве ==');
{
    const b = new SimBackend();
    const a1 = new Device('gail', b, { label: 'g1' });
    const a2 = new Device('gail', b, { label: 'g2' });
    await a1.register(); await a2.register();
    const params = { scheme: 'derived-v1', kdf: 'argon2id', m: 19456, t: 2, p: 1, salt: a1.api.b64uFromBytes(new Uint8Array(nc.randomBytes(16))) };
    b.authParams = { gail: params };
    const oldKeys = await a1.api.deriveLoginKeys('старый-пароль-1', params);
    const first = await a1.api.buildAccountKeyUpdate({ owner: 'gail', vaultKey: oldKeys.vaultKey, expectedRevision: 0 });
    const saved = await a1.api.putAccountBundle(first.payload);
    first.state.revision = saved.revision;
    a1.api.saveAccountState(first.state);
    a2.api.saveAccountState(first.state);

    // a1 ротирует (новый DEK), a2 об этом не знает.
    const rot = await a1.api.buildAccountKeyUpdate({
        owner: 'gail', vaultKey: oldKeys.vaultKey,
        previous: { ...first.state, dek: a1.api.b64uFromBytes(new Uint8Array(nc.randomBytes(32))) },
        expectedRevision: saved.revision,
    });
    await a1.api.putAccountBundle(rot.payload);

    await a2.api.refreshOwnAccountState({ force: true });
    record('устаревшая копия ключа замечена', a2.api.S.accountKeyStale === true);
    const staleErr = await threw(() => a2.api.createRecoveryKey());
    record('ключ восстановления с устаревшей копии не создаётся', staleErr?.code === 'account_state_stale');

    const change = await a2.api.buildDerivedPasswordChange('старый-пароль-1', 'новый-пароль-2');
    const newKeys = await a2.api.deriveLoginKeys('новый-пароль-2', { scheme: 'derived-v1', kdf: 'argon2id', ...change.body.kdf });
    const dek = await a2.api.unwrapDek(newKeys.vaultKey, change.body.account.wrapVault, 'gail', 'vault');
    record('смена пароля с устаревшей копии заворачивает актуальный DEK', same(dek, a2.api.bytesFromB64u(rot.state.dek))
        && change.state.keyVersion === rot.state.keyVersion);
    record('неверный текущий пароль ловится до запроса', !!(await threw(() => a2.api.buildDerivedPasswordChange('не-тот-пароль', 'новый-пароль-2'))));
}

console.log('\n== свой ключ аккаунта — из своей связки ==');
{
    const b = new SimBackend();
    const hank = new Device('hank', b, { label: 'h1' });
    await hank.register();
    const mine = await setupAccount(hank);
    // Сервер подменяет справочник: показывает свой ключ вместо ключа hank.
    const forger = new Device('hank', new SimBackend(), { label: 'forger' });
    const fake = await forger.api.generateAccountKeyMaterial('hank', 1);
    b.accountKeys.set('hank', [{ version: 1, publicKey: fake.public }]);
    hank.api.invalidateAccountKeysCache('hank');
    const info = await hank.api.accountKeysOf('hank');
    record('справочник сервера для своего аккаунта не используется',
        info.status === 'ok' && info.current.publicKey.sig === mine.keys[mine.keyVersion].public.sig);
    record('и ничего из него не закреплено', !hank.api.loadAccountKeyPins().hank);
}

console.log(`\n${failures === 0 ? 'OK' : 'FAILURES: ' + failures} (${count} checks)\n`);
process.exit(failures === 0 ? 0 : 1);
