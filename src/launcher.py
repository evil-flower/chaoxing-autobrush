"""autobrush launcher —— 双击就能用的超星自动学习启动器。

做四件事：
  1. 一个小窗口让你填 API key（存到 %APPDATA%\\autobrush\\config.json）
  2. 在本机 8799 起一个判题/验证码代理（复用页面脚本的协议）
  3. 用独立 profile 启动 Chrome，并打开调试端口 9222
  4. 通过 CDP 的 Page.addScriptToEvaluateOnNewDocument 注册用户脚本
     —— 之后每个新页面都会自动带上它，刷新/跳转/验证码页都不会掉

打包：pyinstaller --onefile --windowed --add-data "autobrush.user.js;." launcher.py
"""

import base64
import ctypes
import hashlib
import io
import json
import os
import re
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import tkinter as tk
from tkinter import ttk, messagebox

APP = "autobrush"
VERSION = "4.5.6"   # SemVer：只修缺陷（注入丢失自愈 + CDP 回执竞争）→ PATCH ↑
CFG_DIR = os.path.join(os.environ.get("APPDATA") or os.path.expanduser("~"), APP)
CFG_PATH = os.path.join(CFG_DIR, "config.json")


def _app_dir():
    return os.path.dirname(os.path.abspath(sys.executable if getattr(sys, "frozen", False) else __file__))


PROFILE_DIR = os.path.join(_app_dir(), "chrome-profile")


PROXY_PORT = 8799
CDP_PORT = 9222
HOME_URL = "https://i.chaoxing.com/base"
LOG_PATH = os.path.join(_app_dir(), "autobrush.log")

STATE = {"proxy": None, "chrome": None, "ws": None}
STATE_LOCK = threading.Lock()


# ---------------------------------------------------------------- 配置

def _cfg_candidates():
    """配置存放的候选位置：Roaming → Local → exe 同目录。"""
    here = _app_dir()
    out = []
    for base in (os.environ.get("APPDATA"), os.environ.get("LOCALAPPDATA")):
        if base:
            out.append(os.path.join(base, APP, "config.json"))
    out.append(os.path.join(here, "config.json"))
    return out


def load_cfg():
    for path in _cfg_candidates():
        # utf-8-sig：有人会用记事本编辑，带 BOM 也要能读
        for enc in ("utf-8-sig", "gbk"):
            try:
                with open(path, "r", encoding=enc) as fh:
                    return json.load(fh)
            except Exception:
                continue
    return {}


def save_cfg(cfg):
    """写不进去也要能跑，所以逐个位置尝试，返回是否成功。"""
    for path in _cfg_candidates():
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as fh:
                json.dump(cfg, fh, ensure_ascii=False, indent=2)
            return path
        except Exception:
            continue
    return None


def initial_system_prompt(cfg):
    """系统提示词框里该显示什么。

    4.4.2 起：框里显示的就是实际发出去的内容，留空 = 请求里不带 system 消息。
    老配置没有 prompt_system_seeded 标记，迁移一次：
      · 已经填过内容的，保留用户自己的；
      · 空着的，把内置提示词填进框里（能看见、能改），而不是继续隐式套内置。
    """
    saved = str(cfg.get("prompt_system") or "")
    if cfg.get("prompt_system_seeded"):
        return saved                      # 4.4.2+ 保存过：空就是空
    return saved if saved.strip() else SYSTEM


def initial_prompt_user(cfg):
    """题目模板框里该显示什么（规则同系统提示词）。"""
    saved = str(cfg.get("prompt_user") or "")
    if cfg.get("prompt_user_seeded"):
        return saved
    return saved if saved.strip() else PROMPT


# ---------------------------------------------------------------- 判题代理

SYSTEM = (
    "你是中国高校在线课程的答题助手，不限定学科：题目可能来自军事理论、思政、外语、"
    "计算机、数学、物理、通识等任何课程，请按题目自身的学科知识作答，不要假定固定科目。\n"
    "作答流程：①先逐个选项判断是否成立；②再整体复核一遍，重点检查漏选、多选、"
    "否定词（不、非、除外、错误）以及「不正确 / 不属于 / 有误」这类反向问法有没有看反，"
    "确认无误后才给结论。\n"
    "输出要求：只输出一个 JSON 对象，不要解释、不要 markdown、不要复述复核过程。"
)

PROMPT = """题目：{q}

选项：
{opts}

要求：逐个选项判断是否成立，输出所有成立项的下标（从 0 开始）。
判断/单选题只输出一个下标。
只输出 JSON：{"a":[...]}

示例：{"a":[0,1]}"""

# 题目模板被清空时只发这些：题干 + 选项，不带任何判题指令。
# （总得发点东西，否则请求里没有题目）
BARE_TEMPLATE = """题目：{q}

选项：
{opts}"""

MULTI_NUDGE = """题目：{q}

选项：
{opts}

这是多选题。请对每个选项分别判断“成立 / 不成立”，把成立的全部列出来。
只输出 JSON：{"a":[...]}"""

CAPTCHA_PROMPT = (
    "这是超星学习通的风控验证码，通常是 4 个字母或数字（可能大小写混合）。"
    "只输出这 4 个字符本身，不要空格、标点、引号或任何解释。"
)


def _post_json(url, payload, api_key, timeout=90):
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + api_key},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _chat_url(cfg):
    base = (cfg.get("base_url") or "https://api.deepseek.com/v1").rstrip("/")
    if not base.endswith("/chat/completions"):
        base += "/chat/completions"
    return base


def _cfg_float(cfg, key, default):
    try:
        return float(cfg.get(key))
    except (TypeError, ValueError):
        return default


def _cfg_int(cfg, key, default):
    try:
        return int(float(cfg.get(key)))
    except (TypeError, ValueError):
        return default


def _fill(template, q, opts):
    """只替换 {q} / {opts}，不走 str.format —— 提示词里的 JSON 花括号
    （{"a":[...]}）不该被当成格式占位符，否则用户一改就 KeyError。"""
    filled = "\n".join("%d. %s" % (i, t) for i, t in enumerate(opts))
    return template.replace("{q}", q).replace("{opts}", filled)


