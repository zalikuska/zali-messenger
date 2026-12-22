// CALL_STATE оболочке (видео на экране → датчик приближения не гасит экран) и Screen Wake
// Lock в браузере на телефоне (voice_ui.js: syncNativeCallState, syncCallScreenWakeLock).
import { loadZaliInterface } from './lib/load_interface.mjs';

let failures = 0;
function record(name, ok, detail = '') {
    if (!ok) failures += 1;
    process.stdout.write(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

const loaded = loadZaliInterface({});
const { ZaliInterface } = loaded;
const sandbox = loaded.context || loaded.sandbox || loaded.window;

function client({ native }) {
    const a = Object.create(ZaliInterface.prototype);
    a.voice = { status: 'idle', cameraOn: false, screenSharing: false, remoteVideos: new Map(), remoteScreens: new Map(), memberStates: {} };
    a.sent = [];
    a.myName = () => 'alice';
    a.nativeSupports = cap => native && cap === 'callService';
    a.hasNativeBridge = () => native;
    a.isHandheldDevice = () => true;
    a.voiceTrace = () => {};
    a.postNativeMessage = msg => a.sent.push(msg);
    return a;
}

console.log('\n== CALL_STATE: видео на экране ==');
{
    const a = client({ native: true });
    a.voice.status = 'connected';
    a.syncNativeCallState();
    record('голосовой звонок — видео нет', a.sent.length === 1 && a.sent[0].active && !a.sent[0].video);
    a.voice.memberStates = { alice: { camera: true } };
    a.syncNativeCallState();
    record('своя запись voice_state не считается, повтор не шлётся', a.sent.length === 1);
    a.voice.memberStates = { bob: { camera: true } };
    a.syncNativeCallState();
    record('собеседник включил камеру — video без camera', a.sent.at(-1).video && !a.sent.at(-1).camera);
    a.voice.memberStates = {};
    a.syncNativeCallState();
    record('выключил — снова без видео', a.sent.length === 3 && !a.sent.at(-1).video);
    a.voice.remoteScreens.set('bob', {});
    a.syncNativeCallState();
    record('показ экрана — видео', a.sent.at(-1).video);
    a.voice.status = 'idle';
    a.syncNativeCallState();
    record('конец звонка — active и video сняты', !a.sent.at(-1).active && !a.sent.at(-1).video);
}

console.log('\n== браузер на телефоне: экран не блокируется в звонке ==');
{
    const locks = [];
    sandbox.navigator.wakeLock = {
        request: async () => {
            const lock = { released: false, release: async () => { lock.released = true; } };
            locks.push(lock);
            return lock;
        },
    };
    sandbox.document.visibilityState = 'visible';
    const a = client({ native: false });
    a.syncNativeCallState();
    await tick();
    record('без звонка блокировку не трогаем', locks.length === 0);
    a.voice.status = 'connected';
    a.syncNativeCallState();
    a.syncNativeCallState();
    await tick();
    record('звонок — один захват', locks.length === 1, String(locks.length));
    locks[0].released = true;
    a.syncCallScreenWakeLock();
    await tick();
    record('система сняла (страницу прятали) — взяли заново', locks.length === 2);
    a.voice.status = 'idle';
    a.syncNativeCallState();
    await tick();
    record('конец звонка — отпустили', locks[1].released);
    a.voice.status = 'calling';
    a.syncNativeCallState();
    a.voice.status = 'idle';
    a.syncNativeCallState();
    await tick();
    record('звонок кончился раньше ответа системы — не держим', locks[2].released);
}

console.log(failures ? `\n${failures} FAILED` : '\nOK');
process.exit(failures ? 1 : 0);
