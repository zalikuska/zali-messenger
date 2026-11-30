#!/usr/bin/env python3
"""Галочки пользователей и серверов — выдача и снятие для оператора.

Два уровня (server/src/badges.rs):
  verified   обычная, серая — «подлинный аккаунт/сервер»
  developer  золотая — разработчики

Адрес и токен — из окружения, в репозитории их нет:

    export ZALI_API_URL=https://<api-host>        # по умолчанию http://localhost:3000
    export ZALI_ADMIN_TOKEN=<RELEASE_ADMIN_TOKEN сервера>

    python3 scripts/badge_ctl.py list                          # кто сейчас с галочкой
    python3 scripts/badge_ctl.py user alice verified           # обычная галочка пользователю
    python3 scripts/badge_ctl.py user alice developer          # золотая
    python3 scripts/badge_ctl.py user alice none               # снять
    python3 scripts/badge_ctl.py server <id сервера> verified  # серверу (id — из списка серверов/ссылки)
    python3 scripts/badge_ctl.py server <id сервера> none

Имя пользователя — в любом регистре. Нет такого пользователя/сервера — сервер откажет (404):
опечатка не должна создавать «галочку» имени, которое потом кто-нибудь займёт. Клиенты
узнают об изменении сразу (WS-событие badges_changed), перезапуск не нужен.
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.request


def request(method, path, body=None, auth=True):
    base = os.environ.get('ZALI_API_URL', 'http://localhost:3000').rstrip('/')
    headers = {'Content-Type': 'application/json'}
    if auth:
        token = os.environ.get('ZALI_ADMIN_TOKEN', '').strip()
        if not token:
            sys.exit('ZALI_ADMIN_TOKEN не задан (это RELEASE_ADMIN_TOKEN сервера).')
        headers['Authorization'] = f'Bearer {token}'
    data = json.dumps(body).encode('utf-8') if body is not None else None
    req = urllib.request.Request(f'{base}{path}', data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode('utf-8')
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        detail = e.read().decode('utf-8', 'replace').strip()
        hint = ' — неверный токен или RELEASE_ADMIN_TOKEN на сервере не задан' if e.code == 403 else ''
        sys.exit(f'HTTP {e.code} {path}{hint}{": " + detail if detail else ""}')
    except urllib.error.URLError as e:
        sys.exit(f'Сервер недоступен: {e.reason}')


def show(directory):
    rows = [('user', name, tier) for name, tier in sorted(directory.get('users', {}).items())]
    rows += [('server', sid, tier) for sid, tier in sorted(directory.get('servers', {}).items())]
    if not rows:
        print('Галочек нет.')
        return
    for kind, subject, tier in rows:
        print(f'{kind:<7}{tier:<11}{subject}')


def main():
    parser = argparse.ArgumentParser(description='Галочки пользователей и серверов')
    sub = parser.add_subparsers(dest='cmd', required=True)
    sub.add_parser('list', help='показать все галочки')
    for kind in ('user', 'server'):
        p = sub.add_parser(kind, help=f'выдать/снять галочку: {kind}')
        p.add_argument('subject', help='имя пользователя' if kind == 'user' else 'id сервера')
        p.add_argument('tier', choices=['verified', 'developer', 'none'])
    args = parser.parse_args()

    if args.cmd == 'list':
        show(request('GET', '/api/badges', auth=False))
        return
    tier = None if args.tier == 'none' else args.tier
    directory = request('PUT', '/api/admin/badges', {'kind': args.cmd, 'subject': args.subject, 'tier': tier})
    print(f'{args.cmd} {args.subject}: ' + (args.tier if tier else 'галочка снята'))
    if directory:
        show(directory)


if __name__ == '__main__':
    main()
