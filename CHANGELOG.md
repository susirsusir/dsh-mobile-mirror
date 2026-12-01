# Changelog

All notable changes to this project. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versioning is [SemVer](https://semver.org/).

## [0.2.1] — 2026-12-01

### Fixed
- **New subscribers got no key frame.** scrcpy only sends SPS/PPS + an IDR once when the
  stream opens, so anyone joining a running session received deltas only and the canvas
  stayed black for up to ~12s. The hub now tracks `lastKeyAt`: if the newest key frame is
  older than `KEY_FRESH_MS` (1500ms) the session is restarted to get a clean IDR, otherwise
  the cached key frame is replayed immediately.

### Added
- `phone_lock` tool plus the panel switch that blocks the agent from borrowing control
  (`CONTROL_LOCKED`); locking forces an agent lease back to the human.

## [0.2.0] — 2026-12-01

### Added
- H.264 video channel: scrcpy server 1.25 over `adb forward`, custom framing on `/stream`
  (`k`/`d` + length + pts + Annex-B), decoded with WebCodecs in the panel canvas.
- Assertion tools: `phone_find`, `phone_tap_text`, `phone_wait_for`,
  `phone_assert_visible`, `phone_wait_stable`.
- Input ownership lease: `phone_arm` / `phone_disarm` / `phone_control`, TTL release,
  panel takeover, HTTP 409 for human input while the agent holds the lease.

### Changed
- `/frame.png` PNG polling is now only a fallback for browsers without WebCodecs.

## [0.1.0] — 2026-11-30

### Added
- First skeleton: local bridge on `127.0.0.1:7799`, 8 tools, PNG screen mirroring in a
  `shell.overlay` picture-in-picture window.
