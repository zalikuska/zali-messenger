#!/bin/sh
# Разовая настройка VPS под подписанную выкладку (scripts/deploy.py → zali-receive-release).
# Запускать от root НА VPS; повторный запуск безопасен (ничего не ломает, только досоздаёт).
#
#   sh setup_vps.sh <каталог> <версия-текущего-бинарника>
#
# В <каталог> заранее положить: zali-receive-release (из scripts/deploy/), allowed_signers и
# authorized_keys (строки печатает `python3 scripts/deploy.py keys`).
#
# Что делает:
#   1. пользователь deploy без пароля и шелла для людей; вход только по ключу и только в
#      приёмник: `restrict,command=…` в authorized_keys (файл и каталог — root) и тот же
#      ForceCommand в sshd — второй замок, если в authorized_keys окажется другой ключ;
#   2. sudo для deploy — ровно одна команда без аргументов (`""`);
#   3. /etc/zali-deploy/{allowed_signers,target} — root, чужим не записать;
#   4. /srv/zali-server/releases/<версия>-<sha12>/ + симлинк current: в первую сборку
#      копируется ТЕКУЩИЙ запущенный бинарник (bootstrap), поведение не меняется;
#   5. drop-in systemd: ExecStart=/srv/zali-server/current/zali_server. Рестарт — отдельно,
#      руками: `systemctl restart zali-server.service` (через сокет — без отказов).
set -eu

SRC=${1:?каталог с файлами}
BOOT_VERSION=${2:?версия текущего бинарника, например 0.2b98}
SERVICE=zali-server.service
RECEIVER=/usr/local/sbin/zali-receive-release

[ "$(id -u)" = 0 ] || { echo "нужен root" >&2; exit 1; }
for f in zali-receive-release allowed_signers authorized_keys; do
  [ -s "$SRC/$f" ] || { echo "нет $SRC/$f" >&2; exit 1; }
done
echo "$BOOT_VERSION" | grep -Eq '^[0-9]+\.[0-9]+[abr][0-9]+$' || { echo "версия не в схеме" >&2; exit 1; }
grep -q '^zali-deploy namespaces="zali-deploy@zalikus" ssh-ed25519 ' "$SRC/allowed_signers" || { echo "allowed_signers не того вида" >&2; exit 1; }
grep -q "^restrict,command=\"sudo -n $RECEIVER\" ssh-ed25519 " "$SRC/authorized_keys" || { echo "authorized_keys не того вида" >&2; exit 1; }
[ "$(wc -l < "$SRC/authorized_keys")" -le 1 ] || { echo "в authorized_keys должна быть одна строка" >&2; exit 1; }

# 1. Пользователь
if ! id deploy >/dev/null 2>&1; then
  useradd --system --create-home --home-dir /home/deploy --shell /bin/sh deploy
fi
passwd -l deploy >/dev/null 2>&1 || true
install -d -o root -g root -m 0755 /home/deploy/.ssh
install -o root -g root -m 0644 "$SRC/authorized_keys" /home/deploy/.ssh/authorized_keys

# 2. Приёмник и его настройки
install -o root -g root -m 0755 "$SRC/zali-receive-release" "$RECEIVER"
install -d -o root -g root -m 0755 /etc/zali-deploy
install -o root -g root -m 0644 "$SRC/allowed_signers" /etc/zali-deploy/allowed_signers
hostname > /etc/zali-deploy/target
chmod 0644 /etc/zali-deploy/target
install -d -o root -g root -m 0700 /var/lib/zali-deploy

# 3. sudo: одна команда, без аргументов
SUDOERS_TMP=$(mktemp)
printf 'deploy ALL=(root) NOPASSWD: %s ""\n' "$RECEIVER" > "$SUDOERS_TMP"
visudo -c -f "$SUDOERS_TMP" >/dev/null
install -o root -g root -m 0440 "$SUDOERS_TMP" /etc/sudoers.d/zali-deploy
rm -f "$SUDOERS_TMP"

