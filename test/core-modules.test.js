'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const { writeFileAtomicSync, writeFileAtomic, writeJsonAtomicSync, readJsonSafeSync } = require('../lib/fs-atomic');
const { loadSettings, saveSettings, DEFAULT_SETTINGS } = require('../lib/settings-store');
const {
  isGameUrl,
  isSupabaseAuthorizeUrl,
  createNavigationPolicy,
} = require('../lib/url-policy');
const { createScriptManager } = require('../lib/script-manager');
const { createAuthBridge } = require('../lib/auth-bridge');
const { setupAppUpdater } = require('../lib/app-updater');
const { createMemoryManager, sumProcessMemoryKB } = require('../lib/memory-manager');
const { extractAlertSchedules, evaluateAlertState, buildTooltip, createTrayFlasher, TRANSPARENT_PNG_16 } = require('../lib/tray-alert');

test('fs-atomic writes and reads JSON safely with fallback on corruption', async (t) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pcl-atomic-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));

  const target = path.join(dir, 'sub', 'data.json');
  writeJsonAtomicSync(target, { a: 1, b: 'ok' });
  assert.deepEqual(readJsonSafeSync(target, {}), { a: 1, b: 'ok' });

  await writeFileAtomic(target, '{"a":2}');
  assert.deepEqual(readJsonSafeSync(target, {}), { a: 2 });

  writeFileAtomicSync(target, '{broken json');
  assert.deepEqual(readJsonSafeSync(target, { fallback: true }), { fallback: true });
});

test('settings-store sanitizes legacy and removed keys', async (t) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pcl-settings-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');

  assert.deepEqual(loadSettings(file), DEFAULT_SETTINGS);

  writeJsonAtomicSync(file, {
    keepActive: false,
    shinyEgg: true,
    minimizeToTray: true,
    alwaysOnTop: true,
    muted: true,
    zoomFactor: 1.2,
    gameOrigin: 'https://pokecatch-online.netlify.app',
    noGlass: true,
    roundCorners: false,
  });

  const loaded = loadSettings(file);
  assert.deepEqual(loaded, {
    keepActive: false,
    undergroundPreview: true,
    slotPreview: true,
    megaHelper: true,
    minimizeToTray: true,
    alwaysOnTop: true,
    muted: true,
    theme: 'dark',
  });

  const saved = saveSettings(file, { ...loaded, muted: false, theme: 'light' });
  assert.equal(saved.ok, true);
  assert.equal(saved.settings.muted, false);
  assert.equal(saved.settings.theme, 'light');
  assert.equal(saveSettings(file, { theme: 'invalid' }).settings.theme, 'dark');
});

test('url-policy validates game URLs, OAuth endpoints and navigation policy', () => {
  assert.equal(isGameUrl('https://pokecatch-online.app/'), true);
  assert.equal(isGameUrl('https://pokecatch-online.pages.dev/play'), true);
  assert.equal(isGameUrl('http://pokecatch-online.app/'), false);
  assert.equal(isGameUrl('https://pokecatch-online.app:8443/'), false);

  assert.equal(isSupabaseAuthorizeUrl('https://abc.supabase.co/auth/v1/authorize?provider=google'), true);
  assert.equal(isSupabaseAuthorizeUrl('https://example.com/auth/v1/authorize'), false);

  const policy = createNavigationPolicy();
  assert.equal(policy.shouldAllowNavigation('https://pokecatch-online.app/'), true);
  assert.equal(policy.shouldAllowNavigation('https://accounts.google.com/signin'), true);
  assert.equal(policy.shouldAllowNavigation('https://example.com/news'), false);
});

test('script-manager supports import, enable/disable, update and delete without creating backups', async (t) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pcl-scripts-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));

  let remoteVersion = '1.0.0';
  let remoteBody = 'console.log("v1");';
  const fetchUrl = async () => ({
    status: 200,
    content: `// ==UserScript==\n// @name Demo\n// @version ${remoteVersion}\n// ==/UserScript==\n${remoteBody}\n`,
  });

  const mgr = createScriptManager({ getUserDataDir: () => dir, fetchUrl });

  const imp = await mgr.importFromUrl('https://example.com/demo.user.js', '');
  assert.equal(imp.ok, true);
  assert.equal(imp.name, 'demo.user.js');
  assert.equal(imp.version, '1.0.0');

  assert.deepEqual(await mgr.listInjectableScripts(), ['demo.user.js']);

  const dis = await mgr.setScriptEnabled('demo.user.js', false);
  assert.equal(dis.ok, true);
  assert.deepEqual(await mgr.listInjectableScripts(), []);

  await mgr.setScriptEnabled('demo.user.js', true);
  assert.deepEqual(await mgr.listInjectableScripts(), ['demo.user.js']);

  remoteVersion = '1.1.0';
  remoteBody = 'console.log("v2");';
  const chk = await mgr.checkScriptUpdate('demo.user.js');
  assert.equal(chk.ok, true);
  assert.equal(chk.hasUpdate, true);
  assert.equal(chk.remoteVersion, '1.1.0');

  const ap = await mgr.applyScriptUpdate('demo.user.js', chk.remoteContent);
  assert.equal(ap.ok, true);

  const runStatus = new Map([['demo.user.js', { ok: false, error: 'boom' }]]);
  const summaries = await mgr.readScriptSummaries(runStatus);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].version, '1.1.0');
  assert.equal(summaries[0].lastError, 'boom');
  assert.equal('hasBackup' in summaries[0], false);

  const del = await mgr.deleteScript('demo.user.js');
  assert.equal(del.ok, true);
  assert.deepEqual(await mgr.listScriptFiles(), []);
  assert.equal(fs.existsSync(path.join(dir, 'scripts-backups')), false);
});

