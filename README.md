# Drive View-Only PDF Saver

![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Version](https://img.shields.io/badge/version-1.0.0-brightgreen.svg)
![Dependencies: none](https://img.shields.io/badge/dependencies-none-lightgrey.svg)

Save the pages of a view-only Google Drive PDF as one PDF file — **lossless**, **no dependencies**, one script.

It collects the page images that Drive's viewer has already loaded in your browser and assembles them into a PDF, keeping every pixel exactly as Drive sent it.

![The Drive PDF Saver panel](docs/panel.png)

<sub>The panel, shown on a test document.</sub>

## Features

- **Lossless output.** JPEG pages — and most PNG pages — are embedded byte-for-byte, with no re-encoding. Everything else is decoded and stored as lossless pixels.
- **Live panel.** Shows how many pages are loaded, their real pixel size and format, and updates while you scroll. It also warns if the viewer's own page counter says some pages are still missing.
- **Page range and file name.** Save everything or just `1-5, 8, 12-`.
- **Handles big documents.** With *Ask where to save*, the PDF is streamed straight to disk page by page instead of piling up in memory (Chromium browsers).
- **Cancel any time.** Cancelling discards the partial file.
- **Resilient.** An unreadable page is skipped and reported instead of aborting the whole run.
- **Movable panel.** Drag it away from Drive's own controls; minimize it to a small button.
- **No external code.** No jsPDF, no CDN, no network requests of its own. Nothing leaves your browser.

## Install

### Option A — userscript (recommended)

1. Install a userscript manager such as [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/).
2. Open the script and let the manager install it:
   **[drive-pdf-saver.user.js](https://raw.githubusercontent.com/seambhai/drive-view-only-pdf-saver/main/drive-pdf-saver.user.js)**
3. Updates arrive through your userscript manager.

> Recent Chrome versions may require switching on **Allow User Scripts** for the extension (`chrome://extensions` → your userscript manager → *Details*).

### Option B — one-off, from the console

1. Open [`drive-pdf-saver.user.js`](drive-pdf-saver.user.js), click **Copy raw file**.
2. On the Drive viewer tab press `F12` → **Console**.
3. Chrome/Edge: type `allow pasting` and press Enter. Then paste the script and press Enter.

Console mode works, but it can't always read the original image bytes (see [Troubleshooting](#troubleshooting)); the result is still lossless, just a bigger file.

## Use it

1. Open the PDF in Drive's viewer in its **own tab**: in Drive, open the file → **⋮ → Open in new window**.
2. For the sharpest pages, zoom in first (the viewer's zoom and/or `Ctrl` + `+`), **reload**, and scroll through the **whole** document so every page loads. No auto-scroll is included on purpose — you stay in control.
3. Click the small **PDF** button (bottom-right) to open the panel.
4. Check the numbers: page count, `Source: … px`, format. Press **Rescan** after loading more pages.
5. Optionally set the file name and a page range.
6. Click **Save PDF**.

## Getting the best quality

A PDF can't be sharper than the images Drive sends, and in practice Drive sizes those images for your current zoom and screen density. So:

1. Zoom in one step, reload, scroll through every page, **Rescan**.
2. Look at the `Source: W × H px` line in the panel.
3. Repeat until the width stops growing, or is more than you need. The step before is your setting.

For an ordinary text document, around 2000–2500 px of page width is already roughly 250–300 dpi at A4/Letter size. Higher zoom mostly makes the file larger. For slides, scans or small print, go higher.

## What is stored in the PDF

| Source image | What the script does |
| --- | --- |
| JPEG (baseline, progressive, gray or RGB) | Embedded **as-is** — byte-identical |
| PNG (8-bit RGB, gray, or palette; not interlaced; no transparency or colour profile) | Embedded **as-is** — the original compressed data is reused |
| Anything else (WebP, PNG with transparency, 16-bit, interlaced, …) | Decoded in your browser and stored **losslessly**: Flate with PNG-style row filters. Pages that are pure gray are stored as gray; transparency is kept as a soft mask |

Tick **Uncompressed pixels** to skip even lossless compression for the third row. The pixels are identical, but the file gets much larger.

## Options

| Option | Meaning |
| --- | --- |
| **Ask where to save (streams to disk)** | Pick the destination file and write it page by page. Best for big files. Chromium browsers only; elsewhere the PDF is downloaded normally. |
| **Native pixel page size** | Off (default): pages are scaled to an A4-like size, same pixels. On: 1 px = 0.75 pt. |
| **Uncompressed pixels** | See above. |

Defaults can be changed at the top of the script:

```js
const CONFIG = {
  autoOpen: false,     // true = open the panel immediately; false = small "PDF" button
  minSide: 200,        // ignore blob images smaller than this many px (icons, avatars)
  a4LongSidePt: 842,   // normalised page long side in points (A4 = 842)
  maxPagePt: 14400,    // PDF viewers choke on pages larger than 200 inches
  debounceMs: 400,     // delay before re-scanning after the page changes
};
```

## Troubleshooting

**"0 pages detected".** Scroll through the document so its pages load, then press **Rescan**. Make sure you are on the viewer's own tab (**Open in new window**). If Drive changes its viewer, the script may need an update — please open an issue.

**"Viewer page counter: N – x not loaded yet?"** Some pages haven't loaded. Scroll slowly to the end, wait a moment, press **Rescan**. (The counter is read from the viewer's text on a best-effort basis.)

**Pages look soft.** Zoom in further, reload, scroll through every page and check that `Source:` shows a larger size.

**Format shows `UNKNOWN`.** The script couldn't read the original image bytes — typically console mode on a page whose security policy blocks reading `blob:` URLs. It then decodes each picture from the page instead: still lossless, but the file is larger. Installing it as a userscript avoids this, because it starts before Drive's own code and can remember the original bytes.

**"Skipped unreadable page(s)".** A page couldn't be read (for example, too large for the browser's canvas). Zoom out one step and try again.

**The file is huge.** Keep **Ask where to save** ticked. Lower the zoom one step, or leave **Uncompressed pixels** off.

**Text isn't selectable.** The output is an image-only PDF. Run it through an OCR tool (for example OCRmyPDF or Adobe Acrobat) if you need searchable text.

**Firefox / Safari.** Should work for saving (they need a recent version for `CompressionStream`) but have no *Ask where to save*; the PDF downloads normally. Development and automated tests use Chromium.

## How it works

1. Finds the `<img>` elements with `blob:` URLs that Drive's viewer created for each page.
2. Recovers each image's original bytes: remembered when the page created the blob (userscript), else read back from the blob URL, else decoded from the picture on screen.
3. JPEG and simple PNG data go into the PDF untouched. Anything else is decoded through a canvas and stored losslessly.
4. A small built-in PDF writer produces the file — one full-page image per page.

## Status

Verified on simulated viewer pages in Chromium: JPEG pages come out byte-identical, every other page pixel-exact, also under a strict Content-Security-Policy, and when streaming to disk or cancelling. Google can change Drive's viewer at any time; if something stops working, please [open an issue](https://github.com/seambhai/drive-view-only-pdf-saver/issues).

## Responsible use

"View only" is the file owner's choice. Use this tool only for files you own, have permission to copy, or are otherwise legally entitled to save. You are responsible for how you use it. It is provided as is, without warranty (see [LICENSE](LICENSE)).

## Credits

Inspired by [zavierferodova/Google-Drive-View-Only-PDF-Script-Downloader](https://github.com/zavierferodova/Google-Drive-View-Only-PDF-Script-Downloader) and the projects it builds on: [mhsohan/How-to-download-protected-view-only-files-from-google-drive-](https://github.com/mhsohan/How-to-download-protected-view-only-files-from-google-drive-) and [zeltox/Google-Drive-PDF-Downloader](https://github.com/zeltox/Google-Drive-PDF-Downloader). This is an independent rewrite with its own PDF writer.

## License

[MIT](LICENSE) © 2026 seambhai — you're free to use, modify and share it; just keep the copyright notice.
