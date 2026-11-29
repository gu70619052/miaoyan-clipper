/**
 * 妙言剪藏 · 设置页
 */
import {
  getRootHandle,
  getRootHandleWithRetry,
  scheduleRootRecheck,
  saveRootHandle,
  clearRootHandle,
  ensurePermission,
  queryPermissionState,
  requestPermissionNow,
} from '../lib/fsdb.js';
import { getSettings, setSettings } from '../lib/settings.js';
import { listFolders } from '../lib/writer.js';
import { readFolderTree, cacheFolderTree, clearFolderTree } from '../lib/foldercache.js';
import { getGrantedOrigins, removeOriginPermissions } from '../lib/permissions.js';
import { newRuleId } from '../lib/autofolder.js';
import { diagnose, probeDirectory } from '../lib/diagnose.js';
import { GUIDE_STEPS, getGuideProgress, setOnboarded } from '../lib/onboarding.js';
import { runRealLibrarySelfTest } from '../lib/selftest.js';

const $ = (id) => document.getElementById(id);

let folders = [];
let rootName = '';
let rootAuthorized = false; // v0.8.0（REQ-02）：引导第 ① 步的状态
let cachedRootHandle = null; // v0.8.0（审计 P2-11）：点「重新授权」时不再 await IndexedDB

/** v0.8.0（REQ-02）：渲染三步引导。选完目录后自动收起。 */
async function renderGuide(force) {
  const card = $('guide-card');
  const list = $('guide-steps');
  if (!card || !list) return;
  const progress = await getGuideProgress(rootAuthorized);
  if (!progress.visible && !force) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  list.innerHTML = '';
  GUIDE_STEPS.forEach((step) => {
    const li = document.createElement('li');
    li.className = 'guide-step' + (progress.done[step.id] ? ' done' : '');
    const mark = document.createElement('span');
    mark.className = 'guide-mark';
    mark.textContent = progress.done[step.id] ? '✓' : '○';
    const title = document.createElement('b');
    title.textContent = step.title;
    const desc = document.createElement('span');
    desc.className = 'muted tiny';
    desc.textContent = step.desc;
    li.appendChild(mark);
    li.appendChild(title);
    li.appendChild(desc);
    list.appendChild(li);
  });
}

/** v0.8.0（REQ-03）：失败话术与侧栏共用同一份判定，避免两处说法不一致 */
function reasonOf(input = {}) {
  return diagnose({
    supported: typeof window !== 'undefined' && !!window.showDirectoryPicker,
    // v0.8.0（审计 P1-2）：这页的按钮叫「选择目录」/「重新授权此目录」，话术要指得到
    regrantLabel: '重新授权此目录',
    pickLabel: '选择目录',
    ...input,
  });
}

function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => {
    t.hidden = true;
  }, 2200);
}

async function sendMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(res || { ok: false, error: '后台没有响应' });
    });
  });
}

async function refreshRoot() {
  let handle = null;
  try {
    // v0.8.0：冷启动第一次读句柄可能读不到（实测），重试后再判定，
    // 否则会出现「明明授权过，页面却显示未授权」
    handle = await getRootHandleWithRetry();
  } catch (err) {
    handle = null;
  }
  if (!handle) {
    $('root-path').textContent = '未授权';
    $('btn-regrant').hidden = true;
    rootAuthorized = false;
    await renderGuide();
    // 冷启动窗口里这次可能读早了，后台补读到就自己纠正（REQ-02 的引导不会被误留着）
    scheduleRootRecheck(refreshRoot);
    return false;
  }
  cachedRootHandle = handle; // 给 regrant 用：点击后同步就能发出权限申请
  const state = await queryPermissionState(handle, 'readwrite');
  const name = handle.name || '（已授权）';
  $('btn-regrant').hidden = state === 'granted';
  rootAuthorized = state === 'granted';
  if (state === 'granted') {
    $('root-path').textContent = `${name} · 权限有效`;
    await renderGuide();
    return true;
  }
  // v0.8.0（REQ-03）：权限不正常时，路径后面直接说清是哪一种、下一步做什么
  const info = reasonOf({ state, probe: await probeDirectory(handle) });
  $('root-path').textContent = `${name} · ${info.title}`;
  $('perm-note').textContent = info.next;
  await renderGuide();
  return false;
}