def _body_extra(cfg, body):
    """思考强度 / 额外 JSON 参数：只在确实配置过时加，避免不支持的接口返回 400。"""
    effort = str(cfg.get("reasoning_effort") or "").strip()
    if effort:
        body["reasoning_effort"] = effort
    extra = cfg.get("extra_body")
    if isinstance(extra, str) and extra.strip():
        try:
            extra = json.loads(extra)
        except ValueError:
            extra = None
    if isinstance(extra, dict):
        for k, v in extra.items():
            if k not in ("model", "messages", "stream"):
                body[k] = v
    return body


def _ask_once(cfg, template, q, opts, model, custom=True):
    user_tpl = template
    if custom:
        # 4.4.2 起：框里是什么就发什么；清空 → 只发题干与选项，
        # 不再偷偷套内置模板（内置已经显示在框里了，用户看得见）
        user_tpl = (cfg.get("prompt_user") or "").strip() or BARE_TEMPLATE
    messages = []
    # 4.4.2 起系统提示词不再有隐式内置兜底：框里是什么就发什么，
    # 留空就真的不带 system 消息（有些模型不加 system 反而更听话）。
    sys_text = (cfg.get("prompt_system") or "").strip()
    if sys_text:
        messages.append({"role": "system", "content": sys_text})
    messages.append({"role": "user", "content": _fill(user_tpl, q, opts)})
    body = {
        "model": model,
        "messages": messages,
        "temperature": _cfg_float(cfg, "temperature", 0),
        "max_tokens": _cfg_int(cfg, "max_tokens", 800),
        "stream": False,
    }
    _body_extra(cfg, body)
    data = _post_json(_chat_url(cfg), body, cfg["api_key"])
    content = data["choices"][0]["message"].get("content") or ""
    m = re.search(r"\{[^{}]*\}", content)
    if not m:
        return []
    try:
        picked = json.loads(m.group(0)).get("a") or []
    except json.JSONDecodeError:
        return []
    out = []
    for x in picked:
        try:
            out.append(int(x))
        except (TypeError, ValueError):
            pass
    return out


def answer(cfg, q, opts):
    model = cfg.get("model") or "deepseek-chat"
    picked = _ask_once(cfg, PROMPT, q, opts, model)
    if "多选题" in q and len(picked) <= 1:
        # 多选题补救走内置模板，别被用户的自定义模板覆盖（那版可能只要求单选）
        again = _ask_once(cfg, MULTI_NUDGE, q, opts, model, custom=False)
        if len(again) > len(picked):
            picked = again
    return picked


def _upscale(data_url):
    try:
        from PIL import Image
        b64 = data_url.split(",", 1)[1] if "," in data_url else data_url
        raw = base64.b64decode(b64)
        im = Image.open(io.BytesIO(raw)).convert("L")
        if im.width < 300:
            im = im.resize((im.width * 4, im.height * 4), Image.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, format="PNG")
        return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()
    except Exception:
        return data_url


def solve_captcha(cfg, img):
    if not img.startswith("data:"):
        img = "data:image/png;base64," + img
    img = _upscale(img)
    model = cfg.get("vlm") or "qwen-vl-ocr"
    votes = []
    for _ in range(3):
        try:
            body = {
                "model": model,
                "messages": [{"role": "user", "content": [
                    {"type": "image_url", "image_url": {"url": img}},
                    {"type": "text", "text": CAPTCHA_PROMPT},
                ]}],
                "temperature": 0,
                "max_tokens": 64,
                "stream": False,
            }
            data = _post_json(_chat_url(cfg), body, cfg["api_key"], timeout=60)
            text = data["choices"][0]["message"].get("content") or ""
            votes.append(re.sub(r"[^A-Za-z0-9]", "", text))
        except Exception:
            pass
    if not votes:
        return ""
    four = [v for v in votes if len(v) == 4]
    pool = four or votes
    counts = {}
    for v in pool:
        counts[v] = counts.get(v, 0) + 1
    return max(counts.items(), key=lambda kv: (kv[1], len(kv[0])))[0]


# 1x1 透明 PNG，用来探测这个模型/endpoint 到底收不收图片
TINY_PNG = ("data:image/png;base64,"
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")


def _probe_image():
    """造一张像验证码的小图——1x1 透明图会被 OCR 类模型直接拒掉。"""
    try:
        from PIL import Image, ImageDraw
        im = Image.new("RGB", (80, 32), "white")
        ImageDraw.Draw(im).text((8, 9), "AB12", fill="black")
        buf = io.BytesIO()
        im.save(buf, format="PNG")
        return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()
    except Exception:
        return TINY_PNG


def probe_vision(cfg):
    """发一张小图，确认这个接口能不能识图。不能就明确告诉用户，而不是反复失败。"""
    try:
        body = {
            "model": cfg.get("vlm") or cfg["model"],
            "messages": [{"role": "user", "content": [
                {"type": "text", "text": "只回复 OK"},
                {"type": "image_url", "image_url": {"url": _probe_image()}},
            ]}],
            "temperature": 0,
            "max_tokens": 8,
            "stream": False,
        }
        _post_json(_chat_url(cfg), body, cfg["api_key"], timeout=30)
        return True, ""
    except Exception as exc:  # noqa: BLE001
        return False, str(exc)[:120]


def list_models(cfg):
    base = (cfg.get("base_url") or "").rstrip("/")
    if base.endswith("/chat/completions"):
        base = base[: -len("/chat/completions")]
    try:
        req = urllib.request.Request(base + "/models",
                                     headers={"Authorization": "Bearer " + cfg["api_key"]})
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        return [m.get("id", "") for m in data.get("data", []) if m.get("id")]
    except Exception:
        return []


def discover_vision_model(cfg, log):
    """当前模型不识字图时，去 /models 里找一个带 vl/vision 的试试（最多试 3 个）。"""
    cands = [m for m in list_models(cfg) if re.search(r"(?i)(^|[-_/])(vl|vision)", m)]
    for name in cands[:3]:
        ok, _ = probe_vision({**cfg, "vlm": name})
        if ok:
            log("自动挑到识图模型：%s" % name)
            return name
    return ""


class ProxyHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    cfg = {}

    def _send(self, code, payload):
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "content-type")
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "86400")
        self.end_headers()
        self.wfile.write(raw)

    def do_OPTIONS(self):
        self._send(204, {})

    def do_GET(self):
        self._send(200, {"ok": True, "model": self.cfg.get("model", "")})

    def do_POST(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(n).decode("utf-8"))
            if self.path.startswith("/captcha"):
                if not self.cfg.get("vlm"):
                    self._send(200, {"t": "", "err": "no-vlm"})
                    return
                self._send(200, {"t": solve_captcha(self.cfg, str(payload.get("img") or ""))})
                return
            q = str(payload.get("q") or "")[:800]
            opts = [str(x)[:120] for x in (payload.get("o") or [])][:8]
            self._send(200, {"a": answer(self.cfg, q, opts) if opts else []})
        except Exception as exc:  # noqa: BLE001
            self._send(200, {"a": [], "t": "", "err": str(exc)[:200]})

    def log_message(self, fmt, *args):
        pass


