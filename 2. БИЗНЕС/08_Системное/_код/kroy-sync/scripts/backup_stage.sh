#!/bin/sh
# Emit a fully checked dump. Keep an incomplete local download off stdout.
set -eu
umask 077
work=$(mktemp -d)
trap 'test ! -f "$work/archive" || unlink "$work/archive"; rmdir "$work"' EXIT
archive=$(ssh -o BatchMode=yes dkacademy-vps 'set -eu; cd /opt/kroy-app-stage; .venv/bin/python scripts/maintenance.py backup')
name=${archive##* }
echo "$name" | LC_ALL=C grep -Eq '^[0-9]{8}T[0-9]{6}Z[.]dump$' || exit 1
remote="backups/$name"
expected=$(ssh -o BatchMode=yes dkacademy-vps "cd /opt/kroy-app-stage && sha256sum '$remote'" | cut -d' ' -f1)
scp -q -o BatchMode=yes "dkacademy-vps:/opt/kroy-app-stage/$remote" "$work/archive"
actual=$(shasum -a 256 "$work/archive" | cut -d' ' -f1)
test "$actual" = "$expected"
cat "$work/archive"