/** 用已有句柄重新申请权限：必须在点击手势里调用 */
async function regrant() {
  // v0.8.0（审计 P2-11）：requestPermission 依赖「此刻还有用户手势」。
  // 原来这里先 await 一次 IndexedDB 再申请，激活窗口可能被消耗掉；
  // 改成优先用 refreshRoot 缓存的句柄，点击后同步就能发出申请（与侧栏 kickPermission 同思路）。
  let handle = cachedRootHandle;
  if (!handle) {
    try {
      handle = await getRootHandle();
    } catch (err) {
      handle = null;
    }
  }
  if (!handle) {
    const info = reasonOf({ code: 'NO_ROOT' });
    toast(`${info.title}：${info.next}`);
    return;
  }
  toast(`正在请求「${handle.name || '妙言库'}」的访问权限…`);
  const state = await requestPermissionNow(handle, 'readwrite');
  if (state !== 'granted') {
    const info = reasonOf({
      state: state === 'denied' ? 'denied' : '',
      code: state === 'needgesture' ? 'NEED_CONFIRM' : 'PERMISSION_REQUIRED',
      probe: await probeDirectory(handle),
    });
    toast(`${info.title}：${info.next}`);
    await refreshRoot();
    return;
  }
  await refreshRoot();
  await loadFolders();
  toast('已重新授权，可以正常保存了');
}

async function pickRoot() {
  if (!window.showDirectoryPicker) {
    const info = reasonOf({});
    toast(`${info.title}：${info.next}`);
    return;
  }
  try {
    const handle = await window.showDirectoryPicker({ mode: 'readwrite', id: 'miaoyan-library' });
    await saveRootHandle(handle);
    await refreshRoot();
    await loadFolders();
    toast('已授权：' + (handle.name || ''));
  } catch (err) {
    const info = reasonOf({ code: 'PICK_FAILED', error: err });
    toast(`${info.title}：${info.next}`);
  }
}

async function clearRoot() {
  await clearRootHandle();
  // 目录缓存里留着分类名，撤销授权后也不该继续留着
  await clearFolderTree();
  $('root-path').textContent = '未授权';
  // v0.8.0（测试审计 P2）：撤销授权要把「已授权」这一认知一起清掉，
  // 否则三步引导停在收起状态、缓存句柄还挂在模块上
  cachedRootHandle = null;
  rootAuthorized = false;
  folders = [];
  fillFolderSelect();
  await renderGuide();
  toast('已清除授权');
}

async function loadFolders() {
  // 在扩展页上下文里直接枚举目录（后台上下文在 iCloud 目录上可能枚举不到子目录）
  const res = await listFolders();
  folders = (res && res.folders) || [];
  rootName = (res && res.rootName) || rootName;
  fillFolderSelect();
  // 页内浮层只能读缓存，授权/刷新目录后同步一份过去
  await cacheFolderTree({ folders, rootName, error: (res && res.error) || '' });
  if (res && !res.ok) {
    toast(res.error || '读取目录失败');
  } else if (res && res.error) {
    toast(res.error);
  }
  return res;
}

function fillFolderSelect() {
  const sel = $('select-default');
  const current = sel.value;
  sel.innerHTML = '';
  const rootOpt = document.createElement('option');
  rootOpt.value = '';
  rootOpt.textContent = rootName ? `（库根目录）${rootName}` : '（库根目录）';
  sel.appendChild(rootOpt);
  folders.forEach((f) => {
    const opt = document.createElement('option');
    opt.value = f.path;
    opt.textContent = f.path;
    sel.appendChild(opt);
  });
  if (current) sel.value = current;
}

async function loadSettings() {
  const s = await getSettings();
  $('input-default').value = s.defaultFolder || '';
  document.querySelectorAll('input[name="imagePolicy"]').forEach((radio) => {
    radio.checked = radio.value === s.imagePolicy;
  });
  $('opt-source').checked = !!s.includeSource;
  $('opt-meta').checked = !!s.includeMeta;
  $('opt-tags').checked = !!s.includeTags;
  $('opt-auto-panel').checked = !!s.autoOpenPanel;
  $('opt-keep-remote').checked = !!s.keepRemoteImageOnFail;
  $('opt-allow-private').checked = !!s.allowPrivateImages;
  $('opt-remember-tags').checked = s.rememberTags !== false;
  $('opt-use-defuddle').checked = s.useDefuddle !== false;
  await loadFolders();
  const sel = $('select-default');
  if (s.defaultFolder && [...sel.options].some((o) => o.value === s.defaultFolder)) {
    sel.value = s.defaultFolder;
  }
}

