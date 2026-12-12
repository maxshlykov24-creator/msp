"""Restore a local dump into a NEW database, keeping existing DBs intact."""
import argparse
import re
import subprocess
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument('dump')
p.add_argument('database')
a = p.parse_args()
if not re.fullmatch(r'kroy_restore_[a-z0-9_]+', a.database):
    p.error('Use a distinct kroy_restore_* database name')
from tempfile import TemporaryDirectory
from uuid import uuid4
import hashlib

container = 'kroy-app-stage-db'
base = ['docker','exec',container]
remote='/tmp/kroy-restore-'+uuid4().hex
dump=Path(a.dump)
with TemporaryDirectory() as directory:
    listing=Path(directory)/'contents'
    try:
        subprocess.run(['docker','cp',str(dump),container+':'+remote],check=True)
        with dump.open('rb') as f:
            digest=hashlib.sha256()
            for block in iter(lambda:f.read(1024*1024),b''):
                digest.update(block)
            expected=digest.hexdigest()
        actual=subprocess.check_output(base+['sha256sum',remote],text=True).split()[0]
        if actual!=expected:raise SystemExit('Incomplete backup transfer')
        subprocess.run(base+['pg_restore','-f','/dev/null',remote],check=True)
        toc=subprocess.check_output(base+['pg_restore','-l',remote],text=True)
        listing.write_text(''.join(line for line in toc.splitlines(keepends=True) if ' SCHEMA - public ' not in line))
        subprocess.run(['docker','cp',str(listing),container+':'+remote+'.list'],check=True)
        subprocess.run(base+['createdb','-U','kroy',a.database],check=True)
        subprocess.run(base+['pg_restore','--single-transaction','--exit-on-error','-U','kroy','-d',a.database,'-L',remote+'.list',remote],check=True)
    finally:
        for file in (remote,remote+'.list'):
            subprocess.run(base+['unlink',file],check=False)
print('Restored verified archive into new database')
