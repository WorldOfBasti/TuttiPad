# TuttiPad

Share sheet music and sync page turns over Wi-Fi. Anyone on the network can read the score.

[Set up the Mango](mango/usb/INSTALLATION.md) · [Rehearse with the Mango](mango/README.md)

## Try it on your computer (Node.js 22.13+)

```sh
npm ci && npm start
```

1. Open [TuttiPad](http://127.0.0.1:4173/) in two tabs.
2. In the first tab, select **Probe leiten** → **Noten öffnen** and choose a PDF.
3. In the group menu, select **Gleiche PDF folgt**. Turn a page and watch the other tab follow.

<details>
<summary>IntelliJ IDEA</summary>

Open the repository root with JavaScript and TypeScript, Node.js, Go, Python and Shell Script enabled. Select the Node.js version in `.nvmrc` and run **Install Dependencies** (`npm ci`) once.

- **Start TuttiPad (Node.js)** serves the web app with Node.js. The default is [http://127.0.0.1:4173/](http://127.0.0.1:4173/). When using `.env`, follow the URL in the console.
- **Start Local Mango Server (Go)** builds and serves the same app on [port 4174](http://127.0.0.1:4174/). Select Go 1.25+ in IDEA and make `go` available on `PATH` for npm builds.
- **Start Rehearsal on Mango Wi-Fi** runs the Node.js server on the Mango Wi-Fi.
- **Build Mango USB Package** builds the server and library together. It needs Python 3.11+, Node.js, Go, [usign and curl](mango/usb/README.md) on the build machine.
- **Run E2E Tests (Chromium)** runs the browser tests. Install Chromium once with `npx playwright install chromium`.

</details>
