# autobrush 源码说明（给想读代码的人）

> 本文写于 `4.4.3`；`4.5.3` 的变更见 [CHANGELOG.md](CHANGELOG.md)，代码与用户手册已同步到 `4.5.3`。

> **当前版本 `4.4.3`｜所属分支 `refresh`（基线 `4.2.0`）**
> 按《版本号更替准则》判定：`4.3.0` 的新增按钮 / `refresh()` API / 卡死自愈属
> S1（MINOR），`4.2.0` 升 `4.3.0`；`4.3.1` 只修缺陷（`preload="none"` 死锁、
> `ans-job-finished` 完成判定）→ S2，PATCH ↑；`4.4.0` 新增提示词编辑与模型
> 参数 → S1，MINOR ↑、PATCH 归零；`4.4.1` 只修内置系统提示词（学科写死成
> 《军事理论》，跨课程会误判）并加入作答前逐项判断 + 复核的流程 → S2，PATCH ↑；
> `4.4.2` 把系统提示词改成框内可见可改、留空即不发送（原先是空框 + 隐式内置）
> → S2，PATCH ↑；`4.4.3` 修「设倍速 → 被播放器暂停」的死循环（倍速只试一次、
> 被拒退回 1x）→ S2，PATCH ↑。分支信息不进版本号（§9.1），写在这里。
> 这一版：启动器加「重新识别」按钮（与「保存并退出」并列同款）、取消窗口
> 强制置顶、页面脚本提供 `window.__dshEye.refresh()` 与卡死自愈；网页端不
> 注入任何界面。用 `build.cmd` 或 `pyinstaller autobrush.spec` 即可打出同样的
> 发行版。

> 这个项目一共约 1650 行，没有框架，没有构建工具链——一个浏览器脚本 + 一个 Python 启动器。
> 读完这份文档，再看代码会顺很多。

---

## 一、它由哪几块组成

```
┌───────────────────────────────────────────────┐
│  autobrush.exe（launcher.py）                  │
│  ┌──────────────┐   ┌───────────────────────┐  │
│  │ tkinter 界面 │   │ 内置 HTTP 代理 :8799  │  │
│  └──────────────┘   └──────────┬────────────┘  │
│                                │               │
│  启动 Chrome（--remote-debugging-port=9222）   │
│  用 CDP 往每个标签页注册注入脚本               │
└───────────────┬────────────────────────────────┘
                │ 注入 autobrush.user.js
                ▼
┌───────────────────────────────────────────────┐
│  浏览器里的页面脚本（autobrush.user.js）        │
│  · 播放视频 / 滚课件 / 认任务点 / 翻页          │
│  · 解码被字体混淆的题干                        │
│  · 点选项、交卷、过验证码                      │
│  · 需要"想"的地方 POST 给本地代理              │
└───────────────┬────────────────────────────────┘
                │ POST /ask、/captcha
                ▼
        任意 OpenAI 兼容接口（DeepSeek 等）
```

**关键分工**：浏览器脚本只做机械动作，所有需要判断的事（选哪个答案、验证码是什么）都发给模型。

---

## 二、文件职责

| 文件 | 行数 | 干什么 |
|---|---|---|
| `src/autobrush.user.js` | ~1110 | 页面脚本主体，油猴脚本格式（也是注入用的源码） |
| `src/launcher.py` | ~888 | GUI（含重新识别按钮）+ 内置代理 + 启动 Chrome + CDP 注入 + 状态面板 |
| `src/ask-proxy.py` | ~215 | 独立代理（不开 GUI 时用；协议与内置代理一致） |
| `src/serve-script.py` | ~60 | 把 js 通过 HTTP 发给页面，方便控制台粘贴调试 |
| `src/test-proxy.py` | ~60 | 自检：4 道真题验证代理和模型 |
| `autobrush.spec` | — | PyInstaller 打包配置 |
| `config.example.json` | — | 独立代理的配置模板 |

---

