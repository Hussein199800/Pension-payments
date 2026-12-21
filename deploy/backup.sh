#!/bin/bash
# نسخة مشفّرة من القاعدة والوثائق معاً. الاستخدام: backup.sh once | loop
set -euo pipefail
: "${BACKUP_PASSPHRASE:?}" "${BACKUP_DIR:=/backups}" "${STORAGE_DIR:=/data/storage}" "${KEEP_DAYS:=60}"
run() {
  local t; t=$(mktemp -d); trap 'rm -rf "$t"' RETURN
  pg_dump -Fc -f "$t/db.dump"
  pg_restore -l "$t/db.dump" >/dev/null   # نسخة لا تُقرأ ليست نسخة
  local out="$BACKUP_DIR/sba-$(date -u +%Y%m%dT%H%M%SZ).tar.enc"
  tar -C "$t" -cf - db.dump -C "$(dirname "$STORAGE_DIR")" "$(basename "$STORAGE_DIR")" | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:BACKUP_PASSPHRASE -out "$out.part"
  mv "$out.part" "$out"; echo "backup ok: $out"
  find "$BACKUP_DIR" -name 'sba-*.tar.enc' -mtime +"$KEEP_DAYS" -delete
}
if [ "${1:-once}" = loop ]; then while true; do run || echo "BACKUP FAILED" >&2; sleep 86400; done; else run; fi
