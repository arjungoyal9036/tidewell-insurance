#!/bin/sh
# One database and one login role per service (no service can read another's data).
# Passwords come from the environment (.env), never from source control.
set -eu
for svc in identity customer policy claims payments notification; do
  var=$(echo "${svc}_DB_PASSWORD" | tr '[:lower:]' '[:upper:]')
  eval "pw=\${$var}"
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" <<SQL
CREATE ROLE ${svc}_svc LOGIN PASSWORD '${pw}';
CREATE DATABASE ${svc} OWNER ${svc}_svc;
REVOKE ALL ON DATABASE ${svc} FROM PUBLIC;
SQL
done
