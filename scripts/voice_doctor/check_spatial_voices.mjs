// Голоса по панораме и выход звонка (web/src/interface/prefs.js: voicePan / applyRemoteBoost).
//
// 2026-12-14: в групповом звонке голос каждого идёт через граф WebAudio со StereoPanner, а не
// из своего <audio>. Граф — второй путь: если он молчит или играет не в те динамики, человек
// не слышит собеседника. Здесь — что панорама берёт граф только когда это безопасно.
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
        createGain: () => node({ gain: param(1) }),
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
    api.audioPrefs = { masterVolumePercent: 100, peerVolumePercents: {}, spatialVoices: true, speakerDeviceId: opts.speaker || '' };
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

console.log('\n== один собеседник — по центру, из своего <audio> ==');
{
    const a = client();
    a.join('vasya');
    record('графа нет', !a.voice.remoteBoost?.get('vasya'));
    record('элемент на 100 %', a.elem('vasya') === 1);
}

console.log('\n== двое и трое — по местам, элементы молчат ==');
{
    const a = client();
    a.join('vasya'); a.join('anya');
    record('двое: ±0,4 по алфавиту', a.pan('anya') === -0.4 && a.pan('vasya') === 0.4, `${a.pan('anya')} ${a.pan('vasya')}`);
    record('элементы молчат (играет граф)', a.elem('anya') === 0 && a.elem('vasya') === 0);
    a.join('petya');
    record('трое: −0,5 / центр / +0,5', a.pan('anya') === -0.5 && a.elem('petya') === 1 && a.pan('vasya') === 0.5);
    a.voice.remoteAudios.delete('petya'); a.releaseRemoteBoost('petya'); a.applyAllRemoteBoost();
    record('вышел один — места пересчитаны', a.pan('anya') === -0.4 && a.pan('vasya') === 0.4);
    a.setSpatialVoicesEnabled(false);
    record('выключатель — все снова из <audio>', a.elem('anya') === 1 && a.elem('vasya') === 1 && !a.voice.remoteBoost.size);
}

console.log('\n== граф ещё не отдал ни звука — остаётся <audio> ==');
{
    const a = client();
    a.join('vasya', false); a.join('anya', false);
    record('без meter.alive граф не берётся', a.elem('anya') === 1 && a.elem('vasya') === 1);
}

console.log('\n== выбраны динамики, а AudioContext.setSinkId нет (WebKit) — без панорамы ==');
{
    const a = client({ sink: false, speaker: 'usb-headset' });
    a.join('vasya'); a.join('anya');
    record('голос идёт в выбранные динамики через <audio>', a.elem('anya') === 1 && a.elem('vasya') === 1);
}

console.log('\n== «Звук» выключен (deafen) — граф тоже молчит ==');
{
    const a = client();
    a.join('vasya'); a.join('anya');
    a.voice.deafened = true; a.applyAllRemoteBoost();
    record('усиление графа 0', a.voice.remoteBoost.get('anya').gain.gain.value === 0);
}

console.log(failures ? `\n${failures} FAILED` : '\nOK');
process.exit(failures ? 1 : 0);
