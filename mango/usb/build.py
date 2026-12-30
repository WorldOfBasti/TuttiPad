"""Build the Mango rehearsal server, signed OpenWrt packages and USB kit."""
import argparse
import gzip
import io
from hashlib import sha256
from html import escape
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile
import zipfile

HERE = Path(__file__).resolve().parent
VERSION = "1.2.0-1"
INIT = "etc/init.d/tuttipad"
ARCH = "mipsel_24kc"
VENDOR = "https://fw.gl-inet.com/releases/v22.03.4/packages-4.2/mipsel_24kc/packages"
URL = "https://tuttipad.de/mango/4.3/mipsel_24kc"
# Also pin the binaries. A changed upstream feed must not silently change a release.
PINS = {
    "libpcre2": "d0d2a5e65f08892f4c1438616852c4cf256b5c7dc45f69109b94b33539098676",
    "lighttpd": "a6b10cff466ae4a3a51cf8e8581d71e00df50dc9bf67d59f247dbe3b28e74262",
    "lighttpd-mod-access": "05e4eab2583ed461da67fc1250843322b97833090a3fd72520fe6c0003311a77",
    "lighttpd-mod-setenv": "206fef25217f175175fd035b06434aa9f3f0e96b7cedacc1d120ec80a6620caf",
    "lighttpd-mod-webdav_min": "4fac916a2988839fddf4bb8a6ddc07eeeecc2273efeb1445dc7d9d4b8233b678",
    "libexpat": "d4c7368d77f96c2d39b0ebe027e64c6920dbc909b7cdb7c48078322c477ccf9f",
    "libdaemon": "b7c1eed121ae61a96c302ad97e2251095b61e1aa98f5201ca2171fd0e0409d58",
    "libavahi-nodbus-support": "c38c88d5ab8a90373a539ba968d94f197ee4ef4c456e1d184af9049550dbd8f6",
    "avahi-nodbus-daemon": "968931431d76d39e929c43a7d96094e51a17c6e16c8c0e6df85d2796db0a0aef",
}
FILES = ["etc/lighttpd/conf.d/99-tuttipad.conf", "etc/nftables.d/tuttipad.nft",
         "etc/nginx/conf.d/tuttipad.conf", "etc/tuttipad-avahi.conf",
         "etc/hotplug.d/block/09-tuttipad", "etc/hotplug.d/block/99-tuttipad"]


def digest(data):
    return sha256(data).hexdigest()


def compress(data):
    result = io.BytesIO()
    with gzip.GzipFile(fileobj=result, mode="wb", mtime=0, compresslevel=9) as stream:
        stream.write(data)
    return result.getvalue()


def archive(files):
    result = io.BytesIO()
    with tarfile.open(fileobj=result, mode="w", format=tarfile.GNU_FORMAT) as tar:
        for name, data in sorted(files.items()):
            info = tarfile.TarInfo("./" + name)
            info.size = len(data)
            info.mode = 0o755 if name in ("postinst", "prerm", "postrm", INIT) else 0o644
            tar.addfile(info, io.BytesIO(data))
    return compress(result.getvalue())


def config_package():
    payload = {name: (HERE / "files" / Path(name).name).read_bytes() for name in FILES}
    payload[INIT] = (HERE.parent / "openwrt/tuttipad.init").read_bytes()
    data = archive(payload)
    control = f"""Package: tuttipad-config
Version: {VERSION}
Architecture: {ARCH}
Depends: lighttpd (= 1.4.69-1), lighttpd-mod-access (= 1.4.69-1), lighttpd-mod-setenv (= 1.4.69-1), lighttpd-mod-webdav_min (= 1.4.69-1), avahi-nodbus-daemon (= 0.8-7), nginx-ssl, firewall4, usign
License: MIT
Section: net
Maintainer: TuttiPad
Installed-Size: {len(data)}
Description: TuttiPad rehearsal service and read-only USB scores on GL-MT300N-V2
"""
    scripts = {name: (HERE / "files" / name).read_bytes() for name in ("postinst", "prerm", "postrm")}
    ipk = archive({"debian-binary": b"2.0\n", "control.tar.gz": archive({"control": control.encode(), **scripts}),
                   "data.tar.gz": data})
    return control, ipk


def fetch(name):
    return subprocess.check_output(["curl", "--proto", "=https", "-fsSL", "--max-time", "45",
                                    "--retry", "2", f"{VENDOR}/{name}"])


def vendor_packages(work, usign):
    index = gzip.decompress(fetch("Packages.gz"))
    (work / "Packages").write_bytes(index)
    (work / "Packages.sig").write_bytes(fetch("Packages.sig"))
    subprocess.run([usign, "-V", "-p", HERE / "glinet.pub", "-m", work / "Packages"], check=True)
    records = {}
    for paragraph in index.decode().split("\n\n"):
        fields = dict(line.split(": ", 1) for line in paragraph.splitlines() if ": " in line and not line.startswith(" "))
        name = fields.get("Package")
        if name in PINS and fields.get("SHA256sum") == PINS[name] and fields["Architecture"] == ARCH:
            filename = f"{name}_{fields['Version']}_{ARCH}.ipk"
            if fields["Filename"] != filename:
                raise ValueError(filename)
            data = fetch(filename)
            if digest(data) != PINS[name] or len(data) != int(fields["Size"]):
                raise ValueError("Invalid vendor package: " + name)
            # Strip feed-specific fields such as the original filename and size.
            if name == "libdaemon":
                fields.setdefault("License", "LGPL-2.1-or-later")
            control = "".join(f"{key}: {fields[key]}\n" for key in
                              ("Package", "Version", "Architecture", "Depends", "License", "Section", "Installed-Size", "Description"))
            records[name] = control, data
    if records.keys() != PINS.keys():
        raise ValueError("The signed GL.iNet feed no longer contains all pinned packages.")
    return records