async function persist(patch) {
  await setSettings(patch);
}

/** 设置页上下文里的诊断信息 */
async function pageDiag() {
  const report = { context: 'options-page', at: new Date().toISOString() };
  try {
    const handle = await getRootHandle();
    report.hasHandle = !!handle;
    if (handle) {
      report.rootName = handle.name || '';
      report.readPerm = await ensurePermission(handle, 'read', false);
      report.readwritePerm = await ensurePermission(handle, 'readwrite', false);
      report.permissionState = {
        read: await queryPermissionState(handle, 'read'),
        readwrite: await queryPermissionState(handle, 'readwrite'),
      };
      // 轻量读探针：能枚举出来说明目录本身可读（区分「权限没给」与「目录不可读」）
      try {
        let count = 0;
        for await (const _entry of handle.values()) {
          count += 1;
          if (count > 50) break;
        }
        report.readProbe = { ok: true, entries: count };
      } catch (err) {
        report.readProbe = { ok: false, error: `${(err && err.name) || 'Error'}: ${(err && err.message) || err}` };
      }
      try {
        const res = await listFolders();
        report.folders = (res.folders || []).length;
        report.listOk = !!res.ok;
        report.listError = res.error || '';
        report.folderPaths = (res.folders || []).map((f) => f.path);
      } catch (err) {
        report.listOk = false;
        report.listError = String(err && err.message);
      }
    } else {
      report.readPerm = null;
      report.readwritePerm = null;
    }
  } catch (err) {
    report.error = String(err && err.message);
  }
  const cache = await readFolderTree();
  report.cachedFolders = cache ? (cache.folders || []).length : 0;
  report.cacheAt = cache ? new Date(cache.updatedAt || 0).toISOString() : '';
  return report;
}

/** 对比「设置页上下文」和「后台上下文」，看问题出在哪一侧 */
async function runDiag() {
  const out = $('diag-out');
  out.hidden = false;
  out.textContent = '正在诊断…';
  $('diag-summary').textContent = '';
  const page = await pageDiag();
  let bg = null;
  try {
    bg = await sendMessage({ type: 'MYCLIP_DIAG' });
  } catch (err) {
    bg = { ok: false, error: String(err && err.message) };
  }
  const bgReport = bg && bg.report ? bg.report : bg;
  out.textContent = [
    '【设置页上下文】',
    JSON.stringify(page, null, 2),
    '',
    '【后台 Service Worker 上下文】',
    JSON.stringify(bgReport, null, 2),
  ].join('\n');
  $('diag-summary').textContent =
    `设置页读到 ${page.folders || 0} 个子目录，后台读到 ${(bgReport && bgReport.folders) || 0} 个`;
}

/** v0.8.0（REQ-01）：在真实妙言库里跑一轮「写盘 → 读回校验 → 清理」 */
async function runSelfTest() {
  const out = $('selftest-out');
  const summary = $('selftest-summary');
  if (!out || !summary) return;
  out.hidden = false;
  out.textContent = '正在真实库里写盘…（首次可能慢几秒）';
  summary.textContent = '';
  let handle = null;
  try {
    handle = await getRootHandle();
  } catch (err) {
    handle = null;
  }
  if (!handle) {
    const info = reasonOf({ code: 'NO_ROOT' });
    out.textContent = `${info.title}\n${info.next}`;
    summary.textContent = '未执行';
    toast(info.title);
    return;
  }
  // 自检要真写文件，权限必须先确认
  const state = await queryPermissionState(handle, 'readwrite');
  if (state !== 'granted') {
    const info = reasonOf({ state, probe: await probeDirectory(handle) });
    out.textContent = `${info.title}\n${info.next}`;
    summary.textContent = '未执行';
    toast(info.title);
    return;
  }
  let res = null;
  try {
    res = await runRealLibrarySelfTest(handle);
  } catch (err) {
    out.textContent = `自检出错：${(err && err.name) || 'Error'} ${(err && err.message) || err}`;
    summary.textContent = '失败';
    return;
  }
  const lines = res.steps.map((s) => `${s.ok ? '✓' : '✗'} ${s.name} —— ${s.detail}`);
  lines.push('', `耗时 ${res.ms} ms；清理：${res.cleanup}`);
  out.textContent = lines.join('\n');
  summary.textContent = res.ok ? '全部通过' : '有步骤失败';
  toast(res.ok ? '真实库写盘自检通过' : '自检有步骤失败');
}

