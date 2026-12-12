"""Host-only backup and monitoring; no marketplace or messaging writes."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from uuid import uuid4
from datetime import datetime, timezone

ROOT = Path('/opt/kroy-app-stage')
for line in (ROOT / '.env.app').read_text().splitlines():
    k, v = line.split('=', 1)
    os.environ[k] = v
sys.path.insert(0, str(ROOT))
from app.db import Entity, engine_for, transaction


def status(name, data):
    with transaction(engine_for()) as s:
        e = s.get(Entity, 'maintenance:' + name)
        if e is None:
            s.add(Entity(id='maintenance:' + name, kind='maintenance', version=1, data=data))
        else:
            e.data = data
            e.version += 1


def backup():
    folder = ROOT / 'backups'
    folder.mkdir(mode=0o700, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    destination = folder / (stamp + '.dump')
    if shutil.disk_usage(ROOT).free < 2 * 1024 ** 3:
        raise RuntimeError('Less than 2 GiB free; backup cannot start')
    container='kroy-app-stage-db'
    remote='/tmp/kroy-backup-'+uuid4().hex+'.dump'
    run=['docker','exec',container]
    with TemporaryDirectory(dir=folder) as staging:
        local=Path(staging)/'data.dump'
        try:
            subprocess.run(run+['sh','-c','umask 077; exec pg_dump -U kroy -d kroy_stage -n public -Fc -f "$1"','pg_dump',remote],check=True)
            subprocess.run(run+['pg_restore','-f','/dev/null',remote],check=True)
            expected=subprocess.check_output(run+['sha256sum',remote],text=True).split()[0]
            subprocess.run(['docker','cp',container+':'+remote,str(local)],check=True)
            local.chmod(0o600)
            with local.open('rb') as handle:
                actual=hashlib.file_digest(handle,'sha256').hexdigest()
            if actual!=expected:
                raise RuntimeError('Backup transfer incomplete')
            os.link(local,destination)
        finally:
            subprocess.run(run+['unlink',remote],check=False)
    status('backup', {'at': datetime.now(timezone.utc).isoformat(), 'ok': True, 'archive': destination.name,
                       'sha256':actual,'bytes': destination.stat().st_size, 'off_host': False})
    print('Database backup created and archive checked:', destination.name)


def monitor():
    checks = {}
    for unit in ('kroy-app-stage', 'kroy-app-stage-worker', 'kroy-app-stage-orders', 'kroy-app-stage-sales-worker', 'kroy-watch'):
        checks[unit] = subprocess.run(['systemctl', 'is-active', '--quiet', unit]).returncode == 0
    from sqlalchemy.orm import Session
    observed=datetime.now(timezone.utc)
    sources={}
    with Session(engine_for()) as session:
        for key,interval in [('wb-new',300),('ozon-open',300),('wb-fbs',300),('ozon-fbs',21600)]:
            row=session.get(Entity,'order-sync:'+key)
            stamp=row.data.get('success_at') if row else None
            overdue=not stamp or (observed-datetime.fromisoformat(stamp)).total_seconds()>interval*2
            sources[key]={'last_complete_at':stamp,'overdue':overdue,'state':row.data.get('state') if row else 'empty'}
    free = shutil.disk_usage(ROOT).free
    status('health', {'at': datetime.now(timezone.utc).isoformat(), 'services': checks,
                       'sources':sources,'free_bytes': free, 'ok': not any(v['overdue'] for v in sources.values()) and all(checks.values()) and free >= 2 * 1024 ** 3})
    print('Health observations updated')


if __name__ == '__main__':
    try:
        backup() if sys.argv[1] == 'backup' else monitor()
    except Exception as exc:
        status(sys.argv[1], {'at': datetime.now(timezone.utc).isoformat(), 'ok': False,
                             'error': type(exc).__name__})
        raise SystemExit('Maintenance failed: ' + type(exc).__name__)