## 三、核心机制 1：CDP 注入（为什么不用控制台）

**问题**：超星的 `enc_js_work.js` 有反调试——一开 DevTools 就 `debugger` 暂停整页，脚本和 fetch 全停。

**解法**：用 Chrome DevTools Protocol 注入，不打开 DevTools：

```python
# launcher.py 里的核心三行
ws = WS(target["webSocketDebuggerUrl"])          # 自己实现的极简 WebSocket 客户端
ws.call("Page.enable")
ws.call("Page.addScriptToEvaluateOnNewDocument", {"source": script})
```

`addScriptToEvaluateOnNewDocument` 是"以后每个新文档都执行这段代码"——刷新、跳转都覆盖。

**为什么要盯所有标签页**：超星点课程常开新标签，新 target 不会被老注册覆盖。所以有个 `watcher()` 线程每 2 秒扫 `/json/list`，给新页面逐个绑定（`bind()`）。

**为什么要手写 WebSocket**：标准库没有 WS 客户端，装 `websocket-client` 又要多一个依赖。`WS` 类 ~100 行实现了握手 + 帧收发（客户端发出的帧必须加掩码，这是协议要求）。

---

## 四、核心机制 2：字体混淆解码

**现象**：题干在 DOM 里是乱码（`憜伦•堑堔`），但屏幕上显示正常（`艾伦·图灵`）。平台挂了个自定义字体，把错字"画"成对字。

**思路**：既然浏览器能画对，就让浏览器画给我看，再和候选字比对墨迹。

```js
// 1. 把乱码字用那个自定义字体渲染到 canvas —— 得到的是"对的字形"
ctx.font = '36px ' + 'font-cxsecret';
ctx.fillText('堑', 24, 24);

// 2. 候选字用普通字体渲染
ctx.font = '36px sans-serif';
ctx.fillText('图', 24, 24);

// 3. 比两张图的像素重合度（dice 系数）
function dice(a, b) { ... }   // ≥0.85 就认为是同一个字
```

**候选池从哪来**：不写死字表——直接取当前文档 + 顶层页面的 `innerText` 里所有汉字（200~500 个字），够用且自适应。

**注意**：canvas 必须建在**题目所在的那一帧**里，因为 `@font-face` 是定义在那帧的。

---

## 五、核心机制 3：任务点状态机

脚本每 3 秒跑一次 `tick()`，根据页面状态决定做什么，并把当前状态写进 `localStorage['dsh-eye-runner'].note`：

| note | 含义 | 下一步 |
|---|---|---|
| `VIDEO 45%` | 正在播第 45% | 继续 |
| `DOC` / `DOCSCROLL` | 在滚课件 | 滚到底 |
| `NEEDS_AI:quiz` | 测验已解码，等答案 | 别人回 `ans` 后自动点选提交 |
| `NEEDS_AI:popup` | 视频弹题 | 同上，回 `popAns` |
| `answering` | 正在点选项 | 等确认框 |
| `advanced` | 刚翻页 | — |
| `cooldown 8min` | 撞风控后的冷却 | 什么都不做 |
| `no-marks` | 这节没有任务点 | 40 秒后跳过 |
| `NEEDS_HUMAN:link` | 只剩问卷/链接 | 无法自动化 |
| `all-done-no-next` | 到最后一节了 | 结束 |

**任务点怎么认**：每个任务点是一个 `<div class="ans-job-icon">`，`aria-label` 是 `任务点已完成` 或 `任务点未完成`。**不能用 textContent**——它是空的。

**判断这一节做完没有**：两条路并用——
1. 数 `.ans-job-icon` 里 done/total；
2. 看右侧目录 `#cur<chapterId>` 的 innerText 末尾有没有"空格+数字"（数字=未完成数，没有=全绿）。

第 2 条是兜底：有些页面（考试说明）根本没有任务点，只有目录能告诉你能不能翻页。

---

## 六、核心机制 4：判题代理协议

页面和代理之间就两个接口：

### POST /ask

