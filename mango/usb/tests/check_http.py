"""HTTP contract check. Use only a test stick prepared as in ../README.md."""
from hashlib import sha256
from http.client import HTTPConnection
from pathlib import Path
import sys
from urllib.parse import quote, unquote
from uuid import uuid4
import xml.etree.ElementTree as ET

host = sys.argv[1] if len(sys.argv) > 1 else '192.168.8.1'
origin = 'https://tuttipad.de'
root = '/Noten/'
subdir = root + 'Big Band/'
fixtures = Path(__file__).resolve().parents[3] / 'e2e/fixtures'

if host == '192.168.8.1':
    connection = HTTPConnection('tuttipad.local', timeout=10)
    try:
        connection.connect()
        assert connection.sock.getpeername()[0] == host
        connection.request('GET', '/')
        redirect = connection.getresponse()
        assert redirect.status == 302 and redirect.headers['Location'] == f'http://{host}:4173/'
        assert redirect.headers['Cache-Control'] == 'no-store'
        print('tuttipad.local →', redirect.headers['Location'])
    finally:
        connection.close()


def request(method, path, status, headers=None, body=None):
    connection = HTTPConnection(host, 18473, timeout=180)
    try:
        connection.request(method, quote(path, safe='/'), body, headers or {})
        response = connection.getresponse()
        data = response.read()
        print(method, path, response.status, len(data))
        assert response.status in status, (method, path, response.status)
        return response.headers, data
    finally:
        connection.close()


def check_pdf(path, size):
    headers, data = request('GET', path, [200], {'Origin': origin})
    assert headers['Content-Type'] == 'application/pdf'
    assert headers['Cache-Control'] == 'no-store'
    assert headers['Access-Control-Allow-Origin'] == origin
    assert sha256(data).digest() == sha256((fixtures / f'demo-{size}MiB.pdf').read_bytes()).digest()


for path in [root, subdir]:
    headers, data = request('GET', path, [200])
    assert 'text/html' in headers['Content-Type']
    headers, data = request('PROPFIND', path, [207], {'Depth': '1', 'Origin': origin})
    hrefs = [unquote(node.text) for node in ET.fromstring(data).iter('{DAV:}href')]
    assert headers['Access-Control-Allow-Origin'] == origin
    assert all(item.startswith(path) for item in hrefs)
    if path == root:
        assert root + 'Erstes.pdf' in hrefs and subdir in hrefs
    else:
        assert subdir + 'Zweites Stück #2 & 50%.pdf' in hrefs

headers, _ = request('OPTIONS', root, [200, 204], {
    'Origin': origin, 'Access-Control-Request-Method': 'PROPFIND', 'Access-Control-Request-Headers': 'depth'})
assert headers['Access-Control-Allow-Origin'] == origin
assert 'PROPFIND' in headers['Access-Control-Allow-Methods'] and 'Depth' in headers['Access-Control-Allow-Headers']
headers, _ = request('OPTIONS', root, [200, 204, 403], {'Origin': 'https://example.org'})
assert not headers['Access-Control-Allow-Origin']
request('GET', root, [403], {'Host': 'example.org'})
for path in ['/', '/TuttiPad-USB/install.sh', '/Noten/../', '/Noten/.hidden.pdf', '/Noten/test.txt',
             '/Noten/test.txt/probe.pdf', '/Dokumentsync/', '/TuttiPad/session/']:
    request('GET', path, [400, 403, 404])
request('PROPFIND', '/', [403, 404], {'Depth': '1'})
request('PROPFIND', root, [400, 403], {'Depth': 'infinity'})
probe = root + 'write-test-' + uuid4().hex + '.pdf'
request('HEAD', probe, [404])
for method in ['PUT', 'DELETE', 'MKCOL', 'COPY', 'MOVE', 'PROPPATCH', 'LOCK', 'UNLOCK', 'POST']:
    request(method, probe, [403, 405, 501], body=b'test' if method == 'PUT' else None)
request('HEAD', probe, [404])
check_pdf(root + 'Erstes.pdf', 1)
check_pdf(subdir + 'Zweites Stück #2 & 50%.pdf', 5)
