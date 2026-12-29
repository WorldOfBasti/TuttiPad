# Rehearse with the Mango

1. Everyone joins the Mango’s main Wi-Fi and [opens the rehearsal](http://192.168.8.1:4173/).
2. One person selects **Probe leiten** in the group menu and opens a PDF.
3. To sync page turns, the leader selects **Gleiche PDF folgt**.

Anyone on the main network can read the score. Keep the USB drive plugged in during rehearsal.

[Open sheet music from USB](usb/README.md)

<details>
<summary>One-time server setup (GL-MT300N-V2, firmware 4.3.28)</summary>

1. Run `npm ci && npm run mango:build` from the project root (Node.js 22.13+, Go 1.25+).
2. On an exFAT drive, create `TuttiPad/test/` and `TuttiPad/session/`. Give `nobody` write access to `session/`.
3. Copy `evidence/tuttipad` to `TuttiPad/tuttipad-v1` and `e2e/fixtures/demo-1MiB.pdf` to `TuttiPad/test/`.
4. Plug the drive into the Mango and check that it mounts at `/mnt/Stick`.
5. Use SSH to copy `evidence/tuttipad.init` to `/etc/init.d/tuttipad` on the Mango. Run these commands on the router.

```sh
chmod 755 /etc/init.d/tuttipad
/etc/init.d/tuttipad enable
/etc/init.d/tuttipad start
```

To stop the server and disable autostart, run `/etc/init.d/tuttipad disable && /etc/init.d/tuttipad stop`.

</details>
