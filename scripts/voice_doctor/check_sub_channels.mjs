// Подканалы голосового канала (docs/TASKS_BACKLOG.md §4): метка voice_state.sub, громкость по
// зонам (prefs.js: subZoneFactor, remoteVolumeFactor) и разбор состояния (voice_ui.js).
import { loadZaliInterface } from './lib/load_interface.mjs';

let failures = 0;
function record(name, ok, detail = '') {
    if (!ok) failures += 1;
    process.stdout.write(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}

const { ZaliInterface } = loadZaliInterface({});
function client({ roomType = 'channel', mine = '', states = {} } = {}) {
    const a = Object.create(ZaliInterface.prototype);
    a.saveAudioPrefs = () => {};
    a.applyAllRemoteBoost = () => {};
    a.audioPrefs = { masterVolumePercent: 100, peerVolumePercents: {} };
    a.voice = { roomType, subChannel: mine, memberStates: states, remoteAudios: new Map(), meterRemote: new Map() };
    return a;
}

console.log('\n== состояние участника несёт подканал ==');
{
    const a = client();
    const parsed = a.parseVoiceMemberStates({ Anya: { muted: false, sub: 'Тихая' }, vasya: { muted: true } });
    record('sub читается, регистр имени сброшен', parsed.anya.sub === 'Тихая');
    record('нет поля (старый сервер) — основной канал', parsed.vasya.sub === '');
}

console.log('\n== громкость по зонам: значения по умолчанию ==');
{
    const states = { anya: { sub: 'A' }, vasya: { sub: '' } };
    const main = client({ mine: '', states });
    record('я в основном: тот же канал — 100 %', main.subZoneFactor('vasya') === 1);
    record('я в основном: подканал не слышен (0 %)', main.subZoneFactor('anya') === 0);
    const sub = client({ mine: 'A', states });
    record('я в подканале: свои — 100 %', sub.subZoneFactor('anya') === 1);
    record('я в подканале: основной канал — 30 %', Math.abs(sub.subZoneFactor('vasya') - 0.3) < 1e-9);
    const other = client({ mine: 'B', states });
    record('я в другом подканале: чужой подканал — как «снаружи», 30 %', Math.abs(other.subZoneFactor('anya') - 0.3) < 1e-9);
}

console.log('\n== регулировка локальная и входит в общую громкость ==');
{
    const a = client({ mine: '', states: { anya: { sub: 'A' } } });
    a.setSubVolumePercent('outside', 50);
    record('подканал на 50 %', Math.abs(a.remoteVolumeFactor('anya') - 0.5) < 1e-9, String(a.remoteVolumeFactor('anya')));
    a.audioPrefs.peerVolumePercents.anya = 50;
    record('умножается на ползунок человека', Math.abs(a.remoteVolumeFactor('anya') - 0.25) < 1e-9, String(a.remoteVolumeFactor('anya')));
    a.setSubVolumePercent('outside', 999);
    record('зажимается 100 %', a.subVolumePercent('outside') === 100);
}

console.log('\n== громкость конкретной зоны (нажатие на канал/подканал) ==');
{
    const a = client({ mine: '', states: { anya: { sub: 'A' }, petya: { sub: 'B' }, vasya: { sub: '' } } });
    a.setZoneVolumePercent('A', 70);
    record('A на 70 %, B по умолчанию 0 %', Math.abs(a.subZoneFactor('anya') - 0.7) < 1e-9 && a.subZoneFactor('petya') === 0, `${a.subZoneFactor('anya')} / ${a.subZoneFactor('petya')}`);
    a.setZoneVolumePercent('', 40);
    record('основной канал можно приглушить отдельно', Math.abs(a.subZoneFactor('vasya') - 0.4) < 1e-9);
    a.setZoneVolumePercent('A', 999);
    record('зажимается 100 %', a.zoneVolumePercent('A') === 100);
    const b = client({ mine: 'A', states: { anya: { sub: 'A' }, vasya: { sub: '' } } });
    record('своя зона по умолчанию 100 %, чужая — 30 %', b.zoneVolumePercent('A') === 100 && b.zoneVolumePercent('') === 30);
    b.setZoneVolumePercent('', 80);
    record('чужая зона — своя громкость, остальные не затронуты', Math.abs(b.subZoneFactor('vasya') - 0.8) < 1e-9 && b.subZoneFactor('anya') === 1);
}

console.log('\n== личный звонок подканалов не знает ==');
{
    const a = client({ roomType: 'dm', mine: 'A', states: { anya: { sub: '' } } });
    record('в DM множитель 1', a.subZoneFactor('anya') === 1);
}

console.log(failures ? `\n${failures} FAILED` : '\nOK');
process.exit(failures ? 1 : 0);
