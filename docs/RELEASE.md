# 发版手册

这个项目同时有 **DSH 插件包**、**GitHub Release 资产** 和 **npm 包** 三条发布出口。一次发版要把三处对齐；插件市场的条目已经存在时，不需要每次改 PR。

当前版本 **0.10.0**，仓库 `susirsusir/dsh-mobile-mirror`，npm 包 `dsh-mobile-mirror`。

```text
改代码 / 文档
  → 更新 CHANGELOG
  → 抬版本号（package.json / client.js / lib/mirror.html / README）
  → npm run test:protocol
  → npm run test:stream
  → npm run test:ios
npm run selftest
  → npm pack 并记下 sha256
  → commit + annotated tag
  → push main + tag
  → GitHub Release + 上传 dsh-mobile-mirror.tgz
  → 验证 latest 下载与包内版本
  → npm publish
  → 等市场索引重建
```

## 0. 什么时候需要发版

市场按 GitHub 的**最高 tag** 解析版本；“改了东西但没打 tag”在市场看来等于没发。

| 改动 | 是否发版 |
| --- | --- |
| `index.js`、`client.js`、`lib/*.js`、`lib/mirror.html`、`lib/window.jxa`、`locale/*.json`、`cordis.patch.yml` | 是 |
| 新增或修改要进包的文件（`vendor/`、`assets/`、`scripts/`、`docs/media/`） | 是 |
| 只改仓库 README 的措辞，且不影响包内其他文件 | 可以只推 `main`；npm 页面上的 README 会等下次发版才更新 |
| 改了 `package.json` 的 `version` 本身 | 是，必须打同名 tag，并同步发 npm |

版本号按 SemVer：修 bug 抬 patch（`0.5.1 → 0.5.2`），新增配置项 / 行为变化抬 minor（`0.5.1 → 0.6.0`）。已发布的 npm 版本不可修改，内容不对就抬版本重发。

## 1. 先写 CHANGELOG

本项目只维护一份中文 `CHANGELOG.md`，格式沿用 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，条目按 `Added` / `Changed` / `Fixed` / `Removed` 归类。

- 开发中的改动先写在 `## [Unreleased]` 下；
- 发版时把 `## [Unreleased]` 改成 `## [<版本>] — <YYYY-MM-DD>`，并在最上面补一个新的空 `## [Unreleased]`；
- 历史条目只追加，不改写；
- 条目说清“以前怎样、现在怎样”，不要只写“优化了体验”。

`CHANGELOG.md` 在 `files` 白名单里，会随包发布。

## 2. 抬版本号，并检查 `files`

```bash
cd /Users/suzhanfeng/demo/dsh-phone-mirror
```

版本号出现在四个地方，必须一起改：

| 文件 | 位置 |
| --- | --- |
| `package.json` | `version` |
| `client.js` | `CLIENT_VERSION` |
| `lib/mirror.html` | `debug` 对象里的 `clientVersion` |
| `README.md` | 开头的 `> Status: ...` |

用 grep 确认没有漏：

```bash
grep -rn "0\.5\.1" --include='*.js' --include='*.html' --include='*.json' --include='*.md' .
```

`files` 是**白名单**，没列进去的文件不会进 tarball。当前必须包含：

```text
index.js  client.js  lib  vendor  assets  scripts  cordis.patch.yml
locale/*.json  docs  icon.svg  README.md  LICENSE
THIRD-PARTY-NOTICES.md  licenses  CHANGELOG.md  CONTRIBUTING.md
```

新增素材时同步加进 `files`，尤其是：

- `vendor/scrcpy-server-1.25.jar` —— 缺了它装上后拉不到流（0.5.0 的教训）；
- `scripts/selftest.mjs` —— 缺了它安装后 `npm run selftest` 跑不起来（0.5.1 的教训）；
- `assets/icon-180.png` —— 市场卡片图标；
- `docs/media/frame.png` —— README 里的截图。

## 3. 自检

```bash
npm run test:ios
npm run selftest
```