test('auth-bridge enforces nonce and origin on local callback server', async (t) => {
  let openedUrl = '';
  let receivedSuffix = '';
  const bridge = createAuthBridge({
    openExternal: (url) => { openedUrl = url; },
    onSuccess: (suffix) => { receivedSuffix = suffix; },
    onFailure: (msg) => { throw new Error('unexpected failure: ' + msg); },
    timeoutMs: 10000,
  });
  t.after(() => bridge.close());

  bridge.start('https://demo.supabase.co/auth/v1/authorize?provider=google');
  await new Promise((resolve) => setTimeout(resolve, 60));

  const flow = bridge.getFlowInfo();
  assert.ok(flow && flow.port > 0);
  assert.ok(openedUrl.includes(`redirect_to=http%3A%2F%2F127.0.0.1%3A${flow.port}%2Fauth-cb`));

  const post = (headers, body) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: flow.port,
      path: '/payload',
      method: 'POST',
      headers,
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, data }));
    });
    req.on('error', reject);
    req.end(body);
  });

  const badNonce = await post({ 'content-type': 'text/plain', 'x-pc-auth-nonce': 'wrong' }, 'access_token=abc');
  assert.equal(badNonce.status, 403);
  assert.equal(bridge.isActive(), true);

  const badOrigin = await post({
    'content-type': 'text/plain',
    'x-pc-auth-nonce': flow.nonce,
    origin: 'https://evil.example.com',
  }, 'access_token=abc');
  assert.equal(badOrigin.status, 403);
  assert.equal(bridge.isActive(), true);

  const good = await post({
    'content-type': 'text/plain',
    'x-pc-auth-nonce': flow.nonce,
    origin: `http://127.0.0.1:${flow.port}`,
  }, 'access_token=secret123&token_type=bearer');
  assert.equal(good.status, 200);
  assert.equal(receivedSuffix, '#access_token=secret123&token_type=bearer');
  assert.equal(bridge.isActive(), false);
});

test('app-updater tracks lifecycle states and exposes manual check and install', async () => {
  const devCtrl = setupAppUpdater({
    app: { isPackaged: false, getVersion: () => '1.1.3' },
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    getMainWindow: () => null,
  });
  assert.equal(devCtrl.getStatus().state, 'unsupported');
  const devCheck = await devCtrl.check();
  assert.equal(devCheck.ok, false);
  devCtrl.dispose();

  class FakeUpdater extends EventEmitter {
    constructor() {
      super();
      this.installed = false;
    }
    async checkForUpdates() {
      this.emit('checking-for-update');
      this.emit('update-available', { version: '1.2.0' });
      this.emit('download-progress', { percent: 56.4 });
      this.emit('update-downloaded', { version: '1.2.0' });
    }
    quitAndInstall() {
      this.installed = true;
    }
  }

  const fake = new FakeUpdater();
  const seenStates = [];
  const seenPercents = [];
  const ctrl = setupAppUpdater({
    app: { isPackaged: true, getVersion: () => '1.1.3' },
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    getMainWindow: () => null,
    onStatus: (s) => { seenStates.push(s.state); seenPercents.push(s.percent); },
    log: { debug: () => {}, error: () => {} },
    autoUpdaterImpl: fake,
  });

  await ctrl.check();
  assert.deepEqual(seenStates, ['checking', 'available', 'downloading', 'downloaded']);
  assert.equal(seenPercents.includes(56), true);
  assert.equal(ctrl.getStatus().availableVersion, '1.2.0');
  assert.equal(ctrl.getStatus().percent, 100);

  const inst = ctrl.install();
  assert.equal(inst.ok, true);
  assert.equal(fake.installed, true);
  ctrl.dispose();
});

