# dsh-phone-mirror

把一台 Android 手机接进 DeepSeek Harness：**人**在右下角的画中画里看实时画面、点屏幕；**agent** 用一组工具读控件树、截图、点击、输入。

> 0.2.0：画面走 **scrcpy server + H.264 + WebCodecs**（真机 30fps、约 70ms 端到端，静止画面自动降到 3–9fps 省电）；agent 这边补了断言式工具（等控件出现 / 断言可见 / 等界面稳定）和**输入归属租约**（agent 和真人不会抢同一块屏）。`screencap` PNG 只在没有 WebCodecs 的浏览器里兜底。

## 安装

1. 确认 `adb` 可用：`adb devices` 能看到设备（USB 调试或 `adb connect` 无线均可）。
2. 在 DSH 里安装本目录：`plugin_manager install_bundle`，或在 Plugins 里选 Add plugin 指向 `/Users/suzhanfeng/demo/dsh-phone-mirror`。
3. 插件配置（可选）：

   | 键 | 默认 | 说明 |
   | --- | --- | --- |
   | `adbPath` | `''` | 留空则依次找 `ANDROID_HOME`、`~/Library/Android/sdk/platform-tools/adb`、`PATH` |
   | `port` | `7799` | 面板取帧用的本地端口，改这里要同步改 `client.js` 的 `DEFAULT_PORT` |
   | `frameIntervalMs` | `200` | 相邻两帧的最小间隔 |
   | `defaultSerial` | `''` | 工具不传 `serial` 时用的设备 |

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

## 已知边界

- `FLAG_SECURE` 页面（银行、部分 IM）截图是全黑，无 root 无法绕过；`phone_screenshot` 会明确报 `SCREENSHOT_INVALID`。
- `input text` 不支持中文，`phone_type` 遇到非 ASCII 直接报错而不是静默丢字。
- 页面若是 https，浏览器会拦本地 http 帧流；此时面板提示改用 `ctx.connection` 通道（`docs/DETAIL.md` 有迁移路径）。
- 只支持 Android。iOS 需要 WebDriverAgent 或 pymobiledevice3，完全是另一条路。
- scrcpy server（`vendor/scrcpy-server-1.25.jar`）以 shell 身份 `app_process` 启动，**启动后会自删 jar**，所以每次开流前都会比对 md5 重新 push；`max_size=720` 是对长边等比缩放（1080×2400 → 328×720）。
## 许可

- 本项目：MIT，见 [LICENSE](LICENSE)。
- 捆绑的 `vendor/scrcpy-server-1.25.jar`：scrcpy 的 server（Apache-2.0，未修改，来自 v1.25 release）。来源、校验和与合规说明见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)，许可证全文见 [licenses/Apache-2.0.txt](licenses/Apache-2.0.txt)。