它会做 29 项离线检查：版本号是 SemVer、`type: module`、`dsh.bundle.patch` 存在、`files` 含 `vendor`/`assets`/`lib`、scrcpy jar 的大小与 MD5、bundle 名与包名一致、`client.js` 的 id 与 `CLIENT_VERSION`、locale 详情路径、所有 JS 的 `node --check`、图标尺寸、README 图片存在。

输出末尾必须是：

```text
selftest passed: 48 checks
```

**本项目没有 `canary`。** 这个插件不往 DSH 会话里写事件，`canary` 那套“扫描会话日志”在这里不适用；不要为了对齐别的项目临时造一个。如果以后新增了写会话事件的功能，再补。

`selftest` 必须全绿再打包。

## 4. 打包并核对

```bash
rm -f dsh-mobile-mirror-<版本>.tgz
npm pack
tar -tzf dsh-mobile-mirror-<版本>.tgz
```

确认关键文件都在：

- `package/index.js`、`package/client.js`
- `package/lib/`（尤其 `mirror.html`、`window.jxa`、`video.js`、`server.js`）
- `package/vendor/scrcpy-server-1.25.jar`
- `package/scripts/selftest.mjs`
- `package/assets/icon-180.png`
- `package/docs/media/frame.png`
- `package/docs/RELEASE.md`
- `package/locale/en.json`、`package/locale/zh.json`

记下大小和 sha256，第 10 节要用：

```bash
stat -f%z dsh-mobile-mirror-<版本>.tgz        # macOS；Linux 用 stat -c%s
shasum -a 256 dsh-mobile-mirror-<版本>.tgz    # Linux 用 sha256sum
```

打包产物不入库。`.gitignore` 已忽略 `*.tgz`；仍然建议 `git status` 确认没有误加。

## 5. 提交

一个版本一个提交，提交信息用 Conventional Commits 带 scope，标题写清“做什么”，不要只写版本号：

```bash
git add -A
git commit -m "chore(release): 0.5.2"
```

功能改动本身用 `feat(scope): ...`、修复用 `fix(scope): ...`；发版提交只负责版本、CHANGELOG 和打包相关文件。

## 6. 打 tag

```bash
git tag -a v<版本> -m "<版本>: <一句话说明>"
```

必须是**附注 tag**（`-a`），tag 名带 `v` 前缀，且与 `package.json` 的 `version` 完全一致。市场、`releases/latest` 和 npm 的版本对账都靠它。

## 7. 推送

```bash
git push origin main
git push origin v<版本>
```

到 GitHub 经常出现 `Empty reply from server` / `Proxy CONNECT aborted` / `SSL connection timeout`，用重试循环，不要改远端配置：

```bash
for i in 1 2 3 4; do
  git push -q origin main && git push -q origin v<版本> && { echo "pushed on attempt $i"; break; }
  echo "attempt $i failed"; sleep 4
done
```

推完确认远端 tag 存在，再建 Release（Release 指向不存在的 tag 会 404）：

```bash
git ls-remote --tags origin | grep "v<版本>$"
```

## 8. 建 GitHub Release

本机没有 `gh` CLI，也没有 `GITHUB_TOKEN`；凭证在 `~/.git-credentials`（`github.com`，用户 `susirsusir`）。取出来用，**不要打印、不要提交**：

```bash
TOK=$(python3 -c "
import re, os
for line in open(os.path.expanduser('~/.git-credentials')):
    m = re.match(r'https://([^:]+):([^@]+)@github\.com', line.strip())
    if m: print(m.group(2)); break
")
```

```bash
cat > /tmp/rel.json <<'JSON'
{
  "tag_name": "v<版本>",
  "name": "<版本> — <标题>",
  "body": "- 变化一\n- 变化二\n\n升级只需重启 DSH。",
  "draft": false,
  "prerelease": false
}
JSON

curl -sS -X POST -H "Authorization: token $TOK" \
  -H "Accept: application/vnd.github+json" \
  -d @/tmp/rel.json \
  https://api.github.com/repos/susirsusir/dsh-mobile-mirror/releases
```