/** 列出当前保留的可选主机权限（只为下载跨站图片而授予的那些站点） */
async function loadOrigins() {
  const list = $('origin-list');
  const summary = $('origin-summary');
  if (!list || !summary) return;
  let origins = [];
  try {
    origins = await getGrantedOrigins();
  } catch (err) {
    origins = [];
  }
  list.innerHTML = '';
  if (!origins.length) {
    summary.textContent = '目前没有保留任何站点授权';
    const li = document.createElement('li');
    li.textContent = '没有常驻访问的网站：剪藏时 Chrome 只临时给当前站点权限。';
    list.appendChild(li);
    return;
  }
  summary.textContent = `已保留 ${origins.length} 个站点的访问权`;
  origins.forEach((o) => {
    const li = document.createElement('li');
    li.textContent = o;
    list.appendChild(li);
  });
}

// ---------------------------------------------------------------- 自动归档规则（v0.7.0）

let archiveRules = [];
let archiveDisabledHosts = [];

function ruleRow(rule) {
  const row = document.createElement('div');
  row.className = 'rule-row';
  row.dataset.id = rule.id || '';

  const pattern = document.createElement('input');
  pattern.type = 'text';
  pattern.className = 'rule-pattern';
  pattern.placeholder = 'example.com';
  pattern.value = rule.pattern || '';

  const folder = document.createElement('select');
  folder.className = 'rule-folder';
  const rootOpt = document.createElement('option');
  rootOpt.value = '';
  rootOpt.textContent = '（库根目录）';
  folder.appendChild(rootOpt);
  folders.forEach((f) => {
    const opt = document.createElement('option');
    opt.value = f.path;
    opt.textContent = f.path;
    folder.appendChild(opt);
  });
  folder.value = rule.folder || '';

  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'btn ghost danger';
  del.textContent = '删除';

  const commit = async () => {
    const target = archiveRules.find((r) => (r.id || '') === (rule.id || ''));
    if (!target) return;
    target.pattern = pattern.value.trim();
    target.folder = folder.value;
    await persist({ archiveRules: archiveRules.map((r) => ({ ...r })) });
  };
  pattern.addEventListener('change', commit);
  folder.addEventListener('change', commit);
  del.addEventListener('click', async () => {
    archiveRules = archiveRules.filter((r) => (r.id || '') !== (rule.id || ''));
    await persist({ archiveRules: archiveRules.map((r) => ({ ...r })) });
    renderRules();
  });

  row.appendChild(pattern);
  row.appendChild(folder);
  row.appendChild(del);
  return row;
}

function renderRules() {
  const list = $('rule-list');
  if (!list) return;
  list.innerHTML = '';
  if (!archiveRules.length) {
    const p = document.createElement('p');
    p.className = 'muted tiny';
    p.textContent = '还没有规则。点右上角「添加规则」开始。';
    list.appendChild(p);
    return;
  }
  archiveRules.forEach((r) => list.appendChild(ruleRow(r)));
}

function renderDisabledHosts() {
  const list = $('disabled-host-list');
  const summary = $('disabled-summary');
  if (!list || !summary) return;
  list.innerHTML = '';
  if (!archiveDisabledHosts.length) {
    summary.textContent = '没有被排除的网站';
    const li = document.createElement('li');
    li.textContent = '在剪藏面板里点「此站点不再自动归档」，可以把这个网站加进排除名单。';
    list.appendChild(li);
    return;
  }
  summary.textContent = `已排除 ${archiveDisabledHosts.length} 个网站`;
  archiveDisabledHosts.forEach((h) => {
    const li = document.createElement('li');
    li.textContent = h;
    list.appendChild(li);
  });
}

async function loadArchiveConfig() {
  const s = await getSettings();
  archiveRules = Array.isArray(s.archiveRules) ? s.archiveRules : [];
  archiveDisabledHosts = Array.isArray(s.archiveDisabledHosts) ? s.archiveDisabledHosts : [];
  const sw = $('opt-auto-archive');
  if (sw) sw.checked = s.autoArchive === true;
  const area = $('rule-area');
  if (area) area.hidden = s.autoArchive !== true;
  renderRules();
  renderDisabledHosts();
}

