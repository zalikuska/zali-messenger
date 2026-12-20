// Конец звонка шлёт отчёт `voice_quality`: плохие цифры — сразу (мимо 10-минутного
// предохранителя), чистые — раз в 10 минут; короткие звонки (<15 с) — не шлют вовсе.
// Жалоба «звук как из подводной лодки» при чистом транспорте (2026-12-20) по цифрам не
// видна, поэтому отчёт уходит и для чистых звонков — с устройствами звука и журналом.
import { SimBackend } from '../crypto_doctor/lib/sim_backend.mjs';
import { Device } from '../crypto_doctor/lib/device.mjs';

let failures = 0;
const record = (name, ok, detail = '') => {
    if (!ok) failures += 1;
    process.stdout.write(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}\n`);
};

const backend = new SimBackend();
const dev = new Device('alice', backend, { label: 'mac' });
await dev.register();
const api = dev.api;
api.voice = { peerConnections: new Map(), roomId: 'voice:dm:alice:bob:x', roomType: 'dm', status: 'connected', muted: false, participants: [], callTrack: null };
const sent = [];
api.sendDiagnosticReport = async (kind, extra, opts = {}) => { sent.push({ kind, extra, opts }); return 'id'; };
api.collectVoiceAudioDevices = async () => ({ inputs: ['Mic'], outputs: ['Default - Headset (Hands-Free)'] });

const live = { live: true, arriving: true, sending: true, inPackets: 1000, inLost: 0, inJitter: 0.004, jbMs: 80, concealed: 500, remoteLost: 0, remoteJitter: 0.003, rtt: 0.02 };
const entry = () => ({ relayed: true, lastStats: {} });

console.log('\n== вердикт ==');
{
    const e = entry();
    api.noteVoiceCallQuality(e, live);
    const v = api.voiceCallVerdict(e);
    record('чистый звонок — не плохой', !v.bad, v.reasons.join(','));
}
{
    const e = entry();
    api.noteVoiceCallQuality(e, { ...live, inLost: 80 });
    const v = api.voiceCallVerdict(e);
    record('потери 7% — плохой, причина названа', v.bad && v.reasons.some(r => r.startsWith('loss-in')), v.reasons.join(','));
}
{
    const e = entry();
    api.noteVoiceCallQuality(e, { ...live, live: false, inLost: 999 });
    record('пока линк не поднят — не копим', api.voiceCallVerdict(e).q === null);
}

console.log('\n== отправка в конце звонка ==');
const run = async (talkMs, peerEntry) => {
    sent.length = 0;
    api.voice.peerConnections = new Map([['bob', peerEntry]]);
    api.finishVoiceCallQuality('voice:dm:alice:bob:x', { outcome: 'connected' }, Date.now() - talkMs);
    await new Promise(r => setTimeout(r, 20));
    return sent.slice();
};
{
    const e = entry(); api.noteVoiceCallQuality(e, live);
    const s = await run(60000, e);
    record('чистый звонок 60 с — отчёт без force', s.length === 1 && s[0].kind === 'voice_quality' && !s[0].opts.force, JSON.stringify(s[0]?.opts));
    record('в отчёте устройства вывода', s[0]?.extra.call.devices.outputs[0].includes('Hands-Free'));
    record('в отчёте путь relay', s[0]?.extra.call.peers[0].relayed === true);
}
{
    const e = entry(); api.noteVoiceCallQuality(e, { ...live, inLost: 80 });
    const s = await run(60000, e);
    record('плохой звонок — force, bad=true', s.length === 1 && s[0].opts.force === true && s[0].extra.bad === true);
}
{
    const e = entry(); api.noteVoiceCallQuality(e, live);
    const s = await run(5000, e);
    record('звонок 5 с — отчёта нет', s.length === 0);
}
{
    const s = await run(60000, entry());
    record('нет накопленной статистики — отчёта нет', s.length === 0);
}

if (failures) { console.log(`\nFAIL: ${failures}`); process.exit(1); }
console.log('\nOK');
