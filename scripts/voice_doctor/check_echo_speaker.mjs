// Опорный звук эхоподавления на Windows (voice_media.js: echoSpeakerLabel, prefs.js:
// setAudioOutputDevice, apps/windows/src/native/media/speaker_choice.rs).
//
// Оболочка снимает опорный с устройства вывода. Пока она всегда брала устройство по умолчанию,
// у человека с другими динамиками, выбранными в настройках, эхо не вычиталось вовсе. id
// устройств у страницы и WASAPI разные, поэтому странице надо передать подпись — и при старте
// микрофона, и при смене динамиков посреди звонка.
import { loadZaliInterface } from './lib/load_interface.mjs';

let failures = 0;
function record(name, ok, detail = '') {
    if (!ok) failures += 1;
    process.stdout.write(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}

const { ZaliInterface, sandbox } = loadZaliInterface({ NativeMessageTypes: { MEDIA_REQUEST: 'MEDIA_REQUEST' } });
const devices = [
    { kind: 'audioinput', deviceId: 'hash-usb', label: 'Микрофон (USB)' },
    { kind: 'audiooutput', deviceId: 'hash-usb', label: 'Speakers (Logitech G432) (046d:0a9c)' },
    { kind: 'audiooutput', deviceId: 'hash-tv', label: 'LG TV (NVIDIA High Definition Audio)' },
];
sandbox.navigator.mediaDevices.enumerateDevices = async () => devices;

function client(speakerDeviceId) {
    const api = Object.create(ZaliInterface.prototype);
    api.audioPrefs = { micDeviceId: '', bluetoothMic: false, speakerDeviceId };
    api.voice = { localStream: { __zaliNativeStream: 1 }, remoteAudios: new Map() };
    api.saveAudioPrefs = () => {};
    api.voiceDiag = () => {};
    api.voiceFlags = () => ({ aec: true, ns: true, agc: true });
    api.voiceTuning = () => ({ nsStrength: 100 });
    api.nativeCaptureAvailable = () => true;
    api.posted = [];
    api.postNativeMessage = (message) => { api.posted.push(message); return true; };
    api.openNativeMediaStream = async (params) => { api.opened = params; return { __zaliNativeInfo: null }; };
    return api;
}

{
    const api = client('hash-usb');
    await api.tryNativeMicStream();
    record('старт микрофона передаёт подпись выбранных динамиков', api.opened.options.speakerLabel === devices[1].label, api.opened.options.speakerLabel);
}
{
    const api = client('');
    await api.tryNativeMicStream();
    record('динамики по умолчанию — пустая подпись, а не пропущенный ключ', api.opened.options.speakerLabel === '');
}
{
    const api = client('gone');
    await api.tryNativeMicStream();
    record('выбранных динамиков нет — опорный с устройства по умолчанию', api.opened.options.speakerLabel === '');
}
{
    const api = client('');
    await api.setAudioOutputDevice('hash-tv');
    const sent = api.posted.find(m => m.op === 'set_processing');
    record('смена динамиков в звонке доходит до оболочки', sent?.options.speakerLabel === devices[2].label && sent.options.aec === true && !!sent.options.tuning);
    api.posted.length = 0;
    api.pushNativeVoiceProcessing();
    record('правка шумодава динамики не трогает', api.posted.length === 1 && !('speakerLabel' in api.posted[0].options));
}
process.exit(failures ? 1 : 0);
