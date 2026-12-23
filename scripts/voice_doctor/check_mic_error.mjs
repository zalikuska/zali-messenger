// Почему не открылся микрофон: текст берётся из кода оболочки, а не из общего
// NotReadableError движка, — «занят» пишется только когда устройство действительно занято.
import { loadZaliInterface } from './lib/load_interface.mjs';

let failures = 0;
function record(name, ok, detail = '') {
    if (!ok) failures += 1;
    process.stdout.write(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}\n`);
}

const { ZaliInterface } = loadZaliInterface({});
const shell = platform => {
    const api = Object.create(ZaliInterface.prototype);
    api.diagnosticPlatform = () => platform;
    api.nativeSupports = () => platform === 'windows' || platform === 'macos';
    return api;
};
const readable = { name: 'NotReadableError', message: 'Could not start audio source' };
const native = (code, hr) => ({ code, message: `микрофон: (${hr})` });

console.log('\n== текст ошибки микрофона ==');
{
    const win = shell('windows');
    const denied = win.describeMicError(readable, native('permission', '0x80070005'));
    record('запрет Windows — не «занят», а параметры', /не даёт приложению доступ/.test(denied) && !/занят/.test(denied), denied);
    record('запрет Windows — есть кнопка параметров', win.micSystemSettingsHelps(readable, native('permission', '0x80070005')) === true);
    const busy = win.describeMicError(readable, native('busy', '0x8889000A'));
    record('занят — только по коду busy', /занят другим приложением/.test(busy), busy);
    record('занят — кнопки нет', win.micSystemSettingsHelps(readable, native('busy', '0x8889000A')) === false);
    const gone = win.describeMicError(readable, native('not_found', '0x88890004'));
    record('нет устройства — «не найден»', /не найден/.test(gone), gone);
    const other = win.describeMicError(readable, native('unsupported', '0x88890008'));
    record('прочий отказ — обе причины и код', /разрешён ли он/.test(other) && other.includes('0x88890008'), other);
    record('оболочка молчала — тоже без «занят другим приложением»', !/занят другим приложением/.test(win.describeMicError(readable, null)));
    record('NotAllowedError в Windows — не про настройки сайта', !/сайта/.test(win.describeMicError({ name: 'NotAllowedError' }, null)));
}
{
    const mac = shell('macos').describeMicError(readable, native('permission', ''));
    record('запрет macOS — путь в «Системных настройках»', /Конфиденциальность/.test(mac), mac);
    const web = shell('browser');
    record('в браузере отказ — про настройки сайта', /настройках сайта/.test(web.describeMicError({ name: 'NotAllowedError' }, null)));
    record('в браузере кнопки нет', web.micSystemSettingsHelps(readable, null) === false);
}

if (failures) { console.log(`\n${failures} проверок не прошло`); process.exit(1); }
console.log('\nвсе проверки прошли');
