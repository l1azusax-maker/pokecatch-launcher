// ============================================================
// 超级石预测 & 团体战时刻表（内置脚本，可在设置里开关）
//
// 实现依据：游戏客户端（bundle/app.784c82c0ab.js / v0.6.249）核验
//   1) 在超级石收集页（#gems-root）的未拥有超级石格子（.gm-cell.unknown）中心
//      叠加半透明剩余获取局数数字（不超出格子边界，已拥有后不显示）；
//      支持普通 / 异色两个页签自动切换对应预测。
//   2) 在普通/异色 tab 栏（.gm-seg）下方添加一个占满宽度的「团体战时刻表」tab，
//      点击后将下方超级石网格切换为贴合原网页风格的超级团体战时刻表界面。
//
// 硬性边界：
//   - 只读 localStorage['gachamon-save-v1']（局部切片读取 trainer / mega / under，零全量 JSON.parse）；
//   - 绝不修改存档或游戏内部对象；
//   - 仅在超级石页面存在时运行，离开页面自动停掉倒计时刷新。
// ============================================================
(() => {
  'use strict';

  const L = window.launcher;
  if (!L) return;
  if (window.__pcMegaHelperInstalled) return;
  window.__pcMegaHelperInstalled = true;

  const SAVE_KEY = 'gachamon-save-v1';
  const STYLE_ID = 'pc-mega-helper-style';
  const NUM_CLASS = 'pc-mg-num';
  const RAID_SEG_CLASS = 'pc-mg-raid-seg';
  const RAID_TAB_CLASS = 'pc-mg-raid-tab';
  const SCHED_CLASS = 'pc-mg-sched';
  const SCHED_MODE_CLASS = 'pc-mg-sched-mode';

  const HASH_SECRET = [24348, 41597, 15337, 49222];
  const WEATHER_SLOT_MS = 3600000;
  const MEGA_CHAPTER_EVENT_RATE = 0.075;
  const MEGA_CHAPTER_GEM_RATE = 0.03;
  const MEGA_CHAPTER_SHINY_RATE = 0.1;
  const MEGA_CHAPTER_PITY = Object.freeze({ FROM: 30, STEP: 0.005, SHINY_FROM: 5, SHINY_STEP: 0.01 });
  const SHINY_FIRST_RATE = 0.1;
  const SPOT_RATE = 0.01;
  const SPOT_PITY_FROM = 30;
  const SPOT_PITY_STEP = 0.005;
  const GEODE4_STONE_RATE = 0.1;
  const MAX_SIM_STEPS = 50000;

  const WEATHER_LABELS = Object.freeze({
    rain: '🌧️ 雨天',
    storm: '⛈️ 雷暴',
    sun: '🔆 晴天',
    snow: '❄️ 降雪',
    blizzard: '🌨️ 暴风雪',
    gale: '💨 狂风',
    fog: '🌫️ 雾天',
  });

  const REGION_LABELS = Object.freeze({
    kanto: '关都',
    johto: '城都',
    hoenn: '丰缘',
    sinnoh: '神奥',
    unova: '合众',
    kalos: '卡洛斯',
  });

  const MEGA_CHAPTER_RAIDS = [
    { key: 'slowbronite', mega: 70801, boss: '超级呆壳兽', stone: '呆壳兽进化石', reg: 'kanto', at: '12-13号路', when: 'rain' },
    { key: 'gyaradosite', mega: 71301, boss: '超级暴鲤龙', stone: '暴鲤龙进化石', reg: 'johto', at: '愤怒之湖', when: 'storm' },
    { key: 'absolite', mega: 73591, boss: '超级阿勃梭鲁', stone: '阿勃梭鲁进化石', reg: 'hoenn', at: '120号路', when: 'storm' },
    { key: 'abomasite', mega: 74601, boss: '超级暴雪王', stone: '暴雪王进化石', reg: 'sinnoh', at: '216 / 217号路', when: 'blizzard' },
    { key: 'pidgeotite', mega: 70181, boss: '超级大比鸟', stone: '大比鸟进化石', reg: 'kanto', at: '1 / 2号路', when: 'gale' },
    { key: 'manectite', mega: 73101, boss: '超级雷电兽', stone: '雷电兽进化石', reg: 'hoenn', at: '110号路', when: 'storm' },
    { key: 'altarianite', mega: 73341, boss: '超级七夕青鸟', stone: '七夕青鸟进化石', reg: 'hoenn', at: '114号路', when: 'gale' },
    { key: 'glalitite', mega: 73621, boss: '超级冰鬼护', stone: '冰鬼护进化石', reg: 'hoenn', at: '送神山顶', when: 'snow' },
    { key: 'sharpedonite', mega: 73191, boss: '超级巨牙鲨', stone: '巨牙鲨进化石', reg: 'hoenn', at: '124号路', when: 'rain' },
    { key: 'lucarionite', mega: 74481, boss: '超级路卡利欧', stone: '路卡利欧进化石', reg: 'kalos', at: '精通之塔', when: null, shiny: true, gem: 1 },
  ];

  const MEGA_DROPS = [
    { gem: 'venusaurite', tag: 'venusaurite', rate: 0.01 },
    { gem: ['charizardite-x', 'charizardite-y'], tag: 'charizardite', rate: 0.01 },
    { gem: 'blastoisinite', tag: 'blastoisinite', rate: 0.01 },
    { gem: 'beedrillite', tag: 'beedrillite', rate: 0.01 },
    { gem: 'pinsirite', tag: 'pinsirite', rate: 0.03 },
    { gem: 'scizorite', tag: 'scizorite', rate: 0.03 },
    { gem: 'heracronite', tag: 'heracronite', rate: 0.03 },
    { gem: 'houndoominite', tag: 'houndoominite', rate: 0.015 },
    { gem: 'tyranitarite', tag: 'tyranitarite', rate: 0.03 },
    { gem: 'sceptilite', tag: 'sceptilite', rate: 0.01 },
    { gem: 'blazikenite', tag: 'blazikenite', rate: 0.01 },
    { gem: 'swampertite', tag: 'swampertite', rate: 0.01 },
    { gem: 'mawilite', tag: 'mawilite', rate: 0.03 },
    { gem: 'aggronite', tag: 'aggronite', rate: 0.01 },
    { gem: 'lopunnite', tag: 'lopunnite', rate: 0.01 },
  ];

  const MEGA_SPOTS = [
    'gengarite',
    'ampharosite',
    'medichamite',
    'cameruptite',
    'banettite',
    'galladite',
  ];

  const GEODE4_STONES = ['aerodactylite', 'steelixite', 'sablenite'];

  const LEGEND_MEGA_BOSSES = [
    { id: 71501, name: '超级超梦 X' },
    { id: 73801, name: '超级拉帝亚斯' },
    { id: 73821, name: '原始盖欧卡' },
    { id: 77191, name: '超级蒂安希' },
    { id: 71502, name: '超级超梦 Y' },
    { id: 73841, name: '超级烈空坐' },
    { id: 73811, name: '超级拉帝欧斯' },
    { id: 73831, name: '原始固拉多' },
  ];

  const CSS = `
    .gm-cell {
      overflow: hidden;
    }
    .gm-cell .${NUM_CLASS} {
      position: absolute;
      inset: 0;
      display: grid;
      place-items: center;
      padding: 4px;
      pointer-events: none;
      font-family: var(--font-title);
      font-weight: 400;
      font-size: 16px;
      line-height: 1;
      font-variant-numeric: tabular-nums;
      color: var(--text, #eef2ff);
      opacity: .62;
      text-shadow: 0 1px 3px rgba(0, 0, 0, .75);
      z-index: 2;
      white-space: nowrap;
      overflow: hidden;
    }
    .gm-cell .${NUM_CLASS}.sm {
      font-size: 12px;
    }
    :root[data-theme="light"] .gm-cell .${NUM_CLASS} {
      color: var(--text, #182235);
      opacity: .66;
      text-shadow: 0 1px 2px rgba(255, 255, 255, .85);
    }

    /* 紧贴原 .gm-seg 下方的占满宽度「团体战时刻表」Tab */
    .gm-body .gm-seg:not(.${RAID_SEG_CLASS}) {
      margin-bottom: 6px;
    }
    .gm-body .${RAID_SEG_CLASS} {
      margin: 0 0 var(--s3, 12px);
    }
    .gm-body .${RAID_SEG_CLASS} button {
      width: 100%;
    }
    .gm-body.${SCHED_MODE_CLASS} .gm-seg:not(.${RAID_SEG_CLASS}) button.on {
      background: transparent;
      color: var(--muted);
    }
    .gm-body.${SCHED_MODE_CLASS} .gm-gauge,
    .gm-body.${SCHED_MODE_CLASS} .gm-grid,
    .gm-body.${SCHED_MODE_CLASS} .gm-eyebrow {
      display: none !important;
    }

    /* 团体战时刻表面板（复用游戏原生视觉变量） */
    .${SCHED_CLASS} {
      display: flex;
      flex-direction: column;
      gap: var(--s3, 12px);
    }
    .${SCHED_CLASS}[hidden] {
      display: none !important;
    }
    .${SCHED_CLASS} .pc-ms-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .${SCHED_CLASS} .pc-ms-sel {
      background: var(--sunken);
      color: var(--text);
      border: 1px solid var(--line);
      border-radius: var(--r-sm, 8px);
      padding: 5px 8px;
      font: inherit;
      font-size: var(--fs-caption, 13px);
      outline: none;
    }
    .${SCHED_CLASS} .pc-ms-chk {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: var(--fs-caption, 13px);
      color: var(--muted);
      cursor: pointer;
      user-select: none;
    }
    .${SCHED_CLASS} .pc-ms-title {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: var(--fs-caption, 13px);
      font-weight: 700;
      color: var(--muted);
      margin: 2px 0 -4px;
    }
    .${SCHED_CLASS} .pc-ms-cards {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
      gap: 8px;
    }
    .${SCHED_CLASS} .pc-ms-card {
      background: var(--panel-2);
      border: 1px solid var(--line);
      border-radius: var(--r-md, 10px);
      padding: 9px 10px;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .${SCHED_CLASS} .pc-ms-card.live {
      border-color: color-mix(in srgb, var(--green, #4cc96a) 60%, transparent);
      background: color-mix(in srgb, var(--green, #4cc96a) 10%, var(--panel-2));
    }
    .${SCHED_CLASS} .pc-ms-chead {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .${SCHED_CLASS} .pc-ms-chead img {
      width: 34px;
      height: 34px;
      image-rendering: pixelated;
      flex: none;
    }
    .${SCHED_CLASS} .pc-ms-cname {
      min-width: 0;
      flex: 1;
    }
    .${SCHED_CLASS} .pc-ms-cname b {
      display: block;
      font-size: var(--fs-caption, 13px);
      color: var(--text);
      line-height: 1.25;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .${SCHED_CLASS} .pc-ms-cname small {
      display: block;
      font-size: var(--fs-micro, 11px);
      color: var(--muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .${SCHED_CLASS} .pc-ms-pill {
      display: inline-flex;
      align-items: center;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: var(--fs-micro, 11px);
      font-weight: 600;
      background: var(--sunken);
      color: var(--muted);
      border: 1px solid var(--line);
      white-space: nowrap;
      font-variant-numeric: tabular-nums;
    }
    .${SCHED_CLASS} .pc-ms-pill.live {
      color: var(--green, #4cc96a);
      border-color: color-mix(in srgb, var(--green, #4cc96a) 45%, transparent);
    }
    .${SCHED_CLASS} .pc-ms-pill.soon {
      color: var(--gold-soft, #ffd166);
      border-color: color-mix(in srgb, var(--gold-soft, #ffd166) 45%, transparent);
    }
    .${SCHED_CLASS} .pc-ms-times {
      display: flex;
      flex-direction: column;
      gap: 2px;
      font-size: var(--fs-micro, 11px);
      color: var(--muted);
      font-variant-numeric: tabular-nums;
    }
    .${SCHED_CLASS} .pc-ms-times div {
      display: flex;
      justify-content: space-between;
      gap: 6px;
    }
    .${SCHED_CLASS} .pc-ms-list {
      background: var(--panel-2);
      border: 1px solid var(--line);
      border-radius: var(--r-md, 10px);
      overflow: hidden;
    }
    .${SCHED_CLASS} .pc-ms-row {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 8px 12px;
      font-size: var(--fs-caption, 13px);
      border-top: 1px solid var(--line);
    }
    .${SCHED_CLASS} .pc-ms-row:first-child {
      border-top: 0;
    }
    .${SCHED_CLASS} .pc-ms-row.live {
      background: color-mix(in srgb, var(--green, #4cc96a) 10%, transparent);
    }
    .${SCHED_CLASS} .pc-ms-row img {
      width: 28px;
      height: 28px;
      image-rendering: pixelated;
      flex: none;
    }
    .${SCHED_CLASS} .pc-ms-rmain {
      flex: 1 1 auto;
      min-width: 0;
    }
    .${SCHED_CLASS} .pc-ms-rmain b {
      color: var(--text);
      margin-right: 6px;
    }
    .${SCHED_CLASS} .pc-ms-rmain small {
      color: var(--muted);
      font-size: var(--fs-micro, 11px);
    }
    .${SCHED_CLASS} .pc-ms-rtime {
      flex: none;
      text-align: right;
      font-variant-numeric: tabular-nums;
    }
    .${SCHED_CLASS} .pc-ms-rtime b {
      display: block;
      font-size: var(--fs-caption, 13px);
      color: var(--text);
    }
    .${SCHED_CLASS} .pc-ms-rtime small {
      display: block;
      font-size: var(--fs-micro, 11px);
      color: var(--muted);
    }
    .${SCHED_CLASS} .pc-ms-empty {
      padding: 18px;
      text-align: center;
      color: var(--muted);
      font-size: var(--fs-caption, 13px);
    }
  `;

  // ---------- 核心确定性哈希（与游戏源码逐字一致） ----------
  function fixedHash(text) {
    let a = 1779033703 ^ ((HASH_SECRET[0] << 16) | HASH_SECRET[1]);
    let b = 3144134277 ^ ((HASH_SECRET[2] << 16) | HASH_SECRET[3]);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      a = Math.imul(a ^ code, 2654435761);
      b = Math.imul(b ^ code, 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return (4294967296 * (2097151 & b) + (a >>> 0)) / 9007199254740992;
  }

  function fixedRoll(seed, scope, idx, sub = 0) {
    return fixedHash(`${seed}|${scope}|${idx}|${sub}`);
  }

  function weatherHash(str) {
    let x = 2166136261;
    for (let i = 0; i < str.length; i++) {
      x = Math.imul(x ^ str.charCodeAt(i), 16777619);
    }
    x ^= x >>> 16;
    x = Math.imul(x, 2246822507);
    x ^= x >>> 13;
    x = Math.imul(x, 3266489909);
    x ^= x >>> 16;
    return (x >>> 0) / 4294967296;
  }

  function isMegaRaidActiveAtSlot(key, slot) {
    let run = 0;
    while (run < 16 && weatherHash(`mraid:${key}|${slot - run}`) < MEGA_CHAPTER_EVENT_RATE) run++;
    return run % 2 === 1;
  }

  // ---------- 局部切片读取存档（只解析 trainer / mega / under.opened） ----------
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

  function extractOpened4(raw) {
    const under = extractObjectField(raw, 'under');
    if (!under) return 0;
    const m = under.match(/"opened"\s*:\s*\[([^\]]*)\]/);
    if (!m) return 0;
    const nums = m[1].split(',').map((s) => Math.max(0, Math.floor(Number(s.trim()) || 0)));
    return nums[4] || 0;
  }

  let enabled = true;
  let scheduleOpen = false;
  let raidBossFilter = 'all';
  let onlyMissingRaid = false;

  let saveDirty = true;
  let lastReadAt = 0;
  let lastTrainerSlice = null;
  let lastMegaSlice = null;
  let lastOpened4 = -1;
  let cachedSeed = ':';
  let cachedMega = null;
  let cachedOpened4 = 0;
  let lastPredKey = '';
  let cachedPreds = null;

  let rootObserver = null;
  let observedRoot = null;
  let discoveryTimer = 0;
  let clockTimer = 0;
  let saveSyncTimer = 0;
  let syncQueued = false;
  let isSyncing = false;
  let lastSchedSig = '';

  function readSaveContext(force = false) {
    const now = Date.now();
    if (!force && !saveDirty && now - lastReadAt < 10000) return;
    saveDirty = false;
    lastReadAt = now;
    try {
      const raw = localStorage.getItem(SAVE_KEY);
      if (!raw) {
        cachedSeed = ':';
        cachedMega = null;
        cachedOpened4 = 0;
        return;
      }
      const tSlice = extractObjectField(raw, 'trainer');
      if (tSlice && tSlice !== lastTrainerSlice) {
        lastTrainerSlice = tSlice;
        try {
          const tr = JSON.parse(tSlice);
          cachedSeed = `${tr?.since ?? ''}:${tr?.id ?? ''}`;
        } catch (_) {}
      }
      const mSlice = extractObjectField(raw, 'mega');
      if (mSlice !== lastMegaSlice) {
        lastMegaSlice = mSlice;
        try {
          cachedMega = mSlice ? JSON.parse(mSlice) : null;
        } catch (_) {
          cachedMega = null;
        }
      }
      const op4 = extractOpened4(raw);
      if (op4 !== lastOpened4) {
        lastOpened4 = op4;
        cachedOpened4 = op4;
      }
    } catch (_) {}
  }

  function hasStoneInSave(mega, key, shiny) {
    const map = shiny ? (mega && mega.s) : (mega && mega.g);
    const pair = map && map[key];
    return Array.isArray(pair) && ((+pair[0] || 0) + (+pair[1] || 0) > 0);
  }

  function computeAllStonePredictions(seed, mega, opened4) {
    const out = Object.create(null);
    if (!seed || seed === ':') return out;
    const nMap = (mega && mega.n) || {};
    const qMap = (mega && mega.q) || {};
    const qdMap = (mega && mega.qd) || {};
    const rMap = (mega && mega.r) || {};
    const dryMap = (mega && mega.dry) || {};

    // 1. 超级团体战 10 颗（含 v0.6.249 软保底 dry.{n,s} 与拥有普通石后必出异色规则）
    for (let i = 0; i < MEGA_CHAPTER_RAIDS.length; i++) {
      const r = MEGA_CHAPTER_RAIDS[i];
      const cur = Math.max(0, Math.floor(+rMap[r.key] || 0));
      let simN = hasStoneInSave(mega, r.key, false);
      let simS = hasStoneInSave(mega, r.key, true);
      const entry = { normal: simN ? 0 : null, shiny: simS ? 0 : null };
      const dryEntry = dryMap[r.key];
      let dryN = dryEntry ? Math.max(0, Math.floor(+dryEntry.n || 0)) : cur;
      let dryS = dryEntry ? Math.max(0, Math.floor(+dryEntry.s || 0)) : Math.floor(cur * MEGA_CHAPTER_SHINY_RATE);
      if (!(simN || r.shiny) || !simS) {
        for (let step = 1; step <= MAX_SIM_STEPS; step++) {
          const idx = cur + step - 1;
          const isShiny = !!r.shiny || simN || fixedRoll(seed, 'mraid:' + r.key, idx, 0) < MEGA_CHAPTER_SHINY_RATE;
          let chance;
          if (r.gem != null) {
            chance = r.gem;
          } else {
            const attempt = (isShiny ? dryS : dryN) + 1;
            const from = isShiny ? MEGA_CHAPTER_PITY.SHINY_FROM : MEGA_CHAPTER_PITY.FROM;
            const inc = isShiny ? MEGA_CHAPTER_PITY.SHINY_STEP : MEGA_CHAPTER_PITY.STEP;
            chance = Math.min(1, MEGA_CHAPTER_GEM_RATE + Math.max(0, attempt - from) * inc);
          }
          const drops = fixedRoll(seed, 'mraid:' + r.key, idx, 1) < chance;
          if (isShiny) {
            if (!simS) {
              if (drops) {
                dryS = 0;
                simS = true;
                if (entry.shiny === null) entry.shiny = step;
              } else {
                dryS += 1;
              }
            }
          } else if (!simN) {
            if (drops) {
              dryN = 0;
              simN = true;
              if (entry.normal === null) entry.normal = step;
            } else {
              dryN += 1;
            }
          }
          if ((simN || r.shiny) && simS) break;
        }
      }
      out[r.key] = entry;
    }

    // 2. 野外击败掉落 15 组 / 16 颗（含喷火龙 X/Y 共享池）
    for (let i = 0; i < MEGA_DROPS.length; i++) {
      const d = MEGA_DROPS[i];
      const keys = Array.isArray(d.gem) ? d.gem : [d.gem];
      const cur = Math.max(0, Math.floor(+nMap[d.tag] || 0));
      const simN = Object.create(null);
      const simS = Object.create(null);
      for (let j = 0; j < keys.length; j++) {
        const k = keys[j];
        simN[k] = hasStoneInSave(mega, k, false);
        simS[k] = hasStoneInSave(mega, k, true);
        out[k] = { normal: simN[k] ? 0 : null, shiny: simS[k] ? 0 : null };
      }
      for (let step = 1; step <= MAX_SIM_STEPS; step++) {
        const pool = keys.filter((k) => !(simN[k] && simS[k]));
        if (!pool.length) break;
        const idx = cur + step - 1;
        if (fixedRoll(seed, 'gem:' + d.tag, idx, 0) >= d.rate) continue;
        const pick = pool[Math.min(pool.length - 1, Math.floor(fixedRoll(seed, 'gem:' + d.tag, idx, 1) * pool.length))];
        const isShiny = simN[pick] ? true : simS[pick] ? false : fixedRoll(seed, 'gem:' + d.tag, idx, 2) < SHINY_FIRST_RATE;
        if (isShiny) {
          simS[pick] = true;
          if (out[pick].shiny === null) out[pick].shiny = step;
        } else {
          simN[pick] = true;
          if (out[pick].normal === null) out[pick].normal = step;
        }
      }
    }

    // 3. 特殊地点带队触发 6 颗（含 v0.6.249 软保底 qd）
    for (let i = 0; i < MEGA_SPOTS.length; i++) {
      const k = MEGA_SPOTS[i];
      const cur = Math.max(0, Math.floor(+qMap[k] || 0));
      let simN = hasStoneInSave(mega, k, false);
      let simS = hasStoneInSave(mega, k, true);
      let qd = Object.prototype.hasOwnProperty.call(qdMap, k)
        ? Math.max(0, Math.floor(+qdMap[k] || 0))
        : ((simN || simS) ? 0 : cur);
      out[k] = { normal: simN ? 0 : null, shiny: simS ? 0 : null };
      if (!(simN && simS)) {
        for (let step = 1; step <= MAX_SIM_STEPS; step++) {
          if (simN && simS) break;
          const idx = cur + step - 1;
          const chance = Math.min(1, SPOT_RATE + Math.max(0, qd + 1 - SPOT_PITY_FROM) * SPOT_PITY_STEP);
          if (fixedRoll(seed, 'spot:' + k, idx, 0) >= chance) {
            qd += 1;
            continue;
          }
          qd = 0;
          const isShiny = simN ? true : simS ? false : fixedRoll(seed, 'spot:' + k, idx, 1) < SHINY_FIRST_RATE;
          if (isShiny) {
            simS = true;
            if (out[k].shiny === null) out[k].shiny = step;
          } else {
            simN = true;
            if (out[k].normal === null) out[k].normal = step;
          }
        }
      }
    }

    // 4. 地下通道 Mega 晶洞 3 颗共享池
    {
      const cur = Math.max(0, Math.floor(opened4 || 0));
      const simN = Object.create(null);
      const simS = Object.create(null);
      for (let j = 0; j < GEODE4_STONES.length; j++) {
        const k = GEODE4_STONES[j];
        simN[k] = hasStoneInSave(mega, k, false);
        simS[k] = hasStoneInSave(mega, k, true);
        out[k] = { normal: simN[k] ? 0 : null, shiny: simS[k] ? 0 : null };
      }
      for (let step = 1; step <= MAX_SIM_STEPS; step++) {
        const pool = GEODE4_STONES.filter((k) => !(simN[k] && simS[k]));
        if (!pool.length) break;
        const idx = cur + step - 1;
        if (fixedRoll(seed, 'geode4', idx, 20) >= GEODE4_STONE_RATE) continue;
        const pick = pool[Math.min(pool.length - 1, Math.floor(fixedRoll(seed, 'geode4', idx, 21) * pool.length))];
        const isShiny = simN[pick] ? true : simS[pick] ? false : fixedRoll(seed, 'geode4', idx, 22) < SHINY_FIRST_RATE;
        if (isShiny) {
          simS[pick] = true;
          if (out[pick].shiny === null) out[pick].shiny = step;
        } else {
          simN[pick] = true;
          if (out[pick].normal === null) out[pick].normal = step;
        }
      }
    }

    return out;
  }

  function getPredictions() {
    readSaveContext();
    const key = `${cachedSeed}|${lastMegaSlice || ''}|${cachedOpened4}`;
    if (key !== lastPredKey || !cachedPreds) {
      lastPredKey = key;
      cachedPreds = computeAllStonePredictions(cachedSeed, cachedMega, cachedOpened4);
    }
    return cachedPreds;
  }

  // ---------- 时刻表计算与格式化 ----------
  function pad2(n) { return String(n).padStart(2, '0'); }
  function fmtDayTime(ms) {
    const d = new Date(ms);
    const now = new Date();
    const isToday = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    const tom = new Date(now.getTime() + 86400000);
    const isTom = d.getFullYear() === tom.getFullYear() && d.getMonth() === tom.getMonth() && d.getDate() === tom.getDate();
    const tag = isToday ? '今天' : isTom ? '明天' : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    return `${tag} ${pad2(d.getHours())}:00`;
  }
  function fmtCountdown(ms) {
    if (ms <= 0) return '0分';
    const sec = Math.ceil(ms / 1000);
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d > 0) return `${d}天${h}时`;
    if (h > 0) return `${h}时${pad2(m)}分`;
    return `${m}分${pad2(sec % 60)}秒`;
  }

  function buildScheduleData(hoursAhead, now = Date.now()) {
    const curSlot = Math.floor(now / WEATHER_SLOT_MS);
    const events = [];
    const byBoss = Object.create(null);
    for (let i = 0; i < MEGA_CHAPTER_RAIDS.length; i++) byBoss[MEGA_CHAPTER_RAIDS[i].key] = [];
    const scanHours = Math.max(hoursAhead, 168);
    for (let offset = 0; offset <= scanHours; offset++) {
      const slot = curSlot + offset;
      const startMs = slot * WEATHER_SLOT_MS;
      const endMs = startMs + WEATHER_SLOT_MS;
      for (let i = 0; i < MEGA_CHAPTER_RAIDS.length; i++) {
        const r = MEGA_CHAPTER_RAIDS[i];
        if (isMegaRaidActiveAtSlot(r.key, slot)) {
          const ev = { raid: r, slot, startMs, endMs, active: offset === 0 };
          byBoss[r.key].push(ev);
          if (offset <= hoursAhead) events.push(ev);
        }
      }
    }
    return { now, events, byBoss };
  }

  function buildLegendTuesdays(weeks = 4, now = Date.now()) {
    try {
      const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Paris',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      });
      const dayOf = (ms) => {
        const p = Object.fromEntries(fmt.formatToParts(ms).map((x) => [x.type, x.value]));
        return `${p.year}-${p.month}-${p.day}`;
      };
      const nextDayStart = (ms) => {
        const d = dayOf(ms);
        const approx = Date.parse(d + 'T00:00:00Z') + 86400000;
        let lo = approx - 3 * 3600000;
        let hi = approx + 3 * 3600000;
        while (hi - lo > 1000) {
          const mid = Math.floor((lo + hi) / 2);
          if (dayOf(mid) === d) lo = mid;
          else hi = mid;
        }
        return hi;
      };
      const todayStr = dayOf(now);
      const dow = new Date(todayStr + 'T12:00:00Z').getUTCDay();
      let cursor = now - 86400000;
      if (dow === 2) {
        let back = now - 2 * 86400000;
        for (let i = 0; i < 5; i++) {
          const ns = nextDayStart(back);
          if (dayOf(ns) === todayStr) { cursor = ns; break; }
          back = ns;
        }
      } else {
        for (let i = 0; i < 10; i++) {
          const ns = nextDayStart(cursor);
          if (new Date(dayOf(ns) + 'T12:00:00Z').getUTCDay() === 2) { cursor = ns; break; }
          cursor = ns;
        }
      }
      const out = [];
      for (let w = 0; w < weeks; w++) {
        const startMs = cursor;
        const endMs = nextDayStart(startMs);
        const weekStr = dayOf(startMs);
        const idx = Math.round((Date.parse(weekStr) - Date.parse('2026-12-01')) / (7 * 86400000));
        const boss = LEGEND_MEGA_BOSSES[((idx % 8) + 8) % 8];
        out.push({ weekStr, startMs, endMs, boss, active: now >= startMs && now < endMs });
        let nxt = endMs;
        for (let d = 0; d < 7; d++) nxt = nextDayStart(nxt);
        cursor = nxt;
      }
      return out;
    } catch (_) {
      return [];
    }
  }

  // ---------- DOM 注入与渲染 ----------
  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  function renderSchedulePanel(panel, force = false) {
    const preds = getPredictions();
    const now = Date.now();
    const curSlot = Math.floor(now / WEATHER_SLOT_MS);
    const sig = `${curSlot}|${raidBossFilter}|${onlyMissingRaid ? 1 : 0}|${lastPredKey}`;
    if (!force && panel.innerHTML && lastSchedSig === sig) return;
    lastSchedSig = sig;
    const { byBoss } = buildScheduleData(168, now);

    const bossOptions = ['<option value="all">全部 10 只超级团体战</option>']
      .concat(MEGA_CHAPTER_RAIDS.map((r) => `<option value="${r.key}"${raidBossFilter === r.key ? ' selected' : ''}>${r.boss}</option>`))
      .join('');

    const cardsHtml = MEGA_CHAPTER_RAIDS.filter((r) => {
      if (raidBossFilter !== 'all' && r.key !== raidBossFilter) return false;
      if (onlyMissingRaid && hasStoneInSave(cachedMega, r.key, false) && hasStoneInSave(cachedMega, r.key, true)) return false;
      return true;
    }).map((r) => {
      const list = byBoss[r.key] || [];
      const first = list[0];
      const isNow = !!(first && first.active);
      const p = preds[r.key] || {};
      const nText = p.normal === 0 ? '已有' : r.shiny ? '—' : (p.normal != null ? `${p.normal}局` : '—');
      const sText = p.shiny === 0 ? '已有' : (p.shiny != null ? `${p.shiny}局` : '—');
      const pill = isNow
        ? `<span class="pc-ms-pill live">进行中 · 剩${fmtCountdown(first.endMs - now)}</span>`
        : first
          ? `<span class="pc-ms-pill${first.startMs - now < 3 * 3600000 ? ' soon' : ''}">${fmtCountdown(first.startMs - now)}后</span>`
          : '<span class="pc-ms-pill">近期无</span>';
      return `<div class="pc-ms-card${isNow ? ' live' : ''}">
        <div class="pc-ms-chead">
          <img src="assets/pokemon/${r.mega}.png" alt="">
          <div class="pc-ms-cname">
            <b>${r.boss}</b>
            <small>${REGION_LABELS[r.reg]}·${r.at} ${r.when ? WEATHER_LABELS[r.when] : '无天气限制'}</small>
          </div>
          ${pill}
        </div>
        <div class="pc-ms-times">
          <div><span>出石预测</span><span>普 ${nText} · ✨ ${sText}</span></div>
          ${list.slice(0, 4).map((ev) => `<div><span>${fmtDayTime(ev.startMs)} ~ ${pad2(new Date(ev.endMs).getHours())}:00</span><span>${ev.active ? '进行中' : fmtCountdown(ev.startMs - now) + '后'}</span></div>`).join('')}
        </div>
      </div>`;
    }).join('');

    const legendTues = buildLegendTuesdays(4, now);
    const legendHtml = legendTues.map((row) => `
      <div class="pc-ms-row${row.active ? ' live' : ''}">
        <img src="assets/pokemon/${row.boss.id}.png" alt="">
        <div class="pc-ms-rmain">
          <b>${row.boss.name}</b><small>巴黎周二 ${row.weekStr}（线上以服务器轮换为准）</small>
        </div>
        <div class="pc-ms-rtime">
          <b>${fmtDayTime(row.startMs)} ~ ${fmtDayTime(row.endMs)}</b>
          <small>${row.active ? '今日开放中' : fmtCountdown(row.startMs - now) + '后'}</small>
        </div>
      </div>
    `).join('');

    panel.innerHTML = `
      <div class="pc-ms-bar">
        <select class="pc-ms-sel" data-ms-boss>${bossOptions}</select>
        <label class="pc-ms-chk"><input type="checkbox" data-ms-miss${onlyMissingRaid ? ' checked' : ''}> 仅看未集齐</label>
      </div>
      <div class="pc-ms-title"><span>各 Boss 下次刷新速览（每场整点 1 小时）</span></div>
      <div class="pc-ms-cards">${cardsHtml || '<div class="pc-ms-empty">暂无符合条件的超级团体战</div>'}</div>
      <div class="pc-ms-title"><span>每周二传说超级团体战（本地换算时间）</span></div>
      <div class="pc-ms-list">${legendHtml}</div>
    `;

    const sel = panel.querySelector('[data-ms-boss]');
    if (sel) {
      sel.onchange = () => {
        raidBossFilter = sel.value;
        renderSchedulePanel(panel, true);
      };
    }
    const chk = panel.querySelector('[data-ms-miss]');
    if (chk) {
      chk.onchange = () => {
        onlyMissingRaid = chk.checked;
        renderSchedulePanel(panel, true);
      };
    }
    if (rootObserver && typeof rootObserver.takeRecords === 'function') {
      rootObserver.takeRecords();
    }
  }

  function clearAllInjected() {
    document.querySelectorAll(`#gems-root .${NUM_CLASS}`).forEach((el) => el.remove());
    document.querySelectorAll(`#gems-root .${RAID_SEG_CLASS}`).forEach((el) => el.remove());
    document.querySelectorAll(`#gems-root .${SCHED_CLASS}`).forEach((el) => el.remove());
    document.querySelectorAll(`#gems-root .${SCHED_MODE_CLASS}`).forEach((el) => el.classList.remove(SCHED_MODE_CLASS));
    scheduleOpen = false;
    lastSchedSig = '';
    stopClock();
  }

  function stopClock() {
    if (clockTimer) {
      clearInterval(clockTimer);
      clockTimer = 0;
    }
  }

  function ensureClock() {
    if (!enabled || !scheduleOpen || !document.getElementById('gems-root')) {
      stopClock();
      return;
    }
    if (!clockTimer) {
      clockTimer = setInterval(() => {
        if (!enabled || !scheduleOpen || document.hidden) return;
        const panel = document.querySelector(`#gems-root .${SCHED_CLASS}`);
        if (!panel || panel.hidden) { stopClock(); return; }
        renderSchedulePanel(panel, true);
      }, 15000);
    }
  }

  function syncGemsPage() {
    if (isSyncing) return;
    isSyncing = true;
    try {
      if (!enabled) {
        clearAllInjected();
        return;
      }
      const root = document.getElementById('gems-root');
      if (!root) {
        stopClock();
        return;
      }
      const body = root.querySelector('.gm-body');
      const nativeSeg = body && body.querySelector('.gm-seg:not(.' + RAID_SEG_CLASS + ')');
      if (!body || !nativeSeg) return;

      ensureStyle();

      // 1. 绑定原生「普通 / 异色」tab 点击，切回时关闭时刻表
      nativeSeg.querySelectorAll('button[data-v]').forEach((btn) => {
        if (btn.__pcMgBound) return;
        btn.__pcMgBound = true;
        btn.addEventListener('click', () => {
          if (scheduleOpen) {
            scheduleOpen = false;
            syncGemsPage();
          }
        });
      });

      // 2. 在 .gm-seg 正下方挂载占满宽度的「团体战时刻表」tab
      let raidSeg = body.querySelector(`.${RAID_SEG_CLASS}`);
      if (!raidSeg) {
        raidSeg = document.createElement('div');
        raidSeg.className = `gm-seg ${RAID_SEG_CLASS}`;
        const tabBtn = document.createElement('button');
        tabBtn.type = 'button';
        tabBtn.className = RAID_TAB_CLASS;
        tabBtn.textContent = '团体战时刻表';
        tabBtn.addEventListener('click', () => {
          scheduleOpen = !scheduleOpen;
          if (scheduleOpen) lastSchedSig = '';
          syncGemsPage();
        });
        raidSeg.appendChild(tabBtn);
        if (nativeSeg.nextSibling) body.insertBefore(raidSeg, nativeSeg.nextSibling);
        else body.appendChild(raidSeg);
      }
      const tabBtn = raidSeg.querySelector(`.${RAID_TAB_CLASS}`);
      if (tabBtn) tabBtn.classList.toggle('on', scheduleOpen);

      // 3. 挂载时刻表面板并切换显示模式
      let schedPanel = body.querySelector(`.${SCHED_CLASS}`);
      if (!schedPanel) {
        schedPanel = document.createElement('div');
        schedPanel.className = SCHED_CLASS;
        schedPanel.hidden = true;
        body.appendChild(schedPanel);
      }
      body.classList.toggle(SCHED_MODE_CLASS, scheduleOpen);
      schedPanel.hidden = !scheduleOpen;
      if (scheduleOpen) {
        renderSchedulePanel(schedPanel);
        ensureClock();
        return;
      }
      stopClock();

      // 4. 在未拥有的超级石框中心显示半透明剩余局数数字（已拥有不显示）
      const isShinyTab = !!nativeSeg.querySelector('button[data-v="shiny"].on');
      const preds = getPredictions();
      const cells = body.querySelectorAll('.gm-cell[data-g]');
      for (let i = 0; i < cells.length; i++) {
        const cell = cells[i];
        const key = cell.getAttribute('data-g') || '';
        const isUnknown = cell.classList.contains('unknown');
        const existing = cell.querySelector(`.${NUM_CLASS}`);

        if (!isUnknown || !key || key.startsWith('L:')) {
          if (existing) existing.remove();
          continue;
        }

        const pred = preds[key];
        const count = pred ? (isShinyTab ? pred.shiny : pred.normal) : null;
        if (count == null || count <= 0) {
          if (existing) existing.remove();
          continue;
        }

        const text = String(count);
        const cls = count >= 1000 ? `${NUM_CLASS} sm` : NUM_CLASS;
        if (existing) {
          if (existing.textContent !== text) existing.textContent = text;
          if (existing.className !== cls) existing.className = cls;
        } else {
          const span = document.createElement('span');
          span.className = cls;
          span.textContent = text;
          cell.appendChild(span);
        }
      }
    } finally {
      if (rootObserver && typeof rootObserver.takeRecords === 'function') {
        rootObserver.takeRecords();
      }
      isSyncing = false;
    }
  }

  function queueSync() {
    // 使用 queueMicrotask 在浏览器下一帧绘制前完成 DOM 补挂，彻底消除点击超级石时的 1 帧闪烁
    if (syncQueued) return;
    syncQueued = true;
    queueMicrotask(() => {
      syncQueued = false;
      syncGemsPage();
    });
  }

  function scheduleSaveSync() {
    if (!enabled || !document.getElementById('gems-root')) return;
    if (saveSyncTimer) clearTimeout(saveSyncTimer);
    saveSyncTimer = setTimeout(() => {
      saveSyncTimer = 0;
      if (enabled && document.getElementById('gems-root')) {
        syncGemsPage();
      }
    }, 120);
  }

  function isOwnMutation(m) {
    const target = m && m.target;
    if (target && target.nodeType === 1 && typeof target.closest === 'function') {
      if (target.closest(`.${SCHED_CLASS}`) || target.closest(`.${RAID_SEG_CLASS}`)) return true;
    }
    const added = Array.from(m.addedNodes || []);
    const removed = Array.from(m.removedNodes || []);
    if (!added.length && !removed.length) return true;
    // 仅忽略我们自己新增的节点；若游戏 morph 移除了我们的节点，必须立刻触发重新挂载
    if (removed.length > 0) return false;
    return added.every((n) => n && n.nodeType === 1 && n.classList && (
      n.classList.contains(NUM_CLASS)
      || n.classList.contains(RAID_SEG_CLASS)
      || n.classList.contains(SCHED_CLASS)
    ));
  }

  function ensureRootObserver() {
    const next = document.getElementById('gems-root');
    if (next === observedRoot) return;
    if (rootObserver) {
      rootObserver.disconnect();
      rootObserver = null;
    }
    observedRoot = next;
    if (!next) {
      scheduleOpen = false;
      lastSchedSig = '';
      stopClock();
      return;
    }
    rootObserver = new MutationObserver((mutations) => {
      if (!enabled || isSyncing) return;
      for (let i = 0; i < mutations.length; i++) {
        if (!isOwnMutation(mutations[i])) {
          queueSync();
          return;
        }
      }
    });
    rootObserver.observe(next, { childList: true, subtree: true });
    queueSync();
  }

  function hookSaveWrite() {
    try {
      const proto = Storage.prototype;
      if (!proto.__pcMegaSaveHooked) {
        const origSetItem = proto.setItem;
        proto.setItem = function (key, value) {
          const res = origSetItem.apply(this, arguments);
          if (this === window.localStorage && key === SAVE_KEY) {
            saveDirty = true;
            scheduleSaveSync();
          }
          return res;
        };
        proto.__pcMegaSaveHooked = true;
      }
    } catch (_) {}
  }

  window.__pcMegaHelper = {
    set(next) {
      enabled = next !== false;
      if (enabled) {
        saveDirty = true;
        ensureRootObserver();
        syncGemsPage();
      } else {
        clearAllInjected();
      }
    },
    sync: syncGemsPage,
    isEnabled: () => enabled,
    computeAllStonePredictions,
    isMegaRaidActiveAtSlot,
  };

  hookSaveWrite();
  const onStorage = (e) => {
    if (e.key === SAVE_KEY || e.key === null) {
      saveDirty = true;
      if (enabled && document.getElementById('gems-root')) queueSync();
    }
  };
  window.addEventListener('storage', onStorage);

  Promise.resolve(L.getSettings && L.getSettings())
    .then((s) => {
      enabled = !s || s.megaHelper !== false;
      ensureRootObserver();
      syncGemsPage();
      discoveryTimer = setInterval(ensureRootObserver, 1500);
    })
    .catch(() => {
      ensureRootObserver();
      syncGemsPage();
      discoveryTimer = setInterval(ensureRootObserver, 1500);
    });

  if (typeof L.onSettingsChanged === 'function') {
    L.onSettingsChanged((s) => {
      if (!s || typeof s !== 'object') return;
      if ('megaHelper' in s) {
        window.__pcMegaHelper.set(s.megaHelper !== false);
      }
    });
  }

  window.addEventListener('pagehide', () => {
    stopClock();
    if (saveSyncTimer) clearTimeout(saveSyncTimer);
    if (discoveryTimer) clearInterval(discoveryTimer);
    window.removeEventListener('storage', onStorage);
    if (rootObserver) {
      rootObserver.disconnect();
      rootObserver = null;
    }
  }, { once: true });
})();
