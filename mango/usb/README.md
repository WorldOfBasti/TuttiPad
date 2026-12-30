# Mango USB kit

[Set up the Mango](INSTALLATION.md) · [Start a rehearsal](../README.md)

Put PDFs in `Noten/`. If **USB-Noten** is blocked, tap **Ordner direkt öffnen**.

The Mango announces [tuttipad.local](http://tuttipad.local/) via mDNS on the main Wi-Fi. It redirects to [http://192.168.8.1:4173](http://192.168.8.1:4173/), so saved scores, WebDAV libraries and QR invitations all use the same address.

<details>
<summary>Build and check the kit</summary>

Requires Node.js 22.13+, Go 1.25+, Python 3.11+, curl and [usign](https://git.openwrt.org/project/usign.git).

```sh
# From the repository root
npm ci
python3 mango/usb/build.py
python3 mango/usb/tests/check_kit.py
```

Use the ZIP and guide in `evidence/mango-usb/`. Update `INSTALLATION.md` for each release.

Changed the IPK? Bump `VERSION`, build with `--out EMPTY_DIR --key PRIVATE_KEY` and copy `feed/Packages.sig` back here. Keep the key private.

</details>

<details>
<summary>Test on the Mango</summary>

Copy from `e2e/fixtures/` to a test drive.

- `demo-1MiB.pdf` → `Noten/Erstes.pdf`
- `demo-5MiB.pdf` → `Noten/Big Band/Zweites Stück #2 & 50%.pdf`

Join the Mango Wi-Fi. Use Chromium, WebKit and a local certificate (`TLS_CERT`, `TLS_KEY`).

```sh
python3 mango/usb/tests/check_http.py
node mango/usb/tests/browser.mjs
```

</details>
