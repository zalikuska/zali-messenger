// Голоса по панораме и выход звонка (web/src/interface/prefs.js: voicePan / applyRemoteBoost).
//
// 2026-12-14: в групповом звонке голос каждого идёт через граф WebAudio со StereoPanner, а не
// из своего <audio>. Граф — второй путь: если он молчит или играет не в те динамики, человек
// не слышит собеседника. Здесь — что граф берётся только когда это безопасно.
// 2026-12-17: граф играет и в звонке 1:1 (моно-свод + компрессор), панорама мягче (±0,25/±0,35).
import { loadZaliInterface } from './lib/load_interface.mjs';

let failures = 0;
function record(name, ok, detail = '') {
    if (!ok) failures += 1;
    process.stdout.write(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}

const { ZaliInterface } = loadZaliInterface({});

const param = (v = 0) => ({ value: v, setTargetAtTime(x) { this.value = x; } });
const node = (extra = {}) => ({ connect() {}, disconnect() {}, ...extra });
function fakeCtx({ sink = true } = {}) {
    const ctx = {
        state: 'running', currentTime: 0, destination: node(),
        createGain: () => node({ gain: param(1), channelCount: 2, channelCountMode: 'max' }),
        createStereoPanner: () => node({ pan: param(0) }),
        createDynamicsCompressor: () => node({ threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() }),
        addEventListener() {},
    };
    if (sink) ctx.setSinkId = async () => {};
    return ctx;
}

function client(opts = {}) {
    const api = Object.create(ZaliInterface.prototype);
    api.voiceTrace = () => {};
    api.saveAudioPrefs = () => {};
    api.audioPrefs = { masterVolumePercent: 100, peerVolumePercents: {}, spatialVoices: true, spatialSpread: 40, speakerDeviceId: opts.speaker || '' };
    api.voice = { audioContext: fakeCtx(opts), remoteAudios: new Map(), meterRemote: new Map(), deafened: false };
    api.join = (name, alive = true) => {
        api.voice.remoteAudios.set(name, { volume: 1 });
        api.voice.meterRemote.set(name, { source: node(), alive });
        api.applyAllRemoteBoost();
    };
    api.pan = (name) => api.voice.remoteBoost?.get(name)?.pan;
    api.elem = (name) => api.voice.remoteAudios.get(name).volume;
    return api;
}

console.log('\n== один собеседник — по центру, через граф (моно-свод + компрессор) ==');
{
    const a = client();
    a.join('vasya');
    const n = a.voice.remoteBoost?.get('vasya');
    record('граф есть, голос по центру', !!n && n.pan === 0);
    record('элемент молчит (играет граф)', a.elem('vasya') === 0);
    record('свод в моно', n?.gain.channelCount === 1 && n.gain.channelCountMode === 'explicit');
    record('компрессор в цепочке', !!n?.comp && !!n?.level && n.comp.threshold.value === -24 && n.comp.ratio.value === 3);
    record('уровень — общий подъём и ничего сверх (своя компенсация компрессора снята)', Math.abs(n.level.gain.value / ZaliInterface.VOICE_BOOST * 10 ** (7.2 / 20) * n.makeup * Math.SQRT1_2 - 1) < 1e-9, String(n?.level.gain.value));
}

console.log('\n== двое и трое — по местам, элементы молчат ==');
{
    const a = client();
    a.join('vasya'); a.join('anya');
    record('двое: ±0,25 по алфавиту', a.pan('anya') === -0.25 && a.pan('vasya') === 0.25, `${a.pan('anya')} ${a.pan('vasya')}`);
    record('элементы молчат (играет граф)', a.elem('anya') === 0 && a.elem('vasya') === 0);
    a.join('petya');
    record('трое: −0,35 / центр / +0,35', a.pan('anya') === -0.35 && a.pan('petya') === 0 && a.pan('vasya') === 0.35, `${a.pan('anya')} ${a.pan('petya')} ${a.pan('vasya')}`);
    a.voice.remoteAudios.delete('petya'); a.releaseRemoteBoost('petya'); a.applyAllRemoteBoost();
    record('вышел один — места пересчитаны', a.pan('anya') === -0.25 && a.pan('vasya') === 0.25);
    a.setSpatialVoicesEnabled(false);
    record('выключатель — все по центру (граф остаётся: моно + компрессор)', a.pan('anya') === 0 && a.pan('vasya') === 0 && a.elem('anya') === 0);
    a.setSpatialVoicesEnabled(true);
    record('включили обратно — места вернулись', a.pan('anya') === -0.25 && a.pan('vasya') === 0.25);
}

console.log('\n== по умолчанию панорама выключена ==');
{
    const a = Object.create(ZaliInterface.prototype);
    a.audioPrefs = {};
    record('без сохранённого выбора — выкл.', a.spatialVoicesEnabled() === false);
    a.audioPrefs = { spatialVoices: true };
    record('явно включённая — вкл.', a.spatialVoicesEnabled() === true);
    record('разнос по умолчанию — 0 %', a.spatialSpreadPercent() === 0);
}

console.log('\n== ползунок «насколько разнесены» ==');
{
    const a = client();
    a.join('vasya'); a.join('anya'); a.join('petya');
    a.setSpatialSpreadPercent(100);
    record('100 %: крайние ±0,875', a.pan('anya') === -0.88 && a.pan('vasya') === 0.88 || a.pan('anya') === -0.87 || Math.abs(a.pan('vasya') - 0.875) < 0.01, `${a.pan('anya')} ${a.pan('vasya')}`);
    a.setSpatialSpreadPercent(0);
    record('0 %: все по центру', a.pan('anya') === 0 && a.pan('vasya') === 0 && a.pan('petya') === 0);
    a.setSpatialSpreadPercent(999);
    record('выше шкалы зажимается до 100 %', a.audioPrefs.spatialSpread === 100);
}

console.log('\n== граф ещё не отдал ни звука — остаётся <audio> ==');
{
    const a = client();
    a.join('vasya', false); a.join('anya', false);
    record('без meter.alive граф не берётся (остаётся <audio>)', a.elem('anya') === 1 && a.elem('vasya') === 1);
}

console.log('\n== выбраны динамики, а AudioContext.setSinkId нет (WebKit) — без панорамы ==');
{
    const a = client({ sink: false, speaker: 'usb-headset' });
    a.join('vasya'); a.join('anya');
    record('голос идёт в выбранные динамики через <audio> (граф играл бы в системные)', a.elem('anya') === 1 && a.elem('vasya') === 1);
}

console.log('\n== «Звук» выключен (deafen) — граф тоже молчит ==');
{
    const a = client();
    a.join('vasya'); a.join('anya');
    a.voice.deafened = true; a.applyAllRemoteBoost();
    record('усиление графа 0', a.voice.remoteBoost.get('anya').level.gain.value === 0);
}

console.log(failures ? `\n${failures} FAILED` : '\nOK');
process.exit(failures ? 1 : 0);
