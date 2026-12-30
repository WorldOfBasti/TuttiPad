# TuttiPad

Share sheet music and sync page turns over Wi-Fi. Anyone on the network can read the score.

[Set up the Mango](mango/usb/INSTALLATION.md) · [Rehearse with the Mango](mango/README.md)

## Try it on your computer (Node.js 22.13+)

```sh
npm ci && npm start
```

1. Open [TuttiPad](http://127.0.0.1:4173/) in two tabs.
2. In the first tab, select **Probe leiten** → **Noten öffnen** → **Vom Gerät auswählen** and choose a PDF.
3. In the group menu, select **Gleiche PDF folgt**. Turn a page and watch the other tab follow.

## Read from WebDAV

1. Select **Probe leiten** → **Noten öffnen** → **WebDAV hinzufügen**.
2. Paste the WebDAV folder URL, for example `https://cloud.example.org/remote.php/dav/files/alex/Noten/`. Enter a username and app password if needed. For a [Nextcloud 29+ folder link](https://docs.nextcloud.com/server/stable/developer_manual/client_apis/WebDAV/basic.html#public-shares) ending in `/s/TOKEN`, select **Als Nextcloud-Freigabelink öffnen** and enter the share password if required.
3. Select **Verbinden**, browse to your starting folder and choose **Mediathek hinzufügen**. Tap a PDF to share it with the rehearsal (up to 10 MiB).

The leader's browser reads directly from WebDAV. The rehearsal server receives the selected PDF and its name. Players need no cloud account. Sign-in and Nextcloud links require an HTTPS WebDAV address. Check the address before entering a password.

**Mediathek hinzufügen** saves the connection in this browser's IndexedDB. TuttiPad over HTTPS encrypts it. Anyone using the same profile can reopen it. Removing a library leaves the remote files and the last offline score intact.

**Mango prototype** — At `http://192.168.8.1:4173` the browser stores the connection, including passwords, in plain text. Someone who changes the HTTP page in transit could read them. Test only on a trusted network and device with a revocable app password.

<details>
<summary>Allow browser access to WebDAV</summary>

For a separate WebDAV origin, allow the exact TuttiPad origin through CORS. Handle `OPTIONS` without login, allow `PROPFIND` and `GET`, and allow `Depth`, `Authorization` and `X-Requested-With` headers. Include the CORS origin on error responses, too. Use the final folder URL without redirects. Providers that block cross-origin access require a server-side configuration change.

On the Mango, allow `http://192.168.8.1:4173` as the TuttiPad origin. **USB-Noten** still opens the local library without a password.

</details>

<details>
<summary>IntelliJ IDEA</summary>

Open the repository root with JavaScript and TypeScript, Node.js, Go, Python and Shell Script enabled. Select the Node.js version in `.nvmrc` and run **Install Dependencies** (`npm ci`) once.

- **Start TuttiPad (Node.js)** serves the web app with Node.js. The default is [http://127.0.0.1:4173/](http://127.0.0.1:4173/). When using `.env`, follow the URL in the console.
- **Start Local Mango Server (Go)** builds and serves the same app on [port 4174](http://127.0.0.1:4174/). Select Go 1.25+ in IDEA and make `go` available on `PATH` for npm builds.
- **Start Rehearsal on Mango Wi-Fi** runs the Node.js server on the Mango Wi-Fi.
- **Build Mango USB Package** builds the server and library together. It needs Python 3.11+, Node.js, Go, [usign and curl](mango/usb/README.md) on the build machine.
- **Run E2E Tests (Chromium)** runs the browser tests. Install Chromium once with `npx playwright install chromium`.

</details>
