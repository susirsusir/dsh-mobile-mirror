#!/usr/bin/env node
/**
 * Build the optional Windows native-window helper and copy it into lib/window-helper.
 *
 * Requires the .NET SDK (8.x is enough to compile net48 with the reference assemblies
 * package) and network access on the first restore. The output is committed so users
 * do not need a Windows toolchain, only the WebView2 Runtime that ships with Edge.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const project = join(root, 'windows', 'DshMobileMirror.Window', 'DshMobileMirror.Window.csproj')
const output = join(root, 'windows', 'DshMobileMirror.Window', 'bin', 'Release', 'net48')
const helper = join(root, 'lib', 'window-helper')

function findDotnet() {
  if (process.env.DOTNET) return process.env.DOTNET
  const local = join(homedir(), '.dotnet', process.platform === 'win32' ? 'dotnet.exe' : 'dotnet')
  return existsSync(local) ? local : 'dotnet'
}

const dotnet = findDotnet()
console.log(`dotnet: ${dotnet}`)
const build = spawnSync(dotnet, ['build', project, '-c', 'Release', '-v', 'minimal'], {
  stdio: 'inherit',
  windowsHide: true,
})
if (build.status !== 0) process.exit(build.status ?? 1)

const files = [
  ['DshMobileMirror.Window.exe', 'DshMobileMirror.Window.exe'],
  ['DshMobileMirror.Window.exe.config', 'DshMobileMirror.Window.exe.config'],
  ['Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.Core.dll'],
  ['Microsoft.Web.WebView2.WinForms.dll', 'Microsoft.Web.WebView2.WinForms.dll'],
  ['runtimes/win-x64/native/WebView2Loader.dll', 'loaders/x64/WebView2Loader.dll'],
  ['runtimes/win-arm64/native/WebView2Loader.dll', 'loaders/arm64/WebView2Loader.dll'],
  ['runtimes/win-x86/native/WebView2Loader.dll', 'loaders/x86/WebView2Loader.dll'],
]

for (const [from, to] of files) {
  const source = join(output, from)
  const target = join(helper, to)
  if (!existsSync(source)) {
    console.error(`missing build output: ${source}`)
    process.exit(1)
  }
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(source, target)
  console.log(`  ${to}  ${statSync(target).size} bytes`)
}

console.log(`helper written to ${helper}`)