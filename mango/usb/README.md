# Mango USB scores

[Installation (German)](INSTALLATION.md) · [Browser client](../../web/public/assets/js/usb.js)

Open [Noten](http://192.168.8.1:18473/Noten/) from the main Wi-Fi. Anyone on the main network can read the library over plain HTTP. Downloads require a PDF extension. Other filenames may still appear in listings.

The lighttpd package starts its own service on IPv4 port 18473, even before the LAN address exists. Keep the firewall enabled. [The fw4 rules](files/tuttipad.nft) restrict this port to `br-lan`, source `192.168.8.0/24` and destination `192.168.8.1`. [lighttpd](files/99-tuttipad.conf) also checks the HTTP host and client subnet.

OpenWrt runs two USB event handlers around GL.iNet's existing `10-mount` script.

- On insertion, [99-tuttipad](files/99-tuttipad) exposes a read-only bind mount when exactly one exFAT or FAT32 volume contains `Noten/`. Otherwise the library returns 404.
- On removal, [09-tuttipad](files/09-tuttipad) detaches that view before GL.iNet processes the event.

The original drive remains writable for the separate rehearsal service. Stop the rehearsal and safely eject its drive before swapping it.

**USB-Noten** appears in a new web build at `https://tuttipad.de` or `http://192.168.8.1:4173`. The leader shares the selected PDF via the existing session. With a prepared app and no session it opens locally. The app limit is 10 MiB. Browsers can block HTTPS to HTTP even with CORS. Use **Ordner direkt öffnen** in that case. Installing the IPK leaves any older rehearsal binary untouched.

## Release

From the repository root with Python 3.11+, curl and [OpenWrt usign](https://git.openwrt.org/project/usign.git) (tested at `f1f65026`), run

```sh
python3 mango/usb/build.py
```

If `usign` is missing, use a temporary build with Git and a C compiler.

```sh
work=$(mktemp -d)
git clone https://git.openwrt.org/project/usign.git "$work/src"
git -C "$work/src" checkout --detach f1f65026a94137c91b5466b149ef3ea3f20091e9
cc -O2 "$work"/src/*.c -o "$work/usign"
python3 mango/usb/build.py --usign "$work/usign"
```

This reproduces `evidence/mango-usb/{feed/,TuttiPad-USB.zip,INSTALLATION.md}`. The [GL.iNet feed](https://fw.gl-inet.com/releases/v22.03.4/packages-4.2/mipsel_24kc/packages/Packages.gz) matches both 4.3.28 and 4.3.31. The builder checks its usign signature with the firmware key `06a6bf2ad909388f` and pins five IPK hashes. The firmware already supplies libc, libpthread, libnettle8, fw4 and usign. Keep these system libraries on the firmware. Recheck compatibility and upstream fixes before changing versions.

For a new release, bump `VERSION` and build into an empty directory with `--out DIR --key /private/path/to/feed`. Keep the private key off the router and out of Git. For a different signer replace `feed.pub` first.

Copy `DIR/feed/Packages.sig` and `DIR/INSTALLATION.md` back into `mango/usb/`. Publish the contents of `DIR/feed/` unchanged at `https://tuttipad.de/mango/4.3/mipsel_24kc/`, including the notices. Deliver the matching command through a trusted channel.

Use the documented command for both paths. It checks the installer hash, hardware, firmware, network, RAM, flash and signed package list. All IPKs are verified in RAM before opkg installs from a temporary feed. This avoids changing system trust or briefly starting the stock `/www` configuration. An existing independent lighttpd installation is left alone. Installations use OpenWrt's package database. After a firmware change verify compatibility again.

## Test

Run `npm ci`. On a dedicated test stick copy `e2e/fixtures/demo-1MiB.pdf` to `Noten/Erstes.pdf` and `demo-5MiB.pdf` to `Noten/Big Band/Zweites Stück #2 & 50%.pdf`. In the main Wi-Fi network run

```sh
python3 mango/usb/tests/check_http.py
node mango/usb/tests/browser.mjs
```

The HTTP check sends write methods to a fresh random test name. The browser check uses Playwright Chromium and WebKit with `.certs/local.pem` and `.certs/local-key.pem` or the `TLS_CERT` and `TLS_KEY` environment variables. The app and rehearsal run locally. Only the USB requests go to the Mango.

Separately test a reboot, a late mount, a differently named drive and removal. Check the original router UI and session again. On a disposable VM also start the service before assigning the LAN address. Check that the port stays closed to other interfaces, destination addresses and client subnets.
