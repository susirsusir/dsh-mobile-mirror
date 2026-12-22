# dsh-mobile-mirror

A [DeepSeek Harness](https://github.com/deepseek-ai) plugin that puts an **Android phone or iPhone inside the agent loop** — and on your screen.

- **Human**: an in-DSH floating panel, or a native window (macOS / Windows) you can drag anywhere on the desktop. Click or drag the picture to drive the phone.
- **Agent**: 17 tools to read the UI tree, tap by visible text, wait for conditions, type and swipe — guarded by an ownership lease so the agent never fights you for the phone.

![a real frame pulled from the video stream](docs/media/frame.png)

> Status: `0.10.0`. Android is verified on Android 11 (SDK 30); iPhone support is experimental and needs iOS 27+, an external sidecar, and a real-device test. Host side needs `adb` for Android. Nothing here needs root. The native window supports macOS and Windows; Linux currently uses the `/mirror` page in a browser (the page itself is platform-neutral).

## 它解决什么

手机上跑着一个 App，agent 要"用"它——点按钮、填表单、看结果；同时人也想看见 agent 到底在手机上点了什么。两个需求指向同一条通路，只是消费者不同：

- **人**：连续画面（H.264 硬编码 + WebCodecs 解码；取流、拆包和解码在 Web Worker 里，主线程只负责绘制和输入；滑动时 18–30fps，静止时自动降到 3–9fps 省电）。
- **agent**：某一刻的**确定性快照**——控件树 + 必要时一张图。视频塞给模型既慢又贵，控件树通常只有几十行。

`screencap` PNG 只在没有 WebCodecs 的浏览器里兜底。

## 前置要求

- DSH desktop profile（本插件不 import `@deepseek-ai/*`，用原生 JSON Schema 注册工具）。
- `adb` 在 `PATH`，或 `ANDROID_HOME` / `ANDROID_SDK_ROOT` 下的 `platform-tools/adb`；`adb devices` 能看到设备（USB 调试或无线调试都行）。
  系统里完全没有 adb 时，插件会从 `dl.google.com` 下载官方 platform-tools 到 `~/.dsh/phone-mirror/platform-tools`（首次需联网）。
  Windows 上也会自动找 `%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe`。
- Android 设备开启「USB 调试」；scrcpy server 以 `shell` 身份运行，**不需要 root**。
- 小米/红米（MIUI、HyperOS）等部分 ROM 还需要在开发者选项里打开
  **「USB 调试（安全设置）」**，否则 `adb shell input` 和 scrcpy control 都会被系统拒绝
  （`INJECT_EVENTS`），表现是画面能看但点击、滑动没反应。

## 平台支持

| 能力 | macOS | Windows | Linux |
| --- | --- | --- | --- |
| DSH 内浮窗 / 管理页 | ✅ | ✅ | ✅ |
| 独立原生窗口 | ✅ `osascript` + WKWebView | ✅ WinForms + WebView2 | ⛔ 用浏览器打开 `/mirror` |
| 置顶 / 贴右 | ✅ | ✅（WebView2）；Edge 降级窗口不支持 | — |
| 免安装运行时 | ✅ 系统自带 | 系统/Edge 自带 WebView2；缺失时自动降级 Edge `--app` | — |

Windows helper 是随 npm 包分发的 .NET Framework 4.8 程序，内含 x64 / ARM64 / x86
三种 `WebView2Loader.dll`，按实际进程架构选择；不需要用户装 .NET SDK，也不需要单独装本插件之外的 App。
ARM64 目前走 AnyCPU + arm64 loader，尚未在 Windows on ARM 实机验证。

## 安装

1. 确认 `adb` 可用：`adb devices` 能看到设备（USB 调试或 `adb connect` 无线均可）。
2. 安装：先 `git clone https://github.com/susirsusir/dsh-mobile-mirror.git`，然后在 DSH 里 `plugin_manager install_bundle` 指向该目录；或在 Plugins 里选 Add plugin 选这个目录。
3. 插件配置（可选）：

   | 键 | 默认 | 说明 |
   | --- | --- | --- |
   | `adbPath` | `''` | 留空则依次找 `ANDROID_HOME`、`~/Library/Android/sdk/platform-tools/adb`、`PATH`；都没有时自动下载 |
   | `port` | `7799` | 面板取帧用的本地端口，改这里要同步改 `client.js` 的 `DEFAULT_PORT` |
   | `frameIntervalMs` | `200` | 相邻两帧的最小间隔 |
   | `defaultSerial` | `''` | 工具不传 `serial` 时用的设备 |
   | `iosBridge` | `''` | 外部 iOS sidecar 路径；留空用 `~/.dsh/phone-mirror/ios-bridge/ios_bridge.py` |
   | `iosPython` | `''` | 跑 sidecar 的 Python；留空用 `python3` |

## 设备兼容

Android 各品牌需要打开的开发者选项、无线调试步骤和排查顺序见 [docs/DEVICES.md](docs/DEVICES.md)。

iPhone 需要 iOS 27+、开发者模式、信任本机，以及单独安装的 `pymobiledevice3` sidecar；
安装步骤、能力边界和故障排查见 [docs/IOS.md](docs/IOS.md)。iPhone 支持目前是实验性的，
当前测试机为 iOS 18.2，低于 iOS 27，只验证了错误提示；真实出画/触控仍需 iOS 27+ 真机。

## 界面

分两块：**管理页**在侧栏，**画面**在浮窗。

左侧栏「记忆系统」下面多一行 **手机镜像**，点开是设备管理页：

- 每台手机一行：型号、serial、`在线 / 未授权 / 离线`，以及输入归属（`agent 操作中` / `已禁止 agent`）
- 行内 `打开镜像` / `关闭镜像`：画面出现在右下角浮窗里，**不占用对话区**，可以边看手机边聊
  （点「打开镜像」会自动收起管理页、切回对话——否则浮窗会被整页面板盖住）
- 行内 `接管`（agent 正在操作时）、`禁止 agent` / `解除`（锁住这台手机）
- 顶部 `刷新` 立即重拉 `adb devices`；没有设备时给连接提示

浮窗标题栏有四个控件：设备下拉（多设备时切换）、`⤢` 在独立窗口打开、`–` 收起（只留标题条）、
`×` 关闭（整个窗口收起，从管理页再打开即可）。

需要更大的画面、放到第二块屏，或拖到 DSH 窗口之外时，用 `⤢`（管理页每台在线设备也有
`独立窗口` 按钮）：宿主会开一个**原生窗口**，不是浏览器标签页，也没有地址栏。
窗口默认是普通层级（**不置顶**），可以拖到屏幕任意位置、缩放，位置会记住；关闭窗口即停止拉流，
DSH 退出时窗口一起关闭。窗口内仍是 `/mirror` 页面，设备切换、返回/主页/任务、点击/拖拽和
输入归属都复用；输入走 scrcpy control 通道，点击和滑动是毫秒级响应。

画面下方有一排工具：画质（流畅/均衡/清晰/超清）、电源、旋转、通知、音量、键盘、无线。
鼠标滚轮映射为手机滚动，键盘按钮可输入文字；无线面板支持 Android 11+ 配对码和旧版
`adb tcpip 5555`。

窗口页还有两个控件：**「置顶」** 把窗口浮到普通窗口之上（再点一次取消，默认关），
**「贴右」** 把窗口移到屏幕可见区域右侧。DSH 和手机窗并排时如果互相遮挡，用「置顶」
或把 DSH 缩窄即可完整看到手机。

> 独立窗口的平台实现：macOS 用系统自带的 `osascript` 跑 `lib/window.jxa`；Windows 用
> `lib/window-helper/DshMobileMirror.Window.exe`（WinForms + WebView2），不需要另装 App。
> Windows 上如果缺少 WebView2 Runtime，会自动降级为 Edge `--app` 窗口，并在页面顶部提示安装；
> 降级窗口不支持置顶/贴右。
> 也可以直接在浏览器打开 `http://127.0.0.1:7799/mirror?serial=<设备>` 调试。

> 管理页走 DSH 的 `main` + `sidebar.panellist` 两个槽位，和「自动化任务」是同一套注册方式；
> 如果你的 DSH 版本没有这两个槽，插件会退化成只有浮窗 + 工具，不会报错。

## 工具

| 工具 | 用途 |
| --- | --- |
| `phone_devices` | 列出设备 |
| `phone_ui_tree` | 控件树（文本 / desc / resource-id / bounds），定位元素的主力 |
| `phone_screenshot` | 存一张 PNG 到临时目录并返回路径（贵，谨慎用） |
| `phone_current_window` | 当前前台窗口 |
| `phone_tap` / `phone_swipe` | 点击 / 滑动（需持有租约） |
| `phone_type` | 输入 ASCII 文本（需持有租约） |
| `phone_key` | home / back / enter / recent …（需持有租约） |
| `phone_find` | 按文本/desc/id 找控件，直接给点击坐标 |
| `phone_tap_text` | 按文本找到并点它，不用自己算坐标（需持有租约） |
| `phone_wait_for` | **等**控件出现/消失，命中即返回；agent 的主要断言手段 |
| `phone_assert_visible` | 一次采样断言「它在不在」 |
| `phone_wait_stable` | 等界面稳定（转场、加载），比 sleep 靠谱 |
| `phone_arm` / `phone_disarm` / `phone_control` | 借用/归还/查询手机操作权 |
| `phone_lock` | 真人硬开关：锁上后 agent 连 `phone_arm` 都借不到 |

### 输入归属：agent 和真人怎么不打架

手机只有一块屏，两个人同时点就会互相踩。所以默认 **owner = human**：

```
agent: phone_arm({ttlMs: 120000, note: "帮你回一条微信"})   → 拿到租约
agent: phone_tap_text({text: "发送"})                        → 需要租约，否则 CONTROL_NOT_ARMED
agent: phone_disarm()                                        → 主动交还
真人:  面板底部显示「🤖 agent 正在操作 · 剩余 87s」，点一下即可「接管」
```

租约到点自动还给真人（`ttlMs` 默认 120s，上限 30min），agent 崩了也不会把手机锁死。agent 持租约期间真人在面板上的点击会被拒（HTTP 409），而不是悄悄抢走。

## 安全模型

这个插件把「本机的一个 HTTP 端口」和「adb 的 shell 权限」直接暴露给了 agent，请按这个前提使用：

- 本地桥只监听 `127.0.0.1:7799`，**没有鉴权**——同一台机器上的任何进程都能驱动手机，这和 `adb` 本身的信任边界一致。不要把它转发到局域网。
- 浏览器访问带 Origin 白名单：只放行 `http://127.0.0.1:<端口>`、`http://localhost:<端口>` 和 DSH 的 `dsh-app://app`；其它网页的 `POST` 直接 `403`。`/stream` 和 `/frame.png` 还拒绝 `Sec-Fetch-Site: cross-site`，防止外部网页把手机画面当图片嵌入。
- scrcpy server 与 `uiautomator`、`input` 都以 `shell` 身份运行：能读屏幕、读控件树、模拟输入。别在不受信任的机器上对着不受信任的设备用。
- 真人优先：agent 必须先 `phone_arm` 借租约，真人随时可「接管」或 `phone_lock` 硬锁；面板上的真人点击永远不需要许可。
- 插件只有在本机没有可用 `adb` 时才主动下载官方 platform-tools；除此之外不联网、不上传画面，视频只在 `127.0.0.1` 上从 Host 进程流到页面。

## 已知边界

- `FLAG_SECURE` 页面（银行、部分 IM）截图是全黑，无 root 无法绕过；`phone_screenshot` 会明确报 `SCREENSHOT_INVALID`。
- `input text` 不支持中文，`phone_type` 遇到非 ASCII 直接报错而不是静默丢字。
- 页面若是 https，浏览器会拦本地 http 帧流；此时面板提示改用 `ctx.connection` 通道（`docs/DETAIL.md` 有迁移路径）。
- Android 是主路径，已实测；iPhone 走外部 `pymobiledevice3` sidecar，实验性支持，要求 iOS 27+，
  且必须在真机上验证 HEVC/触控/原生窗口。
- scrcpy server（`vendor/scrcpy-server-1.25.jar`）以 shell 身份 `app_process` 启动，**启动后会自删 jar**，所以每次开流前都会比对 md5 重新 push；`max_size` 按画质预设（默认 720）对长边等比缩放（1080×2400 → 328×720）。
## 许可

- 本项目：MIT，见 [LICENSE](LICENSE)。
- 捆绑的 `vendor/scrcpy-server-1.25.jar`：scrcpy 的 server（Apache-2.0，未修改，来自 v1.25 release）。来源、校验和与合规说明见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)，许可证全文见 [licenses/Apache-2.0.txt](licenses/Apache-2.0.txt)。