test('memory-manager runs timeout-guarded safe GC, skips when hidden, and never sends pressure signals', async () => {
  const sent = [];
  let attached = false;
  let clearedCodeCaches = 0;
  let visible = false;
  let metricsCall = 0;
  const fakeApp = {
    getAppMetrics: () => {
      metricsCall++;
      return metricsCall % 2 === 1
        ? [{ memory: { workingSetSize: 300 * 1024 } }, { memory: { workingSetSize: 200 * 1024 } }]
        : [{ memory: { workingSetSize: 220 * 1024 } }, { memory: { workingSetSize: 150 * 1024 } }];
    },
  };
  const fakeSession = {
    clearCodeCaches: async () => { clearedCodeCaches++; },
  };
  let hangNext = false;
  const fakeWc = {
    isDestroyed: () => false,
    isCrashed: () => false,
    isLoadingMainFrame: () => false,
    isDevToolsOpened: () => false,
    getURL: () => 'https://pokecatch-online.app/',
    debugger: {
      isAttached: () => attached,
      attach: () => { attached = true; },
      detach: () => { attached = false; },
      sendCommand: async (method, params) => {
        sent.push({ method, params });
        if (hangNext) return new Promise(() => {});
      },
    },
  };

  assert.equal(sumProcessMemoryKB([{ memory: { workingSetSize: 100 } }, { memory: { privateBytes: 50 } }]), 150);

  const mgr = createMemoryManager({
    app: fakeApp,
    session: fakeSession,
    isGameUrl: (u) => u.startsWith('https://pokecatch-online.app'),
    isWindowVisible: () => visible,
    commandTimeoutMs: 40,
  });

  // 隐藏到托盘时不自动触发 GC
  const skipped = await mgr.runSafeGc(fakeWc, { reason: 'interval' });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'window-hidden');
  assert.equal(sent.length, 0);

  // 可见时仅执行安全的 HeapProfiler.collectGarbage
  visible = true;
  const normal = await mgr.runSafeGc(fakeWc, { reason: 'interval' });
  assert.equal(normal.ok, true);
  assert.equal(attached, false);
  assert.equal(clearedCodeCaches, 0);
  assert.deepEqual(sent.map((x) => x.method), ['HeapProfiler.collectGarbage']);

  // 刷新清理时先清 code caches 再安全 GC
  sent.length = 0;
  const refresh = await mgr.runSafeGc(fakeWc, { reason: 'refresh-clean', force: true, clearCodeCache: true });
  assert.equal(refresh.ok, true);
  assert.equal(clearedCodeCaches, 1);
  assert.equal(refresh.freedMB, 130);
  assert.deepEqual(sent.map((x) => x.method), ['HeapProfiler.collectGarbage']);

  // CDP 挂起时超时保护必须正常退出并 detach debugger
  hangNext = true;
  const timedOut = await mgr.runSafeGc(fakeWc, { reason: 'timeout-check', force: true });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error, 'cdp-timeout');
  assert.equal(attached, false);
});

test('tray-alert generates valid PNG, extracts schedules, formats 4-line tooltip, and mutes acknowledged alerts', async () => {
  const zlib = require('node:zlib');
  // 校验生成的空白闪烁 PNG 具备合法签名、16x16 IHDR 和可解压的 1040 字节 RGBA IDAT
  assert.equal(TRANSPARENT_PNG_16.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), true);
  assert.equal(TRANSPARENT_PNG_16.readUInt32BE(16), 16);
  assert.equal(TRANSPARENT_PNG_16.readUInt32BE(20), 16);
  const idatOff = 8 + 12 + 13;
  assert.equal(TRANSPARENT_PNG_16.subarray(idatOff + 4, idatOff + 8).toString('ascii'), 'IDAT');
  const idatLen = TRANSPARENT_PNG_16.readUInt32BE(idatOff);
  const inflated = zlib.inflateSync(TRANSPARENT_PNG_16.subarray(idatOff + 8, idatOff + 8 + idatLen));
  assert.equal(inflated.length, 16 * (1 + 16 * 4));

  const save = {
    pension: {
      eggs: [
        { uid: 'e1', hatchAt: 1000 },
        { uid: 'e2', hatchAt: 5000 },
      ],
    },
    under: {
      slots: [
        { id: 'u1', start: 500, end: 2000 },
        { id: 'u2', start: 500, end: 9000, recalled: 800 },
      ],
    },
  };
  const schedules = extractAlertSchedules(save);
  assert.deepEqual(schedules.eggItems, [
    { id: 'egg:e1', at: 1000 },
    { id: 'egg:e2', at: 5000 },
  ]);
  assert.deepEqual(schedules.underItems, [
    { id: 'ug:u1', at: 2000 },
    { id: 'ug:u2', at: 0 },
  ]);

  const at900 = evaluateAlertState(schedules, 900);
  assert.equal(at900.readyEggs, 0);
  assert.equal(at900.readyUnderground, 1); // recalled slot is immediately done
  assert.deepEqual(at900.readyIds, ['ug:u2']);
  assert.equal(at900.shouldFlash, true);

  const at2500 = evaluateAlertState(schedules, 2500);
  assert.equal(at2500.readyEggs, 1);
  assert.equal(at2500.readyUnderground, 2);
  assert.deepEqual(at2500.readyIds, ['egg:e1', 'ug:u1', 'ug:u2']);
  assert.equal(at2500.shouldFlash, true);

  assert.equal(
    buildTooltip(),
    "Poke'Catch 启动器\n金钱总数：--\n孵化完成：0颗蛋\n挖矿完成：0个队伍"
  );
  assert.equal(
    buildTooltip({ money: 91720, readyEggs: 1, readyUnderground: 2 }),
    "Poke'Catch 启动器\n金钱总数：91,720\n孵化完成：1颗蛋\n挖矿完成：2个队伍"
  );
  assert.equal(
    buildTooltip({ money: '123,456', readyEggs: 3, readyUnderground: 0 }),
    "Poke'Catch 启动器\n金钱总数：123,456\n孵化完成：3颗蛋\n挖矿完成：0个队伍"
  );

  const images = [];
  const tooltips = [];
  const normalIcon = { id: 'normal', isEmpty: () => false };
  const blankIcon = { id: 'blank', isEmpty: () => false };
  const fakeTray = {
    isDestroyed: () => false,
    setImage: (img) => images.push(img.id),
    setToolTip: (tip) => tooltips.push(tip),
  };
  let foreground = false;
  const flasher = createTrayFlasher({
    tray: fakeTray,
    normalIcon,
    nativeImage: { createFromBuffer: () => blankIcon },
    isWindowForeground: () => foreground,
    intervalMs: 25,
  });

  // 1. 后台出现新的可孵化蛋 → 开始闪烁并更新四行提示框
  flasher.update({ money: '91,720', readyEggs: 1, readyUnderground: 0, readyIds: ['egg:e1'] });
  assert.equal(flasher.isFlashing(), true);
  assert.equal(
    tooltips[tooltips.length - 1],
    "Poke'Catch 启动器\n金钱总数：91,720\n孵化完成：1颗蛋\n挖矿完成：0个队伍"
  );
  await new Promise((r) => setTimeout(r, 70));
  assert.ok(images.includes('blank'));

  // 2. 玩家点击托盘/切回窗口标为已读 → 立刻停闪；之后金钱变化但仍是同一颗蛋 → 更新提示框但不重闪
  flasher.acknowledgeCurrent();
  assert.equal(flasher.isFlashing(), false);
  assert.equal(images[images.length - 1], 'normal');

  flasher.update({ money: '92,300', readyEggs: 1, readyUnderground: 0, readyIds: ['egg:e1'] });
  assert.equal(flasher.isFlashing(), false);
  assert.equal(
    tooltips[tooltips.length - 1],
    "Poke'Catch 启动器\n金钱总数：92,300\n孵化完成：1颗蛋\n挖矿完成：0个队伍"
  );

  // 3. 后台新增地下通道挖矿完成 → 有未读 ID，重新闪烁
  flasher.update({ money: '92,300', readyEggs: 1, readyUnderground: 1, readyIds: ['egg:e1', 'ug:u1'] });
  assert.equal(flasher.isFlashing(), true);

  // 4. 窗口处于前台时新增另一颗蛋 → 自动标为已读不闪烁，切回后台后也保持静默
  foreground = true;
  flasher.update({ money: '92,500', readyEggs: 2, readyUnderground: 1, readyIds: ['egg:e1', 'ug:u1', 'egg:e2'] });
  assert.equal(flasher.isFlashing(), false);
  foreground = false;
  flasher.update({ money: '92,600', readyEggs: 2, readyUnderground: 1, readyIds: ['egg:e1', 'ug:u1', 'egg:e2'] });
  assert.equal(flasher.isFlashing(), false);

  // 5. 全部领取完毕 → 停止闪烁并清理旧已读 ID
  flasher.update({ money: '95,000', readyEggs: 0, readyUnderground: 0, readyIds: [] });
  assert.equal(flasher.isFlashing(), false);
  assert.equal(images[images.length - 1], 'normal');
  assert.equal(
    tooltips[tooltips.length - 1],
    "Poke'Catch 启动器\n金钱总数：95,000\n孵化完成：0颗蛋\n挖矿完成：0个队伍"
  );
  flasher.dispose();
});