把返回的 `id` 记下来。发行说明写“相对上一个版本”的差异；纯打包变化就明说“只有打包变化，运行时代码未改”，不要把补丁版说成大功能。

## 9. 上传资产

资产名**必须是 `dsh-mobile-mirror.tgz`，不带版本号**。插件市场的 `tarball:` 指向：

```text
https://github.com/susirsusir/dsh-mobile-mirror/releases/latest/download/dsh-mobile-mirror.tgz
```

`latest/download/` 只解析最新 tag，文件名按字面取；带版本号的话，下次发版这个 URL 立刻 404。

```bash
REL=<上一步的 id>
curl -sS -X POST -H "Authorization: token $TOK" \
  -H "Content-Type: application/gzip" \
  --data-binary @dsh-mobile-mirror-<版本>.tgz \
  "https://uploads.github.com/repos/susirsusir/dsh-mobile-mirror/releases/$REL/assets?name=dsh-mobile-mirror.tgz"
```

返回里应是 `"name": "dsh-mobile-mirror.tgz"`、`"state": "uploaded"`，且 `size` 与本地一致。

## 10. 验证 GitHub 侧

三件事都对上才算发完：

```bash
# 1) 最新下载地址活着，且是刚发的那份
curl -sSL -o /tmp/dsh-mobile-mirror.tgz -w '%{http_code} %{size_download}\n' \
  https://github.com/susirsusir/dsh-mobile-mirror/releases/latest/download/dsh-mobile-mirror.tgz
shasum -a 256 /tmp/dsh-mobile-mirror.tgz | cut -c1-24

# 2) 包里的版本号是对的
tar -xzOf /tmp/dsh-mobile-mirror.tgz package/package.json \
  | python3 -c "import json,sys;print(json.load(sys.stdin)['version'])"

# 3) 远端 tag 在了
git ls-remote --tags origin | grep "v<版本>$"
```

sha256 前缀与第 4 节一致、包内 `version` 等于目标版本，即可。

## 11. 发 npm

npm 包已经存在：`dsh-mobile-mirror`，账号 `susirsusir`。用户可以用
`plugin_manager install_bundle target=dsh-mobile-mirror` 按包名安装，所以 **GitHub 发版后要同步发 npm**，否则按包名装到的是旧版本。

```bash
npm whoami                      # 应为 susirsusir
npm publish --dry-run           # 先看将进包的文件，确认 vendor/assets/scripts 都在
npm publish --access public
```

`npm publish` 读 `package.json` 的 `version`，不需要再指定。顺序很重要：必须在第 2 节改完 `files`、第 4 节 `npm pack` 核对之后。

### 当前 npm 认证方式

本机 `~/.npmrc`（权限 `600`）里放的是 granular token：

- 名称 `dsh-publish-2026-12`
- 勾选 **Bypass 2FA**，发布不需要动态码
- 有效期到 **2027-01-30**

如果出现：

| 错误 | 含义 | 处理 |
| --- | --- | --- |
| `E401 Unauthorized` | token 过期或被撤销 | 到 npm 网站重新生成，`npm config set //registry.npmjs.org/:_authToken <token>` |
| `EOTP ... requires a one-time password` | 当前 token 没有 bypass 2FA | 生成带 **Bypass 2FA** 的 token；普通 Publish token 不够 |