# 4. sshd: второй замок для deploy
SSHD_CONF=/etc/ssh/sshd_config.d/60-zali-deploy.conf
if [ ! -f "$SSHD_CONF" ]; then
  # Match во включаемом файле не должен задеть остальных: эффективные настройки root
  # до и после обязаны совпасть, иначе файл убирается.
  ROOT_BEFORE=$(sshd -T -C user=root,host=check,addr=192.0.2.1 | sort)
  cat > "$SSHD_CONF" <<EOF
# Пользователь выкладки: только ключ, только приёмник (scripts/deploy/setup_vps.sh).
Match User deploy
    AuthenticationMethods publickey
    ForceCommand sudo -n $RECEIVER
    PermitTTY no
    AllowTcpForwarding no
    AllowStreamLocalForwarding no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTunnel no
    PermitUserRC no
EOF
  if ! sshd -t; then
    rm -f "$SSHD_CONF"
    echo "sshd -t не принял конфиг — убран" >&2
    exit 1
  fi
  if [ "$(sshd -T -C user=root,host=check,addr=192.0.2.1 | sort)" != "$ROOT_BEFORE" ]; then
    rm -f "$SSHD_CONF"
    echo "конфиг deploy изменил бы настройки root — убран" >&2
    exit 1
  fi
  sshd -T -C user=deploy,host=check,addr=192.0.2.1 | grep -q "^forcecommand sudo -n $RECEIVER" || {
    rm -f "$SSHD_CONF"; echo "ForceCommand для deploy не применился — убран" >&2; exit 1; }
  systemctl reload ssh 2>/dev/null || systemctl reload sshd
fi

# 5. Каталоги сборок и bootstrap из запущенного бинарника
install -d -o root -g root -m 0755 /srv/zali-server /srv/zali-server/releases
if [ ! -L /srv/zali-server/current ]; then
  PID=$(systemctl show -p MainPID --value "$SERVICE")
  [ -n "$PID" ] && [ "$PID" != 0 ] || { echo "$SERVICE не запущен — bootstrap не из чего" >&2; exit 1; }
  RUNNING=$(readlink -f "/proc/$PID/exe")
  SHA=$(sha256sum "$RUNNING" | cut -d' ' -f1)
  DIR="$BOOT_VERSION-$(echo "$SHA" | cut -c1-12)"
  install -d -o root -g root -m 0755 "/srv/zali-server/releases/$DIR"
  install -o root -g root -m 0755 "$RUNNING" "/srv/zali-server/releases/$DIR/zali_server"
  [ "$(sha256sum "/srv/zali-server/releases/$DIR/zali_server" | cut -d' ' -f1)" = "$SHA" ] || { echo "копия не совпала" >&2; exit 1; }
  printf '{"version":"%s","commit":"","sha256":"%s","source":"bootstrap %s","deployedAt":%s,"bootstrap":true}\n' \
    "$BOOT_VERSION" "$SHA" "$RUNNING" "$(date +%s)" > "/srv/zali-server/releases/$DIR/meta.json"
  ln -s "releases/$DIR" /srv/zali-server/current
  echo "bootstrap: $RUNNING → /srv/zali-server/releases/$DIR"
fi

# 6. systemd запускает current
DROPIN=/etc/systemd/system/$SERVICE.d/release-dir.conf
install -d -m 0755 "/etc/systemd/system/$SERVICE.d"
cat > "$DROPIN" <<'EOF'
# Бинарник — из /srv/zali-server/current (симлинк на подписанную выкладку,
# scripts/deploy/zali-receive-release). Сборка на VPS больше не нужна.
[Service]
ExecStart=
ExecStart=/srv/zali-server/current/zali_server
EOF
systemctl daemon-reload
echo "Готово. Применить: systemctl restart $SERVICE, затем readlink -f /proc/\$(pidof zali_server)/exe"
