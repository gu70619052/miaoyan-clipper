/**
 * 妙言剪藏 · 授权失败原因诊断（v0.8.0 / REQ-03）
 *
 * 目标：不再只给用户一句「授权失败」，而是说清**是哪一种失败**、
 * **下一步该点哪里**。
 *
 * 能拿到哪些证据（扩展只能靠 File System Access API，读不到系统状态）：
 *  - window.showDirectoryPicker 在不在（Chrome 版本）
 *  - 有没有存过目录句柄
 *  - 句柄的权限状态：granted / prompt / denied / unknown
 *  - 碰一下句柄会不会抛错、抛的是什么错（NotFoundError → 目录被移动或删了）
 *  - 目录里有没有 .md 文件、有没有子目录（判断「是不是妙言库」）
 *
 * 检测不到的事，不假装能检测：妙言 app 装没装、iCloud 有没有登录，
 * 浏览器都看不到。这两种情况用「目录读不到」「目录里没有笔记」这两条
 * 可观测的证据来表述，并给出对应的下一步。
 */

/** 探测目录时最多看多少个条目（iCloud 上枚举很慢，别全扫） */
const PROBE_LIMIT = 300;
/** 探测超时：超时不等于失败，只是「现在读不动」 */
const PROBE_TIMEOUT_MS = 6000;

/**
 * 轻量探测一个目录句柄。
 * @returns {Promise<{ok:boolean, entries:number, dirs:number, md:number, hasAttachments:boolean, errorName:string, errorMessage:string, timedOut:boolean}>}
 */
export async function probeDirectory(handle, limit = PROBE_LIMIT) {
  const out = {
    ok: false, entries: 0, dirs: 0, md: 0, hasAttachments: false,
    errorName: '', errorMessage: '', timedOut: false,
  };
  if (!handle || typeof handle.values !== 'function') {
    out.errorName = 'NoHandle';
    out.errorMessage = '没有目录句柄';
    return out;
  }
  const run = (async () => {
    try {
      for await (const entry of handle.values()) {
        out.entries += 1;
        if (entry.kind === 'directory') {
          out.dirs += 1;
          if (entry.name === 'i') out.hasAttachments = true;
        } else if (/\.md$/i.test(entry.name)) {
          out.md += 1;
        }
        if (out.entries >= limit) break;
      }
      out.ok = true;
    } catch (err) {
      out.errorName = (err && err.name) || 'Error';
      out.errorMessage = (err && err.message) || String(err);
    }
    return out;
  })();
  const guard = new Promise((resolve) => {
    setTimeout(() => resolve(null), PROBE_TIMEOUT_MS);
  });
  const raced = await Promise.race([run, guard]);
  if (!raced) {
    out.timedOut = true;
    return out;
  }
  return out;
}

/**
 * 把「错误对象 / 权限状态 / 探测结果」归成一个可解释的原因。
 *
 * @param {object} input
 *   {string} code        上层已经知道的粗分类：'NO_ROOT' | 'PERMISSION_REQUIRED' |
 *                        'NEED_CONFIRM' | 'LIST_FAILED' | 'TARGET_UNAVAILABLE' |
 *                        'ABORTED' | 'PICK_FAILED' | 'WRITE_FAILED' | ''
 *                        注意 'PICK_FAILED' 自己不是一类原因：它只是「选目录这一步失败了」，
 *                        真正的分类看 error.name —— AbortError（用户按了取消）归 ABORTED，
 *                        其它情况落进 UNKNOWN 兜底，desc 里会把原始 code 带上。
 *   {string} state       queryPermission 的结果：granted / prompt / denied / unknown
 *   {object} probe       probeDirectory() 的结果
 *   {object} error       原始错误（有 name/message）
 *   {boolean} supported  window.showDirectoryPicker 是否存在
 *   {string} regrantLabel 页面上「重新授权」那颗按钮的实际文字（P1-2：话术必须指得到）
 *   {string} pickLabel    页面上「选择目录」那颗按钮的实际文字
 * @returns {{reason:string, title:string, desc:string, next:string, action:string}}
 *   action 是给界面用的按钮指令：'pick' | 'regrant' | 'save' | 'retry' | 'none'
 */
