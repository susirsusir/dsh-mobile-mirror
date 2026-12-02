#!/usr/bin/env node
/**
 * Packaging selftest for dsh-mobile-mirror.
 *
 * This is deliberately offline: it checks the things that broke (or would break)
 * a release tarball, without needing adb, a phone, or a running DSH host.
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFile, readdir, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let checks = 0
let failures = 0

function check(condition, label, detail = '') {
  checks += 1
  if (condition) {
    console.log(`  ok   ${label}`)
    return true
  }
  failures += 1
  console.error(`  FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`)
  return false
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
console.log(`selftest ${pkg.name}@${pkg.version}`)

check(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version), 'package.json version is semver', pkg.version)
check(pkg.type === 'module', 'package.json type is module')
check(typeof pkg.dsh?.bundle?.patch === 'string' && await exists(join(root, pkg.dsh.bundle.patch)), 'dsh.bundle.patch points at an existing file', pkg.dsh?.bundle?.patch)

const files = Array.isArray(pkg.files) ? pkg.files : []
check(files.includes('vendor'), 'files whitelist ships vendor/ (scrcpy server)')
check(files.includes('assets'), 'files whitelist ships assets/ (marketplace icon)')
check(files.includes('lib'), 'files whitelist ships lib/')

const jarPath = join(root, 'vendor', 'scrcpy-server-1.25.jar')
const jar = await readFile(jarPath).catch(() => null)
const notice = await readFile(join(root, 'THIRD-PARTY-NOTICES.md'), 'utf8')
const md5 = notice.match(/MD5 `([0-9a-f]{32})`/i)?.[1] ?? ''
const size = Number(notice.match(/Size \/ checksum \| ([\d,]+) bytes/)?.[1]?.replaceAll(',', '') ?? 0)
const actualMd5 = jar === null ? '' : createHash('md5').update(jar).digest('hex')
check(jar !== null, 'vendor/scrcpy-server-1.25.jar exists')
check(jar !== null && size > 0 && jar.byteLength === size, 'vendor jar size matches THIRD-PARTY-NOTICES.md', `${jar?.byteLength ?? 0} vs ${size}`)
check(md5 !== '' && actualMd5 === md5, 'vendor jar md5 matches THIRD-PARTY-NOTICES.md', actualMd5)

const cordis = await readFile(join(root, 'cordis.patch.yml'), 'utf8')
check(cordis.includes(`name: '${pkg.name}'`), 'cordis.patch.yml bundle name matches package name')
check(cordis.includes('id: phone-mirror'), 'cordis.patch.yml keeps the stable plugin id')

const client = await readFile(join(root, 'client.js'), 'utf8')
check(client.includes(`id: '${pkg.name}'`), 'client.js module id matches package name')
check(client.includes(`CLIENT_VERSION = '${pkg.version}'`), 'client.js CLIENT_VERSION matches package version')

const iosPage = await readFile(join(root, 'lib', 'ios.html'), 'utf8').catch(() => '')
const iosModule = await readFile(join(root, 'lib', 'ios.js'), 'utf8').catch(() => '')
check(iosPage.includes('/ios/stream') && iosPage.includes('VideoDecoder'), 'lib/ios.html ships the HEVC viewer')
check(iosModule.includes('queryUsbmuxDevices') && iosModule.includes('IOS_BRIDGE_MISSING'), 'lib/ios.js ships the sidecar manager')
check(client.includes("'page.iosOpen'") && client.includes("'ios'"), 'client.js has the iPhone entry')
check(await exists(join(root, 'docs', 'IOS.md')), 'docs/IOS.md exists')

const index = await readFile(join(root, 'index.js'), 'utf8')
check(index.includes(`'${pkg.name}'`), 'index.js references the package name')
check(index.includes("'vendor', 'scrcpy-server-1.25.jar'"), 'index.js resolves the bundled scrcpy jar')

for (const [lang, file] of [['en', 'en.json'], ['zh', 'zh.json']]) {
  const locale = JSON.parse(await readFile(join(root, 'locale', file), 'utf8'))
  check(typeof locale.meta?.title === 'string' && locale.meta.title.length > 0, `locale/${file} has meta.title`)
  const detail = locale.meta?.detail
  check(typeof detail === 'string' && await exists(join(root, detail)), `locale/${file} detail path exists`, detail)
}

const jsFiles = ['index.js', 'client.js', join('scripts', 'selftest.mjs'), join('scripts', 'build-windows-helper.mjs')]
for (const file of await readdir(join(root, 'lib'))) {
  if (file.endsWith('.js')) jsFiles.push(join('lib', file))
}
for (const file of jsFiles) {
  try {
    execFileSync(process.execPath, ['--check', join(root, file)], { stdio: 'pipe' })
    check(true, `syntax ${file}`)
  } catch (error) {
    check(false, `syntax ${file}`, String(error?.stderr ?? error?.message ?? error).trim().slice(0, 300))
  }
}

const icon = await readFile(join(root, 'assets', 'icon-180.png')).catch(() => null)
const iconOk = icon !== null && icon.subarray(1, 4).toString('ascii') === 'PNG' && icon.readUInt32BE(16) === 180 && icon.readUInt32BE(20) === 180
check(iconOk, 'assets/icon-180.png is a 180x180 PNG')

for (const image of ['docs/media/frame.png']) {
  check(await exists(join(root, image)), `README image exists: ${image}`)
}

// Optional Windows native-window helper. It is committed so npm users do not need
// a .NET toolchain, but every file must be present or Windows window opening breaks.
const helperFiles = [
  ['DshMobileMirror.Window.exe', 10_000],
  ['DshMobileMirror.Window.exe.config', 100],
  ['Microsoft.Web.WebView2.Core.dll', 500_000],
  ['Microsoft.Web.WebView2.WinForms.dll', 30_000],
  ['loaders/x64/WebView2Loader.dll', 150_000],
  ['loaders/arm64/WebView2Loader.dll', 130_000],
  ['loaders/x86/WebView2Loader.dll', 100_000],
]
for (const [file, minimum] of helperFiles) {
  const path = join(root, 'lib', 'window-helper', file)
  const info = await stat(path).catch(() => null)
  check(info !== null && info.size >= minimum, `Windows helper ships ${file}`, info === null ? 'missing' : `${info.size} bytes`)
}

const helperExe = await readFile(join(root, 'lib', 'window-helper', 'DshMobileMirror.Window.exe')).catch(() => null)
check(helperExe !== null && helperExe.subarray(0, 2).toString('ascii') === 'MZ', 'Windows helper exe is a PE image')
const helperLoader = await readFile(join(root, 'lib', 'window-helper', 'loaders', 'x64', 'WebView2Loader.dll')).catch(() => null)
check(helperLoader !== null && helperLoader.subarray(0, 2).toString('ascii') === 'MZ', 'x64 WebView2 loader is a PE image')
check(pkg.scripts?.['build:windows'] === 'node scripts/build-windows-helper.mjs', 'package.json has build:windows script')
check(pkg.scripts?.['test:stream'] === 'node scripts/stream-selftest.mjs', 'package.json has test:stream script')

if (failures > 0) {
  console.error(`\nselftest failed: ${failures}/${checks} checks`)
  process.exit(1)
}
console.log(`\nselftest passed: ${checks} checks`)
