# TuttiPad

Share sheet music and turn pages together over Wi-Fi. Anyone on the network can read the score.

[Set up the Mango](mango/usb/INSTALLATION.md) · [Rehearse with the Mango](mango/README.md)

## Try it locally (Node.js 22.13+)

```sh
npm ci && npm start
```

1. Open [TuttiPad](http://127.0.0.1:4173/) in two tabs.
2. Choose **Probe leiten** → **Noten öffnen** → **Vom Gerät auswählen**. Pick a PDF.
3. Select **Gleiche PDF folgt** in the group menu. Turn a page.

<details>
<summary>Google Drive, Dropbox and OneDrive</summary>

On HTTPS, the leader picks a service under **Noten öffnen**. Only the selected PDF and its name are shared.
In a Drive or OneDrive subfolder, tap **Ordner als Mediathek speichern** to remember it locally.
Sign in again after reloading. Dropbox opens one PDF at a time.
For iCloud Drive, Box or HTTP Mango, use **Vom Gerät auswählen**.
Download the PDF before going offline.

To enable a service, follow [the setup notes](.env.example), set its public ID in `.env` and run `npm run prepare`.

</details>

<details>
<summary>Use WebDAV or Nextcloud</summary>

1. Under **Noten öffnen**, tap **WebDAV hinzufügen**. Paste the HTTPS folder URL.
2. For a Nextcloud share, check **Als Nextcloud-Freigabelink öffnen**.
3. Sign in if needed. Tap **Verbinden** → pick a folder → **Mediathek hinzufügen**.
4. Choose a PDF (up to 10 MiB).

The leader's browser saves the WebDAV login locally.

**On the Mango**, the browser saves passwords in plain text. A tampered HTTP page could read them.
Use trusted Wi-Fi and an app password.

</details>

<details>
<summary>WebDAV server settings</summary>

Allow the TuttiPad origin via CORS, including on errors. For Mango, use `http://192.168.8.1:4173`.
Allow `GET`, `PROPFIND` and anonymous `OPTIONS`.
Allow headers `Depth`, `Authorization` and `X-Requested-With`. Avoid redirects.

</details>
