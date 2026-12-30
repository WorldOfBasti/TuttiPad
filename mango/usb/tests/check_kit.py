"""Verify the exact USB zip and both copies of the one-time setup command."""
from hashlib import sha256
from html import unescape
from io import BytesIO
from pathlib import Path
import re
import sys
import tarfile
import zipfile

out = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[3] / 'evidence/mango-usb'
guide = (out / 'INSTALLATION.md').read_text(encoding='utf-8')
with zipfile.ZipFile(out / 'TuttiPad-USB.zip') as kit:
    assert kit.testzip() is None
    assert kit.getinfo('Noten/').is_dir()
    assert not any(name.startswith('Noten/') and name != 'Noten/' for name in kit.namelist())
    start = kit.read('Start.html')
    assert start == (out / 'Start.html').read_bytes()
    for url in ('http://tuttipad.local/', 'http://192.168.8.1:4173/'):
        assert f'href="{url}"'.encode() in start and url in guide
    for name in ('avahi-nodbus-daemon', 'libavahi-nodbus-support', 'libdaemon', 'libexpat'):
        assert any(p.startswith('TuttiPad-USB/' + name + '_') for p in kit.namelist())
    command = unescape(re.search(r'<textarea[^>]*>(.*?)</textarea>', start.decode())[1])
    script = kit.read('TuttiPad-USB/install.sh')
    assert command in guide.splitlines() and '/mnt/*/TuttiPad-USB/install.sh' in command
    assert sha256(script).hexdigest() in command and 'sha256sum -c' in command
    server = kit.read('TuttiPad-USB/tuttipad')
    assert server[:6] == b'\x7fELF\x01\x01' and int.from_bytes(server[18:20], 'little') == 8
    assert 0 < len(server) <= 12 * 1024 * 1024
    assert b'hash=' + sha256(server).hexdigest().encode() in script
    package, = [name for name in kit.namelist() if name.startswith('TuttiPad-USB/tuttipad-config_')]
    with tarfile.open(fileobj=BytesIO(kit.read(package))) as ipk:
        payload = ipk.extractfile('./data.tar.gz').read()
    with tarfile.open(fileobj=BytesIO(payload)) as files:
        assert files.getmember('./etc/init.d/tuttipad').mode == 0o755
        assert files.getmember('./etc/lighttpd/conf.d/99-tuttipad.conf').isfile()
        mdns = files.extractfile('./etc/tuttipad-avahi.conf').read().splitlines()
        assert b'host-name=tuttipad' in mdns and b'allow-interfaces=br-lan' in mdns
        route = files.extractfile('./etc/nginx/conf.d/tuttipad.conf').read()
        assert b'server_name tuttipad.local;' in route and b'return 302 http://192.168.8.1:4173/;' in route
print('USB kit OK')