test('underground-loot userscript previews unobtained rewards with gray mask and skips full-save JSON.parse', async () => {
  const scriptSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'underground-loot.user.js'), 'utf8');
  const now = 1_700_000_000_000;
  const start = now - 5 * 2800; // step = 5 => floor 1 cleared (at[0]=3), floors 2..3 still pending
  const saveObj = {
    bigPadding: 'x'.repeat(50000),
    under: {
      slots: [
        {
          id: 'ug1',
          bay: 0,
          start,
          end: now + 60_000,
          res: {
            floors: 3,
            at: [3, 10, 20],
            loot: [
              [{ k: 'money', n: 150 }, { k: 'item', id: 'rare-candy' }],
              [{ k: 'money', n: 300 }, { k: 'geode', t: 4 }, { k: 'geode', t: 3 }, { k: 'item', id: 'rare-candy' }],
              [{ k: 'money', n: 450 }, { k: 'fossil', id: 696, lv: 20, reg: 'kalos' }, { k: 'plate', type: 'fire', t: 2 }, { k: 'shards', n: 8 }],
            ],
          },
        },
      ],
    },
  };
  const rawSave = JSON.stringify(saveObj);
  const parseSizes = [];
  const origParse = JSON.parse;

  function makeEl(tag) {
    const el = {
      tagName: String(tag || 'DIV').toUpperCase(),
      nodeType: 1,
      className: '',
      attributes: Object.create(null),
      dataset: Object.create(null),
      children: [],
      textContent: '',
      title: '',
      src: '',
      alt: '',
      parentNode: null,
      classList: {
        contains: (c) => String(el.className || '').split(/\s+/).includes(c),
      },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; },
      appendChild(child) {
        if (child && child.isFragment) {
          for (const c of child.children) this.appendChild(c);
          return child;
        }
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        if (sel === '.pc-ug-prev') return this.children.filter((c) => c.classList.contains('pc-ug-prev'));
        if (sel.startsWith('[data-ftip=')) return [];
        return [];
      },
    };
    return el;
  }

  const gainEl = makeEl('span');
  gainEl.className = 'ug-gain';
  gainEl.querySelector = (sel) => (sel === '.pc-ug-eta' ? gainEl.children.find((c) => c.classList.contains('pc-ug-eta')) || null : null);
  const sacEl = makeEl('div');
  sacEl.className = 'ug-sac';
  const lootBox = makeEl('div');
  lootBox.className = 'ug-loot';
  lootBox.setAttribute('data-p', 'loot');
  sacEl.appendChild(lootBox);
  sacEl.querySelector = (sel) => (sel === '.pc-ug-prev-box' ? sacEl.children.find((c) => c.classList.contains('pc-ug-prev-box')) || null : null);
  const bayEl = {
    getAttribute: (k) => (k === 'data-bay' ? '0' : null),
    querySelector: (sel) => (
      sel === '.ug-sac' ? sacEl
        : sel === '.ug-loot[data-p="loot"]' ? lootBox
          : sel === '.ug-gain' ? gainEl
            : sel === '.pc-ug-eta' ? gainEl.querySelector('.pc-ug-eta')
              : null
    ),
  };
  const screenEl = {
    querySelectorAll: (sel) => (sel === '.ug-bay[data-bay]' ? [bayEl] : []),
  };
  const headEl = makeEl('head');
  const styles = new Map();

  let currentNow = now;
  const sandbox = {
    console,
    Date: { now: () => currentNow },
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Promise,
    JSON: {
      parse: (s) => { parseSizes.push(s.length); return origParse(s); },
      stringify: JSON.stringify,
    },
    localStorage: {
      getItem: (k) => (k === 'gachamon-save-v1' ? rawSave : null),
    },
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    MutationObserver: class { observe() {} disconnect() {} },
    document: {
      head: headEl,
      documentElement: headEl,
      getElementById: (id) => styles.get(id) || null,
      querySelector: (sel) => (sel === '#screen-underground.active' ? screenEl : null),
      querySelectorAll: (sel) => (
        sel === '#screen-underground .pc-ug-prev-box'
          ? sacEl.children.filter((c) => c.classList.contains('pc-ug-prev-box'))
          : sel === '#screen-underground .pc-ug-eta'
            ? gainEl.children.filter((c) => c.classList.contains('pc-ug-eta'))
            : []
      ),
      createElement: (tag) => {
        const el = makeEl(tag);
        el.insertBefore = function (node, ref) {
          const oldIdx = this.children.indexOf(node);
          if (oldIdx >= 0) this.children.splice(oldIdx, 1);
          const refIdx = this.children.indexOf(ref);
          if (refIdx >= 0) this.children.splice(refIdx, 0, node);
          else this.children.push(node);
          node.parentNode = this;
          return node;
        };
        if (tag === 'style') {
          Object.defineProperty(el, 'id', {
            set(v) { this._id = v; styles.set(v, this); },
            get() { return this._id; },
          });
        }
        return el;
      },
      createDocumentFragment: () => ({ isFragment: true, children: [], appendChild(c) { this.children.push(c); return c; } }),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    window: null,
  };
  sandbox.window = sandbox;
  sandbox.launcher = {
    getSettings: () => Promise.resolve({ undergroundPreview: true }),
    onSettingsChanged: () => {},
  };

  vm.runInNewContext(scriptSrc, sandbox);
  await new Promise((r) => setTimeout(r, 10));

  // 确认只解析了 under.slots 局部切片，没有解析 50KB 整份存档
  assert.equal(parseSizes.length, 1);
  assert.ok(parseSizes[0] < 1000);

  // 确认挂载在独立兄弟容器 .pc-ug-prev-box（游戏覆写 .ug-loot 不会清空它），按原生排序渲染（含 Mega 晶洞与卡洛斯化石）
  const prevBox = sacEl.querySelector('.pc-ug-prev-box');
  assert.ok(prevBox);
  const prevNodes = prevBox.children.filter((c) => c.classList.contains('pc-ug-prev'));
  assert.equal(prevNodes.length, 7);
  assert.equal(prevNodes[0].textContent, '+750 ₽'); // floor 2 (300) + floor 3 (450)
  assert.deepEqual(
    prevNodes.slice(1).map((n) => n.getAttribute('data-ftip')),
    ['fossil:696', 'plate:fire', 'geode:4', 'geode:3', 'item:rare-candy', 'item:event-shard']
  );
  assert.equal(prevNodes[1].children[0].src, 'assets/items/jaw-fossil.png');
  assert.equal(prevNodes[3].children[0].src, 'assets/ui/underground/geode-mega.png');

  // 确认显示精确最终层数与剩余时间（不含“预计”）
  const etaEl = gainEl.querySelector('.pc-ug-eta');
  assert.ok(etaEl);
  assert.equal(etaEl.textContent, '止步 3 层 · 剩余 1分00秒');

  // 推进到第 2 层完成（step = 12）：复用原有 fossil/plate/shard DOM 节点不重建，避免闪烁
  const fossilNodeBefore = prevNodes[1];
  currentNow = start + 12 * 2800;
  sandbox.window.__pcUndergroundLootPreview.sync();
  const prevNodesAfter = prevBox.children.filter((c) => c.classList.contains('pc-ug-prev'));
  assert.equal(prevNodesAfter[0].textContent, '+450 ₽');
  assert.equal(prevNodesAfter[1], fossilNodeBefore);

  // 关闭开关后立刻清理所有预览容器与层数/时间标签
  sandbox.window.__pcUndergroundLootPreview.set(false);
  assert.equal(sacEl.querySelector('.pc-ug-prev-box'), null);
  assert.equal(gainEl.querySelector('.pc-ug-eta'), null);
});

