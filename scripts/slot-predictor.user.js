// ============================================================
// 游戏城老虎机预测（内置脚本，可在设置里开关）
//
// 实现依据：游戏客户端 Casino 模块（bundle/app.6cf4932077.js）核验
//   - 老虎机每次抽奖使用本地确定性哈希：
//       fixedRoll("slot", `${mult}x3:${seq}`, reelIndex)
//     其中 mult 为当前倍率（1/5/10/50/100/250），seq 为 save.casino.n.sq[`${mult}x3`]。
//   - 在奖励赔率表（.cs-gains .cs-grow）每一行图标（.cs-gcombo）前方，
//     以固定宽度列显示该奖励将在「多少抽后」出现，字体样式复用代币数字（.cs-gpay b），
//     并按剩余抽数远近阶梯着色。
//
// 硬性边界：
//   - 只读 localStorage['gachamon-save-v1']（仅局部切片提取 trainer 与 casino，不做整份存档 JSON.parse）；
//   - 绝不修改存档或游戏内部状态；
//   - 仅在游戏城老虎机页签激活时运行。
// ============================================================
(() => {
  'use strict';

  const L = window.launcher;
  if (!L) return;
  if (window.__pcSlotPredictorInstalled) return;
  window.__pcSlotPredictorInstalled = true;

  const SAVE_KEY = 'gachamon-save-v1';
  const STYLE_ID = 'pc-slot-pred-style';
  const ETA_CLASS = 'pc-sp-eta';
  const MAX_LOOKAHEAD = 10000;
  const BET_LINES_KEY = 3; // 固定 3 档（5 条中奖线）

  // 与游戏 .cs-gains 奖励行顺序严格一一对应（9 行）
  const ROW_KEYS = [
    'seven',
    'bar',
    'pika',
    'magneti',
    'psy',
    'koki',
    'berry',
    'berry2',
    'koki2',
  ];

  // 与游戏 Casino 模块逐字对齐的 3 条 20 格转轮
  const REELS = [
    ['seven', 'berry', 'psy', 'koki', 'pika', 'bar', 'magneti', 'berry', 'psy', 'koki', 'seven', 'pika', 'magneti', 'berry', 'koki', 'psy', 'bar', 'pika', 'magneti', 'berry'],
    ['bar', 'psy', 'seven', 'koki', 'berry', 'magneti', 'pika', 'koki', 'psy', 'bar', 'berry', 'magneti', 'seven', 'pika', 'koki', 'psy', 'berry', 'magneti', 'pika', 'koki'],
    ['koki', 'seven', 'psy', 'berry', 'magneti', 'pika', 'bar', 'koki', 'psy', 'berry', 'magneti', 'psy', 'pika', 'koki', 'bar', 'berry', 'magneti', 'psy', 'pika', 'koki'],
  ];
  const REEL_LEN = REELS[0].length; // 20

  // 5 条中奖线（$a.slice(0, de[3])）
  const PAYLINES = [
    [1, 1, 1],
    [0, 0, 0],
    [2, 2, 2],
    [0, 1, 2],
    [2, 1, 0],
  ];

  // 基础赔率表（×1 倍率）
  const TRIPLE_PAY = Object.freeze({
    seven: 220,
    bar: 66,
    pika: 15,
    magneti: 12,
    psy: 10,
    koki: 8,
    berry: 6,
  });
  const TWO_BERRY_PAY = 2;
  const TWO_KOKI_PAY = 1;

  const CSS = `
    .cs-gains .cs-grow .cs-gcombo {
      margin-right: auto;
    }
    .cs-gains .cs-grow .${ETA_CLASS} {
      flex: 0 0 60px;
      width: 60px;
      text-align: center;
      white-space: nowrap;
      font-family: var(--font-title);
      font-weight: 400;
      font-size: var(--fs-caption, 13px);
      line-height: 1;
      font-variant-numeric: tabular-nums;
      color: var(--muted, #9aa4b2);
    }
    .cs-gains .cs-grow .${ETA_CLASS}.tier-now {
      color: var(--green, #4cc96a);
    }
    .cs-gains .cs-grow .${ETA_CLASS}.tier-near {
      color: var(--gold-soft, #ffd166);
    }
    .cs-gains .cs-grow .${ETA_CLASS}.tier-soon {
      color: var(--blue-vivid, #4da3ff);
    }
    .cs-gains .cs-grow .${ETA_CLASS}.tier-mid {
      color: var(--text, #eef2ff);
    }
    .cs-gains .cs-grow .${ETA_CLASS}.tier-far {
      color: var(--muted, #9aa4b2);
    }
  `;

  // ---------- 确定性哈希（与游戏 fixedRoll 逐字一致） ----------
  function fixedHash(text) {
    const secret = [24348, 41597, 15337, 49222];
    let a = 1779033703 ^ ((secret[0] << 16) | secret[1]);
    let b = 3144134277 ^ ((secret[2] << 16) | secret[3]);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      a = Math.imul(a ^ code, 2654435761);
      b = Math.imul(b ^ code, 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return (4294967296 * (2097151 & b) + (a >>> 0)) / 9007199254740992;
  }

  function evaluateSpin(trainerSeed, mult, seq) {
    const key = `${mult}x${BET_LINES_KEY}:${seq}`;
    const stops = [0, 0, 0];
    for (let r = 0; r < 3; r++) {
      const roll = fixedHash(`${trainerSeed}|slot|${key}|${r}`);
      stops[r] = Math.min(REEL_LEN - 1, Math.floor(roll * REEL_LEN));
    }

    let basePay = 0;
    const hits = Object.create(null);

    for (let i = 0; i < PAYLINES.length; i++) {
      const line = PAYLINES[i];
      const s0 = REELS[0][(stops[0] + line[0]) % REEL_LEN];
      const s1 = REELS[1][(stops[1] + line[1]) % REEL_LEN];
      const s2 = REELS[2][(stops[2] + line[2]) % REEL_LEN];
      if (s0 === s1 && s1 === s2) {
        basePay += TRIPLE_PAY[s0] || 0;
        hits[s0] = true;
      } else if (s0 === 'berry' && s1 === 'berry') {
        basePay += TWO_BERRY_PAY;
        hits.berry2 = true;
      } else if (s0 === 'koki' && s1 === 'koki') {
        basePay += TWO_KOKI_PAY;
        hits.koki2 = true;
      }
    }

    return {
      coins: basePay * mult,
      hits,
    };
  }

  function predictAllCombos(trainerSeed, mult, startSeq) {
    const nextAt = Object.create(null);
    let remaining = ROW_KEYS.length;

    for (let offset = 1; offset <= MAX_LOOKAHEAD && remaining > 0; offset++) {
      const res = evaluateSpin(trainerSeed, mult, startSeq + offset - 1);
      for (let i = 0; i < ROW_KEYS.length; i++) {
        const k = ROW_KEYS[i];
        if (nextAt[k] == null && res.hits[k]) {
          nextAt[k] = offset;
          remaining--;
        }
      }
    }

    return nextAt;
  }

  function tierClassForDraws(n) {
    if (n == null) return 'tier-far';
    if (n <= 1) return 'tier-now';
    if (n <= 5) return 'tier-near';
    if (n <= 20) return 'tier-soon';
    if (n <= 100) return 'tier-mid';
    return 'tier-far';
  }

  function formatDrawsText(n) {
    if (n == null) return '>1w抽';
    return `${n}抽后`;
  }

  // ---------- 局部切片读取 trainer 与 casino（零全量 JSON.parse） ----------
  function findMatchingBracket(str, openIdx, openChar, closeChar) {
    let depth = 0;
    let inStr = false;
    let escaped = false;
    for (let i = openIdx; i < str.length; i++) {
      const ch = str[i];
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === openChar) {
        depth++;
      } else if (ch === closeChar) {
        depth--;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  function extractObjectField(raw, key) {
    const needle = `"${key}":`;
    let idx = raw.indexOf(needle);
    while (idx !== -1) {
      let start = idx + needle.length;
      while (start < raw.length && raw[start] <= ' ') start++;
      if (raw[start] === '{') {
        const end = findMatchingBracket(raw, start, '{', '}');
        if (end !== -1) return raw.slice(start, end + 1);
      }
      idx = raw.indexOf(needle, idx + needle.length);
    }
    return null;
  }

  let enabled = true;
  let saveDirty = true;
  let lastReadAt = 0;
  let lastTrainerSlice = null;
  let lastCasinoSlice = null;
  let cachedTrainerSeed = ':';
  let cachedSq = Object.create(null);
  let lastPredCacheKey = '';
  let lastPredResult = null;

  // 游戏点击 LANCER 后 3 秒才节流写入 localStorage，用 pendingDelta 实现 0ms 即时推进，
  // 存档落盘时自动清零回校准值。
  const pendingDelta = Object.create(null);

  let screenObserver = null;
  let multObserver = null;
  let observedMultBtn = null;
  let lastMultDisabled = false;
  let tickTimer = 0;

  function readSaveSlices(force = false) {
    const now = Date.now();
    if (!force && !saveDirty && now - lastReadAt < 10000) return;
    saveDirty = false;
    lastReadAt = now;
    try {
      const raw = localStorage.getItem(SAVE_KEY);
      if (!raw) {
        cachedTrainerSeed = ':';
        cachedSq = Object.create(null);
        return;
      }
      const tSlice = extractObjectField(raw, 'trainer');
      if (tSlice && tSlice !== lastTrainerSlice) {
        lastTrainerSlice = tSlice;
        try {
          const trainer = JSON.parse(tSlice);
          cachedTrainerSeed = `${trainer?.since ?? ''}:${trainer?.id ?? ''}`;
        } catch (_) {}
      }
      const cSlice = extractObjectField(raw, 'casino');
      if (cSlice !== lastCasinoSlice) {
        lastCasinoSlice = cSlice;
        try {
          const casino = cSlice ? JSON.parse(cSlice) : null;
          const sq = casino && casino.n && casino.n.sq && typeof casino.n.sq === 'object' ? casino.n.sq : {};
          cachedSq = sq;
        } catch (_) {
          cachedSq = Object.create(null);
        }
        for (const k of Object.keys(pendingDelta)) delete pendingDelta[k];
      }
    } catch (_) {}
  }

  function readActiveMultiplier(screen) {
    const btn = screen && screen.querySelector('.cs-slots .cs-mult');
    if (!btn) return 1;
    const m = String(btn.textContent || '').match(/\d+/);
    const val = m ? Number(m[0]) : 1;
    return Number.isFinite(val) && val > 0 ? val : 1;
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  function clearAllEtas() {
    const nodes = document.querySelectorAll(`#screen-casino .${ETA_CLASS}`);
    for (let i = 0; i < nodes.length; i++) nodes[i].remove();
  }

  function bindMultObserver(screen) {
    const btn = screen && screen.querySelector('.cs-slots .cs-mult');
    if (btn === observedMultBtn) return;
    if (multObserver) {
      multObserver.disconnect();
      multObserver = null;
    }
    observedMultBtn = btn || null;
    lastMultDisabled = !!(btn && btn.disabled);
    if (!btn) return;
    multObserver = new MutationObserver(() => {
      if (!enabled) return;
      const nowDisabled = !!btn.disabled;
      if (!lastMultDisabled && nowDisabled) {
        const mult = readActiveMultiplier(screen);
        const sqKey = `${mult}x${BET_LINES_KEY}`;
        pendingDelta[sqKey] = (pendingDelta[sqKey] || 0) + 1;
      }
      lastMultDisabled = nowDisabled;
      syncNow();
    });
    multObserver.observe(btn, {
      attributes: true,
      attributeFilter: ['disabled'],
      childList: true,
      characterData: true,
      subtree: true,
    });
  }

  function syncNow() {
    if (!enabled) {
      clearAllEtas();
      return;
    }
    const screen = document.querySelector('#screen-casino.active');
    if (!screen) return;

    ensureStyle();
    bindMultObserver(screen);

    if (screen.getAttribute('data-tab') !== 'slots') {
      clearAllEtas();
      return;
    }

    const gains = screen.querySelector('.cs-gains');
    if (!gains) return;
    const rows = gains.querySelectorAll('.cs-grow');
    if (rows.length !== ROW_KEYS.length) return;

    readSaveSlices();
    const mult = readActiveMultiplier(screen);
    const sqKey = `${mult}x${BET_LINES_KEY}`;
    const baseSeq = Math.max(0, Math.floor(Number(cachedSq[sqKey]) || 0));
    const seq = baseSeq + (pendingDelta[sqKey] || 0);
    const cacheKey = `${cachedTrainerSeed}|${mult}|${seq}`;

    if (cacheKey !== lastPredCacheKey) {
      lastPredCacheKey = cacheKey;
      lastPredResult = predictAllCombos(cachedTrainerSeed, mult, seq);
    }

    for (let i = 0; i < ROW_KEYS.length; i++) {
      const row = rows[i];
      const key = ROW_KEYS[i];
      const draws = lastPredResult[key];
      const nextText = formatDrawsText(draws);
      const nextCls = `${ETA_CLASS} ${tierClassForDraws(draws)}`;

      let etaEl = row.querySelector(`.${ETA_CLASS}`);
      if (!etaEl) {
        etaEl = document.createElement('span');
        const combo = row.querySelector('.cs-gcombo');
        if (combo && typeof row.insertBefore === 'function') {
          row.insertBefore(etaEl, combo);
        } else {
          row.appendChild(etaEl);
        }
      }
      if (etaEl.className !== nextCls) etaEl.className = nextCls;
      if (etaEl.textContent !== nextText) etaEl.textContent = nextText;
    }
  }

  function stopTick() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = 0;
    }
  }

  function ensureTick() {
    const active = enabled && !!document.querySelector('#screen-casino.active');
    if (!active) {
      stopTick();
      return;
    }
    if (!tickTimer) {
      tickTimer = setInterval(() => {
        if (!enabled || !document.querySelector('#screen-casino.active')) {
          stopTick();
          return;
        }
        if (document.hidden) return;
        syncNow();
      }, 600);
    }
  }

  function hookSaveWrite() {
    try {
      const proto = Storage.prototype;
      if (!proto.__pcSlotSaveHooked) {
        const origSetItem = proto.setItem;
        proto.setItem = function (key, value) {
          const res = origSetItem.apply(this, arguments);
          if (this === window.localStorage && key === SAVE_KEY) {
            saveDirty = true;
          }
          return res;
        };
        proto.__pcSlotSaveHooked = true;
      }
    } catch (_) {}
  }

  function startObserver() {
    if (screenObserver) return;
    const screen = document.getElementById('screen-casino');
    if (!screen) return;
    screenObserver = new MutationObserver(() => {
      if (!enabled) return;
      if (screen.classList.contains('active')) {
        saveDirty = true;
        setTimeout(() => {
          syncNow();
          ensureTick();
        }, 60);
      } else {
        stopTick();
      }
    });
    screenObserver.observe(screen, {
      attributes: true,
      attributeFilter: ['class', 'data-tab'],
    });
  }

  window.__pcSlotPredictor = {
    set(next) {
      enabled = next !== false;
      if (enabled) {
        saveDirty = true;
        syncNow();
        ensureTick();
      } else {
        stopTick();
        clearAllEtas();
      }
    },
    sync: syncNow,
    isEnabled: () => enabled,
    predictAllCombos,
    evaluateSpin,
    fixedHash,
    tierClassForDraws,
  };

  hookSaveWrite();
  const onStorage = (e) => {
    if (e.key === SAVE_KEY || e.key === null) saveDirty = true;
  };
  window.addEventListener('storage', onStorage);

  Promise.resolve(L.getSettings && L.getSettings())
    .then((s) => {
      enabled = !s || s.slotPreview !== false;
      startObserver();
      syncNow();
      ensureTick();
    })
    .catch(() => {
      startObserver();
      syncNow();
      ensureTick();
    });

  if (typeof L.onSettingsChanged === 'function') {
    L.onSettingsChanged((s) => {
      if (!s || typeof s !== 'object') return;
      if ('slotPreview' in s) {
        window.__pcSlotPredictor.set(s.slotPreview !== false);
      }
    });
  }

  window.addEventListener('pagehide', () => {
    stopTick();
    window.removeEventListener('storage', onStorage);
    if (multObserver) { multObserver.disconnect(); multObserver = null; }
    if (screenObserver) { screenObserver.disconnect(); screenObserver = null; }
  }, { once: true });
})();
