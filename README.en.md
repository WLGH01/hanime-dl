# hanime1.me Batch Downloader

## [中文](./README.md) | English

> A Tampermonkey userscript for batch downloading videos from [hanime1.me](https://hanime1.me/) (v1.5.7). Supports aria2 RPC, full author/series download, custom rename rules, cross-page resume, Kodi/Emby/Jellyfin/Plex-compatible NFO metadata export; browser mode supports direct handoff and resumable chunks; experimental: auto-register downloaded videos (local path + metadata) to a self-hosted MediaCenter after aria2 finishes.

**📦 One-click install:** [Install on Greasy Fork](https://greasyfork.org/zh-CN/scripts/592408-hanime1-me-%E6%89%B9%E9%87%8F%E4%B8%8B%E8%BD%BD%E5%B7%A5%E5%85%B7-batch-downloader)

> ⚠️ This script targets an adult site and is marked "adult content" on Greasy Fork — you must **log in and enable "Show adult content" in account settings** to view and install it. If you prefer not to log in, import `hanime1-batch-downloader.user.js` directly from this repo (see Installation below).

---

## Features

| Feature | Description |
|---|---|
| Download current video | Quality selector (480p/720p/1080p) on the video page |
| Batch check | Checkbox on every card across home / search / tag / hentai·short-anime genre / series pages |
| Select all / deselect | Right-edge toolbar buttons (hover the red rail to reveal) |
| Download current author | Auto-paginates the author's full uploads (not limited to the 60-item sidebar) |
| Series download | Download an entire series from hentai/short-anime playlist pages |
| aria2 RPC | Multi-connection, resume, secret auth, http/socks proxy, connection test |
| Browser download | Uses the browser download manager when available. Existing partial downloads resume from local chunks. |
| Rename rules | Placeholders; `/` or `\` auto-creates sub-directories (aria2 mode only — browser mode produces a single-level filename) |
| Cross-page resume | Single and batch browser downloads use a persistent queue that resumes on site navigation |
| Metadata export | Kodi-compatible NFO + vertical poster + horizontal banner, bundled as zip |
| Push throttling | Serial push with interval to avoid rate limiting |
| MediaCenter registration (experimental) | After aria2 downloads to a server path, automatically register the video (local path + full metadata) to your MediaCenter |

---

## Installation

1. Install [Tampermonkey](https://www.tampermonkey.net/)
2. Install from [Greasy Fork](https://greasyfork.org/zh-CN/scripts/592408-hanime1-me-%E6%89%B9%E9%87%8F%E4%B8%8B%E8%BD%BD%E5%B7%A5%E5%85%B7-batch-downloader); or import `hanime1-batch-downloader.user.js` (Dashboard → Utilities → Import from file; or paste into a new script)
3. Open https://hanime1.me/ — a red "Download Tool" rail appears at the right edge; hover it to open the panel

> Note: this script is marked adult content on Greasy Fork, so you need to log in and enable "Show adult content" in account settings. Alternatively, use the "Import from file" method in step 2 — the result is identical.

---

## Interface Overview

The script injects the following UI elements on different pages:

| # | Element | Location | Appearance & interaction |
|---|---|---|---|
| ① | **Right-edge toolbar** | All listing pages, middle of right edge | A red rail (vertical "Download Tool"), flush against the edge; hover to reveal a panel with "Select All / Deselect / Download checked (N) / ⚙ Settings"; a small badge on top shows the checked count |
| ② | **Checkbox** | Top-left of each video cover | Semi-transparent rounded square; click to check, highlights pink when checked |
| ③ | **Video page panel** | Video page, below the player | Horizontal row: quality dropdown + "⬇ Download current video" + "👤 Download current author" + "⚙ Settings" |
| ④ | **Batch buttons** | Top of author / series pages | Primary "⬇ Download all / entire series" + secondary "Download this page" + "⚙ Settings" |
| ⑤ | **Log panel** | Bottom-left (during batch tasks) | Header shows `queue N/M · pushed N · failed N`; green = success, red = failure, grey = progress; includes "Stop / Resume / Clear queue / Export zip / Clear log / Collapse" |
| ⑥ | **Settings dialog** | Opened by any "⚙ Settings" | Centered modal with download mode, aria2 RPC URL/secret, save dir, proxy, quality, rename rule, push throttling, metadata export (see below) |

> Color scheme: primary buttons/highlights are pink (`#e04a6f`), success logs are green, failure logs are red — coordinated with the site's dark theme.

---

## Usage by Page

**Listing pages (home / search / tag / genre / series)**
- A checkbox appears at the top-left of each card; the rail badge shows the checked count
- "Select all" checks the whole page; "Download checked (N)" visits each video page and pushes downloads

**Video page**
- Below the player: quality selector + "Download current video" + "Download current author" + "Settings"
- "Download current author" locates the author's upload page, paginates to collect all videos, then queues them after confirmation

**Author page (/user/xxx)**
- Top buttons: "Download all videos by the current author" / "Download this page's videos"

**Log panel** (bottom-left)
- Header shows `queue N/M · pushed N · failed N`; green lines = pushed successfully
- "Stop queue" pauses (keeps progress), "Export zip" manually exports metadata, "Clear" resets

---

## Settings (⚙)

| Setting | Description |
|---|---|
| Download mode | `aria2 RPC` (recommended) or `browser`. When browser mode is selected, the aria2 RPC URL/secret, save dir, proxy, and test button are hidden automatically; the rename rule stays editable (default `{title} [{quality}]`, no sub-directories), together with a note about browser-mode limits |
| aria2 RPC URL | Default `http://127.0.0.1:6800/jsonrpc` |
| RPC secret | Must match aria2's `--rpc-secret` (leave empty if none) |
| Save dir | aria2 download root (empty = aria2 default) |
| Proxy | Passed to aria2's `all-proxy`; supports `http://` and `socks5://` |
| Preferred quality | auto / 1080p / 720p / 480p |
| Rename rule | See below |
| Push throttling | Serial push with interval to avoid rate limiting (off by default) |
| Task interval | Seconds between tasks when throttling |
| Export metadata | Generate NFO + poster + banner (Beta) |
| Show experimental features | Off by default: hides the whole MediaCenter push section and keeps the push disabled; turn it on to reveal and configure it |
| Register to MediaCenter (experimental) | Automatically register each video to MediaCenter after aria2 finishes downloading; browser download is disabled and download mode is forced to aria2 while enabled |
| MediaCenter API URL | Default `http://127.0.0.1:3000/api` |
| API token | MediaCenter's `API_TOKEN` from `.env` (static service token); required for authentication |

---

## Rename Rules

Default templates follow the download mode automatically (leave the field empty to keep following the default; it updates when you switch modes — once customized, your template stays fixed):

| Download mode | Default template | Result |
|---|---|---|
| aria2 RPC | `{author}/{title} [{quality}]` | `D:\hanime\AuthorA\Title [1080p].mp4` (author sub-directory created automatically) |
| Native browser | `{title} [{quality}]` | `Title [1080p].mp4` (the rename rule is still editable, but no sub-directories: `/` and `\` just produce a single-level filename) |

**Placeholders:**

| Placeholder | Meaning |
|---|---|
| `{title}` | Video title |
| `{author}` | Author name |
| `{id}` | Video ID |
| `{quality}` | Quality, e.g. 1080p |
| `{date}` | Publish date, e.g. 2026-08-21 |
| `{index}` | Batch index (from 001) |

A `/` or `\` in the template creates sub-directories (both Windows and Linux style), e.g.:

```
{author} / {title} [{quality}]
{author}\{title} [{quality}]
```

→ produces `D:\hanime\AuthorA\Title [1080p].mp4`

- Only the `/` or `\` you **explicitly** write creates directories; separators inside titles/author names are replaced with spaces
- Illegal filename characters `\/:*?"<>|` are replaced with spaces
- Multi-level is supported, e.g. `{author}/{date}/{index} {title}`
- Sub-directory joining follows the save-dir style: `D:\hanime` joins with `\`, `/downloads` joins with `/` (no mixed `D:\hanime/Author` paths)
- **Browser mode cannot create sub-directories** (the browser download API strips path separators): template directories are flattened into the filename, e.g. `AuthorA - Title [1080p].mp4`; the metadata zip is flattened the same way

---

## Metadata Export (Beta)

Off by default (tick "Export NFO & cover metadata" in settings). When enabled, **downloading a single video** exports the metadata zip immediately; a **batch task** exports it when the queue ends. The zip contains for each video:

| File | Content |
|---|---|
| `Title [1080p].nfo` | Kodi/XBMC `<movie>`: title, year, premiere date, plot, author, tags, like percentage (mapped to a 0–10 `<rating>`) |
| `Title [1080p]-poster.jpg` | Vertical poster (`image/cover/{id}.jpg`) |
| `Title [1080p]-banner.jpg` | Horizontal banner (`image/thumbnail/{id}h.jpg`) |

The zip mirrors the **rename-rule directory structure** (e.g. `AuthorA/Title [1080p].nfo`), so unzip and drop the whole tree into your media library folder for automatic alignment; in browser mode the videos are saved flat, so the zip is flattened too (`AuthorA - Title [1080p].nfo`). The log panel also has an "Export zip" button for manual export.

> NFO, poster, and banner are **all bundled into the zip** — not pushed separately to aria2 (avoiding duplicate downloads).

**NFO format compatibility**: the generated `.nfo` uses the Kodi/XBMC standard format, natively recognized by:

- **Kodi** (native format)
- **Emby** (native support)
- **Jellyfin** (native support)
- **Plex** (requires the "Plex NFO Agent", Plex 1.43.1+; select the agent manually when creating the library)

The following media managers can also read/write this format for further editing:

- **TinyMediaManager (tmm)**
- **MediaElch**
- **Media Center Master**

> Tip: Plex's default scraper does not read NFO — select *Plex NFO Movie* under Settings → Manage → Libraries → Advanced → Agent.

---

## MediaCenter Registration (experimental, with aria2)

The "Experimental: MediaCenter registration (with aria2)" toggle at the bottom of the settings dialog. When enabled, **browser download is disabled** and download mode is forced to aria2; each video flows as:

1. **aria2 download**: the direct link is pushed to your configured aria2 (RPC URL / secret / save dir / proxy all still apply)
2. **Wait for completion**: the script polls `aria2.tellStatus` until the task is complete
3. **Dedupe + register**: `GET {base}/media?filePath=…` checks by server path → `POST {base}/media` registers `filePath` (aria2 save dir + filename) plus `sourceMeta` (full metadata JSON)
4. **Fill metadata**: `PUT {base}/media/:id` writes `title`, `description`, `author`, `tags`, `source: "hanime1"`

> MediaCenter's `POST /media` only registers **files that already exist on the server** (it ffprobes the path) and does not download remote URLs — so aria2 must first download the file to a server-reachable path.

**Prerequisites**

| Item | Description |
|---|---|
| aria2 and MediaCenter on the same host / shared storage | The aria2 save dir must be a server path visible to the MediaCenter container; set "Save dir" to that path (e.g. `/media/hanime`) |
| MediaCenter `API_TOKEN` configured | Set `API_TOKEN` in MediaCenter's `.env` and enter the same token in the script settings (`Authorization: Bearer <token>`, maps to the admin service account) |
| Network reachability | The browser must reach the aria2 RPC and MediaCenter hosts (`@connect *` already allows any host) |

> Successful registration shows as a green "Downloaded & registered to MediaCenter: title (quality, id=…)" line in the log panel. Already-registered files (same server path) skip duplicate creation and only update metadata. The batch queue, cross-page resume, and push throttling all still apply in experimental mode.

---

## Security

The script has been reviewed and has **no high-risk vulnerabilities**. Key safety features and points to be aware of:

**✅ Safe by design**

| Aspect | Description |
|---|---|
| No remote code execution | No `eval` / `new Function` / dynamically loaded external scripts; site data cannot inject code |
| Site session | List and detail pages use same-origin `fetch`. The browser attaches applicable cookies automatically. The script does not read them or copy them to aria2 or MediaCenter. Resume queues on the original domain. |
| Local-only config | Secret/proxy settings are stored via `GM_setValue` **in your own browser**; the source has no hardcoded secrets or personal paths (default secret is empty) |
| Filename sanitization | `\ / : * ? " < > |` and control characters in titles/author names are replaced, preventing path traversal |
| Controlled download sources | Video/image URLs only come from hanime1 or `vdownload.hembed.com` |

**⚠️ Points to be aware of**

| Item | Description |
|---|---|
| `@connect *` is broad | The metadata declares a wildcard `@connect`, though it only actually accesses hanime1, `vdownload.hembed.com`, and local aria2 (`127.0.0.1`). Kept for custom aria2 addresses; risk is minimal, but you can narrow it manually if concerned |
| aria2 secret stored in plaintext | The secret is stored in plaintext in browser local storage, readable only locally. If your machine is shared, consider using no secret or a dedicated token |
| Self-hosted aria2 | The script only parses and pushes tasks; downloading is done by your own aria2 — nothing passes through a third-party server |

> Conclusion: normal risk level for a user-initiated download tool — safe to use.

---

## FAQ

- **aria2 connection failed**: ensure aria2c is running and the URL/secret are correct (default port 6800)
- **No sub-directory**: `/` and `\` in the template both create directories (equivalent, joined in the save-dir style); browser mode cannot create directories and flattens them to "directory - filename" — use aria2 if you need a directory tree
- **Browser handoff** requires [Tampermonkey Browser API mode and download permission](https://www.tampermonkey.net/faq.php?q=Q302). Browser-only mode starts from the original URL, ignores existing chunks and pauses the queue if handoff fails. Stop active chunk transfers before switching and resuming. Manage accepted downloads in the browser (Ctrl+J in Chrome). While the page stays open, the queue waits for completion and retries an explicit network interruption once after two seconds. After navigation, accepted transfers with unknown results are listed separately and are not resubmitted. If navigation interrupted confirmation, check the browser before using Resume. The browser may change filenames.
- **Chunk mode** can be selected explicitly. Automatic mode uses chunks when handoff is unavailable or partial data exists. On same-origin navigation the script refreshes the URL and resumes at the last saved chunk using the selected quality. This requires IndexedDB and Range support. Only chunks keyed by video ID and quality are reused. Older filename-only caches are ignored. The last 30 normal and success log lines are stored locally and cleared on the next load after 30 minutes of inactivity.
- **Existing queue** — New selections in the same mode are deduplicated and appended without resuming paused tasks. Finish the current queue before collecting another author or series. Clearing the queue discards progress and pending metadata.
- **Large files in chunk mode**: the whole video is held in memory before being handed to the browser; for very large files (>1GB) prefer aria2 to avoid high memory use
- **Pushes stopped after navigating**: the queue auto-resumes across pages; if manually stopped, resume via the Tampermonkey menu
- **Batch requests fail while the current video downloads.** Batch jobs request extra list or detail pages. Check the HTTP status in the download log. If Cloudflare requests verification, complete it in the browser. A generic 403 means access was denied. The script reports an IP ban only for [specific Cloudflare error codes](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1006/). For 429, pause and enable throttling before resuming. For 503, try again later. If available, give the site administrator the Ray ID and the time of the error.
- **The player lists quality options but the batch job finds no video source.** Version 1.5.7 reads both the initial `data-src` and the `src` set after player initialization. Refresh the list page after updating. HTTP 403 indicates a separate request denial.
- **Which client makes the request?** The browser uses same-origin `fetch` for batch list and detail pages. The script uses `GM_xmlhttpRequest` for resumable video chunks. Browser-only mode uses `GM_download` to hand the file to the browser. In aria2 mode, the script sends the URL, browser User-Agent and site Referer over RPC. aria2 retrieves the file independently. The script does not forward browser cookies to aria2. The proxy setting applies only to aria2 file transfers. None of these paths calls curl.
- **Worried about rate limiting**: enable push throttling with a 5–10s interval

---

## License

[LICENSE](./LICENSE)