test('builtin-optimize guards 0x0 createImageData and self-heals stuck underground bay._wiping', () => {
  const scriptSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'builtin-optimize.user.js'), 'utf8');
  let now = 1000;
  let tickFn = null;
  let ditherRemoved = false;
  const removedClasses = [];
  const stuckBay = {
    _wiping: true,
    querySelector: (sel) => (sel === '.ug-scene' ? {
      classList: { remove: (...cls) => removedClasses.push(...cls) },
      querySelectorAll: (q) => (q === 'canvas.fx-dither' ? [{ remove: () => { ditherRemoved = true; } }] : []),
    } : null),
  };
  const createCalls = [];
  function FakeCtx2D() {}
  FakeCtx2D.prototype.createImageData = function (w, h) {
    createCalls.push([w, h]);
    if (w <= 0 || h <= 0) throw new RangeError('IndexSizeError');
    return { width: w, height: h };
  };

  const sandbox = {
    Date: { now: () => now },
    Math,
    WeakMap,
    CanvasRenderingContext2D: FakeCtx2D,
    setInterval: (fn) => { tickFn = fn; return 1; },
    document: {
      readyState: 'complete',
      hidden: false,
      head: { appendChild() {} },
      documentElement: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ id: '', textContent: '' }),
      querySelector: (sel) => (sel === '#screen-underground.active' ? {
        querySelectorAll: (q) => (q === '.ug-bay[data-bay]' ? [stuckBay] : []),
      } : null),
    },
    window: null,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(scriptSrc, sandbox);

  // 1. 0x0 createImageData 不再抛 IndexSizeError，而是安全钳制到 1x1
  const ctx = new FakeCtx2D();
  const img = ctx.createImageData(0, 0);
  assert.deepEqual(img, { width: 1, height: 1 });
  assert.deepEqual(createCalls[0], [1, 1]);

  // 2. _wiping 异常卡住超过 3.5 秒后自动复位并清理残留 fx-dither
  tickFn();
  assert.equal(stuckBay._wiping, true);
  now += 4000;
  tickFn();
  assert.equal(stuckBay._wiping, false);
  assert.equal(ditherRemoved, true);
  assert.deepEqual(removedClasses, ['leaving', 'entering']);
});