export function diagnose(input = {}) {
  const {
    code = '', state = '', probe = null, error = null, supported = true,
    regrantLabel = '重新授权此目录', pickLabel = '选择妙言库目录',
  } = input;
  const errName = (error && error.name) || '';
  const errMsg = (error && error.message) || '';
  const probed = probe || {};

  // ① 浏览器根本不支持：先说这个，别的都无从谈起
  if (!supported) {
    return {
      reason: 'UNSUPPORTED',
      title: '这个浏览器版本不支持直接写文件',
      desc: '本扩展要用 Chrome 的文件系统访问能力，需要 Chrome 116 或更高版本。',
      next: '升级 Chrome 后重新打开侧边栏；或者先照设置页说明手动把 Markdown 粘进妙言。',
      action: 'none',
    };
  }

  // ② 用户自己点了「取消」：不是故障，别吓他
  if (code === 'ABORTED' || errName === 'AbortError') {
    return {
      reason: 'ABORTED',
      title: '已取消选择目录',
      desc: '刚才的目录选择框被关掉了，没有改动任何设置，之前的授权也还在。',
      next: `需要换目录时再点一次「${pickLabel}」。`,
      action: 'none',
    };
  }

  // ③ 从来没选过目录
  if (code === 'NO_ROOT') {
    return {
      reason: 'NO_ROOT',
      title: '还没有告诉扩展你的妙言库在哪',
      desc: '妙言没有对外接口，扩展需要你选一次它的库目录，之后直接把 Markdown 写进去。',
      next: `点「${pickLabel}」，选妙言的 Documents 目录（默认在 iCloud Drive › 妙言 › Documents）。`,
      action: 'pick',
    };
  }

  // ④ 目录句柄已经失效：被移动、改名、删除，或 iCloud 暂时挂不上
  if (
    errName === 'NotFoundError' || errName === 'InvalidStateError' ||
    probed.errorName === 'NotFoundError' || probed.errorName === 'InvalidStateError' ||
    code === 'TARGET_UNAVAILABLE'
  ) {
    return {
      reason: 'STALE_HANDLE',
      title: '原来那个目录已经打不开了',
      desc: '扩展记着的那个目录现在读不到：可能被移动、改名或删除，也可能是 iCloud Drive 暂时没挂载上（未登录、没网、正在同步都会这样）。',
      next: `重新点一次「${pickLabel}」，在文件选择框里确认那个目录还在、能打开。如果 iCloud 正在同步，等同步完再选一次。`,
      action: 'pick',
    };
  }

  // ⑤ 权限被明确拒绝
  if (state === 'denied' || errName === 'SecurityError') {
    return {
      reason: 'DENIED',
      title: '这个目录的权限被拒绝了',
      desc: 'Chrome 记住了「不允许」这个决定，扩展自己没法撤销。',
      next: `点「${pickLabel}」重新选一次（重新选会覆盖掉这条拒绝记录）；还是不行就在 chrome://extensions 里移除扩展后重装。`,
      action: 'pick',
    };
  }

  // ⑥ 需要用户确认一次（重启浏览器 / 重载扩展 / iCloud 重新挂载后最常见）
  if (
    state === 'prompt' || code === 'PERMISSION_REQUIRED' || code === 'NEED_CONFIRM' ||
    errName === 'NotAllowedError'
  ) {
    return {
      reason: 'NEED_CONFIRM',
      title: '目录还在，只差你点一次「允许」',
      desc: '浏览器重启、扩展重载、或 iCloud 目录重新挂载之后，Chrome 会把之前的授权退回「待确认」。这不是你选错了目录。',
      next: `点「${regrantLabel}」，Chrome 弹一个确认框，选「允许」就会顺手把刚才那篇一起存进去，不用重做。`,
      action: 'regrant',
    };
  }

  // ⑦ 权限是 granted，但读不动目录
  if (probed.timedOut) {
    return {
      reason: 'SLOW_STORAGE',
      title: '目录这会儿读得特别慢',
      desc: '权限没问题，但列目录超时了 —— iCloud 正在同步、或者目录里文件特别多时会出现。',
      next: '稍等一会儿再点一次保存；也可以把这个站点在设置页「按域名自动归档」里先跳过，别卡在保存这一步。',
      action: 'retry',
    };
  }
  if (code === 'LIST_FAILED' || probed.errorName) {
    return {
      reason: 'READ_FAIL',
      title: '目录能打开，但读不到里面的内容',
      desc: `系统返回了 ${probed.errorName || code || errName || '未知错误'}${(probed.errorMessage || errMsg) ? `：${String(probed.errorMessage || errMsg).slice(0, 120)}` : ''}。常见原因是这个目录不在本机可读写的位置（比如挂在移动盘上、或者被系统权限挡住）。`,
      next: '确认这个目录在访达里能正常打开；如果放在外置盘或网络盘上，换成妙言默认的 iCloud 目录试试。',
      action: 'pick',
    };
  }

  // ⑧ 目录能读，但看起来不像妙言库
  if (probed.ok && probed.entries > 0 && probed.md === 0 && !probed.hasAttachments) {
    return {
      reason: 'NOT_A_LIBRARY',
      title: '这个目录里没看到 Markdown 笔记',
      desc: `目录能读写（里面有 ${probed.entries} 个条目），但一个 .md 文件都没有。可能是选到了上层目录（比如整个 iCloud Drive），也可能是妙言还没建过它的库。`,
      next: `再点一次「${pickLabel}」，选到放笔记的那一层（妙言默认是 iCloud Drive › 妙言 › Documents）。第一次用妙言的话，先打开一次妙言 app 让它把库建出来。`,
      action: 'pick',
    };
  }

  // ⑨ 空目录：能写，只是还没东西
  if (probed.ok && probed.entries === 0) {
    return {
      reason: 'EMPTY_LIBRARY',
      title: '目录是空的，不过可以正常写入',
      desc: '扩展能读写这个目录，只是里面还没有笔记。保存后妙言会把它当库打开。',
      next: '直接点「保存到妙言」即可。想确认库位置的话，打开妙言 app 看它读的是哪个目录。',
      action: 'save',
    };
  }

  // ⑩ 写盘失败但不是权限问题
  if (code === 'WRITE_FAILED') {
    return {
      reason: 'WRITE_FAIL',
      title: '这次没写进去',
      desc: `目录权限正常，写文件时失败了${errMsg ? `：${String(errMsg).slice(0, 140)}` : ''}。通常是磁盘满、目录被别的程序锁住，或妙言正在同步这个文件。`,
      next: '再点一次保存试试；反复失败就检查一下磁盘空间，或先在妙言里关掉这个笔记再存。',
      action: 'retry',
    };
  }

  // 兜底：把已知证据原样交代清楚，不编原因
  return {
    reason: 'UNKNOWN',
    title: '保存没成功，原因没能确定',
    desc: `${code ? `扩展收到 ${code}。` : ''}${state ? `目录权限状态：${state}。` : ''}${errName ? `系统返回 ${errName}。` : ''}${errMsg ? ` ${String(errMsg).slice(0, 140)}` : ''}`,
    next: '先再点一次保存；还不行就打开设置页点「运行诊断」，把输出发出来我再看。',
    action: 'retry',
  };
}

/**
 * 一句可直接展示的失败说明（标题 + 下一步）。
 * 面板与设置页都用它，保证两处话术一致。
 */
export function failureLine(result) {
  const info = diagnose({
    code: (result && result.code) || '',
    state: (result && result.state) || '',
    probe: (result && result.probe) || null,
    error: (result && result.error) || null,
    supported: typeof window !== 'undefined' ? !!window.showDirectoryPicker : true,
  });
  return `${info.title}——${info.next}`;
}