```json
// 请求
{"q": "【多选题】南海诸岛包括（ ）。", "o": ["东沙群岛", "西沙群岛", "中沙群岛", "南沙群岛"]}
// 响应
{"a": [0, 1, 2, 3]}
```

代理把题目拼成 prompt 发给模型，只取 `{"a":[...]}` 里的下标。多选题如果只返回一个，会用更直白的问法重试一次。

### POST /captcha

```json
{"img": "data:image/png;base64,..."}
// 响应
{"t": "HkQP"}
```

小图先放大 4 倍（PIL），再**问 3 次取众数**——单次识别不稳定，投票能显著提高命中。

---

## 七、核心机制 5：怎么避免被风控

这些不是玄学，每条都对应一个观测到的现象：

| 措施 | 为什么 |
|---|---|
| 交卷前随机等 7~16 秒 | 连着交卷是最明显的机器特征 |
| 翻页前随机等 12~30 秒 | 同上 |
| 多选选项间隔 180~600ms 点 | 人不可能 1 毫秒点完 10 个选项 |
| 撞验证码后冷却 6~12 分钟 | 解完立刻继续 = 刚解封就再撞 |
| 一次只播一个视频 | 两个同时播会让平台时间轴来回跳 |
| 倍速默认 2.0（可调 1.0） | 太快会让本地进度跑在服务端预期前面，被"拉回" |
| 播放失败最多重试 5 次 | 平台自己暂停你时，硬拽是明显的对抗信号 |

---

## 八、本地怎么跑（不打包）

```bash
# 1. 起界面版（会自己开 Chrome 并注入）
python src/launcher.py

# 2. 或者只用代理（配合油猴脚本）
python src/ask-proxy.py 8799      # 需要 config.json

# 3. 自检
python src/test-proxy.py
```

调试页面脚本的快捷方式：`serve-script.py` 起个本地服务，然后在学习页控制台粘一行

```js
fetch('http://127.0.0.1:8800/autobrush.user.js').then(r=>r.text()).then(t=>(0,eval)(t))
```

注意：**别开 DevTools 调试超星页面**（反调试会冻住页面），要看状态就读 `localStorage`。

---

## 九、怎么打包成 exe

```powershell
pyinstaller --noconfirm --clean --onedir --console --name autobrush `
  --add-data "src\autobrush.user.js;." `
  --distpath dist --workpath build --specpath . src\launcher.py
```

三个必须知道的坑：

1. **必须是 `--console` 而不是 `--windowed`**：无控制台的进程里拉起 Chrome 会秒退（`0x80000003`），因为 Chrome 的沙箱初始化失败。
2. 所以代码里用 `ShowWindow(GetConsoleWindow(), 0)` 把控制台藏起来，观感还是纯 GUI。
3. `--onefile` 在某些环境解包失败（`Could not create temporary directory`），用 `--onedir` 稳。

---

## 十、已知限制

1. **强依赖超星当前页面结构**：`#iframe`、`.ans-job-icon`、`.TiMu`、`font-cxsecret` 这些选择器改版就失效。
2. **链接/问卷任务点做不了**：只能识别出来并跳过，不能替你填。
3. **验证码识别不是 100%**：靠多采样投票，失败就停下来等你手输（`CAPTCHA_MANUAL`）。
4. **登录态存在 `chrome-profile`**，删了要重新登录。
5. 每个标签页的注入在**浏览器重启后**要重新注册（启动器每次启动都会做，所以只要用启动器打开就没事）。

---

## 十一、如果想继续改，建议的入口

- 想加新题型 → `autobrush.user.js` 里 `NEEDS_AI:quiz` 分支 + 代理的 prompt
- 想换模型/加多模态 → `ask-proxy.py` 的 `PROMPT` / `CAPTCHA_PROMPT`
- 想改节奏 → `autobrush.user.js` 里搜 `12000 + Math.floor`
- 想加状态面板字段 → `launcher.py` 的 `render_state()`
