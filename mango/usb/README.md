# Mango USB kit

[One-time setup](INSTALLATION.md)

1. Copy your PDFs to the `Noten` folder on the USB drive.
2. Plug the drive into the Mango.
3. Join the Mango’s main Wi-Fi and [open TuttiPad](http://192.168.8.1:4173/).

In TuttiPad, select **Probe leiten** → **USB-Noten**. If the browser blocks access, tap **Ordner direkt öffnen**.

<details>
<summary>Build and test the packages</summary>

Run `npm ci`, then `python3 mango/usb/build.py` from the repository root (Node.js 22.13+, Go 1.25+, Python 3.11+, curl, [usign](https://git.openwrt.org/project/usign.git)). Use the ZIP and matching guide in `evidence/mango-usb/`. The guide pins the installer, which verifies the server and the signed package list.

Run `python3 mango/usb/tests/check_kit.py` to check the archive, server architecture, autostart and copyable command before distribution.

For IPK changes, bump `VERSION` and build with `--out EMPTY_DIR --key PRIVATE_KEY`. Copy `feed/Packages.sig` back to `mango/usb/`. For every release copy the generated `INSTALLATION.md` there too. Keep the private key out of Git.

Copy two files from `e2e/fixtures/` to a test drive.

- `demo-1MiB.pdf` → `Noten/Erstes.pdf`
- `demo-5MiB.pdf` → `Noten/Big Band/Zweites Stück #2 & 50%.pdf`

Join the Mango’s Wi-Fi. The browser test needs Chromium, WebKit and a local certificate (`TLS_CERT`, `TLS_KEY`).

```sh
python3 mango/usb/tests/check_http.py
node mango/usb/tests/browser.mjs
```

</details>
