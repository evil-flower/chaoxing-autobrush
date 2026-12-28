// ==UserScript==
// @name         超星学习通自动学习助手 (autobrush)
// @namespace    https://github.com/evil-flower/chaoxing-autobrush
// @version      4.5.6
// @description  超星 mooc1 视频/课件自动播、弹题与章节测验自动作答、风控验证码自动识别（本地代理 + 任意 OpenAI 兼容模型）；重新识别 API + 卡死自愈，界面由启动器提供
// @author       evil-flower
// @match        https://mooc1.chaoxing.com/mycourse/studentstudy*
// @match        https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu*
// @match        https://mooc1.chaoxing.com/antispiderShowVerify*
// @match        https://mooc1.chaoxing.com/*processVerify*
// @grant        none
// @run-at       document-idle
// @noframes
// ==/UserScript==

/**
 * 说明
 * ----
 * 4.5.6 新增「解码/加载错误自愈」：播放器报「视频文件损坏或使用了浏览器不支持
 *   的功能，播放终止」（video.error 非空、currentTime 钉死在坏点）时，不再走
 *   卡顿自愈的「重识别 → 整页重载」——坏点在文件里的位置固定，重载后同一处照样
 *   报错，反而变成反复刷新、招来风控验证码。改为原地恢复：清播放器错误 →
 *   重新加载 → 把进度钉到坏点之后几秒从后续关键帧接着播；连试 5 次不行冷却
 *   60 秒再试，全程不刷新页面。
 *
 * 这个脚本只做「机械劳动」：播放视频、滚动课件、识别任务点、解析被字体混淆的题干、
 * 点选选项、提交、翻下一节。判断题目的部分交给本地代理 ask-proxy.py（可接任意
 * OpenAI 兼容接口），代理不可用时会回落到本地规则。
 *
 * 状态都存在 localStorage['dsh-eye-runner']：
 *   enabled   是否启用
 *   auto      是否自动判题（关掉就只播视频，遇到题会停在 NEEDS_AI:*）
 *   note      当前状态：VIDEO xx% / NEEDS_AI:quiz / NEEDS_AI:popup / advanced / ...
 *   done,total 当前小节的任务点完成数
 *   qz        解码后的题目 {items:[{q,o:[...]}]}
 *   ans       回写的答案下标（手动模式用）
 *   autoLog   自动判题日志
 *
 * 停止：localStorage 里把 enabled 改成 false，或调 window.__dshEye.stop()
 *
 * 4.4.0
 * ---------------------------------
 * 本脚本不在网页里注入任何界面。「重新识别」按钮在启动器窗口里，
 * 它通过 CDP 调用 window.__dshEye.refresh()（等价于 rescanTasks(true)）：
 *   1. 清空判题/弹题/翻页等所有中间态与内存缓存（这些脏状态是无限卡死的主因）；
 *   2. 重新扫描卡片帧里的全部任务点，清单写入 state.scan；
 *   3. 恢复运行并立即从第一个「未完成」的任务点继续，已完成的不会重刷；
 *   4. 卡片帧读不到时自动整页重载一次。
 * 看门狗另外会盯着长时间不变的状态：先软重置，仍卡则整页重载，
 * 不点按钮也能从识别失败里爬出来。
 *
 * 4.3.1 修复「一节课卡在 UNKNOWN、一个视频都不播」：
 *   · 完成判定补上平台自己的 ans-job-finished class —— aria-label 会滞后，
 *     只认它会把 2/3 显示成 1/3，还会把已刷完的视频从头重播；
 *   · 超星视频是 preload="none"，不主动 play() 就永远拿不到 duration，
 *     而旧逻辑要等 duration 有效才肯 play()，形成死锁。现在主动点开
 *     video.js 大播放按钮并 play() 唤起加载，状态记 LOAD_VIDEO；
 *     30 秒仍加载不出元数据（多半是视频签名过期）则整页重载一次，
 *     让页面重新生成带新签名的 src（2 分钟节流）。
 *
 * 4.5.3 新增「播放卡顿自愈」：
 *   视频处于播放状态、currentTime 却 20 秒不往前走（缓冲死锁 / 播放器被
 *   倍速搞死 / 媒体流中断），先强制把倍速退回 1.0 再重新识别一遍；同一节
 *   里第二次还卡、或本来就是 1x，才整页重载一次（2 分钟节流，最多 2 次，
 *   之后停在 STALL_HOLD 等人看，不无限刷新）。倍速一旦因卡顿锁定 1.0，
 *   本小节内不再提速；手动「重新识别」或切到下一节后重新允许尝试。
 *   同时修「1.0 倍速也一直暂停」：
 *   · 新增播放保活 keepPlaying（1 秒一次，暂停就 play，不设重试上限）；
 *   · 新增 pause 事件自愈（被平台暂停后 120ms 抢回）；
 *   · 只停「已完成任务点」的视频，选错目标时不会再把它之外正在播的那条
 *     也 pause 掉（旧逻辑是「非当前目标一律停」，这是假暂停的元凶）。
 *
 * 4.4.3 修复「视频一直暂停、进度永远 0%」：
 *   超星播放器一检测到 playbackRate 变化就 pause 并把速率重置回 1（实测
 *   1.25 / 1.5 / 2.0 都一样）。旧逻辑每 3 秒设一次倍速，于是形成
 *   「设速 → 暂停 → 重播 → 设速」的死循环。现在每个视频只试一次倍速，
 *   被重置就永久退回 1x，并把这件事写进日志。
 *
 * 4.4.2 只改启动器（本脚本无逻辑改动）：
 *   系统提示词框改为「显示即可编辑、即实际发送内容」，留空 = 请求里不带
 *   system 消息；改了会存进 config.json。
 *
 * 4.4.1 只改了启动器里的系统提示词（本脚本无逻辑改动）：
 *   学科从写死《军事理论》改成通用（按题目自身学科作答），并要求作答前
 *   逐项判断、再复核一遍（漏选/多选/否定词/反向问法），最后只输出 JSON。
 *
 * 4.4.0 新增/调整：
 *   · 本节全完成后 4~9 秒就切下一节（原来 12~30 秒），并把 advancing /
 *     advanced 写进状态，启动器据此能看到「检测完成 → 切下一节」；
 *   · 日志更密：save() 里做状态变化去重（状态一变一条、VIDEO 每 10%
 *     一条），启动器轮询时转发到下方日志框，前缀「[页面]」。
 */
