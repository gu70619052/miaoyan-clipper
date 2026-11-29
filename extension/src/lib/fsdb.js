/**
 * 妙言剪藏 · 文件句柄持久化
 *
 * 用 IndexedDB 保存 FileSystemDirectoryHandle（Chrome 的 File System Access API）。
 * 句柄存放在扩展自身的 origin 下，面板 / 选项页 / Service Worker 共享同一份，
 * 所以「授权一次库目录」之后，后台就能直接按真实路径写文件。
 */

const DB_NAME = 'miaoyan-clipper';
const DB_VERSION = 1;
const STORE = 'handles';
const KEY_ROOT = 'libraryRoot';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function runTx(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const store = tx.objectStore(STORE);
    let req;
    try {
      req = fn(store);
    } catch (err) {
      reject(err);
      return;
    }
    tx.oncomplete = () => {
      // fn 返回的是 IDBRequest 时，取它的 result（取不到就是 undefined）
      if (req && typeof req === 'object' && 'result' in req) {
        resolve(req.result);
        return;
      }
      resolve(req);
    };
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** 保存库根目录句柄 */
export async function saveRootHandle(handle) {
  const db = await openDb();
  await runTx(db, 'readwrite', (store) => store.put(handle, KEY_ROOT));
  db.close();
}

/** 取回库根目录句柄 */
export async function getRootHandle() {
  try {
    const db = await openDb();
    const handle = await runTx(db, 'readonly', (store) => store.get(KEY_ROOT));
    db.close();
    return handle || null;
  } catch (err) {
    // 后台上下文读不到句柄时不要抛错：调用方按「未授权」处理即可
    return null;
  }
}

/**
 * 「读不到句柄」要多试两次再下结论。
 *
 * 实测现象（v0.8.0 排查 F2 时抓到）：刚用 chrome.tabs.create 打开的扩展页面，
 * 在 init 里第一次读句柄会拿到 null，同一个页面过几秒再读就正常返回句柄。
 * 真实用户身上这就是「明明授权过，设置页却显示未授权」，所以冷启动必须重试。
 *
 * 但重试不能把首屏卡住：这里只等很短一下（默认最多 250ms），
 * 剩下的交给页面里的「延迟复检」（见 panel.js / options.js 的 scheduleRootRecheck），
 * 这样真没授权的用户立刻看到引导，授权过的用户最迟 2 秒内自己纠正过来。
 *
 * @param {number} attempts 最多读几次
 * @param {number} delayMs 每次之间的间隔
 */
export async function getRootHandleWithRetry(attempts = 2, delayMs = 250) {
  for (let i = 0; i < attempts; i += 1) {
    const handle = await getRootHandle();
    if (handle) return handle;
    if (i < attempts - 1) {
      await new Promise((resolve) => { setTimeout(resolve, delayMs); });
    }
  }
  return null;
}

/**
 * 冷启动兜底：第一次读不到句柄时，不卡首屏，改在后台补读，读到就重跑一次页面刷新。
 *
 * 为什么需要：见 getRootHandleWithRetry 的注释 —— 刚打开的扩展页面在最早期读不到
 * 刚由别的 document 写进 IndexedDB 的句柄。短重试只覆盖一部分窗口，剩下的靠这里。
 *
 * v0.8.0（审计 P2-7）：同一页面只保留一组定时器。定时器里**只读 IndexedDB**，
 * 不做任何需要用户手势的调用；读到句柄就清掉其余定时器并释放，允许下次再排。
 *
 * @param {() => Promise<void>} refresh 页面的刷新函数（幂等）
 * @param {number[]} delays 第几毫秒各补读一次
 */
let recheckTimers = null;

export function scheduleRootRecheck(refresh, delays = [600, 2000, 5000]) {
  if (recheckTimers) return; // 已经有一组在跑，不再叠加
  const batch = [];
  let pending = delays.length;
  delays.forEach((delay) => {
    batch.push(setTimeout(async () => {
      pending -= 1;
      let handle = null;
      try {
        handle = await getRootHandle();
      } catch (err) {
        handle = null;
      }
      if (!handle) {
        // 还是读不到：这一组跑完就释放，页面下次进未授权分支可以重新排
        if (pending === 0 && recheckTimers === batch) recheckTimers = null;
        return;
      }
      batch.forEach((t) => clearTimeout(t));
      if (recheckTimers === batch) recheckTimers = null;
      try {
        await refresh();
      } catch (err) {
        // 刷新失败不影响主流程，用户再点一次就好
      }
    }, delay));
  });
  recheckTimers = batch;
}

/** 清除库根目录句柄 */
export async function clearRootHandle() {
  const db = await openDb();
  await runTx(db, 'readwrite', (store) => store.delete(KEY_ROOT));
  db.close();
}

/**
 * 查询目录权限状态。
 * 返回 'granted' | 'prompt' | 'denied' | 'unknown'
 *   granted —— 可以直接读写
 *   prompt  —— 授权还在，但需要用户点一下确认（Chrome 重启、扩展重载、iCloud 目录重新挂载后常见）
 *   denied  —— 用户拒绝过
 */
export async function queryPermissionState(handle, mode = 'readwrite') {
  if (!handle || typeof handle.queryPermission !== 'function') return 'unknown';
  try {
    const state = await handle.queryPermission({ mode });
    return state || 'unknown';
  } catch (err) {
    return 'unknown';
  }
}

/**
 * 在用户手势里重新申请目录权限。
 * Chrome 会弹一次确认框；授权后句柄继续可用，不需要重新选目录。
 */
export async function requestPermissionNow(handle, mode = 'readwrite') {
  if (!handle || typeof handle.requestPermission !== 'function') return 'unknown';
  try {
    const state = await handle.requestPermission({ mode });
    return state || 'unknown';
  } catch (err) {
    const name = (err && err.name) || '';
    // NotAllowedError：没有用户激活（不是用户拒绝），提示再点一次即可
    if (name === 'NotAllowedError' || name === 'SecurityError') return 'needgesture';
    return 'denied';
  }
}

/**
 * 检查并（必要时）申请目录读写权限。
 * requestPermission 需要用户手势，必须由扩展页面（面板 / 选项页）直接调用。
 */
export async function ensurePermission(handle, mode = 'readwrite', request = false) {
  if (!handle || typeof handle.queryPermission !== 'function') return false;
  const opts = { mode };
  let state = await handle.queryPermission(opts);
  if (state !== 'granted' && request) {
    try {
      state = await handle.requestPermission(opts);
    } catch (err) {
      return false;
    }
  }
  return state === 'granted';
}
