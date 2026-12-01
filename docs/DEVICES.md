# 设备兼容与调试开关

插件通过 adb + scrcpy 工作。画面能出来、但点击/滑动没反应，绝大多数不是插件问题，
而是 ROM 把 shell 的输入注入权限关掉了。先按下面的表打开对应开关，再点一次「接管」。

## 常见品牌

| 品牌 / 系统 | 必须打开 | 说明 |
| --- | --- | --- |
| Google Pixel / AOSP | 开发者选项 → USB 调试 | 一般开箱即用。 |
| 小米 / Redmi（MIUI、HyperOS） | USB 调试 + **USB 调试（安全设置）** | 安全设置开关可能需要登录小米账号/SIM 卡；不开时 `input` 静默失败。 |
| OPPO / OnePlus / realme（ColorOS） | USB 调试 + **禁止权限监控** | 部分 ColorOS 版本还要在「开发者选项」里关掉权限监控，否则注入被拦。 |
| vivo / iQOO（OriginOS） | USB 调试 + **USB 调试（安全设置）** | 名称可能写作「USB 调试安全设置」。 |
| 华为 / 荣耀（EMUI、MagicOS） | USB 调试 + 关闭「仅充电时允许 ADB 调试」 | HarmonyOS NEXT 不再提供标准 adb，当前不支持。 |
| 三星（One UI） | USB 调试 | 少数运营商机型限制了 `input`，需要解锁后重试。 |
| 魅族（Flyme） | USB 调试 + **USB 调试（安全设置）** | 与小米类似。 |

打开后可以用一条命令自检（把序列号换成你的设备）：

```bash
adb -s <serial> shell input keyevent 0
```

没有输出、退出码为 0 才算通过。如果看到
`java.lang.SecurityException: Injecting to another application requires INJECT_EVENTS permission`，
说明开关还没生效；重新插拔 USB 或重启 adbd 后再试。

## 无线调试

### Android 11 及以上（推荐）

1. 手机和电脑连同一个局域网。
2. 开发者选项 → 无线调试 → 使用配对码配对设备，记下 `IP:端口` 和 6 位配对码。
3. 在镜像窗口点「无线」，填入这两项，点「配对」。
4. 再点「转无线」，插件会执行 `adb tcpip 5555` 并连接 `IP:5555`。

### Android 10 及以下

先用 USB 连一次，点「无线」→「转无线」。插件会读取手机 Wi-Fi IP、执行
`adb tcpip 5555`，再 `adb connect IP:5555`。之后可以拔掉 USB。

> 无线连接依赖同一网段；公司网络/访客 Wi-Fi 常开 AP 隔离，表现是 `adb connect` 超时。

## 排查顺序

1. `phone_devices` 能看到设备且 `state=device` 吗？看不到先解决 adb/驱动。
2. 画面有吗？没有看 `/health`、scrcpy jar 和端口占用。
3. 画面有、输入没反应：跑上面的 `input keyevent 0` 自检；有 `INJECT_EVENTS` 就开安全设置。
4. 点击位置偏：确认没有改过 `wm size`/显示缩放；插件按视频帧坐标换算，正常不需要校准。
5. 无线断开：重新执行「转无线」；部分 ROM 息屏后会关 Wi-Fi，需在电池设置里允许常驻。

## 已知限制

- 锁屏/安全键盘、银行类 App 的 `FLAG_SECURE` 页面不会被采集，这是 Android 的安全设计。
- 通话、DRM 视频可能黑屏。
- 多台手机同时镜像会各自起一条 scrcpy，USB 带宽和 CPU 会叠加。
