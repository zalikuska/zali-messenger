// «Наушники» глушат и микрофон; нажатие на микрофон при выключенных наушниках возвращает ОБА
// (voice_call.js: toggleVoiceMute / toggleVoiceDeafen), как в Discord.
import { loadZaliInterface } from './lib/load_interface.mjs';

let failures = 0;
function record(name, ok, detail = '') {
    if (!ok) failures += 1;
    process.stdout.write(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}

const { ZaliInterface } = loadZaliInterface({});
function client() {
    const a = Object.create(ZaliInterface.prototype);
    const track = { enabled: true, kind: 'audio', readyState: 'live', addEventListener() {} };
    a.voice = { localStream: { getAudioTracks: () => [track] }, muted: false, deafened: false, remoteAudios: new Map(), remoteScreens: new Map(), peerConnections: new Map() };
    a.renderVoicePanel = () => {};
    a.traceVoiceMicState = () => {};
    a.applyRemoteBoost = () => {};
    a.applyScreenVolume = () => {};
    a.voiceMicTrackAlive = () => true;
    return { a, track };
}

console.log('\n== наушники и микрофон ==');
{
    const { a } = client();
    a.toggleVoiceDeafen();
    record('наушники выкл → микрофон тоже выкл', a.voice.deafened && a.voice.muted);
    a.toggleVoiceMute();
    record('нажатие на микрофон возвращает и звук, и микрофон', !a.voice.deafened && !a.voice.muted, JSON.stringify({ d: a.voice.deafened, m: a.voice.muted }));
}
{
    const { a } = client();
    a.toggleVoiceMute();
    record('микрофон выключили сами — наушники не трогаем', a.voice.muted && !a.voice.deafened);
    a.toggleVoiceDeafen();
    a.toggleVoiceDeafen();
    record('звук включили обратно — микрофон, выключенный нами, остаётся выключенным', !a.voice.deafened && a.voice.muted);
}

console.log(failures ? `\n${failures} FAILED` : '\nOK');
process.exit(failures ? 1 : 0);
