#!/usr/bin/env node
/**
 * Offline checks for the iOS entry points.
 *
 * No iPhone or sidecar is needed: the manager's missing-bridge path and the
 * `/ios` routes are exercised with a fake provider. Real HEVC/HID behavior is
 * device-dependent and documented as unverified.
 */
import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startPanelServer } from '../lib/server.js'
import { createIosManager, resolveBridge } from '../lib/ios.js'
import { resolveAdb } from '../lib/adb.js'

const missing = resolveBridge({ bridgePath: '/definitely/not/here.py' })
assert.equal(missing.configured, false, 'missing sidecar is reported as unconfigured')

const manager = createIosManager({ bridgePath: '/definitely/not/here.py' })
await assert.rejects(
  () => manager.open('FAKE-UDID'),
  (error) => error.code === 'IOS_BRIDGE_MISSING',
  'opening without a sidecar throws IOS_BRIDGE_MISSING',
)

// A sidecar that reports a trust failure must surface an actionable hint.
const temp = await mkdtemp(join(tmpdir(), 'dsh-ios-selftest-'))
try {
  const failing = join(temp, 'fake-ios-bridge')
  await writeFile(failing, '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ type: "error", message: "The user refused to trust this computer." }) + "\\n")\nsetTimeout(() => process.exit(1), 30)\n')
  await chmod(failing, 0o755)
  const failingManager = createIosManager({ bridgePath: failing })
  await assert.rejects(
    () => failingManager.open('FAKE-UDID'),
    (error) => error.code === 'IOS_START_FAILED' && /信任/.test(error.details?.hint || ''),
    'trust failures include a Chinese hint',
  )

  const oldIos = join(temp, 'old-ios-bridge')
  await writeFile(oldIos, '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ type: "error", message: "iOS 18.2 is not supported; CoreDevice requires iOS 27 or newer." }) + "\\n")\nsetTimeout(() => process.exit(1), 30)\n')
  await chmod(oldIos, 0o755)
  const oldManager = createIosManager({ bridgePath: oldIos })
  await assert.rejects(
    () => oldManager.open('FAKE-UDID'),
    (error) => /iOS 27/.test(error.details?.hint || ''),
    'unsupported iOS versions include an iOS 27 hint',
  )
} finally {
  await rm(temp, { recursive: true, force: true })
}

const fakeIos = {
  bridgeInfo: () => ({ configured: true, path: '/fake/ios_bridge.py', error: '', hint: '' }),
  devices: async () => ({
    ok: true,
    error: '',
    devices: [{ serial: 'FAKE-UDID', connection: 'usb' }],
  }),
  status: (serial) => ({ serial, open: true, status: 'running', bridge: { configured: true } }),
  codec: (serial) => ({ codec: 'hvc1.1.6.L93.B0', description: 'AA==', display: { width: 390, height: 844, rotation: 0 }, serial }),
  stream: async () => { throw new Error('not used') },
  touch: async () => {},
  key: async () => {},
  button: async () => {},
  rotate: async () => {},
  pli: async () => {},
  close: async () => ({ ok: true, closed: true }),
}

let opened = null
const server = await startPanelServer({
  adb: resolveAdb(''),
  port: 0,
  frameIntervalMs: 200,
  defaultSerial: '',
  ios: fakeIos,
  openWindow: async (serial, url) => { opened = { serial, url }; return { ok: true, pid: 1 } },
})

try {
  const devices = await (await fetch(`http://127.0.0.1:${server.port}/ios/devices`)).json()
  assert.deepEqual(devices.devices, [{ serial: 'FAKE-UDID', connection: 'usb', platform: 'ios', model: 'iPhone', state: 'device' }])
  assert.equal(devices.bridge.configured, true)

  const page = await fetch(`http://127.0.0.1:${server.port}/ios`)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /iPhone 镜像/)

  const codec = await (await fetch(`http://127.0.0.1:${server.port}/ios/codec?serial=FAKE-UDID`)).json()
  assert.equal(codec.codec, 'hvc1.1.6.L93.B0')

  const status = await (await fetch(`http://127.0.0.1:${server.port}/ios/status?serial=FAKE-UDID`)).json()
  assert.equal(status.open, true)

  const openedResponse = await (await fetch(`http://127.0.0.1:${server.port}/window/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ serial: 'FAKE-UDID', platform: 'ios' }),
  })).json()
  assert.equal(openedResponse.ok, true)
  assert.match(opened.url, /\/ios\?serial=FAKE-UDID/)

} finally {
  await server.close()
}

console.log('ios selftest passed')
