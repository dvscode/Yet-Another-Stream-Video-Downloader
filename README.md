# Stream Saver – video detector & downloader (Chrome, Manifest V3)

Detects the videos on the current page and saves them to your computer. The toolbar badge shows how many were found; click the icon to see them.

## Install

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. **Load unpacked** → select this folder (`video-downloader-extension`)
4. Pin the extension, open a page with a video, **press play**, then click the icon.

Streams are detected as the player requests them, so start playback first. Pages that were already open when you installed the extension need a reload to be seen.

## What it can download

| Source | Support |
|---|---|
| Direct files (`.mp4`, `.webm`, `.mov`, `.mkv`, …) | ✅ saved as-is, byte-identical |
| HLS (`.m3u8`) – MPEG-TS | ✅ converted to a regular `.mp4` (or raw `.ts`, see settings) |
| HLS – fMP4 / CMAF, incl. byte-range playlists | ✅ saved as `.mp4` |
| HLS with AES-128 encryption (the key is in the playlist) | ✅ decrypted |
| HLS master playlists | ✅ pick the quality in the popup |
| HLS with a separate audio track | ✅ video and audio merged into **one** `.mp4` (see below) |
| DASH (`.mpd`) – on-demand (VOD) manifests | ✅ pick the video quality (and audio track if there are several); video and audio merged into **one** `.mp4` |
| DASH – live manifests | ⚠️ only if they list their segments with a timeline; saves what is listed at that moment (see below) |
| `blob:` / MediaSource players | ❌ detected and labelled; there is no file to fetch from the page (look for the real HLS/MP4/DASH URL in the list) |
| DRM (Widevine, FairPlay, PlayReady, SAMPLE-AES) | ❌ flagged as DRM-protected and not downloaded. The extension does not try to get around it |
| Live streams | ⚠️ saves the segments that are listed at that moment; it doesn't keep recording |

Only download content you have the right to save.

### DASH
- The manifest is parsed in the extension (`SegmentTemplate` with `$Number$` / `$Time$` / `$Bandwidth$` / `$RepresentationID$` and timelines, `SegmentList`, `SegmentBase` / single-file `BaseURL`).
- The popup lists every video representation (resolution · codec · bitrate) and, when a manifest offers several, the audio tracks (language). H.264 is preferred over HEVC/VP9/AV1 at equal resolution because it plays everywhere.
- A manifest with several periods (e.g. ads spliced between content) saves its **longest** period, which is normally the main content.
- Not supported: manifests with `ContentProtection` (DRM, see above), and live manifests that generate segment numbers from the clock instead of listing them.

### One file or two
Video and audio usually arrive as separate streams (all DASH, and some HLS). When both are fragmented MP4 the extension joins them into one `Name.mp4` **without re-encoding** (`lib/fmp4.js`): it rebuilds the header with both tracks and interleaves the fragments by timestamp.

If the streams can't be joined (for example WebM video, or a stream the merger doesn't understand) it saves `Name.<ext>` and `Name (audio).<ext>` instead. Merge them yourself with:

```bash
ffmpeg -i "Name.mp4" -i "Name (audio).mp4" -c copy "Name merged.mp4"
```

### Output notes
- TS→MP4 conversion uses the bundled [mux.js](https://github.com/videojs/mux.js) (Apache-2.0). HLS and DASH downloads are written as *fragmented* MP4. It plays in Chrome, VLC, QuickTime and most editors. If a tool insists on a classic MP4: `ffmpeg -i in.mp4 -c copy out.mp4`.
- If conversion fails (e.g. HEVC in TS), the untouched `.ts` is saved instead.
- Files are saved to your normal Downloads folder.
- The yt-dlp button on each card copies a ready-made command, if you prefer the command line.

## How it works

- **Detection** – `background.js` watches response headers with `webRequest` (content type / extension → file, HLS, DASH) and a content script (`content.js`) reports `<video>` elements, including ones in iframes and shadow DOM. Segments, ads-sized files and variant playlists of a master you already see are filtered out.
- **Direct files** go to `chrome.downloads`, so the browser streams them to disk with its normal progress and resume.
- **HLS and DASH** are downloaded by an offscreen document (`offscreen.js`): playlists/manifests are parsed (`lib/hls.js`, `lib/dash.js`), segments are fetched 6 at a time with retries, decrypted with WebCrypto where needed, assembled into a Blob (disk-backed, so long videos don't fill memory), merged if video and audio are separate, and handed to `chrome.downloads`.
- **Hotlink protection** – many CDNs reject requests without the page's `Referer`. While a job runs, a temporary `declarativeNetRequest` rule adds the page's Referer/Origin to the extension's own requests. `chrome.downloads` requests can't be modified that way, so if the browser's download is refused with 401/403 the extension retries through the offscreen fetch.

## Why it asks for "all websites"

`<all_urls>` is needed to see media requests on any site and to fetch streams from CDN domains you can't know in advance. Nothing is sent anywhere: there is no server, analytics or remote code. The only network requests are the ones that fetch the video itself.

## Settings (popup footer)
- **Convert HLS to MP4** – on by default; off saves raw `.ts`.
- **Hide files under N KB** – direct files smaller than this (tracking pixels, tiny ads) are hidden. Videos found in a `<video>` tag are never hidden.

## Files

```
manifest.json      MV3 manifest
background.js      service worker: detection, per-tab list, jobs, header rules
content.js         <video> scanner (all frames)
popup.html/css/js  UI
offscreen.html/js  HLS/DASH/file downloader (needs DOM Blob APIs)
lib/hls.js         HLS playlist parser (pure, no extension APIs)
lib/dash.js        DASH manifest (MPD) parser and segment-list builder (pure)
lib/xml.js         small XML parser (service workers have no DOMParser)
lib/fmp4.js        merges a video and an audio fragmented MP4 into one file
lib/util.js        classification, naming, formatting
lib/mux-mp4.min.js mux.js 6.3.0 MP4 transmuxer (vendored, see mux.js.LICENSE)
```

## Troubleshooting
- **Nothing is listed** – press play first, then reopen the popup; use ↻ to rescan the page.
- **Only a BLOB entry** – the player uses MediaSource. Reload the page with the popup open and start playback; the underlying `.m3u8`/`.mpd`/`.mp4` request usually shows up as its own entry.
- **"DRM-protected"** – the stream is encrypted with a license-based scheme and can't be saved.
- **"No downloadable video or audio streams"** – the manifest has no tracks this extension can read (for example an empty or ad-only period).
- **DASH saved as two files** – the video is WebM or the fragments use a layout the merger doesn't handle; use the ffmpeg command above.
- **HTTP 403/404 mid-download** – the stream's tokens expired. Reload the page and download again.
