#!/usr/bin/env python3
"""Плитки хаба без выпуска клиента (server/src/hub.rs).

    hub_tiles.py show               что сейчас отдаёт сервер
    hub_tiles.py publish hub.json   заменить настройку (картинки загрузятся сами)
    hub_tiles.py clear              вернуть плитки по умолчанию
    hub_tiles.py publish-pack пакет.signed.zali событие.json
                                    запустить событие со своим интерфейсом,
                                    звуками и сетью — без обновления приложения
    hub_tiles.py signal '{"type":"finale"}'
                                    сигнал участникам идущего события

ZALI_API_URL — адрес сервера, ZALI_ADMIN_TOKEN — RELEASE_ADMIN_TOKEN сервера.

hub.json, все разделы необязательны; публикация заменяет настройку целиком:

{
  "event": {                        большой квадрат над разделами
    "title": "Турнир по дартсу",    до 60 символов
    "note": "Призовой фонд 5000 ZC",  до 160
    "from": "2026-12-20T18:00:00+03:00",   «через N дней» / «идёт сейчас»
    "until": "2026-12-20T22:00:00+03:00",  обязательно: потом плитка исчезнет сама
    "icon": "gift",                 значок или путь к картинке
    "background": "cover.jpg",      обложка: путь к картинке рядом с hub.json
    "action": {"section": "zalicoin"}
  },
  "overrides": {"settings": {"title": "Профиль", "background": "me.png"}},
  "tiles": [{"id": "news", "title": "Новости", "icon": "megaphone",
             "action": {"addon": "darts"}, "until": "2027-01-01T00:00:00Z"}]
}

Разделы для overrides: coins, settings, support, bug, addons.
action: {"section": settings|zalicoin|support|addons|bug} или {"addon": "<id>"}.
Значки: settings addons coins support bug gift star bell megaphone heart rocket.
Картинки: PNG, JPEG, WebP, GIF до 2 МБ. Внешних ссылок в плитках нет.

Пакет события — обычный аддон (docs/ADDONS.md §12) с официальной подписью:

    python3 scripts/addon_pack.py examples/events/salut salut.zali
    python3 scripts/addon_sign.py sign salut.zali salut.signed.zali \
        --key <официальный приватный.pem> --owner <логин>
    hub_tiles.py publish-pack salut.signed.zali examples/events/salut.json

событие.json — поля раздела "event" (title, note, from, until, icon,
background). Остальные плитки не трогаются. Снять событие: clear.
"""

import json
import os
import re
import sys
import urllib.error
import urllib.request

ICONS = {'settings', 'addons', 'coins', 'support', 'bug', 'gift', 'star', 'bell', 'megaphone', 'heart', 'rocket'}
UPLOADED = re.compile(r'^[a-f0-9]{64}\.(png|jpg|webp|gif)$')


def request(method, path, body=None, content_type='application/json', auth=True):
    base = os.environ.get('ZALI_API_URL', '').rstrip('/')
    if not base:
        sys.exit('Задайте ZALI_API_URL.')
    headers = {'User-Agent': 'zali-hub-tiles'}
    if auth:
        token = os.environ.get('ZALI_ADMIN_TOKEN', '')
        if not token:
            sys.exit('Задайте ZALI_ADMIN_TOKEN (RELEASE_ADMIN_TOKEN сервера).')
        headers['Authorization'] = f'Bearer {token}'
    if body is not None:
        headers['Content-Type'] = content_type
    req = urllib.request.Request(base + path, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=120) as response:
            return response.read().decode()
    except urllib.error.HTTPError as e:
        sys.exit(f'{method} {path}: HTTP {e.code} {e.read().decode(errors="replace")[:300]}')
    except urllib.error.URLError as e:
        sys.exit(f'{method} {path}: {e.reason}')


def upload(path, cache):
    if path not in cache:
        with open(path, 'rb') as f:
            data = f.read()
        cache[path] = json.loads(request('POST', '/api/hub/media', data, 'application/octet-stream'))['file']
        print(f'  загружено {os.path.basename(path)}')
    return cache[path]


def upload_pictures(config, folder):
    """Пути к картинкам в icon/background заменяются именами файлов на сервере."""
    cache = {}
    items = list(config.get('tiles', [])) + list(config.get('overrides', {}).values())
    if config.get('event'):
        items.append(config['event'])
    pending = []
    for item in items:
        for field in ('icon', 'background'):
            value = item.get(field)
            if not value or UPLOADED.match(value) or (field == 'icon' and value in ICONS):
                continue
            path = value if os.path.isabs(value) else os.path.join(folder, value)
            if not os.path.isfile(path):
                sys.exit(f'{field}: нет файла {path}')
            pending.append((item, field, path))
    # Сначала все файлы проверены, только потом загрузка.
    for item, field, path in pending:
        item[field] = upload(path, cache)


def publish_pack(pack_path, event_path):
    with open(event_path, encoding='utf-8') as f:
        event = json.load(f)
    if not event.get('title') or not event.get('until'):
        sys.exit('В событии нужны title и until.')
    wrapper = {'event': event}
    with open(pack_path, 'rb') as f:
        data = f.read()
    current = json.loads(request('GET', '/api/hub', auth=False))
    event['pack'] = json.loads(request('POST', '/api/hub/pack', data, 'application/octet-stream'))
    upload_pictures(wrapper, os.path.dirname(os.path.abspath(event_path)))
    current['event'] = event
    request('PUT', '/api/hub', json.dumps(current, ensure_ascii=False).encode())
    print(f"Событие «{event['title']}» опубликовано: пакет {event['pack']['id']} "
          f"{event['pack']['version']}, открытые клиенты получат его сразу.")


def signal(text):
    data = json.loads(text)
    pack = (json.loads(request('GET', '/api/hub', auth=False)).get('event') or {}).get('pack')
    if not pack:
        sys.exit('Сейчас нет события с пакетом.')
    body = json.dumps({'data': data}, ensure_ascii=False).encode()
    answer = json.loads(request('POST', f"/api/events/{pack['id']}/signal", body))
    print(f"Отправлено участникам: {answer['online']}.")


def main(argv):
    if argv == ['show']:
        print(json.dumps(json.loads(request('GET', '/api/hub', auth=False)), ensure_ascii=False, indent=2))
    elif argv == ['clear']:
        request('PUT', '/api/hub', b'{}')
        print('Плитки по умолчанию.')
    elif len(argv) == 3 and argv[0] == 'publish-pack':
        publish_pack(argv[1], argv[2])
    elif len(argv) == 2 and argv[0] == 'signal':
        signal(argv[1])
    elif len(argv) == 2 and argv[0] == 'publish':
        with open(argv[1], encoding='utf-8') as f:
            config = json.load(f)
        upload_pictures(config, os.path.dirname(os.path.abspath(argv[1])))
        request('PUT', '/api/hub', json.dumps(config, ensure_ascii=False).encode())
        print('Опубликовано: открытые клиенты подхватят в течение минуты.')
    else:
        sys.exit(__doc__)


if __name__ == '__main__':
    main(sys.argv[1:])