test('slot-predictor computes deterministic draws for all 9 paytable rows and prepends fixed-width ETA before .cs-gcombo', async () => {
  const scriptSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'slot-predictor.user.js'), 'utf8');
  const saveObj = {
    trainer: { since: 1700000000, id: 'trainer-slot-1' },
    bigPadding: 'z'.repeat(50000),
    casino: { n: { sq: { '10x3': 5 } } },
  };
  const rawSave = JSON.stringify(saveObj);
  const parseSizes = [];
  const origParse = JSON.parse;

  function makeRow() {
    const combo = { className: 'cs-gcombo' };
    const pay = { className: 'cs-gpay' };
    const children = [combo, pay];
    return {
      children,
      querySelector(sel) {
        if (sel === '.cs-gcombo') return combo;
        if (sel === '.pc-sp-eta') return children.find((c) => String(c.className || '').includes('pc-sp-eta')) || null;
        return null;
      },
      insertBefore(node, ref) {
        const idx = children.indexOf(ref);
        if (idx >= 0) children.splice(idx, 0, node);
        else children.push(node);
        node.parentNode = this;
      },
      appendChild(node) {
        children.push(node);
        node.parentNode = this;
      },
    };
  }

  const rows = Array.from({ length: 9 }, makeRow);
  const gainsEl = {
    querySelectorAll: (sel) => (sel === '.cs-grow' ? rows : []),
  };
  const multBtn = { disabled: false, textContent: '×10' };
  const screenEl = {
    classList: { contains: (c) => c === 'active' },
    getAttribute: (k) => (k === 'data-tab' ? 'slots' : null),
    querySelector: (sel) => (sel === '.cs-gains' ? gainsEl : sel === '.cs-slots .cs-mult' ? multBtn : null),
  };

  const styles = new Map();
  const sandbox = {
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Promise,
    JSON: {
      parse: (s) => { parseSizes.push(s.length); return origParse(s); },
      stringify: JSON.stringify,
    },
    localStorage: { getItem: (k) => (k === 'gachamon-save-v1' ? rawSave : null) },
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    MutationObserver: class { observe() {} disconnect() {} },
    document: {
      hidden: false,
      head: { appendChild() {} },
      documentElement: { appendChild() {} },
      getElementById: (id) => (id === 'screen-casino' ? screenEl : styles.get(id) || null),
      querySelector: (sel) => (sel === '#screen-casino.active' ? screenEl : null),
      querySelectorAll: (sel) => (sel === '#screen-casino .pc-sp-eta' ? rows.map((r) => r.querySelector('.pc-sp-eta')).filter(Boolean) : []),
      createElement: (tag) => {
        const el = {
          tagName: tag.toUpperCase(),
          className: '',
          textContent: '',
          parentNode: null,
          remove() {
            if (!this.parentNode) return;
            const idx = this.parentNode.children.indexOf(this);
            if (idx >= 0) this.parentNode.children.splice(idx, 1);
            this.parentNode = null;
          },
        };
        if (tag === 'style') {
          Object.defineProperty(el, 'id', {
            set(v) { this._id = v; styles.set(v, el); },
            get() { return this._id; },
          });
        }
        return el;
      },
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    window: null,
  };
  sandbox.window = sandbox;
  sandbox.launcher = {
    getSettings: () => Promise.resolve({ slotPreview: true }),
    onSettingsChanged: () => {},
  };

  vm.runInNewContext(scriptSrc, sandbox);
  await new Promise((r) => setTimeout(r, 10));

  // 确认仅解析了 trainer 与 casino 局部切片，没有解析 50KB 整份存档
  assert.equal(parseSizes.length, 2);
  assert.ok(parseSizes.every((sz) => sz < 500));

  // 确认 9 行奖励均在 .cs-gcombo 前方插入了 .pc-sp-eta，且与 predictAllCombos 结果逐行一致
  const api = sandbox.window.__pcSlotPredictor;
  const expected = api.predictAllCombos('1700000000:trainer-slot-1', 10, 5);
  const keys = ['seven', 'bar', 'pika', 'magneti', 'psy', 'koki', 'berry', 'berry2', 'koki2'];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const eta = rows[i].children[0];
    assert.ok(eta && eta.className.includes('pc-sp-eta'));
    assert.equal(rows[i].children[1].className, 'cs-gcombo');
    assert.equal(eta.textContent, `${expected[k]}抽后`);
    assert.equal(api.evaluateSpin('1700000000:trainer-slot-1', 10, 5 + expected[k] - 1).hits[k], true);
  }

  // 验证按剩余抽数阶梯配色
  assert.equal(api.tierClassForDraws(1), 'tier-now');
  assert.equal(api.tierClassForDraws(3), 'tier-near');
  assert.equal(api.tierClassForDraws(15), 'tier-soon');
  assert.equal(api.tierClassForDraws(60), 'tier-mid');
  assert.equal(api.tierClassForDraws(250), 'tier-far');

  // 关闭开关后立刻移除全部预测节点
  api.set(false);
  assert.equal(rows.filter((r) => r.querySelector('.pc-sp-eta')).length, 0);
});

