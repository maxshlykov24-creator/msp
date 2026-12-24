"""Build one offline copy of the first review from the fixed local snapshot."""
import base64
import hashlib
import json
import os
import secrets
import tarfile
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

ROOT = Path(__file__).resolve().parent
WEB = ROOT / 'web' / 'review'
DATA = ROOT / 'data'
PASSWORD = DATA / 'Код_проверки.txt'
OUT = DATA / 'ЛУКДЕКОР_Проверка_22_12.html'


def render():
    os.umask(0o077)
    snapshot = (DATA / 'review-source.json').read_bytes()
    data = json.loads(snapshot)
    if not data.get('orders') or not data.get('products'):
        raise ValueError('Нет выборки для проверки')
    if not PASSWORD.exists():
        with PASSWORD.open('x', encoding='ascii') as f:
            f.write(secrets.token_urlsafe(24))
    PASSWORD.chmod(0o600)
    key = hashlib.sha256(PASSWORD.read_bytes().strip()).digest()
    iv = secrets.token_bytes(12)
    sealed = iv + AESGCM(key).encrypt(iv, snapshot, b'lukdecor-source-v1')
    payload = base64.b64encode(sealed).decode('ascii')
    # The current client requires a shared API. Only the frozen offline UI can run from a file.
    with tarfile.open(DATA / 'pre-network-2212.tgz','r:gz') as archive:
        def read(filename):
            return archive.extractfile('web/review/'+filename).read().decode('utf8')
        page,css,offline,app = map(read,['index.html','review.css','portable.js','review.js'])
    if 'portableStart(boot)' not in app:
        raise ValueError('Нужна исходная автономная версия интерфейса')
    policy = ("default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; "
              "img-src data:; base-uri 'none'; form-action 'none'; connect-src 'none'")
    page = page.replace('<link rel="stylesheet" href="review.css">',
                        f'<meta http-equiv="Content-Security-Policy" content="{policy}">\n<style>{css}</style>')
    page = page.replace('<script src="review.js"></script>',
                        f'<script>{offline.replace("__ENVELOPE__",payload)}</script>\n<script>{app}</script>')
    if 'src="review' in page or 'href="review' in page or payload not in page:
        raise ValueError('Проверь зависимости перед выдачей файла')
    tmp = OUT.with_suffix('.partial')
    tmp.write_text(page, encoding='utf8')
    tmp.replace(OUT)
    OUT.chmod(0o600)
    print('Тестовая копия собрана, байт', OUT.stat().st_size)


if __name__ == '__main__':
    render()
