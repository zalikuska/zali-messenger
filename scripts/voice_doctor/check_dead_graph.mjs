// Усиленный путь (WebAudio) молчит при живом RTP — «слышно всех, кроме одного»: через два замера
// (diagnostics.js: reportVoiceAudioHealth) человек возвращается на <audio>, граф для него не берётся.
import { loadZaliInterface } from './lib/load_interface.mjs';

let failures = 0;
function record(name, ok, detail = '') {
    if (!ok) failures += 1;
    process.stdout.write(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}

const { ZaliInterface } = loadZaliInterface({});
const a = Object.create(ZaliInterface.prototype);
const audio = { volume: 0, paused: false, muted: false };
const meter = { alive: true, source: {}, lastDb: -120, lastDbAt: 0 };
const entry = { pc: { getStats: async () => new Map([['i', { type: 'inbound-rtp', kind: 'audio', bytesReceived: 0, audioLevel: 0.2 }]]) }, lastInboundBytes: 0 };
let applied = 0;
const bytes = { n: 0 };
entry.pc.getStats = async () => { bytes.n += 1000; return new Map([['i', { type: 'inbound-rtp', kind: 'audio', packetsReceived: 5, bytesReceived: bytes.n, audioLevel: 0.2 }]]); };
a.voice = { peerConnections: new Map([['bob', entry]]), remoteAudios: new Map([['bob', audio]]), meterRemote: new Map([['bob', meter]]), remoteBoost: new Map([['bob', {}]]), muted: false, deafened: false };
a.voiceTrace = () => {};
a.voiceDiag = () => {};
a.voicePeerSnapshot = () => ({ pcState: 'connected' });
a.reportVoiceVideoHealth = () => {};
a.syncRemoteAudioPlaybackMode = () => {};
a.applyRemoteBoost = () => { applied += 1; };

console.log('\n== мёртвый граф ==');
meter.lastDbAt = performance.now();
await a.reportVoiceAudioHealth('bob');
record('первый замер тишины — ещё не приговор', !meter.graphDead);
meter.lastDbAt = performance.now();
await a.reportVoiceAudioHealth('bob');
record('второй замер подряд — граф помечен мёртвым и человек возвращён на <audio>', meter.graphDead === true && applied === 1, `applied=${applied}`);

meter.graphDead = false; entry.graphSilentTicks = 0; meter.lastDb = -40; meter.lastDbAt = performance.now();
await a.reportVoiceAudioHealth('bob');
await a.reportVoiceAudioHealth('bob');
record('граф отдаёт звук — не трогаем', !meter.graphDead);

console.log(failures ? `\n${failures} FAILED` : '\nOK');
process.exit(failures ? 1 : 0);