test('mega-helper overlays remaining count on unowned stone boxes, hides on owned, and toggles full-width raid schedule tab', async () => {
  const scriptSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'mega-helper.user.js'), 'utf8');
  const saveObj = {
    trainer: { since: 1793330229159, id: '82223' },
    bigPadding: 'y'.repeat(50000),
    mega: {
      g: { mawilite: [0, 1] },
      s: {},
      r: { slowbronite: 0 },
      n: {},
      q: {},
    },
    under: { opened: [10, 5, 2, 1, 0] },
  };
  const rawSave = JSON.stringify(saveObj);
  const parseSizes = [];
  const origParse = JSON.parse;

  function makeEl(tag, cls = '') {
    const classes = new Set(cls ? cls.split(/\s+/).filter(Boolean) : []);
    const listeners = Object.create(null);
    const attrs = Object.create(null);
    const el = {
      tagName: tag.toUpperCase(),
      nodeType: 1,
      children: [],
      textContent: '',
      innerHTML: '',
      hidden: false,
      parentNode: null,
      get nextSibling() {
        if (!this.parentNode) return null;
        const i = this.parentNode.children.indexOf(this);
        return i >= 0 ? (this.parentNode.children[i + 1] || null) : null;
      },
      get className() { return [...classes].join(' '); },
      set className(v) {
        classes.clear();
        for (const c of String(v || '').split(/\s+/)) if (c) classes.add(c);
      },
      classList: {
        contains: (c) => classes.has(c),
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        toggle: (c, force) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c); else classes.delete(c);
          return on;
        },
      },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
      addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); },
      click() { (listeners.click || []).forEach((fn) => fn()); },
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentNode = this;
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      },
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        const match = (n) => {
          if (sel === '.gm-body') return n.classList.contains('gm-body');
          if (sel === '.gm-seg:not(.pc-mg-raid-seg)') return n.classList.contains('gm-seg') && !n.classList.contains('pc-mg-raid-seg');
          if (sel === 'button[data-v]') return n.tagName === 'BUTTON' && n.getAttribute('data-v') != null;
          if (sel === 'button[data-v="shiny"].on') return n.tagName === 'BUTTON' && n.getAttribute('data-v') === 'shiny' && n.classList.contains('on');
          if (sel === '.pc-mg-raid-seg') return n.classList.contains('pc-mg-raid-seg');
          if (sel === '.pc-mg-raid-tab') return n.classList.contains('pc-mg-raid-tab');
          if (sel === '.pc-mg-sched') return n.classList.contains('pc-mg-sched');
          if (sel === '.gm-cell[data-g]') return n.classList.contains('gm-cell') && n.getAttribute('data-g') != null;
          if (sel === '.pc-mg-num') return n.classList.contains('pc-mg-num');
          if (sel === '.pc-ms-seg button') return false;
          return false;
        };
        const walk = (node) => {
          for (const c of node.children) {
            if (match(c)) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
    };
    return el;
  }

  const root = makeEl('div');
  const body = makeEl('div', 'gm-body');
  const nativeSeg = makeEl('div', 'gm-seg');
  const normalBtn = makeEl('button', 'on');
  normalBtn.setAttribute('data-v', 'normal');
  const shinyBtn = makeEl('button', '');
  shinyBtn.setAttribute('data-v', 'shiny');
  nativeSeg.appendChild(normalBtn);
  nativeSeg.appendChild(shinyBtn);

  const cellUnowned = makeEl('button', 'gm-cell unknown');
  cellUnowned.setAttribute('data-g', 'slowbronite');
  const cellOwned = makeEl('button', 'gm-cell used');
  cellOwned.setAttribute('data-g', 'mawilite');
  const grid = makeEl('div', 'gm-grid');
  grid.appendChild(cellUnowned);
  grid.appendChild(cellOwned);

  body.appendChild(nativeSeg);
  body.appendChild(grid);
  root.appendChild(body);

  const styles = new Map();
  const sandbox = {
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Promise,
    Intl,
    JSON: {
      parse: (s) => { parseSizes.push(s.length); return origParse(s); },
      stringify: JSON.stringify,
    },
    localStorage: null,
    Storage: null,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    queueMicrotask: (fn) => fn(),
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    document: {
      hidden: false,
      head: { appendChild() {} },
      documentElement: { appendChild() {} },
      getElementById: (id) => (id === 'gems-root' ? root : styles.get(id) || null),
      querySelector: (sel) => (sel === '#gems-root .pc-mg-sched' ? body.querySelector('.pc-mg-sched') : null),
      querySelectorAll: (sel) => {
        if (sel === '#gems-root .pc-mg-num') return root.querySelectorAll('.pc-mg-num');
        if (sel === '#gems-root .pc-mg-raid-seg') return root.querySelectorAll('.pc-mg-raid-seg');
        if (sel === '#gems-root .pc-mg-sched') return root.querySelectorAll('.pc-mg-sched');
        if (sel === '#gems-root .pc-mg-sched-mode') return body.classList.contains('pc-mg-sched-mode') ? [body] : [];
        return [];
      },
      createElement: (tag) => {
        const el = makeEl(tag);
        if (tag === 'style') {
          Object.defineProperty(el, 'id', {
            set(v) { this._id = v; styles.set(v, el); },
            get() { return this._id; },
          });
        }
        return el;
      },
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    window: null,
  };
  let currentSave = rawSave;
  class FakeStorage {
    getItem(k) { return k === 'gachamon-save-v1' ? currentSave : null; }
    setItem(k, v) { if (k === 'gachamon-save-v1') currentSave = v; }
  }
  sandbox.Storage = FakeStorage;
  sandbox.localStorage = new FakeStorage();
  sandbox.window = sandbox;
  sandbox.launcher = {
    getSettings: () => Promise.resolve({ megaHelper: true }),
    onSettingsChanged: () => {},
  };

  vm.runInNewContext(scriptSrc, sandbox);
  await new Promise((r) => setTimeout(r, 10));

  // 1. 仅局部解析 trainer 和 mega 切片，未解析 50KB 整份存档
  assert.equal(parseSizes.length, 2);
  assert.ok(parseSizes.every((sz) => sz < 500));

  // 2. 未拥有超级石显示居中半透明数字（5），已拥有超级石不显示数字
  const unownedNum = cellUnowned.querySelector('.pc-mg-num');
  assert.ok(unownedNum);
  assert.equal(unownedNum.textContent, '5');
  assert.equal(cellOwned.querySelector('.pc-mg-num'), null);

  // 3. 在 .gm-seg 正下方挂载了占满宽度的「团体战时刻表」tab，点击后切换为时刻表模式
  const raidSeg = body.querySelector('.pc-mg-raid-seg');
  assert.ok(raidSeg);
  assert.equal(body.children[1], raidSeg);
  const raidTabBtn = raidSeg.querySelector('.pc-mg-raid-tab');
  assert.equal(raidTabBtn.textContent, '团体战时刻表');

  raidTabBtn.click();
  assert.equal(body.classList.contains('pc-mg-sched-mode'), true);
  const schedPanel = body.querySelector('.pc-mg-sched');
  assert.equal(schedPanel.hidden, false);
  assert.ok(schedPanel.innerHTML.includes('超级呆壳兽'));
  assert.equal(schedPanel.innerHTML.includes('按时间顺序排期'), false);

  // 4. 点回普通超级石 tab 自动退出时刻表并恢复超级石视图
  normalBtn.click();
  assert.equal(body.classList.contains('pc-mg-sched-mode'), false);
  assert.equal(schedPanel.hidden, true);

  // 4b. 存档写入（例如打完 1 局团体战）时，无需切换界面自动同步预测剩余局数（5 -> 4）
  const nextSave = rawSave.replace('"slowbronite":0', '"slowbronite":1');
  sandbox.localStorage.setItem('gachamon-save-v1', nextSave);
  assert.equal(cellUnowned.querySelector('.pc-mg-num').textContent, '4');

  // 4c. 核验 v0.6.249 软保底（团体战 dry.{n,s} 与特殊地点 qd）确实会缩短高干涸局数的预测值
  const predNoPity = sandbox.window.__pcMegaHelper.computeAllStonePredictions(
    '1793330229159:82223',
    { g: {}, s: {}, r: { gyaradosite: 0 }, dry: { gyaradosite: { n: 0, s: 0 } }, q: { gengarite: 0 }, qd: { gengarite: 0 } },
    0,
  );
  const predHighPity = sandbox.window.__pcMegaHelper.computeAllStonePredictions(
    '1793330229159:82223',
    { g: {}, s: {}, r: { gyaradosite: 0 }, dry: { gyaradosite: { n: 220, s: 100 } }, q: { gengarite: 0 }, qd: { gengarite: 230 } },
    0,
  );
  assert.equal(predHighPity.gyaradosite.normal, 1);
  assert.equal(predHighPity.gyaradosite.shiny, 2); // 拿到普通石后第 2 局必出异色 + 100% 掉率
  assert.equal(predHighPity.gengarite.normal <= 2 || predHighPity.gengarite.shiny <= 2, true);
  assert.ok(predNoPity.gengarite.normal > 1 || predNoPity.gengarite.shiny > 1);

  // 5. 关闭开关后彻底清理全部注入节点
  sandbox.window.__pcMegaHelper.set(false);
  assert.equal(cellUnowned.querySelector('.pc-mg-num'), null);
  assert.equal(body.querySelector('.pc-mg-raid-seg'), null);
  assert.equal(body.querySelector('.pc-mg-sched'), null);
});