按 npm 政策，**2027 年 1 月起 bypass-2FA token 会失去直接发布能力**；到时要切到 Trusted Publishing 或 staged publishing。[政策说明](https://github.blog/changelog/2026-07-31-restricting-npm-bypass-2fa-granular-access-tokens/)

### 发布后验证

```bash
npm view dsh-mobile-mirror version dist-tags dist.tarball dist.shasum

cd /tmp
npm pack dsh-mobile-mirror@<版本> --prefer-online
tar -tzf dsh-mobile-mirror-<版本>.tgz | grep -E 'vendor/scrcpy|scripts/selftest|docs/RELEASE'
```

`npm view` 的 `version` 等于目标版本、`dist-tags.latest` 指向它、tarball 里有新素材，才算发完。

两个已知现象：

- npm 在发布处理期间可能先出现一个 `0.0.0-stage` 的中间版本记录；等一两分钟，`latest` 会切到正式版本。
- 本地 packument 缓存可能让 `npm pack` 报 `ETARGET`，用 `--prefer-online` 重试。

已发布的版本不能改：`npm unpublish` 对公开包有 72 小时限制，且会让装过的人下次安装失败。内容不对就抬 patch 重发。

## 12. 插件市场

条目已经存在：

```text
awesome-dsh-plugin/data/plugins/susirsusir__dsh-mobile-mirror.yml
```

首次收录 PR 是 [awesome-dsh-plugin#20314](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/20314)。**发新版本不需要改 PR**：条目的 `tarball:` 指向 `releases/latest/download/dsh-mobile-mirror.tgz`，发版后自动切到新包。

- 目录索引每天约 **06:23 UTC** 重建一次，卡片上的版本号要等下一次构建才变；当天发版当天看不到新版本号是正常的。
- 如果改了图标，把 `assets/icon-180.png` 推到 `main` 即可（市场从 GitHub raw 读图），同样等下一次构建。
- 首次新增条目才需要向 `awesome-dsh-plugin` 提 PR；仓库必须满 1 天、带 `dsh-plugin` topic、`dsh.bundle` 声明，且 PR 只加一个 YAML 文件。
- 市场图标只接受 GitHub 托管的 PNG/JPEG/WEBP，不接受 SVG 或第三方图床。

## 13. 踩过的坑

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 装完拉不到流 | `files` 漏了 `vendor/`，tarball 里没有 scrcpy jar | 补 `files`，抬版本重发（0.5.0 的由来） |
| 安装后 `npm run selftest` 找不到脚本 | `files` 漏了 `scripts/` | 补 `files`，抬版本重发（0.5.1 的由来） |
| 下次发版下载 404 | Release 资产名带了版本号 | 固定用 `dsh-mobile-mirror.tgz` |
| 市场卡片版本号不动 | 没打 tag，或打了没推 | `git push origin v<版本>` |
| 上传资产 404 | Release 建在还没推上去的 tag 上 | 先推 tag，再建 Release |
| `npm publish` 报 E401 | token 过期 | 重新生成 token，写入 `~/.npmrc` |
| `npm publish` 报 EOTP | token 没有 bypass 2FA | 生成勾选 Bypass 2FA 的 token |
| `npm view` 只有 `0.0.0-stage` | npm 还在处理发布 | 等 1–2 分钟再查；`latest` 指向正式版本即可 |
| `npm view` 有新版本，`npm pack` 报 ETARGET | 本地 packument 缓存 | `npm pack <包名>@<版本> --prefer-online` |
| 市场 PR 因仓库太新被拒 | 仓库创建未满 1 天 | 等到满 1 天再推 PR，CI 会自动重跑 |
| `git push` 反复失败 | 到 GitHub 的网络抖动 | 重试循环，不要改远端配置 |

## 14. 发版检查清单

```text
[ ] CHANGELOG 的 Unreleased 已改成目标版本，并补新的 Unreleased
[ ] package.json / client.js / lib/mirror.html / README 的版本号一致
[ ] files 包含 vendor、assets、scripts 和本次新增素材
[ ] npm run test:protocol 全绿
[ ] npm run test:stream 全绿
[ ] npm run selftest 全绿（当前 48 项）
[ ] npm pack 后 tar -tzf 确认关键文件都在
[ ] 记下 tarball 大小与 sha256
[ ] commit（Conventional Commits，带 scope）
[ ] annotated tag v<版本>，并确认远端存在
[ ] GitHub Release 已建，资产名是 dsh-mobile-mirror.tgz
[ ] latest/download 返回 200，sha256 与包内 version 都对
[ ] npm publish 成功，npm view 的 latest 指向目标版本
[ ] 等市场索引重建（约 06:23 UTC）后确认卡片版本
```