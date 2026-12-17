<div align="center">

<img src="extension/assets/logo.png" width="96" alt="SayScript logo">

# SayScript

**A developer-grade userscript manager with real-time, two-way sync between `.user.js` files on disk and your browser.**

Edit a script in the dashboard → the file on disk is overwritten instantly.
Edit a file in your editor (VS Code, Vim, etc.) → the dashboard and every
matching page pick up the change instantly. Drop your Tampermonkey scripts into
`scripts/` and they just work.

![platform](https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Windows-2c3442)
![browser](https://img.shields.io/badge/browser-Chrome%20%7C%20Edge%20%7C%20Brave%20120%2B-4cc9f0)
![php](https://img.shields.io/badge/PHP-8.1%2B-6ee7ff)
![license](https://img.shields.io/badge/license-MIT-22c55e)

<br>

<img src="docs/screenshot.png" width="900" alt="SayScript dashboard — script list with enable/disable dots, a syntax-highlighting editor, metadata badges, and import/export">

</div>

---

## Why SayScript?

It's a tiny, self-hosted alternative to Tampermonkey aimed at developers who keep
their userscripts **as real files in a git repo / folder** and want to edit them
with their own tools:

- ⚡ **Live two-way sync** over a local WebSocket — UI ⇄ disk, no save buttons to babysit.
- 🧩 **Tampermonkey-compatible** `GM_*` / `GM.*` API, including CORS-free `GM_xmlhttpRequest`.
- 📦 **Import/Export** in Tampermonkey's exact `.zip` backup format.
- 🕑 **Per-script version history** — every save is snapshotted to disk; browse, preview and restore past versions, or clear history (per script or globally).
- 🎨 Built-in dashboard with a syntax-highlighting editor, a settings drawer, per-tab toolbar popup, and enable/disable toggles.
- 🔒 100% local. Nothing leaves your machine. No CDN, no telemetry, no account.

> **Heads-up:** this is a personal developer tool, not a Web Store extension. It
> runs unpacked in developer mode and grants itself broad host access on purpose
> (so `GM_xmlhttpRequest` can reach any local/remote API). Use it for your own
> scripts on your own machine.

---

## Requirements

| | |
|---|---|
| **Browser** | Chrome, Edge, or Brave **v120+** (needs the `chrome.userScripts` API) |
| **OS** | Windows 10/11, Linux, macOS |

**Not a developer?** You don't need to install PHP or Composer by hand — use the
one-click installer below. (Developers running the server manually need **PHP 8.1+**
and **Composer**; the only library is `cboden/ratchet`.)

---

## Quick start

### Easiest: the installer wizard

Download the repo (**Code → Download ZIP**, then extract it somewhere permanent), then:

| OS | Run |
|---|---|
| **Windows** | double-click **`Install-SayScript.bat`** (portable PHP is downloaded for you; no admin rights; server auto-starts at login) |
| **Linux / macOS** | `./install.sh` (systemd `--user` / launchd service; no root) |

Then add the extension to Chrome (the wizard prints these steps too). A full,
beginner-friendly walkthrough (in Polish) is in **[INSTALL.pl.md](INSTALL.pl.md)**.
The wizard **copies the app to a permanent per-user folder** (`%LOCALAPPDATA%\SayScript`, `~/.local/share/sayscript`,
`~/Library/Application Support/SayScript`) — so the downloaded folder can be deleted afterwards. It copies any scripts
from the download's `scripts/` on first install and keeps your scripts/port/dependencies on updates. Developers can
keep running from the repo with `./install.sh --in-place` (`install.ps1 -InPlace`).

Default port is **8165**; if it's taken, the installer picks the first free one in 8165–8185
and writes it to `extension/server-config.json` (git-ignored), which the extension reads.
To remove everything: `Uninstall-SayScript.bat` / `./install.sh --uninstall`.

### Manual setup (developers)

#### 1. Clone & start the server

**Linux / macOS**

```bash
git clone https://github.com/saymonn37/SayScript.git
cd SayScript
./start.sh
```

**Windows**

```bat
git clone https://github.com/saymonn37/SayScript.git
cd SayScript
start.bat
```

> Or just double-click `start.bat` in Explorer.

The launcher checks PHP/Composer, runs `composer install` on first run, and starts
the server on `ws://localhost:8165`. You should see:

```
================================================
  SayScript server running
  WebSocket : ws://localhost:8165
  Scripts   : .../sayscript/scripts
================================================
```

<details>
<summary>Prefer to run it manually?</summary>

```bash
cd server
composer install
php server.php                       # defaults: port 8165, ../scripts, poll 1.0s
php server.php --port=8166 --dir=/path/to/scripts --interval=0.5
# --host=127.0.0.1 is the default: only this machine can connect
```
</details>

#### 2. Load the extension

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top-right).
3. **Load unpacked** → select the **`extension/`** folder.
4. Open the extension's **Details** page and enable **“Allow user scripts”**
   (Chrome shows this toggle for any extension using the `userScripts` API — it's
   inert without it).
5. Click the **SayScript** toolbar icon → the **Dashboard** opens.

The toolbar badge shows how many enabled scripts run on the current tab, and turns
green when the background worker is connected to the server.

#### 3. Add your scripts

Drop any `.user.js` files into the **`scripts/`** folder (or import a Tampermonkey
backup — see below). They appear in the dashboard instantly and inject on matching
pages on the next page load.

---

## Using it

- **Left panel** — your scripts, alphabetical, with their `@icon`. Click the
  **green dot** to enable/disable a script (greys out + strikethrough when off).
  Filter with the search box.
- **+ New** — opens the editor with a template immediately (no name prompt); the
  filename is derived from `@name` on first save and de-duplicated automatically.
- **Editor** — syntax-highlighted JS. **Ctrl/Cmd + S** writes to disk (the Save
  button briefly flips to **✓ Saved**). **Esc** or **✕ Close** leaves the editor.
  The **Enabled / Disabled** button (in the header action row) mirrors the list dot.
- **Live reload** — external file changes reload the open script (your unsaved
  edits are never clobbered — you get a warning instead).
- **⟲ History** (editor header) — every save is snapshotted under
  `scripts/.history/<file>/`. Browse versions, preview their code, **Restore**
  one into the editor (review, then Ctrl+S), or **Clear history** for that script.
- **⚙️ Settings** (top-left, next to the connection indicator) — a slide-out
  drawer holding the **Default author**, a **History limit** (max versions kept
  per script, default 20), **Import / Export**, and a guarded **Clear all
  history** (type `confirm` to wipe every script's history).
- **Toolbar popup** — lists scripts running on the current tab with on/off
  toggles. **Click a script name** to jump straight into editing it in the
  dashboard, or use **Open Dashboard**.
- **Import / Export** (Settings drawer) — Tampermonkey-compatible `.zip` backups:
  per script a `<Name>.user.js` + `.options.json` + `.storage.json`, plus a
  `Tampermonkey.global.json` and a `SayScript.settings.json` (your default
  author). Import restores GM storage values, enabled state, and — if present —
  the default author (older backups without it import fine).

---

## Updates

### Userscripts (`@updateURL` / `@downloadURL`)

Same rules as Tampermonkey:

```js
// @version      1.4.0
// @updateURL    https://example.com/my-script.meta.js   ← checked for a newer @version (optional)
// @downloadURL  https://example.com/my-script.user.js   ← where the new code comes from
```

- A script updates only when the remote `@version` is **higher** (compared part by
  part: `1.10` > `1.9`). `@downloadURL none` turns updates off for that script.
- **⇣** (bottom of the script list) checks every script; scripts with an update get
  a version pill in the list, and **Update all** installs them in one go. One
  script: **File operations → Check for update**, then **⇣ Update to vX** in the
  editor's metadata bar.
- Updates are written to the `.user.js` file and recorded in **History**, so any
  update can be undone.
- **Local edits are protected:** if a script was changed after its last update,
  SayScript asks before overwriting it.
- Settings → **Automatic update checks** runs the check in the background
  (default every 6 hours) and shows a desktop notification.

### Scripts from a private GitHub repository

Keep a team's scripts in a private repo and point their `@downloadURL` at it, e.g.
`https://raw.githubusercontent.com/<owner>/<repo>/main/my-script.user.js`. Then in
Settings → **Script sources** add the repository (`owner/repo`) with a token:

- **Token:** GitHub → Settings → Developer settings → *Fine-grained tokens* →
  *Generate new token*. Resource owner: the account or organization that owns the
  repo. *Only select repositories* → that repo. *Repository permissions →
  Contents: Read-only*. Set an expiry date. (Organizations may require an admin to
  approve fine-grained tokens.)
- Any script whose URL points into that repository (`raw.githubusercontent.com`,
  `github.com/…/raw|blob/…` or the contents API) is downloaded through the GitHub
  API with the token. That is uncached, so a fresh push shows up immediately.
- **Test** checks access and shows the token's expiry date. SayScript warns (and
  notifies) 14 days before it expires.
- With several sources, the update bar offers **Update N from <source>** per source.
- **Browse scripts** (opens by itself after adding a source) lists every `*.user.js`
  in the repository with its version and description, and what you have:
  *Install* / **Install all new**, *Update to vX*, or *Hide* scripts you don't want.
  New scripts pushed to the repository show up as a **N new scripts** bar plus a
  notification. Installed scripts that disappeared from the repository are listed
  so you can disable them.
- The token is stored only in this browser profile (`chrome.storage.local`). It is
  never written to scripts, backups or the server folder, never exposed to
  userscripts, and the dashboard only ever sees its last 4 characters.

### SayScript itself

When the update source (Settings → **Update source**, `owner/repo` + branch;
default: the official repository) has newer commits, a green **SayScript update
available** bar appears (plus a notification). **Update & restart**:

1. the server downloads that commit, swaps the app files (your scripts,
   `server/vendor/` and port config are kept), runs `composer install` if
   dependencies changed, then lints and self-tests the new server;
2. on **any** failure the previous version is restored; otherwise the server
   exits with code 75 and the service manager (systemd / launchd / the Windows
   launcher / `start.sh` / `start.bat`) starts the new version;
3. the extension reloads itself from the updated files and re-opens the dashboard.

**Installs older than the updater** (no green bar ever appears): run the one-time
bootstrap updater once. It finds the existing install, updates it **in place**
(same folder, so the extension keeps its ID, scripts and settings), and restarts the
server:

```bash
curl -fsSL https://raw.githubusercontent.com/saymonn37/SayScript/main/update.sh | bash
```

On Windows, download `update.ps1` + `Update-SayScript.bat` from the repository into
one folder and double-click `Update-SayScript.bat`. Then reload SayScript once in
`chrome://extensions`. From then on updates come from the dashboard.

The replaced version is kept in `.update/previous/`. A **git checkout** (e.g.
`install.sh --in-place`) updates with `git pull --ff-only` instead and refuses
when it has uncommitted changes. The installed commit is stored in
`.sayscript-build.json`; installs without it (e.g. from a ZIP) are offered the
latest version.

---

## Tampermonkey compatibility (the `GM` API)

Injected before every script (`extension/gm-polyfill.js`):

| API | Notes |
|-----|-------|
| `GM_xmlhttpRequest`, `GM.xmlHttpRequest` | Routed through the background `fetch()` → **bypasses page CORS** (the extension holds `<all_urls>`). Supports `onload/onerror/onloadend`, `responseType` text/json/arraybuffer/blob, headers, timeout, abort. |
| `GM_setValue` / `GM_getValue` / `GM_deleteValue` / `GM_listValues` | Per-script `chrome.storage.local`. `GM_getValue` is **synchronous** (values embedded into the injection preamble); `GM.*` promise variants also provided. |
| `GM_log`, `unsafeWindow` | `console.log` prefixed with the script name; `unsafeWindow` → `window`. |
| `GM_addStyle`, `GM_openInTab`, `GM_setClipboard`, `GM_registerMenuCommand`, `GM_notification`, `GM_info` / `GM.info` | Practical equivalents. |

---

## Project layout

```
sayscript/
├── Install-SayScript.bat    ← Windows installer wizard (portable PHP + autostart) — uses install.ps1
├── install.sh               ← Linux/macOS installer wizard (systemd --user / launchd)
├── INSTALL.pl.md            ← beginner-friendly install guide (Polish)
├── start.sh / start.bat     ← run the server in the foreground (developers)
├── scripts/                 ← your *.user.js files (kept out of git; example included)
├── server/                  ← local WebSocket + file-watch backend (PHP / Ratchet)
│   ├── server.php           ← thin bootstrap (CLI parse · wire · run loop)
│   ├── src/
│   │   ├── MetadataParser.php   ← parses the ==UserScript== block
│   │   ├── ScriptRepository.php ← *.user.js file IO + path-traversal guard
│   │   ├── HistoryStore.php     ← per-script version history + pruning
│   │   ├── AppUpdater.php       ← in-app self-update (download · swap · verify · rollback)
│   │   └── ScriptSync.php       ← the Ratchet WebSocket component
│   └── composer.json
└── extension/               ← the Chromium MV3 extension (load this unpacked)
    ├── manifest.json
    ├── gm-polyfill.js       ← GM_* / GM.* layer (injected as text — stays one file)
    ├── background/          ← service worker (ES modules)
    │   ├── index.js             ← entry: message routers · control API · boot
    │   ├── store.js             ← state + chrome.storage persistence + GM values
    │   ├── matching.js          ← URL → applicable scripts
    │   ├── registration.js      ← chrome.userScripts (un)registration
    │   ├── badge.js             ← per-tab badge counts
    │   ├── gm-bridge.js         ← GM_* messages + CORS-free fetch
    │   ├── script-updates.js    ← @updateURL / @downloadURL checks + installs
    │   ├── app-update.js        ← SayScript self-update (check · apply · reload)
    │   ├── userscript-meta.js   ← metadata parsing · version compare · hashing
    │   └── ws-client.js         ← resilient WebSocket to the server
    ├── options.html , options.css
    ├── options/             ← dashboard scripts (classic, shared scope)
    │   ├── dashboard.js         ← editor · list · settings · history · import/export
    │   ├── highlight.js         ← self-contained JS syntax highlighter
    │   ├── icons.js             ← @icon cache (data: URLs in chrome.storage)
    │   └── zip.js               ← dependency-free ZIP reader/writer
    ├── popup.*              ← toolbar popup
    └── assets/ , icons/     ← logo & icon
```

---

## How it works (and a few MV3 notes)

- **Injection uses the `chrome.userScripts` API**, not `eval` — it runs scripts in
  a CSP-exempt world, honours `@run-at`/match filtering, and (via
  `configureWorld({messaging:true})`) lets the GM polyfill talk to the background
  worker. That's what powers the CORS-free `GM_xmlhttpRequest`. Each script is
  wrapped in its own IIFE so they never collide.
- **The editor is self-contained** — MV3 forbids remote scripts on extension
  pages, so instead of a CDN CodeMirror there's a small offline JS tokenizer.
- **Self-healing** — the worker reconnects with backoff, keeps script state in
  `chrome.storage.local`, and debounces bulk changes (importing hundreds of
  scripts triggers a single re-registration).
- **No echo loops** — a UI save updates the server's snapshot before the watcher
  fires, so it broadcasts only to *other* clients.

**Message protocol (JSON over WS).** Client → server: `fetch_all_scripts`,
`update_script {filename, code}`, `create_script {filename, code?}`,
`delete_script {filename}`, `ping`. Server → client: `all_scripts`,
`script_changed`, `script_deleted`, `update_ack`, `delete_ack`, `pong`, `error`.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| Badge grey / dashboard says **offline** | The server isn't running, or something else holds port 8165. Re-run the installer (it picks a free port automatically), or restart `./start.sh` / `start.bat`. |
| **Scripts don't inject** | Enable **“Allow user scripts”** on the extension's Details page. Check the service-worker console (`chrome://extensions` → SayScript → *Inspect views: service worker*) for `registered N/M script(s)`. |
| **`GM_xmlhttpRequest` fails** | Use the GM API for cross-origin calls — a plain `fetch()` inside your script is still subject to page CORS. The worker logs the real error in the service-worker console. |
| **Changed `server.php` but nothing changed** | PHP doesn't hot-reload — stop the server (Ctrl+C) and start it again. |
| **Windows: `php` not found** | Install PHP 8.1+ and add its folder to PATH; reopen the terminal. |

---

## Your scripts stay private

The `scripts/` folder is **git-ignored** (`scripts/.gitignore`) except for
`example.user.js`. Your personal userscripts never get committed or published —
clone the repo, drop your own scripts in, and they stay on your machine.

To publish your own fork: `git init`, commit, and push. Replace
`extension/assets/logo.png` (and `extension/icons/icon128.png`) to rebrand.

---

## License

[MIT](LICENSE) © 2026 Szymon Obrzut
