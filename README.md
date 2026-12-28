# chaoxing-autobrush —— 超星学习通自动学习助手（二改版）
# chaoxing-autobrush — Automated Learning Assistant for Chaoxing Learning Portal (Fork)

基于原版 `autobrush 4.2.0` 的二次开发版本，当前版本 `4.5.3`（refresh 分支）。适用于超星学习通网页端 / 泛雅·尔雅网络教学平台。

> A fork of `autobrush 4.2.0`, currently at `4.5.3` (refresh branch). Works with the Chaoxing Learning Portal / Fanya & Yarya web classroom.

浏览器页面脚本负责播放视频、翻课件、识别任务点、点选与提交；判题和验证码识别交给本地代理，再调用你自己配置的 OpenAI 兼容模型接口。

> The userscript handles video playback, slide navigation, task-point detection and quiz submission; answer reasoning and CAPTCHA recognition are delegated to a local proxy calling your own OpenAI-compatible model API.

```
页面脚本 (src/autobrush.user.js)
  └─ POST /ask、/captcha ──▶ 启动器内置代理 (127.0.0.1:8799)
                                └─▶ 你自己的模型 API
```

## 来源与授权 / Attribution & License

- 本项目是**二次开发版本**：原版 `autobrush 4.2.0` 由原作者开发，其保留原版版权；经原作者明确授权，由当前维护者以 GPL-3.0 公开发布本二改版本。应原作者意愿，此处不公开其姓名与联系方式。
- `4.3.0` – `4.5.3` 的二次开发由 **evil-flower** 完成。
- 版权与授权说明见 [NOTICE](NOTICE)，开源许可见 [LICENSE](LICENSE)（GPL-3.0；本二改版本及其衍生作品须同样以 GPL-3.0 开源）。

> - This is a **fork**: the original `autobrush 4.2.0` was written by the original author, who retains copyright to that version and has explicitly authorized the current maintainer to publish this fork under GPL-3.0. At the original author's request, their name and contact details are not disclosed here.
> - The fork (`4.3.0` – `4.5.3`) is maintained by **evil-flower**.
> - See [NOTICE](NOTICE) for attribution and [LICENSE](LICENSE) for the GPL-3.0 terms (this fork and its derivatives must remain GPL-3.0).

## 快速开始 / Quick Start

1. 安装 Python 3.12+，运行 `python src/launcher.py`。
2. 在「基本设置」填 API Key；接口地址默认 `https://api.deepseek.com/v1`，模型默认 `deepseek-flash`。
3. 点「启动」，在弹出的专用 Chrome 窗口登录超星，进入任意课时即开始运行。
4. 配置保存在 `%APPDATA%\autobrush\config.json`，不会进入本仓库；`config.example.json` 是脱敏示例。

> 1. Install Python 3.12+ and run `python src/launcher.py`.
> 2. Enter your API Key in Basic Settings; the endpoint defaults to `https://api.deepseek.com/v1` and the model to `deepseek-flash`.
> 3. Click Start, sign in to Chaoxing in the dedicated Chrome window, then open any lesson to begin.
> 4. Settings are stored in `%APPDATA%\autobrush\config.json` and are never committed; `config.example.json` is a redacted sample.

详细操作、状态含义与常见问题见 [使用说明.txt](使用说明.txt)，代码结构见 [README-开发说明.md](README-开发说明.md)，版本登记见 [版本登记.md](版本登记.md)。

> For usage, status meanings and FAQ see [使用说明.txt](使用说明.txt) (Chinese); for the code walkthrough see [README-开发说明.md](README-开发说明.md) (Chinese); see [版本登记.md](版本登记.md) for the version registry.

## 目录 / Structure

| 文件 / File | 说明 / Description |
|---|---|
| `src/launcher.py` | tkinter 启动器、内置代理、Chrome 启动与 CDP 注入、状态面板 / tkinter launcher, built-in proxy, Chrome & CDP injection, status panel |
| `src/autobrush.user.js` | 注入页面的油猴脚本（4.5.3） / Userscript injected into the page (4.5.3) |
| `使用说明.txt` | 4.5.3 用户手册与版本记录 / User manual and version history (Chinese) |
| `README-开发说明.md` | 源码结构与阅读路线 / Code structure and reading guide (Chinese) |
| `版本登记.md` | 版本区间归属与交付物留痕 / Version ranges and release checksums (Chinese) |
| `config.example.json` | 脱敏配置示例 / Redacted config sample |

## 免责声明 / Disclaimer

本项目仅供本人学习使用，禁止用于代刷、商业用途或任何违反学校规定与平台服务条款的场景；使用者需自行承担由此产生的全部后果。

> This project is for personal study only. Do not use it for paid coursework automation, commercial purposes, or any use that violates school policies or the platform's terms of service. You bear full responsibility for any consequences.
