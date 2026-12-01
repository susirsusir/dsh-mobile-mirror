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
