// ============================================================
// 地下通道掉落预览（内置脚本，可在设置里开关）
//
// 实现依据：游戏客户端 Underground 模块核验
//   - 每次地下通道任务开始时，游戏会将整轮模拟结果预存在本地存档
//     localStorage['gachamon-save-v1'] -> under.slots[i].res.loot（按楼层数组）。
//   - 已到达楼层的掉落由游戏原生正常渲染；尚未到达楼层的剩余掉落，
//     按游戏原生 .ug-loot / .mp-it.ug-li 结构与排序显示，并叠加偏灰色遮罩。
//
// 硬性边界：
//   - 只读 localStorage['gachamon-save-v1']（局部切片提取 under.slots，不做整份存档 JSON.parse）；
//   - 绝不写入 / 修改存档或游戏内部对象；
//   - 仅在地下通道页面（#screen-underground.active）激活时工作，切换其他页面零开销。
// ============================================================
(() => {
  'use strict';

  const L = window.launcher;
  if (!L) return;
  if (window.__pcUndergroundLootInstalled) return;
  window.__pcUndergroundLootInstalled = true;

  const SAVE_KEY = 'gachamon-save-v1';
  const CLOCK_KEY = 'pokecatch.clock';
  const STEP_MS = 2800; // CONFIG.UNDERGROUND.STEP_MS
  const STYLE_ID = 'pc-ug-loot-preview-style';
  const PREVIEW_CLASS = 'pc-ug-prev';
  const PREV_BOX_CLASS = 'pc-ug-prev-box';
  const ETA_CLASS = 'pc-ug-eta';
  const MAX_FLOORS = 1000; // CONFIG.UNDERGROUND.FLOORS (v0.6.0+)

  const GEODE_TIERS = ['common', 'uncommon', 'rare', 'legendary', 'mega'];
  const FOSSIL_ITEMS = Object.freeze({
    138: 'helix-fossil',
    140: 'dome-fossil',
    142: 'old-amber',
    345: 'root-fossil',
    347: 'claw-fossil',
    408: 'skull-fossil',
    410: 'armor-fossil',
    564: 'cover-fossil',
    566: 'plume-fossil',
    696: 'jaw-fossil',
    698: 'sail-fossil',
  });

  const CSS = `
    .ug-sac:has(.${PREV_BOX_CLASS}:not(:empty)) {
      display: flex !important;
      flex-wrap: wrap;
    }
    .ug-sac .${PREV_BOX_CLASS} {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px 10px;
      min-width: 0;
      padding: 4px 6px 4px 0;
    }
    .ug-sac .${PREV_BOX_CLASS}:empty {
      display: none;
    }
    .${PREV_BOX_CLASS} .mp-it.${PREVIEW_CLASS} {
      position: relative;
      background: color-mix(in srgb, var(--sunken, #1b2030) 62%, transparent);
      border: 2px dashed rgba(255, 255, 255, .34);
    }
    :root[data-theme="light"] .${PREV_BOX_CLASS} .mp-it.${PREVIEW_CLASS} {
      border-color: rgba(45, 58, 82, .34);
    }
    .${PREV_BOX_CLASS} .mp-it.${PREVIEW_CLASS} img {
      opacity: .72;
      filter: saturate(.85) brightness(.9);
    }
    .${PREV_BOX_CLASS} .mp-it.${PREVIEW_CLASS} .it-c {
      position: absolute;
      z-index: 2;
      opacity: .92;
    }
    .${PREV_BOX_CLASS} .ug-money.${PREVIEW_CLASS} {
      color: var(--muted, #9aa4b2);
      opacity: .78;
      border-bottom: 1px dashed currentColor;
      height: auto;
      line-height: 1.2;
    }
    .ug-gain .${ETA_CLASS} {
      display: inline-flex;
      align-items: center;
      font-size: var(--fs-micro, 12px);
      line-height: 1.3;
      color: var(--muted, #9aa4b2);
      white-space: nowrap;
      margin-inline-start: 8px;
    }
    .ug-gain:has(> [data-p="xp"]:empty) .${ETA_CLASS} {
      margin-inline-start: 0;
    }
  `;

  let enabled = true;
  let lastSlotsSlice = null;
  let lastParsedSlots = [];
  let lastStorageReadAt = 0;
  let saveDirty = true;
  let screenObserver = null;
  let tickTimer = 0;
  let clickSyncTimer = 0;

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = CSS;
    (document.head || document.documentElement).appendChild(st);
  }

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

  function extractUnderSlotsSlice(raw) {
    const pNeedle = '"under":';
    let pIdx = raw.indexOf(pNeedle);
    while (pIdx !== -1) {
      let braceStart = pIdx + pNeedle.length;
      while (braceStart < raw.length && raw[braceStart] <= ' ') braceStart++;
      if (raw[braceStart] === '{') {
        const braceEnd = findMatchingBracket(raw, braceStart, '{', '}');
        if (braceEnd === -1) return null;
        const sub = raw.slice(braceStart, braceEnd + 1);
        const cNeedle = '"slots":';
        let cIdx = sub.indexOf(cNeedle);
        while (cIdx !== -1) {
          let arrStart = cIdx + cNeedle.length;
          while (arrStart < sub.length && sub[arrStart] <= ' ') arrStart++;
          if (sub[arrStart] === '[') {
            const arrEnd = findMatchingBracket(sub, arrStart, '[', ']');
            if (arrEnd !== -1) return sub.slice(arrStart, arrEnd + 1);
          }
          cIdx = sub.indexOf(cNeedle, cIdx + cNeedle.length);
        }
        return '[]';
      }
      pIdx = raw.indexOf(pNeedle, pIdx + pNeedle.length);
    }
    return '[]';
  }

  function readUnderSlots(force = false) {
    const now = Date.now();
    if (!force && !saveDirty && now - lastStorageReadAt < 15000) {
      return lastParsedSlots;
    }
    saveDirty = false;
    lastStorageReadAt = now;
    try {
      const raw = localStorage.getItem(SAVE_KEY);
      if (!raw) {
        lastSlotsSlice = null;
        lastParsedSlots = [];
        return lastParsedSlots;
      }
      const slice = extractUnderSlotsSlice(raw);
      if (slice === null) return [];
      if (slice === lastSlotsSlice) return lastParsedSlots;
      const parsed = JSON.parse(slice);
      lastSlotsSlice = slice;
      lastParsedSlots = Array.isArray(parsed) ? parsed : [];
      return lastParsedSlots;
    } catch (_) {
      return [];
    }
  }

  function getGameNow() {
    const localNow = Date.now();
    try {
      const clockFloor = Number(localStorage.getItem(CLOCK_KEY) || 0);
      if (Number.isFinite(clockFloor) && clockFloor > localNow && clockFloor - localNow < 120000) {
        return clockFloor;
      }
    } catch (_) {}
    return localNow;
  }

  // 与游戏 Underground.progress(slot, now) 保持一致
  function computeProgress(slot, now) {
    const res = slot && slot.res;
    if (!res || typeof res !== 'object') return { floor: 0, done: true };
    const t = slot.recalled != null ? Number(slot.recalled) : now;
    const start = Number(slot.start) || 0;
    const end = Number(slot.end) || 0;
    const steps = (t - start) / STEP_MS;
    const at = Array.isArray(res.at) ? res.at : [];
    let floor = 0;
    while (floor < at.length && Number(at[floor]) <= steps) floor++;
    const done = t >= end || slot.recalled != null;
    if (done && slot.recalled == null) floor = Number(res.floors) || floor;
    return { floor, done };
  }

  // 汇总 [fromFloor, toFloor) 区间内尚未获得的掉落（与游戏 Underground.lootSum 对齐）
  function sumPendingLoot(slot, fromFloor, toFloor) {
    const out = { money: 0, shards: 0, items: Object.create(null), geodes: [0, 0, 0, 0, 0], plates: [], fossils: [] };
    const loot = Array.isArray(slot && slot.res && slot.res.loot) ? slot.res.loot : [];
    const start = Math.max(0, Math.floor(fromFloor || 0));
    const end = Math.min(loot.length, Math.max(start, Math.floor(toFloor || 0)));
    for (let f = start; f < end; f++) {
      const entries = loot[f];
      if (!Array.isArray(entries)) continue;
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry || typeof entry !== 'object') continue;
        if (entry.k === 'money') out.money += Number(entry.n) || 0;
        else if (entry.k === 'shards') out.shards += Number(entry.n) || 0;
        else if (entry.k === 'item' && entry.id) out.items[entry.id] = (out.items[entry.id] || 0) + 1;
        else if (entry.k === 'geode' && entry.t >= 0 && entry.t < GEODE_TIERS.length) out.geodes[entry.t]++;
        else if (entry.k === 'plate' && entry.type) out.plates.push(entry);
        else if (entry.k === 'fossil' && entry.id != null) out.fossils.push(entry);
      }
    }
    return out;
  }

  // 按游戏原生 Za() 排序与图标规则生成预览条目
  function buildPendingEntries(pending) {
    const list = [];
    for (let i = 0; i < pending.fossils.length; i++) {
      const f = pending.fossils[i];
      const itemSlug = FOSSIL_ITEMS[f.id] || 'old-amber';
      list.push({
        src: `assets/items/${itemSlug}.png`,
        n: 1,
        rank: 9,
        tip: `fossil:${f.id}`,
      });
    }
    for (let i = 0; i < pending.plates.length; i++) {
      const p = pending.plates[i];
      list.push({
        src: `assets/items/plate-${p.type}.png`,
        n: 1,
        rank: 8,
        tip: `plate:${p.type}`,
      });
    }
    for (let t = 0; t < pending.geodes.length; t++) {
      const count = pending.geodes[t];
      if (!count) continue;
      list.push({
        src: `assets/ui/underground/geode-${GEODE_TIERS[t] || 'common'}.png`,
        n: count,
        rank: 4 + t,
        tip: `geode:${t}`,
      });
    }
    const itemKeys = Object.keys(pending.items);
    for (let i = 0; i < itemKeys.length; i++) {
      const id = itemKeys[i];
      const count = pending.items[id];
      if (!count) continue;
      list.push({
        src: `assets/items/${id}.png`,
        n: count,
        rank: id === 'rare-candy' || id.endsWith('-berry') ? 2 : 3,
        tip: `item:${id}`,
      });
    }
    if (pending.shards > 0) {
      list.push({
        src: 'assets/items/event-shard.png',
        n: pending.shards,
        rank: 1,
        tip: 'item:event-shard',
      });
    }
    list.sort((a, b) => b.rank - a.rank);
    return list;
  }

  function fmtNum(n) {
    return Math.max(0, Math.floor(Number(n) || 0)).toLocaleString('en-US');
  }

  function fmtRemaining(ms) {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (v) => String(v).padStart(2, '0');
    if (h > 0) return `${h}时${pad(m)}分${pad(s)}秒`;
    if (m > 0) return `${m}分${pad(s)}秒`;
    return `${s}秒`;
  }

  function slotForBay(slots, bayIndex, slotsMax) {
    const exact = slots.find((s) => s && s.bay === bayIndex);
    if (exact) return exact;
    const fallback = slots.filter(
      (s) => s && (
        s.bay == null
        || s.bay >= slotsMax
        || slots.some((o) => o !== s && o.bay === s.bay && slots.indexOf(o) < slots.indexOf(s))
      )
    );
    const freeBays = [];
    for (let i = 0; i < slotsMax; i++) {
      if (!slots.some((s) => s && s.bay === i && !fallback.includes(s))) freeBays.push(i);
    }
    return fallback[freeBays.indexOf(bayIndex)] || null;
  }

  function clearPreviewFromSac(sac) {
    if (!sac) return;
    const prevBox = sac.querySelector(`.${PREV_BOX_CLASS}`);
    if (prevBox) prevBox.remove();
  }

  function clearEtaFromBay(bay) {
    if (!bay) return;
    const eta = bay.querySelector(`.${ETA_CLASS}`);
    if (eta) eta.remove();
  }

  function clearAllPreviews() {
    const boxes = document.querySelectorAll(`#screen-underground .${PREV_BOX_CLASS}`);
    for (let i = 0; i < boxes.length; i++) boxes[i].remove();
    const etas = document.querySelectorAll(`#screen-underground .${ETA_CLASS}`);
    for (let i = 0; i < etas.length; i++) etas[i].remove();
  }

  function renderEtaIntoBay(bay, slot, now) {
    if (!slot || !slot.res || typeof slot.res !== 'object') {
      clearEtaFromBay(bay);
      return;
    }
    const prog = computeProgress(slot, now);
    if (prog.done) {
      clearEtaFromBay(bay);
      return;
    }
    const gainEl = bay.querySelector('.ug-gain');
    if (!gainEl) return;

    const totalFloors = Math.max(0, Math.floor(Number(slot.res.floors) || 0));
    const endMs = Number(slot.end) || 0;
    const remMs = Math.max(0, endMs - now);
    const cleared = !slot.res.lost && totalFloors >= MAX_FLOORS;
    const floorText = cleared
      ? `通关 ${totalFloors} 层`
      : `止步 ${totalFloors} 层`;
    const nextText = endMs > 0
      ? `${floorText} · 剩余 ${fmtRemaining(remMs)}`
      : floorText;

    let etaEl = gainEl.querySelector(`.${ETA_CLASS}`);
    if (!etaEl) {
      etaEl = document.createElement('span');
      etaEl.className = ETA_CLASS;
      gainEl.appendChild(etaEl);
    }
    if (etaEl.textContent !== nextText) etaEl.textContent = nextText;
  }

  function ensurePreviewBox(sac) {
    let prevBox = sac.querySelector(`.${PREV_BOX_CLASS}`);
    if (!prevBox) {
      prevBox = document.createElement('div');
      prevBox.className = PREV_BOX_CLASS;
      sac.appendChild(prevBox);
    }
    return prevBox;
  }

  // 在独立兄弟容器 .pc-ug-prev-box 中做原地增量 Diff 更新：
  // 1) 游戏每次提升楼层覆写 .ug-loot[data-p="loot"].innerHTML 时完全不会清空我们的预览容器；
  // 2) 数量变化时原地复用意有的 <span>/<img> 节点，仅更新数字，彻底消除楼层切换时的闪烁。
  function renderPreviewIntoSac(sac, lootBox, slot, now) {
    if (!slot || !slot.res || !Array.isArray(slot.res.loot)) {
      clearPreviewFromSac(sac);
      return;
    }
    const prog = computeProgress(slot, now);
    const totalFloors = Math.max(0, Number(slot.res.floors) || 0);
    if (prog.done || prog.floor >= totalFloors) {
      clearPreviewFromSac(sac);
      return;
    }

    const pending = sumPendingLoot(slot, prog.floor, totalFloors);
    const entries = buildPendingEntries(pending);
    if (pending.money <= 0 && entries.length === 0) {
      clearPreviewFromSac(sac);
      return;
    }

    const sig = `${slot.id || ''}|${prog.floor}|${pending.money}|${entries.map((e) => `${e.tip}:${e.n}`).join(',')}`;
    const prevBox = ensurePreviewBox(sac);
    if (prevBox.dataset.pcUgPrevSig === sig) return;

    // 收集当前已挂载的预览节点，按 key 复用，避免销毁重建 <img> 引起闪烁
    const existingByKey = new Map();
    const curChildren = Array.from(prevBox.children || []);
    for (let i = 0; i < curChildren.length; i++) {
      const child = curChildren[i];
      const key = child.getAttribute && child.getAttribute('data-pc-key');
      if (key) existingByKey.set(key, child);
      else child.remove();
    }

    const desiredNodes = [];

    if (pending.money > 0) {
      const key = 'money';
      let moneyEl = existingByKey.get(key);
      if (moneyEl) {
        existingByKey.delete(key);
      } else {
        moneyEl = document.createElement('span');
        moneyEl.className = `ug-li ug-money ${PREVIEW_CLASS}`;
        moneyEl.setAttribute('data-pc-key', key);
        moneyEl.title = '任务完成前还将获得的金钱';
      }
      const nextText = `+${fmtNum(pending.money)} ₽`;
      if (moneyEl.textContent !== nextText) moneyEl.textContent = nextText;
      desiredNodes.push(moneyEl);
    }

    // 处理可能出现多个相同化石/石板的情况，用序号区分 key
    const tipSeen = Object.create(null);
    for (let i = 0; i < entries.length; i++) {
      const item = entries[i];
      const seq = (tipSeen[item.tip] = (tipSeen[item.tip] || 0) + 1);
      const key = `${item.tip}#${seq}`;
      let chip = existingByKey.get(key);
      if (chip) {
        existingByKey.delete(key);
      } else {
        chip = document.createElement('span');
        chip.className = `mp-it ug-li ${PREVIEW_CLASS}`;
        chip.setAttribute('data-pc-key', key);
        chip.setAttribute('data-ftip', item.tip);

        const img = document.createElement('img');
        const existingImg = lootBox && lootBox.querySelector(`[data-ftip="${item.tip}"] img`);
        img.src = (existingImg && existingImg.getAttribute('src')) || item.src;
        img.alt = '';
        chip.appendChild(img);
      }

      let badge = chip.querySelector('.it-c');
      if (item.n > 1) {
        const nextCount = fmtNum(item.n);
        if (!badge) {
          badge = document.createElement('b');
          badge.className = 'it-c';
          chip.appendChild(badge);
        }
        if (badge.textContent !== nextCount) badge.textContent = nextCount;
      } else if (badge) {
        badge.remove();
      }

      desiredNodes.push(chip);
    }

    // 移除已经全部获得（不再属于 pending）的旧预览节点
    for (const stale of existingByKey.values()) stale.remove();

    // 仅在顺序变化或新节点挂载时操作 DOM，已有节点位置不变时不触发重排/重绘
    for (let i = 0; i < desiredNodes.length; i++) {
      const node = desiredNodes[i];
      const curAtIdx = prevBox.children[i];
      if (curAtIdx !== node) {
        if (curAtIdx && typeof prevBox.insertBefore === 'function') {
          prevBox.insertBefore(node, curAtIdx);
        } else {
          prevBox.appendChild(node);
        }
      }
    }

    prevBox.dataset.pcUgPrevSig = sig;
  }

  function syncNow() {
    if (!enabled) {
      clearAllPreviews();
      return;
    }
    const screen = document.querySelector('#screen-underground.active');
    if (!screen) return;

    ensureStyle();
    const bays = screen.querySelectorAll('.ug-bay[data-bay]');
    if (!bays.length) return;

    const slots = readUnderSlots();
    const now = getGameNow();
    let maxBay = 0;
    for (let i = 0; i < bays.length; i++) {
      const idx = Number(bays[i].getAttribute('data-bay'));
      if (Number.isFinite(idx) && idx + 1 > maxBay) maxBay = idx + 1;
    }
    const slotsMax = Math.max(1, maxBay);

    for (let i = 0; i < bays.length; i++) {
      const bay = bays[i];
      const sac = bay.querySelector('.ug-sac');
      const lootBox = bay.querySelector('.ug-loot[data-p="loot"]');
      const bayIndex = Number(bay.getAttribute('data-bay'));
      if (!Number.isFinite(bayIndex)) continue;
      const slot = slotForBay(slots, bayIndex, slotsMax);
      renderEtaIntoBay(bay, slot, now);
      if (sac && lootBox) renderPreviewIntoSac(sac, lootBox, slot, now);
    }
  }

  function stopTick() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = 0;
    }
  }

  function ensureTick() {
    const active = enabled && !!document.querySelector('#screen-underground.active');
    if (!active) {
      stopTick();
      return;
    }
    if (!tickTimer) {
      // 与游戏地下通道 1 秒刷新节奏同步，绝不监听 .ug-scene / .ug-fx 子树动画变更。
      tickTimer = setInterval(() => {
        if (!enabled || !document.querySelector('#screen-underground.active')) {
          stopTick();
          return;
        }
        if (document.hidden) return;
        syncNow();
      }, 1000);
    }
  }

  function scheduleQuickSync(delayMs = 120) {
    if (clickSyncTimer) clearTimeout(clickSyncTimer);
    clickSyncTimer = setTimeout(() => {
      clickSyncTimer = 0;
      syncNow();
      ensureTick();
    }, delayMs);
  }

  function hookSaveWrite() {
    try {
      const proto = Storage.prototype;
      if (!proto.__pcUgSaveHooked) {
        const origSetItem = proto.setItem;
        proto.setItem = function (key, value) {
          const res = origSetItem.apply(this, arguments);
          if (this === window.localStorage && key === SAVE_KEY) {
            saveDirty = true;
          }
          return res;
        };
        proto.__pcUgSaveHooked = true;
      }
    } catch (_) {}
  }

  function startObserver() {
    if (screenObserver) return;
    const screen = document.getElementById('screen-underground');
    if (!screen) return;
    // 只监听 #screen-underground 自身 class（切入/切出标签页），不开启 subtree，避免干扰战斗/挖掘动画。
    screenObserver = new MutationObserver(() => {
      if (!enabled) return;
      if (screen.classList.contains('active')) {
        saveDirty = true;
        scheduleQuickSync(60);
      } else {
        stopTick();
      }
    });
    screenObserver.observe(screen, {
      attributes: true,
      attributeFilter: ['class'],
    });
    screen.addEventListener('click', () => {
      if (enabled) scheduleQuickSync(120);
    }, { passive: true });
  }

  window.__pcUndergroundLootPreview = {
    set(next) {
      enabled = next !== false;
      if (enabled) {
        saveDirty = true;
        syncNow();
        ensureTick();
      } else {
        stopTick();
        clearAllPreviews();
      }
    },
    sync: syncNow,
    isEnabled: () => enabled,
  };

  hookSaveWrite();
  const onStorage = (e) => {
    if (e.key === SAVE_KEY || e.key === null) saveDirty = true;
  };
  window.addEventListener('storage', onStorage);

  Promise.resolve(L.getSettings && L.getSettings())
    .then((s) => {
      enabled = !s || s.undergroundPreview !== false;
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
      if ('undergroundPreview' in s) {
        window.__pcUndergroundLootPreview.set(s.undergroundPreview !== false);
      }
    });
  }

  window.addEventListener('pagehide', () => {
    stopTick();
    if (clickSyncTimer) clearTimeout(clickSyncTimer);
    window.removeEventListener('storage', onStorage);
    if (screenObserver) {
      screenObserver.disconnect();
      screenObserver = null;
    }
  }, { once: true });
})();
