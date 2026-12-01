# Contributing

Thanks for taking a look. This is a small plugin; keep changes small and verifiable.

## Before you open a PR

1. `node --check index.js client.js lib/*.js` must pass — the project has no build step and
   no runtime dependencies, and it should stay that way (only `node:` built-ins).
2. Test against a real device. Statements like "should work" are not enough for the parts
   that talk to `adb`; paste the command output that proves the behaviour.
3. If you touch the wire format (`DSPM1` framing, scrcpy packet parsing, `/control`
   payloads), update `docs/DETAIL.md` in the same PR — it is the reference for those bytes.

## Manual test recipe

```bash
# host half, on its own port, with debug logging
node -e "import('./index.js').then(({ apply }) => apply(
  { effect: (fn) => fn(), tools: { register: () => () => {} }, logger: console },
  { port: 7808, defaultSerial: process.env.SERIAL }))"

curl -s localhost:7808/health
curl -s "localhost:7808/frame.png?serial=$SERIAL" -o /tmp/f.png && file /tmp/f.png
curl -s "localhost:7808/uitree?serial=$SERIAL" | head -c 300
curl -s -X POST localhost:7808/control -H 'content-type: application/json' \
  -d "{\"serial\":\"$SERIAL\",\"action\":\"arm\",\"ttlMs\":30000}"
```

## Upgrading the bundled scrcpy server

`vendor/scrcpy-server-x.y.jar` is a **pinned** dependency: the wire format we parse is
version-specific, and a bump that is not verified end-to-end silently turns the video
panel black. Treat it like a protocol change, not like a file copy.

Known data point: **1.25 works; 2.4 does not** — 2.4 sends the 1-byte dummy then stalls
before the device-name header, and its option names differ (`raw_video_stream` is unknown
to 1.25). Do not "just bump it".

Checklist:

- [ ] Download the release asset from upstream, not a mirror you cannot verify:
      `https://github.com/Genymobile/scrcpy/releases/download/vx.y/scrcpy-server-vx.y`
- [ ] Record size and `md5` of the downloaded file, name it
      `vendor/scrcpy-server-x.y.jar`, and delete the old jar (do not keep two).
- [ ] Update every place that names the version: `SCRCPY_VERSION = 'x.y'` in
      `lib/video.js` (it is passed as the first argument to `com.genymobile.scrcpy.Server`,
      a mismatch aborts `app_process`), and the `scrcpyJar` filename in `index.js`.
- [ ] Re-verify the stream header by hand, with `DSPM_DEBUG=1`:
      the first bytes must still be `1 dummy + 64 device name + 2×u16 width/height`, then
      12-byte packet headers (`u64 pts/flags` with bit63 = config, bit62 = key, then `u32`
      length) — see `parse()` in `lib/video.js`. If any of that moved, update the parser and
      `docs/DETAIL.md` in the same PR.
- [ ] Decode on a real device: canvas must paint, and after a subscribe-while-running the
      first key frame must still arrive within `KEY_FRESH_MS` semantics (restart path).
- [ ] Update the provenance table in `THIRD-PARTY-NOTICES.md` — version, source URL, size,
      **md5**, and the upstream copyright years if they changed.
- [ ] Grep for the old version string: `grep -rn "<old version>" --include='*.js' --include='*.md' .`
- [ ] Add a `CHANGELOG.md` entry saying what changed and why.

If the new jar adds or changes a licence obligation, update `licenses/` as well.

## Releasing

See [docs/RELEASE.md](docs/RELEASE.md) for the version bump, packaging, GitHub Release, npm and marketplace checklist.

## What is welcome

- Bug reports with `DSPM_DEBUG=1` logs and the device's Android version.
- Performance work on the video path (latency, bandwidth, H.264 fallbacks).
- New *assertion-style* tools. Prefer `wait_*` / `assert_*` shapes over "sleep then look".
- Panel UX fixes (the current picture-in-picture is deliberately minimal).

## What needs discussion first

- Replacing the localhost HTTP bridge with a `ctx.connection` route (see the migration note
  in `docs/DETAIL.md`) — it changes the transport for every panel.
- Bundling another binary: keep the licence story clean, see `THIRD-PARTY-NOTICES.md`.
- Anything that would let the agent bypass the ownership lease.
