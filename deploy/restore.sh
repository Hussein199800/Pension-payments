#!/bin/bash
# الاستعادة إلى قاعدة فارغة حصراً. الاستخدام: restore.sh <ملف النسخة> <مجلد الوثائق الفارغ>
set -euo pipefail
: "${BACKUP_PASSPHRASE:?}"; t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
[ "$(psql -Atc "SELECT count(*) FROM pg_tables WHERE schemaname='public'")" = 0 ] || { echo "القاعدة ليست فارغة؛ أُلغيت الاستعادة" >&2; exit 1; }
[ -z "$(ls -A "$2" 2>/dev/null)" ] || { echo "مجلد الوثائق ليس فارغاً" >&2; exit 1; }
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_PASSPHRASE -in "$1" | tar -C "$t" -xf -
pg_restore --exit-on-error --no-owner -d "$PGDATABASE" "$t/db.dump"
mkdir -p "$2"; find "$t" -mindepth 2 -type f -exec cp {} "$2"/ \;; echo "restore ok"