(function () {
  'use strict';

  if (!/mooc1\.chaoxing\.com$/.test(location.hostname)) return;
  var onStudy = location.pathname.indexOf('/mycourse/studentstudy') === 0;
  var onVerify = /antispiderShowVerify|processVerify/.test(location.href);
  if (!onStudy && !onVerify) return;
  if (window.__dshEyeStarted) return;
  window.__dshEyeStarted = true;

  var KEY = 'dsh-eye-runner';
  var PROXY = 'http://127.0.0.1:8799/ask';

  // ---------- 零、风控验证码（【9010】） ----------
  // 平台在请求过密时会整页替换成验证码。图片交给本地代理的视觉模型认，
  // 认出来直接提交表单；提交用 form.submit()，页面上的「提交」是个
  // <a href="javascript:;">，合成 click 不会触发它。
  var CAPTCHA_KEY = 'dsh-eye-captcha';

  function solveCaptcha() {
    var img = document.querySelector('img[src*="processVerify"]');
    var inp = document.getElementById('ucode');
    if (!img || !inp) return false;

    // 同一张图只认一次，避免死循环狂刷 API
    var seen = sessionStorage.getItem(CAPTCHA_KEY) || '';
    if (seen === img.src) return true;
    // 一次会话最多试 3 次，失败就留给人工，别把 API 刷爆
    var tries = parseInt(sessionStorage.getItem(CAPTCHA_KEY + '-n') || '0', 10);
    if (tries >= 3) return true;
    sessionStorage.setItem(CAPTCHA_KEY + '-n', String(tries + 1));
    sessionStorage.setItem(CAPTCHA_KEY, img.src);

    var cv = document.createElement('canvas');
    cv.width = img.naturalWidth || 100;
    cv.height = img.naturalHeight || 40;
    try { cv.getContext('2d').drawImage(img, 0, 0); } catch (e) { return true; }
    var dataUrl = cv.toDataURL('image/png');

    var form = inp.closest('form');
    fetch('http://127.0.0.1:8799/captcha', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ img: dataUrl })
    }).then(function (r) { return r.json(); })
      .then(function (j) {
        var code = (j && j.t) || '';
        var s = load();
        var noVlm = j && j.err === 'no-vlm';
        log(s, 'captcha -> ' + (code || (noVlm ? '无识图模型' : '?')));
        // 触发过风控就冷却一段时间，别解完立刻又撞上去
        s.coolUntil = Date.now() + 6 * 60000 + Math.floor(Math.random() * 6 * 60000);
        if (!code || code.length < 3) {
          // 识别不了就别反复刷新（会一直撞验证码），停下来等人手动输
          s.note = 'CAPTCHA_MANUAL';
          s.captchaAt = Date.now();
          save(s);
          return;
        }
        save(s);
        inp.value = code;
        if (form) {
          // 独立验证页：走浏览器原生提交，让服务端自己的跳转链生效
          if (/antispiderShowVerify/.test(location.href)) {
            try { form.submit(); } catch (e) { location.reload(); }
            return;
          }
          // 学习页内嵌的验证码：用 fetch 提交，避免被表单 action 带到内层 ajax 壳
          var fd = new FormData(form);
          fd.set('ucode', code);
          fetch(form.getAttribute('action') || location.href, {
            method: 'POST',
            body: fd,
            credentials: 'same-origin'
          }).then(function () {
            // 多等一会儿再刷新：太急会导致卡片帧加载不出来
            setTimeout(function () { location.replace(location.href); }, 2500);
          }).catch(function () { location.replace(location.href); });
          return;
        }
        location.reload();
      })
      .catch(function () { location.reload(); });

    return true;
  }

  if (solveCaptcha()) return;

  function load() { try { return JSON.parse(localStorage.getItem(KEY) || 'null') || {}; } catch (e) { return {}; } }
  function save(s) {
    try {
      // 状态一变就记一条、VIDEO 每 10% 记一条：启动器日志框据此显示连续的
      // 运行轨迹，又不会被 3 秒一次的 tick 刷屏。
      var note = String(s.note || '');
      if (note) {
        var key = note.replace(/VIDEO \d+%/, 'VIDEO');
        if (key !== s.logKey) {
          s.logKey = key;
          log(s, note);
          if (/^VIDEO/.test(note)) {
            s.logPct = parseInt(note.replace(/\D/g, ''), 10) || 0;
          }
        } else if (/^VIDEO \d+%/.test(note)) {
          var p = parseInt(note.replace(/\D/g, ''), 10) || 0;
          if (p - (s.logPct || 0) >= 10) { s.logPct = p; log(s, note); }
        }
      }
      localStorage.setItem(KEY, JSON.stringify(s));
    } catch (e) {}
  }
  function log(s, line) {
    s.log = s.log || [];
    s.log.push(new Date().toTimeString().slice(0, 8) + ' ' + line);
    while (s.log.length > 60) s.log.shift();
  }

  // 每次加载都补默认值：老版本留下的残缺状态不该把自动判题关掉
  (function init() {
    var s = load();
    var dirty = false;
    if (s.enabled === undefined) { s.enabled = true; dirty = true; }
    if (s.auto === undefined) { s.auto = true; dirty = true; }
    if (dirty) save(s);
  })();

  // ---------- 一、跨帧基础设施 ----------

  var H = {};

  H.docsOf = function (el, depth) {
    var out = [];
    (function walk(node, d) {
      out.push(node);
      if (d > 0) {
        try {
          var frames = node.querySelectorAll('iframe');
          for (var i = 0; i < frames.length; i++) {
            var doc = null;
            try { doc = frames[i].contentDocument; } catch (e) {}
            if (doc) walk(doc, d - 1);
          }
        } catch (e) {}
      }
    })(el, depth || 3);
    return out;
  };

  // 倍速：超星播放器一检测到 playbackRate 变化就 pause 并把速率重置回 1
  // （实测 1.25 / 1.5 / 2.0 全部是 ratechange → pause → 复位）。所以每个视频
  // 只试一次，一旦发现被重置就永久退回 1x —— 绝不能每轮 tick 反复设，
  // 否则就是「设速 → 暂停 → 重播」的死循环，进度永远 0%。
  H.applyRate = function (v, want) {
    try {
      window.__rateState = window.__rateState || new WeakMap();
      var st = window.__rateState.get(v) || { tried: 0, blocked: 0 };
      // 目标是 1x（配置本来就是 1x / 卡顿后降速）：无条件恢复，且清掉「被拒」
      // 标记 —— 1x 是播放器原生速度，不会被它自己复位，也没必要再试探。
      if (!want || Math.abs(want - 1) < 0.01) {
        if (Math.abs(v.playbackRate - 1) > 0.01) {
          try { v.playbackRate = 1; } catch (e) {}
        }
        st.tried = 1; st.blocked = 0;
        window.__rateState.set(v, st);
        return 0;
      }
      if (st.blocked) return 0;
      if (st.tried && Math.abs(v.playbackRate - 1) < 0.01 &&
          Math.abs(st.tried - 1) > 0.01) {
        st.blocked = 1;
        window.__rateState.set(v, st);
        return 1;                      // 刚被拒绝，交回给 tick 记日志
      }
      if (Math.abs(v.playbackRate - want) > 0.01) {
        v.playbackRate = want;
        st.tried = want;
        window.__rateState.set(v, st);
      }
    } catch (e) {}
    return 0;
  };

  /**
   * 把暂停的视频按回播放。这是整个脚本里唯一允许反复重试的动作：
   * 平台会自己 pause（切清晰度、弹题、检测到后台/倍速），不循环纠正就会
   * 永远停在暂停态。500ms 冷却只为避免和播放器打乒乓，不设次数上限。
   */
  var KICK_MIN = 500;
  function kickPlay(v) {
    if (!v || v.ended || !v.paused || v.error) return;
    var now = Date.now();
    if (v.__dshKickAt && now - v.__dshKickAt < KICK_MIN) return;
    v.__dshKickAt = now;
    try {
      var pr = v.play();
      if (pr && pr.catch) pr.catch(function () {});   // 吃掉自动播放被拒的 rejection
    } catch (e) {}
  }

  /**
   * 给「当前唯一目标视频」装一个 pause 自愈监听。
   * 平台会自己 pause（切清晰度、弹题关闭、检测到后台播放），而主循环 3 秒
   * 才跑一次；光靠轮询，用户看到的就是「一直暂停」。监听里 120ms 后补一次
   * play，同一秒最多抢 3 次，压不住还有下面的 keepPlaying 兜底。
   */
  H.armPlay = function (v) {
    if (!v || v.__dshArmed) return;
    try {
      v.__dshArmed = 1;
      v.addEventListener('pause', function () {
        // 只有「本轮唯一目标」才抢播：切节/换视频后，旧视频的 pause 不再干预
        if (window.__dshTarget !== v || v.ended) return;
        var now = Date.now();
        v.__dshRescue = (v.__dshRescue || []).filter(function (t) { return now - t < 1000; });
        if (v.__dshRescue.length >= 3) return;   // 1 秒 3 次还按不住，交给 keepPlaying
        v.__dshRescue.push(now);
        var st = load();
        st.pauseN = (st.pauseN || 0) + 1;
        // 每 10 次记一条：既能看出「平台在反复暂停」，又不会把日志刷爆
        if (st.pauseN % 10 === 1) log(st, 'self-pause x' + st.pauseN + ', auto resume');
        save(st);
        setTimeout(function () {
          if (window.__dshTarget === v) kickPlay(v);
        }, 120);
      });
    } catch (e) {}
  };

  H.absPos = function (doc, el) {    var r = el.getBoundingClientRect();
    var x = r.left + r.width / 2, y = r.top + r.height / 2;
    var d = doc;
    while (d && d.defaultView && d.defaultView.frameElement) {
      var fe = d.defaultView.frameElement;
      var fr = fe.getBoundingClientRect();
      x += fr.left; y += fr.top;
      d = fe.ownerDocument;
    }
    return { x: Math.round(x), y: Math.round(y) };
  };

  /**
   * 字体混淆解码器。
   * 超星把题干里的字换成形近字，再用 @font-face 把错字「画」成对字。
   * 做法：把乱码字用 font-cxsecret 渲染到 canvas（得到正确的字形），
   * 再和候选字用普通字体渲染的结果比墨迹重合度。
   * 候选池从当前文档与顶层页面的文本里就地取材，通常 200~500 字。
   */
  H.mkDec = function (doc) {
    if (doc.__dec) return doc.__dec;

    var sample = null;
    try { sample = doc.querySelector('.font-cxsecret'); } catch (e) {}
    var fam = sample ? getComputedStyle(sample).fontFamily : 'font-cxsecret';

    var cv = doc.createElement('canvas');
    cv.width = 48; cv.height = 48;
    var ctx = cv.getContext('2d');

    function render(ch, font) {
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 48, 48);
      ctx.fillStyle = '#000';
      ctx.font = '36px ' + font;
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'center';
      ctx.fillText(ch, 24, 24);
      return ctx.getImageData(0, 0, 48, 48).data;
    }

    function dice(a, b) {
      var inter = 0, ua = 0, ub = 0;
      for (var p = 0; p < a.length; p += 4) {
        var da = a[p] < 128 ? 1 : 0, db = b[p] < 128 ? 1 : 0;
        inter += da & db; ua += da; ub += db;
      }
      return ua + ub ? 2 * inter / (ua + ub) : 0;
    }

    var pool = {}, text = '';
    try { text = (doc.body && doc.body.innerText) || ''; } catch (e) {}
    try { text += document.body.innerText || ''; } catch (e) {}
    for (var i = 0; i < text.length; i++) {
      var ch = text.charAt(i);
      if (ch >= '\u4e00' && ch <= '\u9fa5') pool[ch] = 1;
    }

    var keys = Object.keys(pool), ref = {};
    for (var j = 0; j < keys.length; j++) ref[keys[j]] = render(keys[j], 'sans-serif');

    var cache = {};
    var fn = function (str) {
      var out = '';
      for (var k = 0; k < str.length; k++) {
        var c = str.charAt(k);
        if (!(c >= '\u4e00' && c <= '\u9fa5')) { out += c; continue; }
        if (cache[c]) { out += cache[c]; continue; }
        var bm = render(c, fam), best = '', score = 0;
        for (var m = 0; m < keys.length; m++) {
          var sc = dice(bm, ref[keys[m]]);
          if (sc > score) { score = sc; best = keys[m]; }
        }
        var real = score >= 0.85 ? best : (best || '?');
        cache[c] = real;
        out += real;
      }
      return out;
    };

    doc.__dec = fn;
    return fn;
  };

  // ---------- 二、判题 ----------

  /** 本地兜底规则：判断题选「对」，选择题按选项与课程正文的二字词重合度打分 */
  function pick(q, opts) {
    var stem = String(q || '');
    if (stem.indexOf('判断题') >= 0) {
      var neg = /不(是|能|会|属于|包括|正确)|并非|错误/.test(stem);
      var abs = /唯一|全部|所有|必然|一定/.test(stem);
      return neg || abs ? [1] : [0];
    }
    var corpus = window.__corpus || '';
    var scores = opts.map(function (t) {
      var c = String(t).replace(/^[A-Z]\s*/, ''), n = 0;
      for (var i = 0; i + 1 < c.length; i++) if (corpus.indexOf(c.substr(i, 2)) >= 0) n++;
      return n / Math.max(1, c.length);
    });
    if (stem.indexOf('多选题') >= 0) {
      var mx = Math.max.apply(null, scores), idx = [];
      scores.forEach(function (v, i) { if (v >= Math.max(0.12, mx * 0.75)) idx.push(i); });
      if (idx.length < 2) idx = opts.map(function (_, i) { return i; });
      return idx;
    }
    var bi = 0;
    for (var i = 1; i < scores.length; i++) if (scores[i] > scores[bi]) bi = i;
    if (scores[bi] < 0.04) {
      var L = 0;
      for (var k = 0; k < opts.length; k++) if (String(opts[k]).length > String(opts[L]).length) L = k;
      bi = L;
    }
    return [bi];
  }

  /** 请求本地代理；失败返回 null，由调用方回落 pick() */
  function ask(item, cb) {
    var done = false;
    var timer = setTimeout(function () {
      if (done) return;
      done = true;
      cb(null, 'timeout');
    }, 25000);

    try {
      fetch(PROXY, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ q: item.q, o: item.o })
      }).then(function (r) { return r.json(); })
        .then(function (j) {
          if (done) return;
          done = true; clearTimeout(timer);
          cb(j && j.a && j.a.length ? j.a : null, j && j.err);
        })
        .catch(function (e) {
          if (done) return;
          done = true; clearTimeout(timer);
          cb(null, String(e));
        });
    } catch (e) {
      done = true; clearTimeout(timer);
      cb(null, String(e));
    }
  }

  /** 把课程正文塞进 window.__corpus，给本地兜底用 */
  function refreshCorpus() {
    try {
      var cd = document.querySelector('#iframe');
      cd = cd && cd.contentDocument;
      if (!cd) return;
      var parts = [];
      H.docsOf(cd, 3).forEach(function (d) {
        try { parts.push((d.body && d.body.innerText) || ''); } catch (e) {}
      });
      window.__corpus = parts.join(' ').replace(/\s+/g, ' ');
    } catch (e) {}
  }

  function autoAnswer() {
    var s = load();
    if (!s.enabled || s.auto === false) return;
    if (window.__dshEyeBusy) return;

    // 只在真的要判题时才去抓课程正文，避免每 3 秒遍历一遍文档
    if ((s.note === 'NEEDS_AI:popup' && s.pop && !s.popAns) ||
        (s.note === 'NEEDS_AI:quiz' && s.qz && !s.ans)) {
      refreshCorpus();
    }

    if (s.note === 'NEEDS_AI:popup' && s.pop && !s.popAns) {
      window.__dshEyeBusy = 1;
      var opts = s.pop.opts.map(function (o) { return o.t; });
      ask({ q: s.pop.text, o: opts }, function (a) {
        window.__dshEyeBusy = 0;
        var st = load();
        st.popAns = a && a.length ? a : pick(s.pop.text, opts);
        st.autoLog = (st.autoLog || []).concat(['POP ' + st.popAns.join('')]).slice(-50);
        save(st);
      });
      return;
    }

    if (s.note === 'NEEDS_AI:quiz' && s.qz && !s.ans) {
      window.__dshEyeBusy = 1;
      var items = s.qz.items, res = [], i = 0;
      (function next() {
        if (i >= items.length) {
          window.__dshEyeBusy = 0;
          var st = load();
          st.ans = res;
          st.autoLog = (st.autoLog || []).concat(['QZ ' + res.map(function (a) { return a.join(''); }).join('/')]).slice(-50);
          save(st);
          return;
        }
        var it = items[i++];
        ask({ q: it.q, o: it.o }, function (a) {
          res.push(a && a.length ? a : pick(it.q, it.o));
          next();
        });
      })();
    }
  }

  // ---------- 三、弹题 ----------

  function solvePopup() {
    var s = load();
    if (!s.enabled || !s.popAns || !s.popAns.length) return;

    var card = document.querySelector('#iframe');
    var cd = card && card.contentDocument;
    if (!cd) return;

    var doc = null;
    H.docsOf(cd, 3).forEach(function (d) {
      if (doc) return;
      try {
        var p = d.querySelector('.ans-videoquiz');
        if (p && p.getBoundingClientRect().width > 0) doc = d;
      } catch (e) {}
    });
    if (!doc) return;

    var pop = doc.querySelector('.ans-videoquiz');
    if (!pop || pop.getBoundingClientRect().width <= 0) return;

    var lis = [].slice.call(pop.querySelectorAll('li.ans-videoquiz-opt'));
    s.popAns.forEach(function (oi) {
      var li = lis[oi];
      if (!li) return;
      var label = li.querySelector('label') || li.querySelector('span') || li;
      label.click();
      li.click();
    });

    var checked = lis.filter(function (li) {
      var inp = li.querySelector('input');
      return inp && inp.checked;
    }).length;

    if (checked >= s.popAns.length) {
      var btn = pop.querySelector('.ans-videoquiz-submit');
      if (btn) {
        btn.click();
        s.popAns = null;
        s.note = 'popup-answered';
        save(s);
        return;
      }
    }
    s.popAns = null;
    s.note = 'POPUP_NEEDS_MOUSE';
    save(s);
  }

  // ---------- 三点五、重新识别 / 卡死自愈 ----------

  /**
   * 统一读任务点。原来只在 tick 里读一次，识别失败（帧还没渲染完）就会被
   * 当成「本节没有任务点」，进而永远停在 UNKNOWN / no-marks。
   * 这里合并两种选择器并去重，同时把「帧还在加载」显式区分出来。
   */
  function readMarks() {
    var out = { card: null, cd: null, state: '', marks: [] };
    try { out.card = document.querySelector('#iframe'); } catch (e) {}
    if (!out.card) { out.state = 'no-card'; return out; }
    try { out.cd = out.card.contentDocument; } catch (e) {}
    if (!out.cd) { out.state = 'card-unreadable'; return out; }

    try {
      var rs = out.cd.readyState;
      var body = out.cd.body;
      if ((rs && rs !== 'complete') || !body ||
          (body.innerHTML || '').length < 20) {
        out.state = 'loading';
        return out;
      }
    } catch (e) {}

    var list = [];
    try {
      list = [].slice.call(out.cd.querySelectorAll('.ans-job-icon,[aria-label^="任务点"]'));
    } catch (e) {}
    var uniq = [], seen = [];
    for (var i = 0; i < list.length; i++) {
      if (seen.indexOf(list[i]) < 0) { seen.push(list[i]); uniq.push(list[i]); }
    }
    out.marks = uniq;
    out.state = uniq.length ? 'ok' : 'empty';
    return out;
  }

  /**
   * 完成判定。平台把完成态同时写在两处：图标的 aria-label，和外层容器的
   * ans-job-finished class。实测两者会不同步 —— 页面上视频已经显示绿色
   * 「任务点已完成」、容器也带 ans-job-finished，aria-label 却还停在
   * 「任务点未完成」。只认 aria 会把已完成的任务点当成待刷，计数显示成
   * 1/3（实际 2/3），还会从头重播已经刷完的视频。class 是平台自己的状态，
   * 两处任一命中即视为完成。
   */
  function isDoneMark(m) {
    try {
      if (m.getAttribute('aria-label') === '任务点已完成') return true;
    } catch (e) {}
    var cls = String((m && m.className) || '');
    var box = m && m.parentElement;
    var bcls = String((box && box.className) || '');
    var re = /(^|\s)ans-job-finished(\s|$)/;
    return re.test(bcls) || re.test(cls);
  }

  /** 给每个任务点标个类型，方便看清「识别到底认出了什么」 */
  function taskType(mark) {
    var box = mark.parentElement;
    var docs = box ? H.docsOf(box, 3) : [];
    var v = false, q = false, p = false, l = false;
    for (var i = 0; i < docs.length; i++) {
      var d = docs[i];
      try {
        if (!v && d.querySelector('video')) v = true;
        if (!q && d.querySelector('.TiMu')) q = true;
        if (!p && d.querySelector('.ans-videoquiz')) p = true;
        if (!l && d.querySelector('iframe[src*="hyperlink"]')) l = true;
      } catch (e) {}
    }
    return q ? '测验' : p ? '弹题' : v ? '视频' : l ? '链接' : '课件';
  }

  /** 重新扫描全部任务点，返回清单与「第一个未完成」的位置 */
  function scanTasks() {
    var view = readMarks();
    var list = [];
    for (var i = 0; i < view.marks.length; i++) {
      var m = view.marks[i];
      list.push({
        i: i,
        label: String(m.getAttribute('aria-label') || ''),
        done: isDoneMark(m),
        type: taskType(m)
      });
    }
    var done = 0, firstTodo = -1;
    for (var j = 0; j < list.length; j++) {
      if (list[j].done) done++;
      else if (firstTodo < 0) firstTodo = j;
    }
    return {
      state: view.state,
      list: list,
      total: list.length,
      done: done,
      todo: list.length - done,
      firstTodo: firstTodo,
      // 一个任务点都没认出来、但目录里还挂着未完成数 = 这次识别确实失败了，
      // 交给整页重载重来；目录已经全绿的空章节不算，交给主循环正常翻页。
      needReload: !view.card || !view.cd || view.state === 'loading' ||
        (view.state === 'empty' && currentChapterPending() !== 0)
    };
  }

  function packScan(r) {
    return {
      at: Date.now(), state: r.state, total: r.total, done: r.done,
      todo: r.todo, firstTodo: r.firstTodo, items: r.list
    };
  }

  /** localStorage 里这些字段一旦残留，主循环会永远卡在半路 */
  var CLEAN_ON_REFRESH = [
    'note', 'qz', 'ans', 'ansDue', 'applying', 'submitted', 'pop', 'popAns',
    'doneAt', 'advAt', 'devAt', 'skipAt', 'linkSkip', 'linkSince',
    'emptySince', 'zeroTicks', 'badSince', 'lastReload', 'waitPlatformAt',
    'loadSince', 'stuckSince', 'stuckSig', 'pct', 'at', 'logKey', 'logPct',
    // stallHold = 已经放弃自动救的终态；重新识别就重来一遍
    // 注意：rateLocked / stallN / stallReloads 故意不在这里 —— 自动自愈也要
    // 保持 1.0x 锁定，否则「降速 → rescan → 又提速 → 又卡」死循环。
    'stallHold',
    // 解码错误自愈的计数也一并清零：手动重新识别 = 从头再试
    'errKey', 'errN', 'errAt'
  ];

  function resetRuntime() {
    // 判题忙标志、播放重试记录、字体解码缓存、题目语料，全都是「识别失败一次就一直错」的源头
    window.__dshEyeBusy = 0;
    window.__playTries = null;
    window.__dshEyeActivated = null;
    window.__rateState = null;   // 重新识别时允许再试一次倍速
    window.__stallTrack = null;  // 卡顿采样重新开始
    window.__dshTarget = null;   // 旧的播放目标作废，别让它继续抢播
    window.__errHealUntil = 0;   // 解码错误自愈的钉进度循环作废
    window.__corpus = '';
    ansSince = 0;
    try {
      var docs = H.docsOf(document, 3);
      for (var i = 0; i < docs.length; i++) {
        try { delete docs[i].__dec; } catch (e) {}
      }
    } catch (e) {}
  }

  /**
   * 重新识别：清脏状态 → 清缓存 → 全量扫描 → 立即恢复运行。
   * 主循环本来就只挑 aria-label !== '任务点已完成' 的点，所以刷新后天然
   * 从第一个未完成的继续，不会把已刷过的再刷一遍。
   */
  function rescanTasks(manual) {
    var s = load();
    for (var i = 0; i < CLEAN_ON_REFRESH.length; i++) delete s[CLEAN_ON_REFRESH[i]];
    s.enabled = true;
    if (s.auto === undefined) s.auto = true;
    s.refreshAt = Date.now();
    s.refreshCount = (s.refreshCount || 0) + 1;
    s.refreshManual = manual ? 1 : 0;

    // 手动点按钮 = 明确要立刻继续干活，直接清掉风控冷却；
    // 否则主循环会在冷却期里干等十几秒，看起来像「按钮没生效」。
    // 自动自愈不擅自缩短风控窗口，只做软重置。
    if (manual && s.coolUntil) delete s.coolUntil;

    // 手动重新识别 = 用户要求从头来一遍：解除卡顿降速锁，允许重新尝试倍速；
    // 自动自愈保留 1.0x 锁定，否则「降速 → 自动 rescan → 又提速 → 又卡」死循环。
    if (manual) {
      delete s.rateLocked;
      delete s.stallN;
      delete s.stallReloads;
    }

    resetRuntime();
    var r = scanTasks();
    s.scan = packScan(r);
    s.total = r.total;
    s.done = r.done;
    s.note = r.total ? ('RESCAN ' + r.done + '/' + r.total) : 'RESCAN(empty)';
    log(s, (manual ? 'manual' : 'auto') + ' refresh: ' + r.total +
      ' tasks / ' + r.todo + ' pending / first=' + r.firstTodo);
    save(s);

    // 帧还没就绪时别跑主循环：它可能在页面半加载的状态下误判「本节没任务点」直接翻页
    if (!r.needReload) {
      try { tick(); } catch (e) { log(s, 'tick error: ' + e); save(s); }
    }
    return r;
  }

  function hardReload(reason) {
    var s = load();
    s.hardReloadedAt = Date.now();
    log(s, 'hard reload (' + reason + ')');
    save(s);
    setTimeout(function () {
      try { location.replace(location.href); } catch (e) { location.reload(); }
    }, 350);
  }

  // ---------- 三点六、播放卡顿自愈 ----------
  // 判定不看 readyState / buffered 这些播放器内部指标（超星是 video.js 套壳，
  // 指标经常自相矛盾），只认最朴素的事实：这个视频「应该是活的」，但
  // currentTime 在 20 秒里几乎没动。超过阈值就两级处理：
  //   一级 → 强制 1.0 倍速 + 重新识别（绝大多数是倍速引起的解码/缓冲死锁）；
  //   二级 → 整页重载，让页面重新生成带新签名的视频地址（2 分钟节流，
  //          同一节最多 2 次，之后停在 STALL_HOLD，不无限刷新）。
  var STALL_MS = 20000;    // 20 秒不动 = 卡了
  var STALL_EPS = 0.4;     // 位移小于 0.4 秒视为没动（正常播放 20 秒至少几十秒）
  var STALL_RELOAD_MAX = 2;

  /** 记录/读取「这个视频多久没前进了」；换视频自动重新计时 */
  function stallFor(v) {
    var tr = window.__stallTrack;
    var ct = Number(v.currentTime) || 0;
    if (!tr || tr.v !== v) {
      window.__stallTrack = { v: v, t: ct, at: Date.now() };
      return 0;
    }
    if (Math.abs(ct - tr.t) >= STALL_EPS) {
      tr.t = ct;
      tr.at = Date.now();
      return 0;
    }
    return Date.now() - tr.at;
  }

  /** 卡顿后的统一处置；返回 true 表示本轮到此为止（别再往下走） */
  function handleStall(s, v, stalled) {
    var secs = Math.round(stalled / 1000);
    var curRate = Number(v.playbackRate) || 1;
    var wantRate = window.__dshEyeRate || s.rate || 1;
    s.stallN = (s.stallN || 0) + 1;
    window.__stallTrack = null;          // 处置完重新采样，别一 tick 触发一次

    // 一级：还有倍速可降 → 回 1.0，并把媒体流重新拉一遍
    if (!s.rateLocked && Math.max(curRate, wantRate) > 1.01) {
      s.rateLocked = 1;
      // 注意：别改 window.__dshEyeRate —— 那是启动器注入的原始配置，
      // 留着它，手动「重新识别」清掉 rateLocked 后就能自动恢复原倍速。
      window.__rateState = null;         // 之前的「拒绝改速」结论作废
      try { v.playbackRate = 1; } catch (e) {}
      try {
        // 媒体流已经出错（error 非空）时，reset 一次比单纯 play 有效
        if (v.error) { v.load(); }
      } catch (e) {}
      log(s, 'stall ' + secs + 's @' + curRate + 'x -> 1.0x + refresh');
      save(s);
      rescanTasks(false);
      return true;
    }

    // 二级：本来就 1x、或降速重识别后还是卡 → 整页重载（有次数与时间闸门）
    var canReload = (s.stallReloads || 0) < STALL_RELOAD_MAX &&
      (!s.lastStallReload || Date.now() - s.lastStallReload > 120000);
    if (s.stallN >= 2 && canReload) {
      s.stallReloads = (s.stallReloads || 0) + 1;
      s.lastStallReload = Date.now();
      log(s, 'stall ' + secs + 's at 1x, reload page (' +
        s.stallReloads + '/' + STALL_RELOAD_MAX + ')');
      save(s);
      hardReload('video-stall');
      return true;
    }

    // 第一次且还有重载额度，先软刷新一次，成本最低
    if (s.stallN === 1) {
      log(s, 'stall ' + secs + 's, refresh');
      save(s);
      rescanTasks(false);
      return true;
    }

    // 重载额度用完还是卡：停下来报状态，交给人（看门狗不再插手）
    s.stallHold = 1;
    s.note = 'STALL_HOLD';
    log(s, 'stall ' + secs + 's, give up auto-heal');
    save(s);
    return true;
  }

  // ---------- 三点七、解码/加载错误自愈（4.5.6） ----------
  // 播放器报「视频文件损坏或是该视频使用了你的浏览器不支持的功能，播放终止」时，
  // video.error 非空、currentTime 钉死在坏点。旧的卡顿自愈只会在 20 秒后重识别，
  // 再 20 秒整页重载；可坏点在文件里的位置是固定的，重载后同一位置照样报错，
  // 结果变成「重载 → 卡 20 秒 → 再重载」的死循环，反而把风控验证码招来。
  // 现在改成原地恢复：清掉播放器错误 → 重新加载 → 把进度钉在坏点之后几秒，
  // 让解码器从后面的关键帧起播（实测能越过坏点继续播）。全程不刷新页面；
  // 连续多次仍不行就 60 秒后再试，不再整页重载。
  var ERR_SKIP_BASE = 4;       // 第一次跳过坏点 4 秒
  var ERR_SKIP_STEP = 4;       // 每失败一次多跳 4 秒
  var ERR_SKIP_MAX = 30;
  var ERR_MAX_TRY = 5;         // 连试 5 次仍报错 → 冷却 60 秒再来一轮
  var ERR_HOLD_MS = 60000;

  function healKey(v) {
    // 去掉会过期的签名参数，只留对象 id 那段当「这是不是同一个视频」的指纹
    try {
      return String(v.currentSrc || v.src || '')
        .replace(/[?&](at_|ak_|ad_)=[^&]*/g, '').slice(-48);
    } catch (e) { return ''; }
  }

  function healMediaError(s, v) {
    if (window.__errHealUntil && Date.now() < window.__errHealUntil) return true;
    var now = Date.now();
    var ct = Number(v.currentTime) || 0;
    var dur = Number(v.duration) || 0;
    var key = healKey(v);
    var attempt = s.errN || 0;

    if (s.errKey !== key) { s.errKey = key; s.errN = 0; attempt = 0; }

    if (attempt >= ERR_MAX_TRY) {
      if (s.errAt && now - s.errAt < ERR_HOLD_MS) {
        s.note = 'VIDEO_ERROR_HOLD';
        save(s);
        return true;
      }
      attempt = 0;              // 冷却时间到，再试一轮
    }

    var skip = Math.min(ERR_SKIP_BASE + ERR_SKIP_STEP * attempt, ERR_SKIP_MAX);
    var want = ct + skip;
    if (dur && want > dur - 2) want = Math.max(0, dur - 1);
    if (want <= ct) { s.note = 'VIDEO_ERROR_HOLD'; save(s); return true; }

    s.errN = attempt + 1;
    s.errAt = now;
    log(s, 'media error ' + (v.error ? v.error.code : '?') + ' @' + Math.round(ct) +
      's -> skip to ' + Math.round(want) + 's (try ' + s.errN + ')');
    save(s);

    var w = v.ownerDocument.defaultView || window;
    try {
      var p = (w.videojs && w.videojs.getPlayers && w.videojs.getPlayers()['video']) || v.player || null;
      if (p && p.error) p.error(null);     // 去掉 video.js 的错误弹层与 vjs-error 状态
    } catch (e) {}
    try { v.load(); } catch (e) {}

    // 播放器可能在 loadedmetadata 之后把进度拉回「上次观看位置」，所以接下来
    // 几秒内反复把 currentTime 钉到 want，钉住（或出错）为止。
    var deadline = Date.now() + 4500;
    window.__errHealUntil = deadline;
    (function pin() {
      try {
        if (!v.error && Math.abs(v.currentTime - want) > 1.2) v.currentTime = want;
        if (v.paused && !v.ended && !v.error) kickPlay(v);
        if (Date.now() < deadline && !v.error && Math.abs(v.currentTime - want) > 1.2) {
          setTimeout(pin, 180);
        } else {
          window.__errHealUntil = 0;
        }
      } catch (e) { window.__errHealUntil = 0; }
    })();
    return true;
  }

  // ---------- 四、主循环 ----------

  /**
   * 在右侧目录里找第一个「还没做完」的小节。
   * 目录项 id 是 cur<chapterId>，innerText 末尾的「空格+数字」= 该节未完成任务数，
   * 没有数字就代表已全部完成。这样就不用你手动去找从哪节开始。
   */
  function firstPendingChapter() {
    var rows = [];
    try { rows = [].slice.call(document.querySelectorAll('[id^="cur"]')); } catch (e) { return null; }
    for (var i = 0; i < rows.length; i++) {
      var el = rows[i];
      var id = String(el.id || '').slice(3);
      if (!/^\d{6,}$/.test(id)) continue;
      var text = (el.innerText || '').replace(/\s+/g, ' ').trim();
      var m = text.match(/\s(\d+)$/);
      if (!m) continue;
      if (parseInt(m[1], 10) <= 0) continue;
      return el;
    }
    return null;
  }

  /**
   * 当前小节在右侧目录里的待完成数。
   * 返回 0 = 这节已经全绿（包括「打开即完成」的空页）；返回 null = 还读不到。
   */
  function currentChapterPending() {
    var m = location.search.match(/chapterId=(\d+)/);
    if (!m) return null;
    var el = null;
    try { el = document.getElementById('cur' + m[1]); } catch (e) {}
    if (!el) return null;
    var text = (el.innerText || '').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    var mm = text.match(/\s(\d+)$/);
    return mm ? parseInt(mm[1], 10) : 0;   // 没有尾随数字 = 全是勾
  }

  /** 到点就点「下一节」：随机等 12–30 秒，避免连着翻页太规律 */
  function advanceWhenReady(s) {
    if (!s.doneAt) { s.doneAt = Date.now(); save(s); return; }
    // 检测到本节完成 → 停 4~9 秒就切下一节（原来 12~30 秒，太磨叽）
    if (Date.now() - s.doneAt < 4000 + Math.floor(Math.random() * 5000)) { save(s); return; }

    var next = document.querySelector('#prevNextFocusNext') ||
      [].slice.call(document.querySelectorAll('a,div,span,button')).filter(function (e) {
        return /^下一节$/.test((e.textContent || '').trim());
      })[0];
    if (next && (!s.advAt || Date.now() - s.advAt > 15000)) {
      next.click();
      s.advAt = Date.now();
      s.doneAt = 0;
      s.zeroTicks = 0;
      s.note = 'advanced';
      s.qz = null; s.ans = null; s.submitted = 0; s.pop = null;
      // 换了一节，卡顿降速锁与重载额度都重新计：新视频值得再试一次倍速
      if (s.rateLocked) log(s, 'next section: 1.0x lock released');
      delete s.rateLocked;
      s.stallN = 0;
      s.stallReloads = 0;
      s.stallHold = 0;
      window.__stallTrack = null;
      // 换了一节：解码错误自愈的计数也重新来
      s.errKey = '';
      s.errN = 0;
      s.errAt = 0;
      window.__errHealUntil = 0;
      log(s, 'advance -> next section');
    } else if (!next) {
      s.note = 'all-done-no-next';
    }
    save(s);
  }

  function tick() {
    var s = load();
    if (!s.enabled) return;

    // 验证码可能中途原地出现（整页替换），每轮都查一下
    if (solveCaptcha()) return;

    // 撞过风控后的冷却期：什么都不做，让风险分降下来
    if (s.coolUntil && Date.now() < s.coolUntil) {
      s.note = 'cooldown ' + Math.ceil((s.coolUntil - Date.now()) / 60000) + 'min';
      save(s);
      return;
    }

    // 目录说这节已经打勾了 → 直接翻页。
    // 有些小节（考试说明之类）根本没有任务点，打开就算完成，
    // 只数 .ans-job-icon 会一直停在「没任务点」永不前进。
    var pendNow = currentChapterPending();
    s.zeroTicks = (pendNow === 0) ? (s.zeroTicks || 0) + 1 : 0;
    var forceAdv = s.zeroTicks >= 2;

    var view = readMarks();
    if (view.state === 'loading') {
      // 卡片帧还没渲染完：不要当成「本节没有任务点」，也不要推进翻页计时
      s.note = 'loading-card';
      s.emptySince = 0;
      s.zeroTicks = 0;
      save(s);
      return;
    }
    if (!view.card) {
      if (forceAdv) { s.note = 'advance(no-card)'; s.done = 0; s.total = 0; save(s); advanceWhenReady(s); return; }
      s.note = 'no-card'; save(s); return;
    }
    if (!view.cd) {
      if (forceAdv) { s.note = 'advance(unreadable)'; advanceWhenReady(s); return; }
      s.note = 'card-unreadable'; save(s); return;
    }

    // 两种选择器合并去重：课件类任务点的 aria-label 常常是空的，
    // 只查其中一种会少数一个，误判「全完成」。
    var marks = view.marks;
    s.total = marks.length;
    s.done = marks.filter(isDoneMark).length;
    s.at = Date.now();

    if (!marks.length) {
      // 这一节没有任务点（讨论/阅读/考试说明之类）。两种情况都该翻页：
      //   1. 目录已经是勾 → 立刻翻
      //   2. 目录还挂着数字，但页面确实啥都没有 → 等 40 秒再翻，避免死等
      if (!s.emptySince) s.emptySince = Date.now();
      var stuckEmpty = Date.now() - s.emptySince > 40000;
      if (forceAdv || stuckEmpty) {
        s.note = forceAdv ? 'advance(catalog-ok)' : 'advance(no-tasks)';
        s.emptySince = 0;
        save(s);
        advanceWhenReady(s);
        return;
      }
      s.note = 'no-marks';
      save(s);
      return;
    }
    if (s.emptySince) s.emptySince = 0;

    // 平台提示「本章还有任务点未完成」：点「去学习」回去补，别硬跳
    var goStudy = null;
    try {
      goStudy = [].slice.call(document.querySelectorAll('a')).filter(function (a) {
        return /^去学习$/.test((a.textContent || '').trim()) && a.offsetParent;
      })[0];
    } catch (e) {}
    if (goStudy) {
      // 只剩「链接/问卷」这种脚本做不了的任务点时，别一直点「去学习」转圈，
      // 改点弹框里的「下一节」强行跳过。
      if (s.linkSkip && (!s.skipAt || Date.now() - s.skipAt > 20000)) {
        var dlgNext = null;
        try {
          var cont = goStudy.parentElement;
          dlgNext = [].slice.call(cont.querySelectorAll('a,button,div')).filter(function (e) {
            return /^下一节$/.test((e.textContent || '').trim()) && e.offsetParent;
          })[0];
        } catch (e) {}
        if (dlgNext) {
          dlgNext.click();
          s.skipAt = Date.now();
          s.linkSkip = 0;
          s.linkSince = 0;
          s.note = 'skipped(link)';
          log(s, 'skip link task point');
          save(s);
          return;
        }
      }
      if (!s.devAt || Date.now() - s.devAt > 20000) {
        goStudy.click();
        s.devAt = Date.now();
        log(s, 'dialog -> 去学习');
      }
      s.note = 'chapter-pending';
      save(s);
      return;
    }

    // 本节全完成（或目录已全绿）→ 下一节。按顺序走，不按目录乱跳。
    if (s.done >= s.total || forceAdv) {
      s.note = forceAdv ? 'advancing(forced)' : 'advancing';
      save(s);
      advanceWhenReady(s);
      return;
    }

    // 提交后等确认弹窗
    if (s.submitted) {
      var pb = document.querySelector('.popBottom');
      if (pb) {
        var bt = [].slice.call(pb.querySelectorAll('a')).filter(function (e) {
          return /^\s*提交\s*$/.test(e.textContent || '');
        })[0];
        if (bt) {
          bt.click();
          s.submitted = 0;
          s.note = 'quiz-submitted';
          s.qz = null; s.ans = null;
          log(s, 'quiz submit');
          save(s);
          return;
        }
      }
      s.submitted = 0;
    }

    // 只处理未完成的任务点：重新识别之后天然从这里接着干
    var todo = marks.filter(function (m) {
      return !isDoneMark(m);
    });

    var popDoc = null, quizDoc = null, pct = -1, hasLink = false;
    var activeVideo = null;
    var allVideos = [];      // 本轮见到的全部视频（含已完成、已播完）
    var doneVideos = [];     // 属于「已完成」任务点的视频
    var playable = [];       // 未完成任务点里还能继续播的视频
    var endedTodo = 0;       // 已播完、但平台还没标记完成的任务点
    var loadingTodo = 0;     // 还没加载出时长的视频（preload="none"）
    var needActivate = null; // 第一个需要主动「点开」才能加载元数据的视频
    var rateBlocked = 0;     // 本轮发现播放器拒绝改倍速

    function collectVideo(v, done) {
      if (allVideos.indexOf(v) < 0) allVideos.push(v);
      if (done && doneVideos.indexOf(v) < 0) doneVideos.push(v);
    }

    // 先登记「已完成」任务点的视频：这些绝不能被重新播放
    marks.forEach(function (m) {
      if (!isDoneMark(m) || !m.parentElement) return;
      H.docsOf(m.parentElement, 3).forEach(function (d) {
        try {
          [].slice.call(d.querySelectorAll('video')).forEach(function (v) {
            collectVideo(v, true);
          });
        } catch (e) {}
      });
    });

    // 倍速：卡顿降速后就锁 1x（s.rateLocked），不再对任何视频提速
    var wantRate = s.rateLocked ? 1 : (window.__dshEyeRate || s.rate || 1);

    todo.forEach(function (mark) {
      var box = mark.parentElement;
      if (!box) return;
      H.docsOf(box, 3).forEach(function (d) {
        try {
          // 链接类任务点（问卷/投票/外部页面）：脚本体贴不了，只能人工
          var lk = d.querySelector('iframe[src*="hyperlink"]');
          if (lk) hasLink = true;
        } catch (e) {}
        try {
          var p = d.querySelector('.ans-videoquiz');
          if (p && p.getBoundingClientRect().width > 0) popDoc = d;
        } catch (e) {}
        try {
          if (!quizDoc && d.querySelector('.TiMu')) quizDoc = d;
        } catch (e) {}
        try {
          var vs = d.querySelectorAll('video');
          for (var i = 0; i < vs.length; i++) {
            var v = vs[i];
            try {
              v.muted = true;
              // 倍速每家只试一次，播放器不接受就退回 1x（见 H.applyRate）
              if (H.applyRate(v, wantRate)) rateBlocked = 1;
            } catch (e) {}
            collectVideo(v, false);
            if (doneVideos.indexOf(v) >= 0) continue;   // 已完成任务点，别碰
            if (v.ended) { endedTodo++; continue; }      // 播完了，等平台同步状态
            var dur = v.duration || 0;
            if (!dur || !isFinite(dur)) {
              loadingTodo++;
              // 超星视频是 preload="none"：不主动 play() 就永远拿不到 duration，
              // 而旧逻辑要等 duration 有效才肯 play() —— 死锁，状态永远落在
              // UNKNOWN，页面一个视频都不播。这里记下第一个待激活的目标，
              // 下面统一点开它；已完成任务点的视频上面已经 continue 掉了。
              if (!needActivate) {
                var pb = null;
                try {
                  pb = d.querySelector('.vjs-big-play-button') ||
                       d.querySelector('.vjs-play-control');
                } catch (e2) {}
                needActivate = { v: v, btn: pb };
              }
              continue;
            }
            if (playable.indexOf(v) < 0) playable.push(v);
          }
        } catch (e) {}
      });
    });

    // 播放器拒绝改速（改了会被 pause）→ 已退回 1x，记一条方便排查
    if (rateBlocked) log(s, 'player rejects playbackRate, stay 1x');

    // 关键：优先尊重「已经在播」的那个（用户手动点开的最后一个），
    // 别让已播完/已完成的僵尸视频占住名额，反过来把它暂停掉。
    // 同一节可能有多个 video（可见的主播放器 + 隐藏的预览/广告壳），
    // 只按「正在播」挑会挑到隐藏的那个，然后把它之外的视频全 pause 掉，
    // 表现就是「一直暂停、进度永远 0%」。所以再加一道可见性排序。
    function visibleVideo(v) {
      try {
        var r = v.getBoundingClientRect();
        return r.width > 1 && r.height > 1;
      } catch (e) { return false; }
    }
    for (var ai = 0; ai < playable.length; ai++) {
      if (!playable[ai].paused && visibleVideo(playable[ai])) { activeVideo = playable[ai]; break; }
    }
    for (var aj = 0; !activeVideo && aj < playable.length; aj++) {
      if (!playable[aj].paused) { activeVideo = playable[aj]; break; }
    }
    for (var ak = 0; !activeVideo && ak < playable.length; ak++) {
      if (visibleVideo(playable[ak])) { activeVideo = playable[ak]; break; }
    }
    if (!activeVideo && playable.length) activeVideo = playable[0];
    // 记下「本轮唯一要保活的目标」，pause 事件的自愈回调据此判断该不该抢回来
    window.__dshTarget = activeVideo;

    // 没有能正常播的视频，但有 preload="none" 待激活的目标：把它提升为本轮
    // activeVideo。否则下面的 pause 逻辑会把「刚点开、元数据还没加载完」的
    // 视频当成杂鱼停掉 —— 实测每 3 秒 pause 一次，播放永远起不来。
    var activating = null;
    if (!activeVideo && needActivate) {
      activeVideo = needActivate.v;
      activating = activeVideo;
      try {
        var tb0 = todo[0] && todo[0].parentElement;
        if (tb0 && tb0.scrollIntoView) tb0.scrollIntoView({ block: 'center' });
        if (activeVideo.parentElement && activeVideo.parentElement.scrollIntoView) {
          activeVideo.parentElement.scrollIntoView({ block: 'center' });
        }
      } catch (e) {}
      // video.js 的大播放按钮只点一次，别每轮 tick 都触发播放器初始化
      window.__dshEyeActivated = window.__dshEyeActivated || new WeakMap();
      if (needActivate.btn && !window.__dshEyeActivated.get(activeVideo)) {
        try { needActivate.btn.click(); } catch (e) {}
        window.__dshEyeActivated.set(activeVideo, 1);
      }
    }

    // 给当前目标装上「被暂停就立刻抢回」的监听：平台/播放器会自己 pause
    // （切清晰度、弹题关闭、防作弊检测），而 tick 3 秒才跑一次，光靠轮询
    // 用户看到的就是「一直暂停」。事件里补一次 play，几乎无感。
    window.__dshTarget = activeVideo;
    if (activeVideo) H.armPlay(activeVideo);

    allVideos.forEach(function (v) {
      if (v === activeVideo) {
        // 暂停了就按回播放，不限次数（这正是「一直循环自我纠正」的核心）
        if (v.paused && !v.ended) kickPlay(v);
      } else if (!v.paused && !v.ended && doneVideos.indexOf(v) >= 0) {
        // 只停「已完成任务点」的视频。以前是「非当前目标一律停」，
        // 一旦选错目标就会把真正在播的那条也停掉 —— 这就是「1.0 倍速也
        // 一直暂停」的元凶。没认准的其它视频放着不动，最多同时播两条。
        try { v.pause(); } catch (e) {}
      }
    });

    // 进度只取真正在播的那个，别让某个 100% 的僵尸视频把状态钉死
    if (activeVideo) {
      var adur = activeVideo.duration || 0;
      pct = adur ? Math.round(activeVideo.currentTime / adur * 100) : 0;
    }

    // ---- 解码/加载错误自愈（4.5.6）----
    // 视频报错（v.error 非空）时走原地恢复，别让它落进下面的卡顿自愈去刷页面。
    if (activeVideo && activeVideo.error) {
      if (healMediaError(s, activeVideo)) return;
    }

    // ---- 播放卡顿自愈（4.5.3）----
    // activeVideo 是「未完成任务点里该播的那个」。只要它 currentTime 20 秒
    // 不往前走，就按 handleStall 的两级策略处理：先降 1.0x 再重新识别，
    // 不行才整页重载。加载中的（activating）交给下面的 LOAD_VIDEO 超时逻辑。
    if (activeVideo && !activating && !activeVideo.ended && !activeVideo.error) {
      var stalledFor = stallFor(activeVideo);
      if (stalledFor >= STALL_MS) {
        if (s.stallHold) {
          // 已经放弃自动救（重载额度用完）：只报状态，不再动页面
          s.note = 'STALL_HOLD';
          save(s);
          return;
        }
        if (handleStall(s, activeVideo, stalledFor)) return;
      } else if (s.stallHold) {
        // 卡住的视频自己缓过来了：解除放弃标记，恢复正常日志与判定
        s.stallHold = 0;
        log(s, 'stall recovered');
        save(s);
      }
    }

    // 目标视频还在加载元数据（preload="none"）：保持 LOAD_VIDEO，
    // 别落到 VIDEO 0% / UNKNOWN，也别让看门狗误判成「进度不动」。
    if (activating) {
      s.loadSince = s.loadSince || Date.now();
      // 30 秒仍加载不出（视频签名过期 / 播放器初始化失败）→ 整页重载，
      // 让页面重新生成带新签名的 src；2 分钟内不重复，避免刷新循环。
      if (Date.now() - s.loadSince > 30000) {
        s.loadSince = 0;
        if (!s.lastLoadReload || Date.now() - s.lastLoadReload > 120000) {
          s.lastLoadReload = Date.now();
          log(s, 'video load timeout, reload');
          save(s);
          hardReload('video-load-timeout');
          return;
        }
      }
      s.note = 'LOAD_VIDEO';
      s.pct = 0;
      save(s);
      return;
    }
    if (s.loadSince) s.loadSince = 0;

    // 未完成任务点的视频全播完了、平台却还没把图标改绿：
    // 等一会儿重载一次，让服务端把完成状态同步回来（2 分钟内最多一次）。
    if (!activeVideo && endedTodo > 0 && !loadingTodo) {
      if (!s.waitPlatformAt) s.waitPlatformAt = Date.now();
      if (Date.now() - s.waitPlatformAt > 15000 &&
          (!s.lastPlatformReload || Date.now() - s.lastPlatformReload > 120000)) {
        s.lastPlatformReload = Date.now();
        s.waitPlatformAt = 0;
        log(s, 'platform sync reload');
        save(s);
        hardReload('platform-sync');
        return;
      }
      s.note = 'WAIT_PLATFORM';
      save(s);
      return;
    }
    if (s.waitPlatformAt) s.waitPlatformAt = 0;

    // 剩的全是「链接/问卷」任务点：脚本做不了，标记出来并在等一会儿后跳过
    if (hasLink && !popDoc && !quizDoc && pct < 0) {
      if (!s.linkSince) s.linkSince = Date.now();
      if (Date.now() - s.linkSince > 20000) {
        s.linkSkip = Date.now();
        s.note = 'NEEDS_HUMAN:link';
        log(s, 'link task point (问卷/链接)');
        save(s);
        advanceWhenReady(s);
        return;
      }
      s.note = 'link-only';
      save(s);
      return;
    }
    if (s.linkSince) s.linkSince = 0;

    // 视频弹题
    if (popDoc) {
      var pop = popDoc.querySelector('.ans-videoquiz');
      var sig = (pop.textContent || '').slice(0, 40);
      if (!s.pop || s.pop.sig !== sig) {
        var dec = H.mkDec(popDoc);
        var pv = popDoc.querySelector('video');
        if (pv && !pv.paused) {
          // 弹题要靠暂停视频才能作答，别让 pause 自愈监听又把它抢回播放
          window.__dshTarget = null;
          try { pv.pause(); } catch (e) {}
        }
        var btn2 = pop.querySelector('.ans-videoquiz-submit');
        var ba = btn2 ? H.absPos(popDoc, btn2) : null;
        if (ba && (ba.y < 60 || ba.y > 760)) {
          window.scrollTo(0, Math.max(0, scrollY + ba.y - 420));
          ba = H.absPos(popDoc, btn2);
        }
        var lis = [].slice.call(pop.querySelectorAll('li.ans-videoquiz-opt'));
        s.pop = {
          sig: sig,
          text: dec((pop.innerText || '').replace(/\s+/g, ' ').slice(0, 300)),
          opts: lis.map(function (li, i) {
            var a = H.absPos(popDoc, li);
            return {
              i: i,
              t: dec((li.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 20)),
              x: a.x, y: a.y
            };
          }),
          sub: ba ? { x: ba.x, y: ba.y } : null
        };
        log(s, 'popup decoded');
      }
      s.note = 'NEEDS_AI:popup';
      save(s);
      return;
    }

    // 章节测验
    if (quizDoc) {
      if (s.ans && s.ans.length) {
        // 答案就绪后也别立刻交，随机停 7~16 秒更像人
        if (!s.ansDue) { s.ansDue = Date.now() + 7000 + Math.floor(Math.random() * 9000); save(s); return; }
        if (Date.now() < s.ansDue) { save(s); return; }
        if (s.applying) { save(s); return; }   // 正在逐个点选，别重复进来
        s.applying = 1;
        save(s);

        var tms = [].slice.call(quizDoc.querySelectorAll('.TiMu'));
        var ops = [];
        s.ans.forEach(function (sel, qi) {
          var tm = tms[qi];
          if (!tm) return;
          sel.forEach(function (oi) { ops.push({ tm: tm, oi: oi }); });
        });

        // 逐个点，间隔 180~600ms：人不会在 1ms 内点完 10 个选项
        (function step(i) {
          if (i >= ops.length) {
            var submit = quizDoc.querySelector('a.btnSubmit');
            if (submit) submit.click();
            var st = load();
            st.submitted = 1;
            st.ansDue = 0;
            st.applying = 0;
            st.note = 'answering';
            log(st, 'answer applied');
            save(st);
            return;
          }
          var op = ops[i];
          var li = op.tm.querySelectorAll('li')[op.oi];
          if (li) {
            var sp = li.querySelector('.num_option_dx') ||
                     li.querySelector('.num_option') ||
                     li.querySelector('label') || li;
            sp.click();
          }
          setTimeout(function () { step(i + 1); }, 180 + Math.floor(Math.random() * 420));
        })(0);
        return;
      }
      if (!s.qz) {
        var dec2 = H.mkDec(quizDoc);
        var tms2 = [].slice.call(quizDoc.querySelectorAll('.TiMu'));
        s.qz = {
          items: tms2.map(function (tm) {
            var title = tm.querySelector('.Zy_TItle');
            var lis = [].slice.call(tm.querySelectorAll('li'));
            return {
              q: dec2((title ? title.innerText : '').replace(/\s+/g, ' ').slice(0, 160)),
              o: lis.map(function (li) {
                return dec2((li.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40));
              })
            };
          })
        };
        s.ans = null;
        log(s, 'quiz decoded');
      }
      s.note = 'NEEDS_AI:quiz';
      save(s);
      return;
    }

    if (pct >= 0) {
      s.pct = pct;
      s.note = 'VIDEO ' + pct + '%';
      save(s);
      return;
    }

    // 文档/课件：推到底
    var scrolled = false;
    todo.forEach(function (mark) {
      var box = mark.parentElement;
      if (!box) return;
      H.docsOf(box, 2).forEach(function (d) {
        try {
          var el = d.scrollingElement || d.documentElement;
          if (el && el.scrollHeight > el.clientHeight + 10) {
            d.defaultView.scrollTo(0, el.scrollHeight);
            scrolled = true;
          }
        } catch (e) {}
      });
    });
    s.note = scrolled ? 'DOCSCROLL' : 'UNKNOWN';
    save(s);
  }

  // ---------- 五、看门狗 ----------
  // 1) 提交后 30 秒还没跳到下一节：放弃这次作答，避免反复点选触发风控
  // 2) 卡片帧持续读不到（常见于验证码处理完页面半残）：重载一次自愈
  // 3) 状态长时间没有实质变化（识别失败后的无限卡死）：软重置 → 仍卡则整页重载
  var ansSince = 0;

  function stuckSig(s) {
    var n = String(s.note || '');
    // 视频进度只要还在动就不算卡住
    if (/^VIDEO /.test(n)) return 'VIDEO@' + (s.pct || 0);
    return n + '@' + (s.done || 0) + '/' + (s.total || 0);
  }

  function stuckLimit(n) {
    n = String(n || '');
    // 终点、正常过渡、风控冷却、必须人工处理的、卡顿自愈已放弃的：不自动干预
    if (/^(cooldown|all-done-no-next|advanced|skipped|advance|popup-answered|quiz-submitted|CAPTCHA_MANUAL|NEEDS_HUMAN:link|STALL_HOLD|VIDEO_ERROR_HOLD)/.test(n)) return 0;
    if (/^VIDEO /.test(n)) return 180000;       // 三分钟进度纹丝不动
    if (/^DOCSCROLL/.test(n)) return 180000;    // 课件类可能要等平台计时
    if (/^(NEEDS_AI:|answering|POPUP_NEEDS_MOUSE|QUIZ_STUCK|ERR_HEAL)/.test(n)) return 120000;
    return 45000;                               // UNKNOWN / no-marks / card-unreadable / loading-card / chapter-pending / RESCAN ...
  }

  function watch() {
    var s = load();
    if (!s) return;
    if (s.note === 'answering') {
      if (!ansSince) ansSince = Date.now();
      if (Date.now() - ansSince > 30000) {
        s.ans = null; s.qz = null; s.note = 'QUIZ_STUCK';
        save(s);
        ansSince = 0;
      }
    } else {
      ansSince = 0;
    }

    if (s.note === 'card-unreadable' || s.note === 'no-card') {
      s.badSince = s.badSince || Date.now();
      if (Date.now() - s.badSince > 25000 &&
          (!s.lastReload || Date.now() - s.lastReload > 90000)) {
        s.lastReload = Date.now();
        s.badSince = 0;
        log(s, 'recover reload');
        save(s);
        hardReload('watchdog-card');
        return;
      }
    } else if (s.badSince) {
      s.badSince = 0;
      save(s);
    }

    // ---- 通用卡死检测 ----
    if (!s.enabled) return;
    if (s.coolUntil && Date.now() < s.coolUntil) {
      s.stuckSince = 0;
      s.stuckSig = '';
      save(s);
      return;
    }
    var sig = stuckSig(s);
    if (sig !== s.stuckSig) {
      s.stuckSig = sig;
      s.stuckSince = Date.now();
      save(s);
      return;
    }
    var limit = stuckLimit(s.note);
    if (!limit || !(s.stuckSince && Date.now() - s.stuckSince >= limit)) {
      save(s);
      return;
    }

    // 一级自愈：清状态 + 重新识别，不打断当前页面
    if (!s.refreshAt || Date.now() - s.refreshAt > 60000) {
      rescanTasks(false);
      return;
    }
    // 二级自愈：软重置后依旧卡住 → 整页重载，最多每 3 分钟一次，防止刷新循环
    if (Date.now() - s.refreshAt > 25000 &&
        (!s.hardReloadedAt || Date.now() - s.hardReloadedAt > 180000)) {
      hardReload('watchdog');
      return;
    }
    save(s);
  }

  // ---------- 五点五、播放保活（循环自我纠正） ----------
  // 1 秒一次地盯着当前目标：暂停就 play，永远不放弃、不设重试上限。
  // tick 可能因为判题 / 冷却 / 加载等原因提前 return，这条保活线独立运行，
  // 保证「检测到暂停 → 自动开始播放」一直生效。
  function keepPlaying() {
    var s = load();
    if (!s.enabled) return;
    // 弹题、章节测验、风控冷却、验证码期间该让视频停着，别抢
    if (/^(NEEDS_AI|cooldown|CAPTCHA)/.test(String(s.note || ''))) return;
    kickPlay(window.__dshTarget);
  }

  // ---------- 六、启动 ----------

  window.__dshEye = {
    start: function () { var s = load(); s.enabled = true; save(s); tick(); },
    stop: function () { var s = load(); s.enabled = false; save(s); },
    state: load,
    tick: tick,
    scan: scanTasks,
    refresh: function () { return rescanTasks(true); },
    play: function () { kickPlay(window.__dshTarget); },
    reload: hardReload
  };

  setInterval(tick, 3000);
  setInterval(keepPlaying, 1000);
  setInterval(solvePopup, 1500);
  setInterval(autoAnswer, 2000);
  setInterval(watch, 5000);
  tick();

  // 整页重载后用新 DOM 再记一份任务点清单，方便在控制台核对识别结果：
  //   window.__dshEye.state().scan
  (function afterReload() {
    var s = load();
    if (!s.refreshAt || Date.now() - s.refreshAt > 60000) return;
    var r = scanTasks();
    s.scan = packScan(r);
    log(s, 'after reload: ' + r.total + ' tasks / ' + r.todo + ' pending');
    save(s);
  })();
})();
