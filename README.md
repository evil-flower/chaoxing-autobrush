# chaoxing-autobrush —— 超星学习通自动学习助手（二改版）

基于原版 `autobrush 4.2.0` 的二次开发版本，当前版本 `4.5.3`（refresh 分支）。适用于超星学习通网页端 / 泛雅·尔雅网络教学平台。

浏览器页面脚本负责播放视频、翻课件、识别任务点、点选与提交；判题和验证码识别交给本地代理，再调用你自己配置的 OpenAI 兼容模型接口。

```
页面脚本 (src/autobrush.user.js)
  └─ POST /ask、/captcha ──▶ 启动器内置代理 (127.0.0.1:8799)
                                └─▶ 你自己的模型 API
```

## 来源与授权

- 本项目是**二次开发版本**：原版 `autobrush 4.2.0` 由原作者开发，其保留原版版权；经原作者明确授权，由当前维护者以 GPL-3.0 公开发布本二改版本。应原作者意愿，此处不公开其姓名与联系方式。
- `4.3.0` – `4.5.3` 的二次开发由 **evil-flower** 完成。
- 版权与授权说明见 [NOTICE](NOTICE)，开源许可见 [LICENSE](LICENSE)（GPL-3.0；本二改版本及其衍生作品须同样以 GPL-3.0 开源）。

## 快速开始

1. 安装 Python 3.12+，运行 `python src/launcher.py`。
2. 在「基本设置」填 API Key；接口地址默认 `https://api.deepseek.com/v1`，模型默认 `deepseek-flash`。
3. 点「启动」，在弹出的专用 Chrome 窗口登录超星，进入任意课时即开始运行。
4. 配置保存在 `%APPDATA%\autobrush\config.json`，不会进入本仓库；`config.example.json` 是脱敏示例。

详细操作、状态含义与常见问题见 [使用说明.txt](使用说明.txt)，代码结构见 [README-开发说明.md](README-开发说明.md)，版本登记见 [版本登记.md](版本登记.md)。

## 目录

| 文件 | 说明 |
|---|---|
| `src/launcher.py` | tkinter 启动器、内置代理、Chrome 启动与 CDP 注入、状态面板 |
| `src/autobrush.user.js` | 注入页面的油猴脚本（4.5.3） |
| `使用说明.txt` | 4.5.3 用户手册与版本记录 |
| `README-开发说明.md` | 源码结构与阅读路线 |
| `版本登记.md` | 版本区间归属与交付物留痕 |
| `config.example.json` | 脱敏配置示例 |

## 免责声明

本项目仅供本人学习使用，禁止用于代刷、商业用途或任何违反学校规定与平台服务条款的场景；使用者需自行承担由此产生的全部后果。
