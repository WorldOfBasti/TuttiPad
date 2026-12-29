# TuttiPad on the Mango

For a standalone read-only PDF library on port 18473, see the [USB setup](usb/INSTALLATION.md)
and [package build](usb/README.md). Only the optional rehearsal below requires a fixed USB path.

The GL-MT300N-V2 (Mango) can host a rehearsal without a computer or an internet connection. This setup was tested with firmware 4.3.28. Open [TuttiPad on port 4173](http://192.168.8.1:4173/) to join. The [router administration page](http://192.168.8.1/) stays on its own port.

**Use only test scores on a trusted network.** The server uses unencrypted HTTP. Anyone on the main network can join, read the current score and take the lead when the role is available.

The [OpenWrt init script](openwrt/tuttipad.init) starts a compiled [Go server](src/main.go) with the web app embedded. Node.js and Go are only needed on the build computer. The server opens a demo PDF at startup and hosts the current piece. It does not expose a directory listing of the USB drive.

To host on a computer instead, follow the [quick start](../README.md), join Mango Wi-Fi and use `npm run mango` in place of `npm start`.

## Run a demo

1. Insert the USB drive before powering on the router. Join the main Wi-Fi network and stay connected even if the device warns that there is no internet access.
2. [Open the rehearsal](http://192.168.8.1:4173/). The first page of the three-page `demo-1MiB.pdf` is blue. Open the group menu, select **Probe leiten** to lead, then choose **Gleiche PDF folgt** to synchronize pages for identical files.
3. Choose **Einladen** to display the rehearsal link. Each device must join Wi-Fi before scanning the QR code. Turn a page or select a different test PDF on the leader's device.
4. Select **Leitung abgeben** to step down. The last file stays available until someone opens the next piece or the service stops. Restarting the service starts a fresh rehearsal with the blue demo page. Keep the drive connected while the router is running.

The router and a computer on its Wi-Fi have different addresses. Annotations, personal setlists and offline copies belong to the browser and the address used. The Mango can serve the app without internet access while it is running. Its plain HTTP address does not support reopening the app offline with the router powered off.

## Files and limits

| Location | Contents |
| --- | --- |
| `/mnt/Stick/TuttiPad/tuttipad-v1` | Linux MIPS binary with the web app, PDF.js, licenses and QR code embedded |
| `/mnt/Stick/TuttiPad/test/` | Synthetic 1 MiB and 5 MiB PDFs. At startup the server accepts only the 1 MiB file with the expected checksum. |
| `/mnt/Stick/TuttiPad/session/` | Temporary rehearsal files. The server unlinks each file before writing to it and keeps it open until the last reader finishes. This does not guarantee secure deletion. |
| `/etc/init.d/tuttipad` | Small OpenWrt init script with the approved binary's checksum |
| `/tmp/tuttipad-runtime/` | Verified copy of the binary in the router's volatile storage |

The service runs as `nobody` and listens only on `192.168.8.1:4173`. Each piece can have up to 32 parts, 10 MiB per file and 50 MiB in total. The server allows up to 64 event streams. Test your Wi-Fi with the actual devices before rehearsal.

## Build and test

Run these commands from the repository root with Node.js 22.13+ and Go 1.25+.

```sh
npm ci
npx playwright install chromium
npm run mango:build
npm run mango:build -- --local
(cd mango && go vet ./... && go test -race ./...)
TEST_ROUTER_LOCAL="$PWD/evidence/router-local" REPORT_NAME=mango-local \
  npm test -- e2e/core.spec.js e2e/viewer.spec.js --project=chromium \
  --grep-invert 'plain HTTP LAN|invitation QR'
```

The local build listens on `127.0.0.1:4174`. The command excludes two tests that depend on a different network address. Check the QR code address and plain HTTP behavior on the Mango Wi-Fi network. By default, `npm test` uses the Node.js server.

### Benchmark a test rehearsal

The benchmark takes the lead and **replaces the current piece**. On the router, start with the original demo file and close every tab connected to the rehearsal. The script checks that the session is idle and writes its report to `evidence/`.

```sh
npm run test:ensemble -- --router 2,5,10,20,30 3
```

For a ten-minute idle test, run `node mango/tests/idle.mjs --router` with the original demo file and no other clients.

Running `npm run test:ensemble` without a target starts a local Node.js server. To compare the local Go build, run `evidence/router-local -dir "$(mktemp -d)" -demo e2e/fixtures/demo-1MiB.pdf` in one terminal and `npm run test:ensemble -- --router-local 2,5` in another.

## Install on the Mango

This setup requires SSH access, the main network `192.168.8.0/24`, router address `192.168.8.1` and a writable exFAT USB drive mounted at `/mnt/Stick`. The paths and address are fixed in this build.

Before upgrading, back up the current files and stop the old service. Disable any previous service on port 4173. Always install the binary, init script and demo files from the same build.

1. Check that the Mango mounted the USB drive read-write at `/mnt/Stick`. Create `TuttiPad/test/` and `TuttiPad/session/` on the drive. The `nobody` user needs read access to the binary and test files and write access to `session/`.
2. Copy `evidence/tuttipad` to `TuttiPad/tuttipad-v1` on the drive. Copy the generated `e2e/fixtures/demo-1MiB.pdf` and `e2e/fixtures/demo-5MiB.pdf` to `TuttiPad/test/`.
3. Use SSH to install **the generated script** `evidence/tuttipad.init` as `/etc/init.d/tuttipad` with mode `755`. The generated script contains the matching checksum. The file in `mango/openwrt/` is the template.
4. Compare the SHA-256 checksums of the transferred files with the originals. Then enable, start and check the service on the router.

```sh
/etc/init.d/tuttipad enable
/etc/init.d/tuttipad start
/etc/init.d/tuttipad status
curl -fsS http://192.168.8.1:4173/api/status
```

The script waits in the background for up to three minutes for the network and drive. If startup fails, check `df -h /mnt/Stick`, `grep " /mnt/Stick " /proc/mounts` and `logread | grep tuttipad`. If you inserted the drive late, run `/etc/init.d/tuttipad restart`.

## Remove the service

On the Mango, disable automatic startup and stop the running service.

```sh
/etc/init.d/tuttipad disable
/etc/init.d/tuttipad stop
sync
```

After backing it up, you can remove the init script from the router. The runtime copy disappears on the next reboot. Power off the router before unplugging the drive. Any DHCP reservation set up separately remains in place.
