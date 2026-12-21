#!/bin/bash
# يُنفَّذ مرة واحدة عند إنشاء القاعدة: حساب التطبيق منفصل عن المالك وبلا صلاحية حذف
set -e
psql -v ON_ERROR_STOP=1 -v pw="$DB_APP_PASSWORD" -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<'SQL'
CREATE ROLE sba_app LOGIN PASSWORD :'pw';
SQL
