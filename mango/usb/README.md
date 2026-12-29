# USB library

[One-time setup](INSTALLATION.md)

1. Copy your PDFs to the `Noten` folder on the USB drive.
2. Plug the drive into the Mango.
3. Join the Mango’s main Wi-Fi and [open the library](http://192.168.8.1:18473/Noten/).

In TuttiPad, select **Probe leiten** → **USB-Noten**. If the browser blocks access, tap **Ordner direkt öffnen**.

<details>
<summary>Build and test the packages</summary>

Run `python3 mango/usb/build.py` to create the ZIP and package feed in `evidence/mango-usb/` (Python 3.11+, curl, [usign](https://git.openwrt.org/project/usign.git)).

For updates, bump `VERSION` and build with `--out EMPTY_DIR --key PRIVATE_KEY`. Copy `feed/Packages.sig` and `INSTALLATION.md` to `mango/usb/`. Keep the private key out of Git.

Run `npm ci`, then copy two files from `e2e/fixtures/` to a test drive.

- `demo-1MiB.pdf` → `Noten/Erstes.pdf`
- `demo-5MiB.pdf` → `Noten/Big Band/Zweites Stück #2 & 50%.pdf`

Join the Mango’s Wi-Fi. The browser test needs Chromium, WebKit and a local certificate (`TLS_CERT`, `TLS_KEY`).

```sh
python3 mango/usb/tests/check_http.py
node mango/usb/tests/browser.mjs
```

</details>
