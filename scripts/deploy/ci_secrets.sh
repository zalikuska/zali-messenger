#!/usr/bin/env bash
# Заводит в GitHub всё, что нужно автовыкладке (.github/workflows/deploy.yml) и подписанным
# сборкам (.github/workflows/build.yml). Запускает владелец со своего Mac, где лежат ops/ и
# ключи; значения уходят прямо в `gh secret set` через stdin и нигде не печатаются.
# Повторный запуск безопасен — секреты перезаписываются.
#
#   scripts/deploy/ci_secrets.sh            # всё
#   scripts/deploy/ci_secrets.sh deploy     # только окружение production
#   scripts/deploy/ci_secrets.sh build      # только ключи сборок
#
# Окружение `production` (ветка main) — ключи выкладки:
#   DEPLOY_SIGNING_KEY   ops/keys/deploy-signing-ed25519   подпись пакета для приёмника на VPS
#   DEPLOY_SSH_KEY       ops/keys/deploy-ssh-ed25519       вход пользователя deploy
#   DEPLOY_KNOWN_HOSTS   ops/deploy_known_hosts            отпечаток хоста
#   RELEASE_SIGNING_KEY  ops/keys/addon-official-private.pem  подпись релизов клиентов
#   DEPLOY_HOST, DEPLOY_TARGET (секреты — маскируются в публичном логе), DEPLOY_PUBLIC_URL (переменная)
#     — из ops/deploy.env
# Секреты репозитория — подпись сборок клиентов (build.yml, только push в main):
#   ANDROID_DEBUG_KEYSTORE        base64 ~/.android/debug.keystore (им подписаны все установленные APK)
#   ANDROID_GOOGLE_SERVICES_JSON  apps/android/app/google-services.json (FCM)
#   MACOS_SIGNING_P12 (+ _PASSWORD)  base64 ops/keys/zali-local-signing.p12 — сертификат
#     «ZaliMessenger Local»: Связка ключей → Мои сертификаты → ZaliMessenger Local →
#     Экспортировать… → .p12 с паролем. Без него уведомления macOS не работают.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$ROOT"
WHAT=${1:-all}
REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner)
echo "Репозиторий: $REPO"

need_file() { [ -s "$1" ] || { echo "нет $1" >&2; exit 1; }; }
env_value() { sed -n "s/^$1=//p" ops/deploy.env | tail -1 | sed "s/^[\"']//; s/[\"']\$//"; }

if [ "$WHAT" = all ] || [ "$WHAT" = deploy ]; then
  for f in ops/keys/deploy-signing-ed25519 ops/keys/deploy-ssh-ed25519 ops/deploy_known_hosts \
           ops/keys/addon-official-private.pem ops/deploy.env; do need_file "$f"; done

  echo "Окружение production: только ветка main"
  gh api -X PUT "repos/$REPO/environments/production" --input - >/dev/null <<'EOF'
{"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
EOF
  if ! gh api "repos/$REPO/environments/production/deployment-branch-policies" -q '.branch_policies[].name' | grep -qx main; then
    gh api -X POST "repos/$REPO/environments/production/deployment-branch-policies" \
      -f name=main -f type=branch >/dev/null
  fi

  gh secret set DEPLOY_SIGNING_KEY  --env production -R "$REPO" < ops/keys/deploy-signing-ed25519
  gh secret set DEPLOY_SSH_KEY      --env production -R "$REPO" < ops/keys/deploy-ssh-ed25519
  gh secret set DEPLOY_KNOWN_HOSTS  --env production -R "$REPO" < ops/deploy_known_hosts
  gh secret set RELEASE_SIGNING_KEY --env production -R "$REPO" < ops/keys/addon-official-private.pem
  env_value ZALI_DEPLOY_HOST   | gh secret set DEPLOY_HOST   --env production -R "$REPO"
  env_value ZALI_DEPLOY_TARGET | gh secret set DEPLOY_TARGET --env production -R "$REPO"
  gh variable set DEPLOY_PUBLIC_URL --env production -R "$REPO" --body "$(env_value ZALI_DEPLOY_PUBLIC_URL)"
fi

if [ "$WHAT" = all ] || [ "$WHAT" = build ]; then
  need_file "$HOME/.android/debug.keystore"
  need_file apps/android/app/google-services.json
  base64 < "$HOME/.android/debug.keystore" | tr -d '\n' | gh secret set ANDROID_DEBUG_KEYSTORE -R "$REPO"
  gh secret set ANDROID_GOOGLE_SERVICES_JSON -R "$REPO" < apps/android/app/google-services.json

  P12=ops/keys/zali-local-signing.p12
  if [ -s "$P12" ]; then
    if [ -z "${P12_PASSWORD:-}" ]; then
      read -r -s -p "Пароль $P12: " P12_PASSWORD; echo
    fi
    base64 < "$P12" | tr -d '\n' | gh secret set MACOS_SIGNING_P12 -R "$REPO"
    printf '%s' "$P12_PASSWORD" | gh secret set MACOS_SIGNING_P12_PASSWORD -R "$REPO"
  else
    echo "ВНИМАНИЕ: нет $P12 — macOS-сборка CI останется -unsigned и автовыкладкой не публикуется."
    echo "  Связка ключей → Мои сертификаты → ZaliMessenger Local → Экспортировать… → $P12"
  fi
fi

echo "Готово. Список: gh secret list -R $REPO; gh secret list --env production -R $REPO"
