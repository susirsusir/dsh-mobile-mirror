# Third-party notices

This project bundles third-party binaries: the scrcpy server jar and the
Microsoft WebView2 SDK used by the optional Windows helper. Everything else in
the repository is original code written for this plugin.

## scrcpy server (`vendor/scrcpy-server-1.25.jar`)

| | |
| --- | --- |
| Upstream project | scrcpy — https://github.com/Genymobile/scrcpy |
| Version | 1.25 |
| Upstream file | `scrcpy-server-v1.25` release asset for tag `v1.25` |
| Source URL | https://github.com/Genymobile/scrcpy/releases/download/v1.25/scrcpy-server-v1.25 |
| License | Apache License 2.0 (see [`licenses/Apache-2.0.txt`](licenses/Apache-2.0.txt)) |
| Copyright | Copyright (C) 2018 Genymobile, Copyright (C) 2018-2021 Romain Vimont |
| Size / checksum | 42,151 bytes, MD5 `f636d4bacae28c10943e44266bebc967` |
| Modifications | none — byte-identical to the upstream release asset |

### Why it is bundled

The plugin streams the phone screen as H.264. Android's own `screenrecord` is
blocked by SELinux on some OEM builds (verified on Android 11), so the
plugin runs the scrcpy server instead: it is pushed to
`/data/local/tmp/scrcpy-server.jar` and executed with

```
CLASSPATH=/data/local/tmp/scrcpy-server.jar app_process / com.genymobile.scrcpy.Server 1.25 ...
```

Because scrcpy's server deletes its own jar after starting, the plugin re-pushes
it whenever the checksum on the device no longer matches (see
`ensureDeviceJar` in `lib/video.js`). Shipping the jar inside the package keeps
the plugin usable offline and pins the exact server build the wire format was
verified against.

### License compliance

The scrcpy server is distributed under the Apache License, Version 2.0. A copy
of the license text is included at `licenses/Apache-2.0.txt`. The jar is
unmodified; if you patch or rebuild it, you must also comply with the Apache
License 2.0 requirements for modified files (retain notices, state changes).


## Microsoft WebView2 SDK (`lib/window-helper/`)

| | |
| --- | --- |
| Upstream project | Microsoft Edge WebView2 — https://learn.microsoft.com/microsoft-edge/webview2/ |
| Version | 1.0.2903.40 |
| Files | `Microsoft.Web.WebView2.Core.dll`, `Microsoft.Web.WebView2.WinForms.dll`, `loaders/{x64,arm64,x86}/WebView2Loader.dll` |
| License | BSD-3-Clause-style Microsoft license (see [`licenses/WebView2-LICENSE.txt`](licenses/WebView2-LICENSE.txt)) |
| Notices | see [`licenses/WebView2-NOTICE.txt`](licenses/WebView2-NOTICE.txt) |
| Modifications | none — binaries copied from the NuGet package |

The WebView2 SDK is used only by the optional Windows native-window helper.
The end user's machine still needs the Microsoft Edge WebView2 Runtime, which
is installed by Windows 10/11 and Edge; the plugin probes for it and falls back
to an Edge `--app` window when it is missing.

## Development-time references (not bundled)

- `scrcpy` documentation for the video stream framing used by
  `lib/video.js` (1-byte dummy, 64-byte device name, 2×u16 dimensions, then
  12-byte packet headers with config/key flags).
- Android `uiautomator dump`, `input`, `screencap`, `dumpsys` are part of the
  Android platform (Apache License 2.0) and are invoked as external commands;
  no Android code is copied into this repository.
