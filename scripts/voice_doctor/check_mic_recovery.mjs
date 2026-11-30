// Микрофон звонка не умирает молча и мьют не «получается» только на экране
// (web/src/interface/voice_call.js: watchVoiceMicTrack / recoverVoiceMic).
//
// Жалоба 2026-11-29 (Windows): после мьюта иногда не выходит размутиться, помогает только
// перезаход. Оболочка закрывает нативный микрофон (пропало устройство по умолчанию, транспорт
// закрыт) — дорожка 'ended', а страница дальше переключала `enabled` у мёртвой дорожки.
import { loadZaliInterface } from './lib/load_interface.mjs';

let failures = 0;
function record(name, ok, detail = '') {
    if (!ok) failures += 1;
    process.stdout.write(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}

const { ZaliInterface } = loadZaliInterface({});

class FakeTrack {
    constructor(label) {
        this.kind = 'audio';
        this.label = label;
        this.readyState = 'live';
        this.enabled = true;
        this.handlers = [];
    }
    addEventListener(type, fn) { if (type === 'ended') this.handlers.push(fn); }
    stop() { this.readyState = 'ended'; }
    kill() { this.readyState = 'ended'; this.handlers.forEach((fn) => fn()); }
}
class FakeStream {
    constructor(tracks) { this.tracks = tracks; }
    getAudioTracks() { return this.tracks.filter((t) => t.kind === 'audio'); }
    getTracks() { return this.tracks.slice(); }
    addTrack(t) { this.tracks.push(t); }
    removeTrack(t) { this.tracks = this.tracks.filter((x) => x !== t); }
}

function client() {
    const api = Object.create(ZaliInterface.prototype);
    api.myName = () => 'alice';
    api.diag = [];
    api.voiceDiag = (stage, data) => api.diag.push({ stage, ...data });
    api.voiceTrace = () => {};
    api.renderVoicePanel = () => {};
    api.addLogEntry = () => {};
    api.ensureMeterEntry = () => {};
    api.audioPrefs = { micDeviceId: '' };
    api.micAudioConstraints = () => ({});
    const first = new FakeTrack('first');
    api.fresh = [];
    api.tryNativeMicStream = async () => {
        const t = new FakeTrack(`fresh${api.fresh.length}`);
        api.fresh.push(t);
        return new FakeStream([t]);
    };
    const sender = { track: first, async replaceTrack(t) { this.track = t; } };
    api.voice = {
        roomId: 'r1',
        muted: false,
        localStream: new FakeStream([first]),
        peerConnections: new Map([['bob', { audioSender: sender }]]),
    };
    api.sender = sender;
    api.first = first;
    api.watchVoiceMicTrack(first);
    return api;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

console.log('\n== нативный микрофон закрыт посреди звонка — дорожка переоткрывается ==');
{
    const a = client();
    a.setVoiceMuted(true);
    a.first.kill();
    await tick(); await tick();
    const mic = a.voiceMicTrack();
    record('в потоке новая живая дорожка', mic && mic !== a.first && mic.readyState === 'live', mic?.label);
    record('мьют сохранён: новая дорожка выключена', mic?.enabled === false);
    record('собеседнику ушла новая дорожка', a.sender.track === mic);
    a.toggleVoiceMute();
    record('размут включает НОВУЮ дорожку, а не мёртвую', a.voice.muted === false && mic.enabled === true);
    record('в журнале mic-recovered', a.diag.some((d) => d.stage === 'mic-recovered'));
}

console.log('\n== размут при мёртвой дорожке без события ended — всё равно чинится ==');
{
    const a = client();
    a.setVoiceMuted(true);
    a.first.readyState = 'ended'; // событие потеряно
    a.toggleVoiceMute();
    await tick(); await tick();
    const mic = a.voiceMicTrack();
    record('поднята новая дорожка', mic !== a.first && mic.readyState === 'live');
    record('она включена (человек размутился)', mic.enabled === true && a.voice.muted === false);
}

console.log('\n== конец звонка не поднимает микрофон заново ==');
{
    const a = client();
    a._voiceResetEpoch = 1; // resetVoiceState вырос эпоху до остановки дорожек
    a.first.kill();
    await tick(); await tick();
    record('новый захват не запрошен', a.fresh.length === 0);
}

console.log('\n== живая дорожка не пересоздаётся при обычном мьюте ==');
{
    const a = client();
    a.toggleVoiceMute(); a.toggleVoiceMute();
    await tick();
    record('дорожка та же', a.voiceMicTrack() === a.first && a.fresh.length === 0);
}

console.log(failures ? `\n${failures} checks FAILED` : '\nOK');
process.exit(failures ? 1 : 0);
