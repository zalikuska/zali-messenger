// Нативный издатель экрана и нагрузка отправителя (web/src/interface/voice_sfu.js,
// ядро — core/src/load_governor.rs) на настоящем коде клиента.
//
// kleywo, 2026-11-28: показ экрана с слабого Windows — кодировщик не успевал (q 13 к/с, h 6,
// f 3), у человека лагал весь компьютер, а страница ничего не меняла. Теперь ядро шлёт
// `starved` (кодек не H.264, кодировщик не тянет) — страница выводит кодек из выбора и
// перезапускает показ на H.264. Проверяем именно эту сторону: ядро и Windows — тестами ядра
// (`cargo test --lib load_governor`) и кросс-сборкой.
import { loadZaliInterface } from './lib/load_interface.mjs';

let failures = 0;
function record(name, ok, detail = '') {
    if (!ok) failures += 1;
    process.stdout.write(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}

const { ZaliInterface } = loadZaliInterface({});

function client(codec) {
    const api = Object.create(ZaliInterface.prototype);
    api.me = 'alice';
    api.myName = () => 'alice';
    api.diag = [];
    api.restarts = [];
    api.voiceDiag = (stage, data) => api.diag.push({ stage, ...data });
    api.voiceTrace = () => {};
    api.restartVoiceScreenShare = async (reason) => { api.restarts.push(reason); };
    api.voice = {
        participants: ['alice', 'bob'],
        // Все в комнате декодируют и AV1, и H.265, и H.264 — выбор определяет только бан.
        videoCodecs: { bob: ['AV1', 'H265', 'H264'] },
        sfu: { nativeScreen: { stream: 5, codec, state: 'connected' } },
    };
    api._voiceCodecCaps = { send: ['AV1', 'H265', 'H264'], recv: ['AV1', 'H265', 'H264'], encode: ['AV1', 'H265'], decode: ['AV1', 'H265', 'H264'], preview: ['H264'] };
    return api;
}

console.log('\n== starved: не H.264 — кодек выбывает, показ перезапускается один раз ==');
{
    const a = client('H265');
    const before = a.voiceNativeSfuScreenCodecs();
    a.onNativeSfuEvent(5, { event: 'starved', codec: 'H265' });
    const after = a.voiceNativeSfuScreenCodecs();
    record('до события H.265 в списке кодеков', before.includes('H265'), before.join(','));
    record('после — все тяжёлые выбыли, остался H.264 (слабая карта не потянет и AV1)', after.join(',') === 'H264', after.join(','));
    record('показ перезапущен ровно раз', a.restarts.length === 1 && a.restarts[0] === 'native-sfu-starved', a.restarts.join(','));
    a.onNativeSfuEvent(5, { event: 'starved', codec: 'H265' });
    record('повтор события не перезапускает (кодек уже в бане)', a.restarts.length === 1);
    record('причина в журнале звонка', a.diag.some((d) => d.stage === 'sfu-codec-banned' && d.reason === 'native-encoder-starved'));
}

console.log('\n== starved у H.264 — пол, не выбывает и не перезапускает ==');
{
    const a = client('H264');
    a.onNativeSfuEvent(5, { event: 'starved', codec: 'H264' });
    record('H.264 остаётся', a.voiceNativeSfuScreenCodecs().includes('H264'));
    record('перезапуска нет', a.restarts.length === 0);
}

console.log('\n== чужой поток и load ==');
{
    const a = client('AV1');
    a.onNativeSfuEvent(99, { event: 'starved', codec: 'AV1' });
    record('событие другого потока игнорируется', a.restarts.length === 0 && !a.voiceCodecBanned('encode', 'AV1'));
    a.onNativeSfuEvent(5, { event: 'load', fps_cap: [30, 30, 20], layers: 2 });
    const rec = a.diag.find((d) => d.stage === 'sfu-native-screen-load');
    record('load пишется в журнал без последствий', rec?.fpsCap === '30/30/20' && rec.layers === 2 && a.restarts.length === 0);
}

console.log(failures ? `\n${failures} checks FAILED` : '\nOK');
process.exit(failures ? 1 : 0);
