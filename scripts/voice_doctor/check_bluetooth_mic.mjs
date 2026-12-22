// Bluetooth-гарнитура на Windows (web/src/interface/voice_media.js: noteBluetoothMic,
// prefs.js: pickAudioInputDevice, notifications.js: createSoundContext).
//
// Жалоба 2026-12-20/22: подключены AirPods — весь звук приложения «из бочки». Открытый микрофон
// гарнитуры переводит её в телефонный режим, поэтому оболочка берёт другой микрофон
// (apps/windows/src/native/media/mic_choice.rs), пока человек сам не выбрал гарнитуру.
import { loadZaliInterface } from './lib/load_interface.mjs';

let failures = 0;
function record(name, ok, detail = '') {
    if (!ok) failures += 1;
    process.stdout.write(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}

const { ZaliInterface } = loadZaliInterface({});

function client(prefs, info) {
    const api = Object.create(ZaliInterface.prototype);
    api.audioPrefs = { micDeviceId: '', bluetoothMic: false, ...prefs };
    api.voice = {};
    api.saved = 0;
    api.saveAudioPrefs = () => { api.saved += 1; };
    api.refreshAudioDeviceOptions = () => {};
    api.voiceDiag = () => {};
    api.voiceFlags = () => ({});
    api.voiceTuning = () => ({});
    api.nativeCaptureAvailable = () => true;
    api.toasts = [];
    api.showToast = (t) => api.toasts.push(t);
    api.openNativeMediaStream = async (params) => { api.opened = params; return { __zaliNativeInfo: info }; };
    return api;
}

const replacedInfo = { label: 'Микрофон (Realtek)', replacedBluetoothMic: 'Головной телефон (AirPods Pro)', bluetoothHandsfree: false };
{
    const api = client({ micDeviceId: 'airpods' }, replacedInfo);
    await api.tryNativeMicStream();
    record('без явного согласия оболочке не разрешён микрофон гарнитуры', !api.opened.options.allowBluetoothMic);
    record('старый выбор гарнитуры сброшен на «по умолчанию» и сохранён', api.audioPrefs.micDeviceId === '' && api.saved === 1);
    record('человеку сказано, в какой микрофон говорить', api.toasts.length === 1 && api.toasts[0].title.includes('Realtek'));
    await api.tryNativeMicStream();
    record('повторное открытие не повторяет сообщение', api.toasts.length === 1);
}
{
    const api = client({}, { label: 'Головной телефон (AirPods Pro)', bluetoothHandsfree: true, replacedBluetoothMic: '' });
    await api.tryNativeMicStream();
    record('замены нет — сказано, почему звук хуже', api.toasts.length === 1 && api.toasts[0].tone === 'warn');
}
{
    const api = client({}, { label: 'Головной телефон (AirPods Pro)', bluetoothHandsfree: true, replacedBluetoothMic: '' });
    api._bluetoothMicIds = new Set(['airpods']);
    api.setAudioInputDevice = async (id) => { api.audioPrefs.micDeviceId = id; };
    await api.pickAudioInputDevice('airpods');
    await api.tryNativeMicStream();
    record('выбранная в настройках гарнитура открывается', api.opened.options.allowBluetoothMic === true && api.opened.deviceId === 'airpods');
    record('осознанный выбор не сопровождается предупреждением', api.toasts.length === 0);
    await api.pickAudioInputDevice('usb');
    record('выбор другого микрофона отзывает согласие', api.audioPrefs.bluetoothMic === false);
}
{
    const api = client({}, { label: 'MacBook Air Microphone' });
    await api.tryNativeMicStream();
    record('обычный микрофон — без сообщений', api.toasts.length === 0 && api.saved === 0);
}
{
    const api = client({}, null);
    const asked = [];
    class Ctx { constructor(options) { asked.push(options?.sampleRate); } }
    class Strict { constructor(options) { if (options) throw new Error('unsupported'); this.plain = true; } }
    api.createSoundContext(Ctx);
    record('звуки приложения — на 48 кГц, а не на частоте гарнитуры', asked[0] === 48000);
    record('движок без параметра получает прежний контекст', api.createSoundContext(Strict).plain === true);
}
process.exit(failures ? 1 : 0);