function bind() {
  $('btn-pick').addEventListener('click', pickRoot);
  $('btn-regrant').addEventListener('click', regrant);
  $('btn-clear').addEventListener('click', clearRoot);
  $('btn-diag').addEventListener('click', runDiag);
  const btnSelfTest = $('btn-selftest');
  if (btnSelfTest) {
    btnSelfTest.addEventListener('click', runSelfTest);
  }
  $('btn-refresh-folders').addEventListener('click', async () => {
    await loadFolders();
    toast('目录列表已刷新');
  });
  const btnRefreshOrigins = $('btn-refresh-origins');
  if (btnRefreshOrigins) {
    btnRefreshOrigins.addEventListener('click', async () => {
      await loadOrigins();
      toast('站点授权列表已刷新');
    });
  }
  const btnRevoke = $('btn-revoke-origins');
  if (btnRevoke) {
    btnRevoke.addEventListener('click', async () => {
      const ok = await removeOriginPermissions();
      await loadOrigins();
      toast(ok ? '已撤销全部站点授权' : '撤销失败');
    });
  }

  $('input-default').addEventListener('change', (ev) => {
    persist({ defaultFolder: ev.target.value.trim() });
    toast('已保存默认目录');
  });
  $('select-default').addEventListener('change', (ev) => {
    const value = ev.target.value;
    $('input-default').value = value;
    persist({ defaultFolder: value });
    toast('已保存默认目录');
  });

  document.querySelectorAll('input[name="imagePolicy"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      if (radio.checked) {
        persist({ imagePolicy: radio.value });
        toast('图片策略已更新');
      }
    });
  });

  const toggles = [
    ['opt-source', 'includeSource'],
    ['opt-meta', 'includeMeta'],
    ['opt-tags', 'includeTags'],
    ['opt-auto-panel', 'autoOpenPanel'],
    ['opt-keep-remote', 'keepRemoteImageOnFail'],
    ['opt-allow-private', 'allowPrivateImages'],
    ['opt-remember-tags', 'rememberTags'],
    ['opt-use-defuddle', 'useDefuddle'],
  ];
  toggles.forEach(([id, key]) => {
    $(id).addEventListener('change', (ev) => {
      persist({ [key]: ev.target.checked });
      toast('已保存');
    });
  });

  // v0.7.0：按域名自动归档
  const swAuto = $('opt-auto-archive');
  if (swAuto) {
    swAuto.addEventListener('change', async (ev) => {
      await persist({ autoArchive: ev.target.checked });
      const area = $('rule-area');
      if (area) area.hidden = !ev.target.checked;
      toast(ev.target.checked ? '已启用按域名自动归档' : '已关闭按域名自动归档');
    });
  }
  const btnAddRule = $('btn-add-rule');
  if (btnAddRule) {
    btnAddRule.addEventListener('click', async () => {
      archiveRules = archiveRules.concat([{ id: newRuleId(), pattern: '', folder: '', enabled: true }]);
      await persist({ archiveRules: archiveRules.map((r) => ({ ...r })) });
      renderRules();
    });
  }
  const btnClearDisabled = $('btn-clear-disabled');
  if (btnClearDisabled) {
    btnClearDisabled.addEventListener('click', async () => {
      await persist({ archiveDisabledHosts: [] });
      archiveDisabledHosts = [];
      renderDisabledHosts();
      toast('已清空排除名单');
    });
  }

  // v0.8.0（REQ-02）：三步引导
  const btnGuideDismiss = $('btn-guide-dismiss');
  if (btnGuideDismiss) {
    btnGuideDismiss.addEventListener('click', async () => {
      await setOnboarded(true);
      await renderGuide();
      toast('好的，以后不再提示');
    });
  }
  const btnGuideShow = $('btn-guide-show');
  if (btnGuideShow) {
    btnGuideShow.addEventListener('click', async () => {
      await renderGuide(true);
      const card = $('guide-card');
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }
}

(async function init() {
  bind();
  await refreshRoot();
  await loadSettings();
  await loadOrigins();
  await loadArchiveConfig();
  // v0.8.0（REQ-02）：引导（refreshRoot 里已经渲染过一次，这里补一次以覆盖设置变化）
  await renderGuide();
  // 目录列表稍后刷新（枚举 iCloud 目录可能要一两秒，别让整页等它）
  loadFolders().catch(() => {});
})();

// 测试钩子：e2e 需要断言引导的显隐规则，而设置页的按钮没法在无头浏览器里点。
// 只在扩展页（设置页）里存在，网页上永远拿不到。
window.__myClipOptions = {
  renderGuide,
  runSelfTest,
  refreshRoot,
};