def build(work, key, usign):
    records = vendor_packages(work, usign)
    records["tuttipad-config"] = config_package()
    feed = work / "feed"
    feed.mkdir()
    entries, sizes = [], []
    for name in [*PINS, "tuttipad-config"]:
        control, data = records[name]
        version = control.splitlines()[1].split()[1]
        filename = f"{name}_{version}_{ARCH}.ipk"
        (feed / filename).write_bytes(data)
        entries.append(f"{control}Filename: {filename}\nSize: {len(data)}\nSHA256sum: {digest(data)}\n\n")
        with tarfile.open(fileobj=io.BytesIO(data)) as package:
            raw = package.extractfile("./data.tar.gz").read()
        with tarfile.open(fileobj=io.BytesIO(raw)) as payload:
            # Shared directories such as /usr/lib are already on the router.
            kib = sum((m.size + 1023) // 1024 + 1 for m in payload if not m.isdir())
            sizes.append(f"{name} {version} {kib}")
    index = "".join(entries).encode()
    (feed / "Packages").write_bytes(index)
    (feed / "Packages.gz").write_bytes(compress(index))
    (feed / "feed.pub").write_bytes((HERE / "feed.pub").read_bytes())
    if key:
        subprocess.run([usign, "-S", "-m", feed / "Packages", "-s", key, "-c", "TuttiPad Mango packages"], check=True)
    else:
        # Anyone can reproduce the pinned release without possessing a signing key.
        (feed / "Packages.sig").write_bytes((HERE / "Packages.sig").read_bytes())
    subprocess.run([usign, "-V", "-m", feed / "Packages", "-p", feed / "feed.pub"], check=True)
    # Keep volatile app builds out of the signed IPK. The verified SSH
    # bootstrap pins the installer, which in turn pins this exact executable.
    server = feed / "tuttipad"
    subprocess.run(["node", "mango/scripts/build.mjs", server], cwd=HERE.parents[1], check=True)
    script = (HERE / "install.sh").read_text(encoding="utf-8")
    for tag, value in {"VENDOR": VENDOR, "URL": URL, "VERSION": VERSION, "PUBLIC": (feed / "feed.pub").read_text().strip(),
                       "SERVER": digest(server.read_bytes()),
                       "INDEX": digest((feed / "Packages.gz").read_bytes()), "SIZES": "\n".join(sizes)}.items():
        script = script.replace(f"@{tag}@", value)
    (feed / "install.sh").write_bytes(script.encode("utf-8"))
    (feed / "LICENSES.txt").write_bytes(b"\n\n".join(p.read_bytes() for p in
        [HERE.parents[1] / "LICENSE", *sorted((HERE / "licenses").glob("*.txt"))]))
    return feed


def installation_guide(checksum):
    # Keep one copy of the instructions. Both SSH commands pin the same installer.
    guide = (HERE / "INSTALLATION.md").read_text(encoding="utf-8")
    updated, count = re.subn(r'(?<=echo ")[0-9a-f]{64}(?=  \$f")', checksum, guide)
    if count != 2 or f"{URL}/install.sh" not in guide:
        raise ValueError("Check both SSH commands in INSTALLATION.md")
    return updated


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--key", type=Path, help="Sign a new release instead of verifying the checked-in signature")
    parser.add_argument("--usign", default="usign")
    parser.add_argument("--out", type=Path, default=HERE.parents[1] / "evidence/mango-usb")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as temp:
        feed = build(Path(temp), args.key, args.usign)
        guide = installation_guide(digest((feed / "install.sh").read_bytes()))
        command = next(line for line in guide.splitlines() if line.startswith("ssh ") and "/mnt/" in line)
        start = (HERE / "Start.html").read_text(encoding="utf-8").replace("@COMMAND@", escape(command))
        dest = args.out / "feed"
        dest.mkdir(exist_ok=True)
        with zipfile.ZipFile(args.out / "TuttiPad-USB.zip", "w") as archive_file:
            archive_file.writestr(zipfile.ZipInfo("Start.html"), start.encode("utf-8"))
            folder = zipfile.ZipInfo("Noten/")
            folder.create_system = 3
            folder.external_attr = (0o40755 << 16) | 0x10
            archive_file.writestr(folder, b"")
            for file in sorted(feed.iterdir()):
                data = file.read_bytes()
                entry = zipfile.ZipInfo("TuttiPad-USB/" + file.name)
                entry.create_system = 3  # Store Unix file permissions on every build host.
                entry.external_attr = 0o100644 << 16
                if file.name == "tuttipad":
                    entry.compress_type = zipfile.ZIP_DEFLATED
                archive_file.writestr(entry, data)
                (dest / file.name).write_bytes(data)
        (args.out / "INSTALLATION.md").write_bytes(guide.encode("utf-8"))
        (args.out / "Start.html").write_bytes(start.encode("utf-8"))
        for item in [dest / f"tuttipad-config_{VERSION}_{ARCH}.ipk", args.out / "TuttiPad-USB.zip"]:
            print(item, item.stat().st_size, digest(item.read_bytes()))


if __name__ == "__main__":
    main()