def start_proxy(cfg):
    ProxyHandler.cfg = cfg
    srv = ThreadingHTTPServer(("127.0.0.1", PROXY_PORT), ProxyHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


# ---------------------------------------------------------------- 极简 WebSocket 客户端（CDP 用）

class WS:
    """极简 CDP WebSocket 客户端。

    一个后台线程读 socket 并按 id 把回执派给等待中的 call()，所以同一个连接
    可以多线程并发调用，也不会再把回执读丢（4.5.5 及以前用 drain 线程另抢
    着读，和 call() 抢同一个 socket，回执被 drain 吃掉后 call() 只能空等超时）。
    """

    def __init__(self, url):
        rest = url[5:]
        host, path = rest.split("/", 1)
        path = "/" + path
        h, _, p = host.partition(":")
        self.sock = socket.create_connection((h, int(p or 80)), timeout=10)
        key = base64.b64encode(os.urandom(16)).decode()
        req = (
            "GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\n"
            "Connection: Upgrade\r\nSec-WebSocket-Key: %s\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n" % (path, host, key)
        )
        self.sock.sendall(req.encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("ws handshake failed")
            buf += chunk
        head, _, rest = buf.partition(b"\r\n\r\n")
        if b" 101 " not in head.split(b"\r\n")[0]:
            raise RuntimeError("ws upgrade rejected: %r" % buf[:80])
        self.buf = rest
        self._id = 0
        self._lock = threading.Lock()
        self._send_lock = threading.Lock()
        self._pending = {}
        self._closed = False
        self.sock.settimeout(None)
        threading.Thread(target=self._reader, daemon=True).start()

    def _send_frame(self, opcode, data):
        head = bytes([0x80 | opcode])
        n = len(data)
        if n < 126:
            head += bytes([0x80 | n])
        elif n < 65536:
            head += bytes([0x80 | 126]) + struct.pack(">H", n)
        else:
            head += bytes([0x80 | 127]) + struct.pack(">Q", n)
        mask = os.urandom(4)
        frame = head + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        with self._send_lock:
            self.sock.sendall(frame)

    def send(self, text):
        self._send_frame(1, text.encode("utf-8"))

    def _read_exact(self, n):
        data = b""
        if self.buf:
            data, self.buf = self.buf[:n], self.buf[n:]
        while len(data) < n:
            chunk = self.sock.recv(n - len(data))
            if not chunk:
                raise RuntimeError("ws closed")
            data += chunk
        return data

    def _read_frame(self):
        b1, b2 = self._read_exact(2)
        fin = bool(b1 & 0x80)
        opcode = b1 & 0x0F
        masked = b2 & 0x80
        ln = b2 & 0x7F
        if ln == 126:
            ln = struct.unpack(">H", self._read_exact(2))[0]
        elif ln == 127:
            ln = struct.unpack(">Q", self._read_exact(8))[0]
        mask = self._read_exact(4) if masked else None
        payload = self._read_exact(ln) if ln else b""
        if mask:
            payload = bytes(c ^ mask[i % 4] for i, c in enumerate(payload))
        return fin, opcode, payload

    def _reader(self):
        """后台读：文本帧解析成 JSON，按 id 派发给 call()；事件帧直接忽略。"""
        parts = []
        try:
            while not self._closed:
                fin, opcode, payload = self._read_frame()
                if opcode == 9:                       # ping → pong
                    try:
                        self._send_frame(10, payload)
                    except Exception:
                        break
                    continue
                if opcode == 10:                      # pong
                    continue
                if opcode == 8:                       # close
                    break
                if opcode in (1, 2):
                    parts = [payload]
                elif opcode == 0:
                    parts.append(payload)
                else:
                    continue
                if not fin:
                    continue
                raw = b"".join(parts)
                parts = []
                try:
                    msg = json.loads(raw.decode("utf-8", "replace"))
                except ValueError:
                    continue
                mid = msg.get("id")
                if mid is None:
                    continue
                with self._lock:
                    slot = self._pending.pop(mid, None)
                if slot:
                    slot["msg"] = msg
                    slot["ev"].set()
        except Exception:
            pass
        finally:
            self._closed = True
            with self._lock:
                pend = list(self._pending.values())
                self._pending.clear()
            for slot in pend:
                slot["err"] = "ws closed"
                slot["ev"].set()

    def call(self, method, params=None, timeout=8):
        """发一条 CDP 命令并等到它的回执（可多线程并发调用）。"""
        slot = {"ev": threading.Event()}
        with self._lock:
            if self._closed:
                raise RuntimeError("%s: 连接已关闭" % method)
            self._id += 1
            mid = self._id
            self._pending[mid] = slot
        try:
            self.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
        except Exception as exc:  # noqa: BLE001
            with self._lock:
                self._pending.pop(mid, None)
            raise RuntimeError("%s: %s" % (method, exc))
        if not slot["ev"].wait(timeout):
            with self._lock:
                self._pending.pop(mid, None)
            raise RuntimeError("%s: 超时" % method)
        if slot.get("err"):
            raise RuntimeError("%s: %s" % (method, slot["err"]))
        msg = slot.get("msg") or {}
        if "error" in msg:
            raise RuntimeError("%s: %s" % (method, msg["error"].get("message")))
        return msg.get("result", {})

    @property
    def closed(self):
        return self._closed

    def close(self):
        self._closed = True
        try:
            self.sock.close()
        except Exception:
            pass
        with self._lock:
            pend = list(self._pending.values())
            self._pending.clear()
        for slot in pend:
            slot["err"] = "ws closed"
            slot["ev"].set()


# ---------------------------------------------------------------- Chrome / CDP

def find_chrome():
    candidates = [
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        os.path.join(os.environ.get("LOCALAPPDATA", ""), r"Google\Chrome\Application\chrome.exe"),
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    ]
    for c in candidates:
        if c and os.path.isfile(c):
            return c
    return None


def http_json(url, timeout=3):
    with urllib.request.urlopen(url, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


# 页面脚本认的页面：与 autobrush.user.js 开头的守卫保持一致
STUDY_PATH = "/mycourse/studentstudy"
VERIFY_PATH_RE = re.compile(r"antispiderShowVerify|processVerify")

# 当前文档里脚本的状态：eye=window.__dshEye 已就绪（能调 refresh），
# started=脚本跑过（验证码页会先停下来解验证码，还没挂 __dshEye，不能当成没注入）
PROBE_JS = (
    "(function(){try{return JSON.stringify({ready:document.readyState,"
    "eye:!!(window.__dshEye&&window.__dshEye.refresh),"
    "started:!!window.__dshEyeStarted});}catch(e){return ''}})()"
)


def _is_mooc1_page(url):
    """这个 URL 是不是页面脚本会工作的页面（mooc1 学习页 / 验证码页）。"""
    try:
        u = urllib.parse.urlparse(url or "")
    except Exception:
        return False
    host = (u.hostname or "").lower()
    if host != "mooc1.chaoxing.com":
        return False
    return (u.path or "").startswith(STUDY_PATH) or bool(VERIFY_PATH_RE.search(url or ""))


def inject(script, log, rate=1.0):
    # 把倍速通过一个全局变量喂给页面脚本（脚本里读 window.__dshEyeRate）
    script = "window.__dshEyeRate = %s;\n" % rate + script
    chrome = find_chrome()
    if not chrome:
        raise RuntimeError("没找到 Chrome 或 Edge")
    os.makedirs(PROFILE_DIR, exist_ok=True)
    args = [
        chrome,
        "--remote-debugging-port=%d" % CDP_PORT,
        "--user-data-dir=%s" % PROFILE_DIR,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-session-crashed-bubble",
        "--disable-features=Translate",
        # 从打包后的进程里拉起 Chrome 时，Chrome 自带的沙箱会初始化失败并秒退
        # （exit code 0x80000003），这两个参数是必须的。
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--window-size=1500,1000",
        HOME_URL,
    ]
    proc = subprocess.Popen(
        args,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        close_fds=True,
        creationflags=getattr(subprocess, "DETACHED_PROCESS", 0),
    )
    STATE["chrome"] = proc
    log("已启动浏览器，等待调试端口…")

    def port_up(wait):
        end = time.time() + wait
        while time.time() < end:
            try:
                http_json("http://127.0.0.1:%d/json/version" % CDP_PORT, timeout=1)
                return True
            except Exception:
                time.sleep(0.5)
        return False

    if not port_up(8):
        # 无窗口进程里 Popen 可能被 Chrome 拒绝，退回 ShellExecute
        try:
            params = " ".join('"%s"' % a if " " in a else a for a in args[1:])
            r = ctypes.windll.shell32.ShellExecuteW(None, "open", args[0], params, None, 1)
            log("改用 ShellExecute 启动（返回 %s）" % r)
        except Exception as exc:  # noqa: BLE001
            log("ShellExecute 失败：%s" % exc)
        if not port_up(20):
            raise RuntimeError("调试端口没起来，可能被杀软或 Chrome 自身的沙箱拦住了")

    # 重新点「启动」时作废旧连接、旧 watcher，免得两套注入互相打架（旧 watcher 靠 gen 退出）
    old_ws = STATE.get("ws") or {}
    with STATE_LOCK:
        STATE["gen"] = STATE.get("gen", 0) + 1
        gen = STATE["gen"]
        STATE["ws"] = {}
        STATE["seen"] = set()
        STATE["meta"] = {}
    for w in old_ws.values():
        try:
            w.close()
        except Exception:
            pass

    def probe(ws, timeout=4):
        """读页面里的脚本状态；正在跳转 / 上下文没建好时返回 None，下一轮再看。"""
        try:
            r = ws.call("Runtime.evaluate",
                        {"expression": PROBE_JS, "returnByValue": True},
                        timeout=timeout)
        except Exception:
            return None
        raw = (r.get("result") or {}).get("value")
        if not isinstance(raw, str) or not raw:
            return None
        try:
            return json.loads(raw)
        except ValueError:
            return None

    def ensure(tid, url, ws):
        """页面已经加载完却没跑脚本 → 刷新一次让它重新加载。

        addScriptToEvaluateOnNewDocument 只对「注册之后」的新文档生效：如果某个
        标签页是在注册的同一瞬间开始导航的，这页可能永远缺脚本，以前只能靠用户
        手动 F5。这里每轮巡检补上。节流：同一页 6 秒内不重复刷，连续补救无效
        放宽到 30 秒，避免刷新风暴。
        """
        if not _is_mooc1_page(url):
            return
        info = probe(ws)
        if not info:
            return
        if info.get("eye") or info.get("started"):
            with STATE_LOCK:
                meta = STATE["meta"].get(tid)
                if meta:
                    meta["miss"] = 0
            return
        if info.get("ready") != "complete":
            return                          # 还在加载，等加载完再看
        now = time.time()
        with STATE_LOCK:
            if gen != STATE.get("gen"):
                return
            meta = STATE["meta"].setdefault(tid, {})
            miss = meta.get("miss", 0)
            wait = 6 if miss < 3 else 30
            if now - meta.get("reloadAt", 0) < wait:
                return
            meta["reloadAt"] = now
            meta["miss"] = miss + 1
        try:
            ws.call("Page.reload", timeout=6)
            log("页面里没跑脚本，已刷新让它生效：%s" % (url or "")[:50])
        except Exception as exc:  # noqa: BLE001
            log("刷新页面失败：%s" % str(exc)[:40])

    def bind(target):
        tid = target.get("id")
        url = target.get("url") or ""
        if not tid:
            return False
        with STATE_LOCK:
            if gen != STATE.get("gen") or tid in (STATE.get("ws") or {}):
                return False
        ws = None
        try:
            ws = WS(target["webSocketDebuggerUrl"])
            ws.call("Page.enable")
            ws.call("Page.addScriptToEvaluateOnNewDocument", {"source": script})
        except Exception as exc:  # noqa: BLE001
            log("绑定标签页失败：%s" % exc)
            if ws:
                ws.close()
            return False
        with STATE_LOCK:
            if gen != STATE.get("gen"):
                ws.close()
                return False
            STATE["ws"][tid] = ws
            STATE["seen"].add(tid)
            STATE["meta"][tid] = {"url": url}
        log("已绑定标签页：%s" % (url[:60] or "(空白页)"))
        # 注册只对之后的新文档生效；这页要是已经加载完了，立刻看一眼脚本在不在
        ensure(tid, url, ws)
        return True

    def watcher():
        while True:
            with STATE_LOCK:
                if gen != STATE.get("gen"):
                    return
            try:
                for t in http_json("http://127.0.0.1:%d/json/list" % CDP_PORT, timeout=2):
                    with STATE_LOCK:
                        if gen != STATE.get("gen"):
                            return
                    if t.get("type") != "page":
                        continue
                    tid = t.get("id")
                    url = t.get("url") or ""
                    with STATE_LOCK:
                        ws = (STATE.get("ws") or {}).get(tid)
                        meta = (STATE.get("meta") or {}).get(tid)
                        if meta is not None:
                            meta["url"] = url
                    if ws is None or ws.closed:
                        bind(t)
                    else:
                        ensure(tid, url, ws)
            except Exception:
                pass
            time.sleep(2)

    url = "http://127.0.0.1:%d/json/list" % CDP_PORT
    for _ in range(20):
        try:
            targets = [t for t in http_json(url) if t.get("type") == "page"]
        except Exception:
            targets = []
        if targets:
            for t in targets:
                bind(t)
            break
        time.sleep(0.3)

    if not STATE["seen"]:
        raise RuntimeError("没找到可注入的标签页")

    threading.Thread(target=watcher, daemon=True).start()
    log("注入完成：已开和以后新开的标签页都会自动带上脚本。")


def script_source():
    base = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
    path = os.path.join(base, "autobrush.user.js")
    with open(path, "r", encoding="utf-8") as fh:
        return fh.read()


# ---------------------------------------------------------------- GUI

def reinject_pages(pages, min_interval=6.0):
    """学习页里找不到脚本时的兜底：重新登记注入并刷新该页。

    返回 (已刷新页数, 因节流跳过的页数)。优先用绑定时那条长连接发 Page.reload，
    同一连接上的注入注册必然覆盖重载出来的新文档；没绑定的页就地注册再刷。
    """
    done = 0
    skipped = 0
    now = time.time()
    with STATE_LOCK:
        ws_map = dict(STATE.get("ws") or {})
        meta_map = STATE.get("meta") or {}
    for t in pages:
        tid = t.get("id")
        if not tid:
            continue
        meta = meta_map.get(tid)
        if meta is not None and now - meta.get("reloadAt", 0) < min_interval:
            skipped += 1
            continue
        ws = ws_map.get(tid)
        own = False
        try:
            if ws is None or ws.closed:
                ws = WS(t["webSocketDebuggerUrl"])
                own = True
                ws.call("Page.enable")
                ws.call("Page.addScriptToEvaluateOnNewDocument", {"source": script_source()})
            ws.call("Page.reload", timeout=6)
            done += 1
            if meta is not None:
                meta["reloadAt"] = now
                meta["miss"] = meta.get("miss", 0) + 1
        except Exception:
            pass
        finally:
            if own and ws is not None:
                ws.close()
    return done, skipped


def read_script_state():
    """从已绑定的学习页里读脚本状态（localStorage['dsh-eye-runner']）。"""
    try:
        targets = [t for t in http_json("http://127.0.0.1:%d/json/list" % CDP_PORT, timeout=2)
                   if t.get("type") == "page"]
    except Exception:
        return None, "读不到标签页"
    pages = [t for t in targets if "mooc1.chaoxing.com" in t.get("url", "")]
    if not pages:
        return None, "还没打开学习页 —— 去 Chrome 里点进一节课"
    with STATE_LOCK:
        bound = dict(STATE.get("ws") or {})
    err = ""
    for t in pages:
        ws = bound.get(t.get("id"))
        own = False
        try:
            if ws is None or ws.closed:
                ws = WS(t["webSocketDebuggerUrl"])
                own = True
            r = ws.call("Runtime.evaluate", {
                "expression": "localStorage.getItem('dsh-eye-runner')",
                "returnByValue": True}, timeout=4)
            raw = (r.get("result") or {}).get("value") or ""
            if raw:
                return json.loads(raw), ""
        except Exception as exc:  # noqa: BLE001
            err = str(exc)[:60]
        finally:
            if own and ws is not None:
                ws.close()
    return None, err


class App:
    def __init__(self):
        self.root = tk.Tk()
        self.root.title("chaoxing-autobrush · 超星自动学习启动器 · %s" % VERSION)
        self.root.geometry("620x660")
        # 不再强制置顶，窗口可以被其它窗口正常盖住
        self.root.attributes("-topmost", False)

        cfg = load_cfg()
        # 页面脚本 log 的去重游标：用来把新增条目转发到下方日志框
        self._script_log_seen = set()
        pad = {"padx": 12, "pady": 4}

        tk.Label(self.root, text="超星自动学习启动器", font=("Microsoft YaHei", 13, "bold")).pack(pady=(12, 2))
        tk.Label(self.root, text="填好 API 就能用：脚本会自动播课、答题、过验证码",
                 fg="#666").pack(pady=(0, 10))

        # 分两页：主界面保持紧凑（日志框才不会被屏幕底边裁掉），
        # 提示词和模型参数放第二页，需要时点过去改。
        nb = ttk.Notebook(self.root)
        nb.pack(fill="x", padx=12)
        page1 = tk.Frame(nb)
        page2 = tk.Frame(nb)
        nb.add(page1, text="  基本设置  ")
        nb.add(page2, text="  提示词与模型参数  ")

        # ---------- 第一页：API 与播放 ----------
        self.vars = {}
        rows = [
            ("api_key", "API Key", True),
            ("base_url", "接口地址", False),
            ("model", "模型", False),
            ("vlm", "识图模型", False),
        ]
        for key, label, secret in rows:
            f = tk.Frame(page1)
            f.pack(fill="x", **pad)
            tk.Label(f, text=label, width=14, anchor="w").pack(side="left")
            var = tk.StringVar(value=cfg.get(key, ""))
            ent = tk.Entry(f, textvariable=var, show="*" if secret else None)
            ent.pack(side="left", fill="x", expand=True)
            self.vars[key] = var

        self.vars["base_url"].set(cfg.get("base_url") or "https://api.deepseek.com/v1")
        self.vars["model"].set(cfg.get("model") or "deepseek-chat")
        # 识图模型留空就复用上面的模型：只填一个 key 也能用
        self.vars["vlm"].set(cfg.get("vlm") or "")
        tk.Label(page1, text="识图模型留空 = 用同一个模型（验证码识别靠它）",
                 fg="#999", font=("Microsoft YaHei", 8)).pack(anchor="w", padx=12)

        sp = tk.Frame(page1)
        sp.pack(fill="x", padx=12, pady=(6, 0))
        tk.Label(sp, text="播放倍速", width=14, anchor="w").pack(side="left")
        # 4.5.3 起默认 1.0，并回填上次保存的倍速
        self.rate = tk.StringVar(value=str(cfg.get("rate", 1.0)))
        ttk.Combobox(sp, textvariable=self.rate, values=["1.0", "1.5", "2.0"],
                     width=6, state="readonly").pack(side="left")
        tk.Label(sp, text="部分课程播放器拒绝改速，会自动按 1.0 播放", fg="#999",
                 font=("Microsoft YaHei", 8)).pack(side="left", padx=6)

        tk.Label(page1, justify="left", fg="#888", font=("Microsoft YaHei", 8),
                 text="首次使用：点「启动」→ 在弹出的 Chrome 里登录超星 → 点进一节课\n"
                      "卡住了点「重新识别」；一直 UNKNOWN 就关掉启动器重开、点启动、再按 F5\n"
                      "播放进度总被平台拉回去，把倍速调低一档\n"
                      "提示词和模型参数在右边第二个标签页里改").pack(
            anchor="w", padx=12, pady=(12, 6))

        # ---------- 第二页：模型参数与提示词（全部可留空，留空走内置默认）----------
        prow = tk.Frame(page2)
        prow.pack(fill="x", padx=8, pady=(8, 0))
        tk.Label(prow, text="温度", anchor="w").pack(side="left")
        self.temperature = tk.StringVar(value=str(cfg.get("temperature", 0)))
        tk.Spinbox(prow, textvariable=self.temperature, from_=0, to=2, increment=0.1,
                   width=5).pack(side="left", padx=(4, 12))
        tk.Label(prow, text="最大输出", anchor="w").pack(side="left")
        self.max_tokens = tk.StringVar(value=str(cfg.get("max_tokens", 800)))
        tk.Spinbox(prow, textvariable=self.max_tokens, from_=64, to=32768, increment=64,
                   width=7).pack(side="left", padx=(4, 12))
        tk.Label(prow, text="思考强度", anchor="w").pack(side="left")
        self.effort = tk.StringVar(value=str(cfg.get("reasoning_effort_label") or "默认"))
        ttk.Combobox(prow, textvariable=self.effort, values=["默认", "低", "中", "高"],
                     width=6, state="readonly").pack(side="left", padx=4)

        erow = tk.Frame(page2)
        erow.pack(fill="x", padx=8, pady=(6, 0))
        tk.Label(erow, text="额外参数", anchor="w").pack(side="left")
        self.extra_body = tk.StringVar(value=str(cfg.get("extra_body") or ""))
        tk.Entry(erow, textvariable=self.extra_body).pack(
            side="left", fill="x", expand=True, padx=(4, 0))
        tk.Label(page2, text='JSON，例如 {"enable_thinking": true}，会并入请求体（可调 top_p 等）',
                 fg="#999", font=("Microsoft YaHei", 8)).pack(anchor="w", padx=8)

        tk.Label(page2, text="题目模板（显示的就是实际发送的内容，可改；{q}=题目，{opts}=选项）",
                 anchor="w").pack(anchor="w", padx=8, pady=(8, 2))
        self.txt_prompt = tk.Text(page2, height=11, font=("Microsoft YaHei", 9), wrap="word")
        self.txt_prompt.pack(fill="x", padx=8)
        self.txt_prompt.insert("1.0", initial_prompt_user(cfg))
        tk.Label(page2, text="清空则只发题干和选项，不带判题要求（不建议）；写 JSON 花括号不用转义",
                 fg="#999", font=("Microsoft YaHei", 8)).pack(anchor="w", padx=8)
        tk.Label(page2, text="系统提示词（显示的就是实际发送的内容，可改；清空 = 不发送）",
                 anchor="w").pack(anchor="w", padx=8, pady=(6, 2))
        self.txt_system = tk.Text(page2, height=5, font=("Microsoft YaHei", 9), wrap="word")
        self.txt_system.pack(fill="x", padx=8)
        self.txt_system.insert("1.0", initial_system_prompt(cfg))
        tk.Label(page2, text="点「启动」、「保存并退出」或直接关窗口都会存盘；留空则请求里不带 system 消息",
                 fg="#999", font=("Microsoft YaHei", 8)).pack(anchor="w", padx=8, pady=(0, 8))

        bar = tk.Frame(self.root)
        bar.pack(fill="x", padx=12, pady=(10, 4))
        self.btn = tk.Button(bar, text="启动", width=12, command=self.start)
        self.btn.pack(side="left")
        tk.Button(bar, text="保存并退出", width=12, command=self.quit).pack(side="left", padx=8)
        self.btn_refresh = tk.Button(bar, text="重新识别", width=12, command=self.refresh_tasks)
        self.btn_refresh.pack(side="left", padx=8)
        self.status = tk.Label(bar, text="就绪", fg="#0a7")
        self.status.pack(side="left", padx=8)

        # ---- 实时状态面板：直接读浏览器里脚本的 localStorage ----
        box = tk.LabelFrame(self.root, text="脚本状态", padx=8, pady=6)
        box.pack(fill="x", padx=12, pady=(6, 0))
        self.st_main = tk.Label(box, text="未启动", anchor="w", justify="left",
                                font=("Consolas", 10, "bold"), fg="#333")
        self.st_main.pack(fill="x")
        self.st_sub = tk.Label(box, text="", anchor="w", justify="left",
                               font=("Microsoft YaHei", 8), fg="#777")
        self.st_sub.pack(fill="x", pady=(2, 0))
        # 4.5.3：播放卡顿自动降到 1.0x 时显示黄色提示条
        self.st_tip = tk.Label(box, text="提示：播放卡顿，倍速已自动切到 1.0x",
                               anchor="w", justify="left",
                               font=("Microsoft YaHei", 9), fg="#b8860b", bg="#fff8dc")
        self._rate_locked_shown = False

        self.logbox = tk.Text(self.root, height=6, state="disabled", bg="#111", fg="#8f8",
                              font=("Consolas", 9))
        self.logbox.pack(fill="both", expand=True, padx=12, pady=(6, 12))
        self.root.protocol("WM_DELETE_WINDOW", self.quit)

        # 按内容实际需要的高度开窗：不同 DPI／字号／提示词长度下，
        # 固定高度会把底部日志框挤出窗口（4.4.2 提示词框变高后就踩到了）
        try:
            self.root.update_idletasks()
            scale = self.root.winfo_fpixels("1i") / 96.0
            cap = int(self.root.winfo_screenheight() / max(scale, 1.0)) - 60
            self.root.geometry("620x%d" % max(620, min(self.root.winfo_reqheight(), cap)))
        except Exception:
            pass

    def log(self, msg):
        line = time.strftime("%H:%M:%S ") + str(msg)
        try:
            print(line, flush=True)
        except Exception:
            pass
        try:
            with open(LOG_PATH, "a", encoding="utf-8") as fh:
                fh.write(line + "\n")
        except Exception:
            pass
        self.logbox.configure(state="normal")
        self.logbox.insert("end", time.strftime("%H:%M:%S ") + str(msg) + "\n")
        self.logbox.see("end")
        self.logbox.configure(state="disabled")

    def collect_cfg(self):
        """把界面上的所有输入收成一个配置字典。"""
        cfg = {k: v.get().strip() for k, v in self.vars.items()}
        cfg["temperature"] = self.temperature.get().strip() or "0"
        cfg["max_tokens"] = self.max_tokens.get().strip() or "800"
        label = (self.effort.get() or "").strip()
        cfg["reasoning_effort_label"] = label
        # 中文选项映射成各家都认的 reasoning_effort；「默认」就不带这个字段
        cfg["reasoning_effort"] = {"低": "low", "中": "medium", "高": "high"}.get(label, "")
        cfg["extra_body"] = self.extra_body.get().strip()
        cfg["prompt_user"] = self.txt_prompt.get("1.0", "end").strip()
        cfg["prompt_system"] = self.txt_system.get("1.0", "end").strip()
        # 标记「用户已经见过/保存过这两个框」：以后留空就按空的发，
        # 不再回填内置文案（否则用户永远清不掉）
        cfg["prompt_user_seeded"] = True
        cfg["prompt_system_seeded"] = True
        try:
            cfg["rate"] = float(self.rate.get())
        except Exception:
            cfg["rate"] = 1.0
        return cfg

    def pipe_script_log(self, lines):
        """把页面脚本的 log 转发到下方日志框（状态一变一条、进度每 10% 一条）。
        第一次只登记已有条目，免得把历史 40 条一次性刷出来。"""
        if not lines:
            return
        if not self._script_log_seen:
            self._script_log_seen = set(lines)
            return
        fresh = [x for x in lines if x not in self._script_log_seen]
        if not fresh:
            return
        for x in fresh:
            self._script_log_seen.add(x)
        if len(self._script_log_seen) > 400:
            self._script_log_seen = set(sorted(self._script_log_seen)[-200:])
        for x in fresh:
            self.log("[页面] " + x)

    # ------------------------------------------------------------ 手动刷新

    def refresh_tasks(self):
        """重新识别所有任务点，并自动从未完成的继续。"""
        self.btn_refresh.configure(state="disabled", text="识别中…")
        threading.Thread(target=self._refresh_worker, daemon=True).start()

    def _refresh_worker(self):
        msg = ""
        try:
            # 系统代理连 127.0.0.1 也会劫持（会拿到 502），这里显式绕开
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            try:
                raw = opener.open(
                    "http://127.0.0.1:%d/json/list" % CDP_PORT, timeout=4
                ).read().decode("utf-8", "replace")
                targets = json.loads(raw)
            except Exception:
                targets = None

            if targets is None:
                msg = "浏览器还没启动，请先点「启动」"
            else:
                pages = [t for t in targets
                         if t.get("type") == "page" and
                         "mooc1.chaoxing.com" in (t.get("url") or "")]
                if not pages:
                    msg = "没有打开学习页 —— 去 Chrome 里点进一节课"
                else:
                    expr = (
                        "(function(){try{"
                        "if(window.__dshEye&&window.__dshEye.refresh){"
                        "var r=window.__dshEye.refresh();"
                        "return JSON.stringify({ok:1,total:(r&&r.total)||0,"
                        "todo:(r&&r.todo)||0});}"
                        "return JSON.stringify({ok:0});}"
                        "catch(e){return JSON.stringify({ok:0})}})()"
                    )
                    hit = 0
                    total = 0
                    todo = 0
                    with STATE_LOCK:
                        bound = dict(STATE.get("ws") or {})
                    for t in pages:
                        ws = bound.get(t.get("id"))
                        own = False
                        try:
                            if ws is None or ws.closed:
                                ws = WS(t["webSocketDebuggerUrl"])
                                own = True
                            r = ws.call("Runtime.evaluate",
                                        {"expression": expr, "returnByValue": True},
                                        timeout=6)
                            # WS.call 返回 CDP 响应的 result 字段
                            val = ((r or {}).get("result") or {}).get("value")
                            info = json.loads(val) if isinstance(val, str) else {}
                            if info.get("ok"):
                                hit += 1
                                total = max(total, int(info.get("total") or 0))
                                todo = max(todo, int(info.get("todo") or 0))
                        except Exception:
                            pass
                        finally:
                            if own and ws is not None:
                                try:
                                    ws.close()
                                except Exception:
                                    pass
                    if hit:
                        msg = "已重新识别 %d 个任务点，%d 个未完成，自动继续" % (total, todo)
                    else:
                        # 页面里没脚本（这页加载时还没注册上注入）：直接重新注入并刷新，
                        # 不再只丢一句提示让用户自己按 F5
                        study_pages = [t for t in pages if _is_mooc1_page(t.get("url") or "")]
                        reloaded, skipped = reinject_pages(study_pages or pages)
                        if reloaded:
                            msg = "学习页里没有脚本，已重新注入并刷新 %d 个页面，稍候自动开始" % reloaded
                        elif skipped:
                            msg = "页面刚刷新过、还在加载，稍等几秒再点"
                        else:
                            msg = "学习页里没有脚本，刷新失败：请点「启动」后按 F5 刷新学习页"
        except Exception as exc:  # noqa: BLE001
            msg = "刷新失败：%s" % str(exc)[:40]

        def done():
            self.log("手动刷新：" + msg)
            try:
                self.btn_refresh.configure(state="normal", text="重新识别")
            except Exception:
                pass

        try:
            self.root.after(0, done)
        except Exception:
            pass

    def start(self):
        cfg = self.collect_cfg()
        if not cfg["api_key"]:
            messagebox.showwarning("缺少 API Key", "请先填 API Key（DeepSeek、百炼或任意 OpenAI 兼容服务）")
            return
        if not cfg["base_url"]:
            cfg["base_url"] = "https://api.deepseek.com/v1"
        if not cfg["model"]:
            cfg["model"] = "deepseek-chat"
        # 识图留空就复用同一个模型
        if not cfg["vlm"]:
            cfg["vlm"] = cfg["model"]
        rate = cfg["rate"]
        where = save_cfg(cfg)
        self.log("配置已保存到 %s" % (where or "内存（文件不可写，仅本次有效）"))
        self.log("模型参数：温度 %s ｜ 最大输出 %s ｜ 思考强度 %s ｜ 额外参数 %s" % (
            cfg["temperature"], cfg["max_tokens"],
            cfg["reasoning_effort"] or "默认", cfg["extra_body"] or "无"))
        if cfg["prompt_user"] or cfg["prompt_system"]:
            self.log("已启用自定义提示词（题目模板 %d 字，系统提示 %d 字）" % (
                len(cfg["prompt_user"]), len(cfg["prompt_system"])))

        self.btn.configure(state="disabled")
        self.status.configure(text="运行中", fg="#0a7")

        try:
            ok, err = probe_vision(cfg)
            if ok:
                self.log("识图模型可用：%s（验证码能自动过）" % cfg["vlm"])
            else:
                self.log("当前模型不识图（%s），试着自动找一个…" % err)
                found = discover_vision_model(cfg, self.log)
                if found:
                    cfg["vlm"] = found
                    ok = True
                else:
                    self.log("找不到识图模型，验证码将需要手动输一次")
                    cfg["vlm"] = ""       # 让代理直接回 no-vlm，不反复试
                save_cfg(cfg)

            if STATE["proxy"] is None:
                STATE["proxy"] = start_proxy(cfg)
                self.log("本地代理已启动：127.0.0.1:%d" % PROXY_PORT)
            inject(script_source(), self.log, rate)
            self.log("播放倍速：%sx" % rate)
            self.start_status_poll()
        except Exception as exc:  # noqa: BLE001
            self.log("出错：%s" % exc)
            messagebox.showerror("启动失败", str(exc))
            self.btn.configure(state="normal")
            self.status.configure(text="失败", fg="#c00")

    def start_status_poll(self):
        if STATE.get("polling"):
            return
        STATE["polling"] = True

        def worker():
            while STATE.get("polling"):
                st, err = read_script_state()
                try:
                    self.root.after(0, lambda s=st, e=err: self.render_state(s, e))
                except Exception:
                    return
                time.sleep(3)

        threading.Thread(target=worker, daemon=True).start()

    def render_state(self, st, err):
        if err:
            self.st_main.configure(text="● " + err, fg="#c00")
            self.st_sub.configure(text="")
            return
        st = st or {}
        # 页面脚本的运行轨迹转发到下方日志框（更详细、更连续）
        self.pipe_script_log(st.get("log") or [])
        note = st.get("note") or "(脚本还没写状态)"
        done, total = st.get("done", 0), st.get("total", 0)
        pct = st.get("pct", 0)

        color = "#0a7"
        if any(k in note for k in ("NEEDS_AI", "STUCK", "cooldown", "chapter-pending", "no-")):
            color = "#e8a000"
        if "CAPTCHA" in note or "all-done" in note:
            color = "#c00"

        locked = bool(st.get("rateLocked"))
        if locked != getattr(self, "_rate_locked_shown", False):
            self._rate_locked_shown = locked
            if locked:
                self.st_tip.pack(fill="x", pady=(4, 0))
                self.log("提示：播放卡顿，倍速已自动切到 1.0x")
            else:
                self.st_tip.pack_forget()
        self.st_main.configure(text="● %s%s" % (note, " [1.0x]" if locked else ""), fg=color)
        logs = st.get("log") or []
        last = logs[-1] if logs else ""
        self.st_sub.configure(
            text="已完成 %s/%s   播放 %s%%   最近：%s" % (done, total, pct, last))

    def quit(self):
        # 「保存并退出」和直接关窗口都走这里：把界面上的改动落盘。
        # 否则用户改了系统提示词却没点「启动」，改动会白丢。
        try:
            save_cfg(self.collect_cfg())
        except Exception:
            pass
        try:
            with STATE_LOCK:
                STATE["gen"] = STATE.get("gen", 0) + 1       # 让巡检线程退出
                ws_map = dict(STATE.get("ws") or {})
                STATE["ws"] = {}
            for w in ws_map.values():
                w.close()
        except Exception:
            pass
        self.root.destroy()

    def run(self):
        if "--auto" in sys.argv:          # 自测用：跳过点按钮
            self.root.after(400, self.start)
        self.root.mainloop()


if __name__ == "__main__":
    # 用 console 模式构建（无控制台的 exe 里 Chrome 会秒退 0x80000003），
    # 起来后立刻把控制台窗口藏掉，观感上还是一个纯窗口程序。
    if getattr(sys, "frozen", False):
        try:
            hwnd = ctypes.windll.kernel32.GetConsoleWindow()
            if hwnd:
                ctypes.windll.user32.ShowWindow(hwnd, 0)
        except Exception:
            pass
    App().run()
