/**
 * 妙言剪藏 · 真实妙言库写盘自检（需求池 REQ-01）
 *
 * 自动化测试一直用 OPFS 根句柄代替真实妙言库，
 * 于是 iCloud File Provider 的真实权限行为、目录句柄持久化、大目录枚举耗时都没被验过。
 * 这个模块做的是「一次性动作」：
 *   人工授权一次真实库目录 → 在真实库里跑一轮「写盘 → 读回校验 → 清理」。
 *
 * 关键约束：自检产物必须能自己清理干净，不能在用户的库里留垃圾。
 * 所以笔记写在一个临时子目录里，校验完连目录一起删。
 */

import { sanitizeFileName, buildNoteContent, writeTextFile, writeBytesFile } from './miaoyan.js';

const SELFTEST_DIR = '__剪藏自检__';

/** 一张 1x1 的 PNG，用来验证「附件落到 i/ 且正文引用 /i/<名字>」这条链路 */
const TINY_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

/** 递归删一个目录（File System Access API 自带 removeEntry） */
async function removeDir(dirHandle) {
  try {
    await dirHandle.removeEntry(SELFTEST_DIR, { recursive: true });
    return true;
  } catch (err) {
    return false;
  }
}

/**
 * 在真实妙言库里跑一轮写盘自检。
 *
 * @param {FileSystemDirectoryHandle} root 已授权的真实库根句柄
 * @returns {Promise<{ok:boolean, steps:Array<{name:string,ok:boolean,detail:string}>, cleanup:string, ms:number}>}
 */
export async function runRealLibrarySelfTest(root) {
  const started = Date.now();
  const steps = [];
  const push = (name, ok, detail) => {
    steps.push({ name, ok: !!ok, detail: String(detail == null ? '' : detail) });
    return ok;
  };

  if (!root) {
    push('拿到库根句柄', false, '没有句柄：请先授权妙言库目录');
    return { ok: false, steps, cleanup: '未执行', ms: Date.now() - started };
  }

  let dir = null;
  let fileName = '';
  let attachmentName = '';

  try {
    // 1. 建临时目录
    dir = await root.getDirectoryHandle(SELFTEST_DIR, { create: true });
    push('在真实库里建临时目录', true, SELFTEST_DIR);

    // 2. 附件目录 i/
    const iDir = await dir.getDirectoryHandle('i', { create: true });
    attachmentName = sanitizeFileName('selftest-附件', 60) + '.png';
    await writeBytesFile(iDir, attachmentName, TINY_PNG);
    const attFile = await (await iDir.getFileHandle(attachmentName)).getFile();
    push('附件写入 i/ 并可读回', attFile.size === TINY_PNG.length, `${attachmentName} ${attFile.size} 字节`);

    // 3. 写笔记（frontmatter + 正文 + /i/ 引用）
    const title = '剪藏自检：标题/带:非法字符';
    const meta = {
      title,
      url: 'https://example.com/selftest?token=secret#access_token=secret',
      site: 'example.com',
      author: '自检',
      date: '2026-01-01 00:00',
      tags: ['自检', '剪藏'],
    };
    const body = `# ${title}\n\n自检正文第一段。\n\n![附件](/i/${attachmentName})\n`;
    const content = buildNoteContent(meta, body, {
      includeSource: true,
      includeMeta: true,
      includeTags: true,
    });
    fileName = sanitizeFileName(title) + '.md';
    await writeTextFile(dir, fileName, content);
    push('笔记写入库目录', true, fileName);

    // 4. 读回校验
    const readBack = await (await (await dir.getFileHandle(fileName)).getFile()).text();
    push('读回：frontmatter 齐全',
      readBack.startsWith('---') && readBack.includes(`title: "${title}"`) &&
      readBack.includes('来源: "https://example.com/selftest?token=***') &&
      readBack.includes('站点: "example.com"') && readBack.includes('标签: "自检, 剪藏"'),
      readBack.split('\n').slice(0, 7).join(' | '));
    push('读回：正文与 /i/ 引用正确',
      readBack.includes('自检正文第一段。') && readBack.includes(`![附件](/i/${attachmentName})`) &&
      !readBack.includes('token=secret'),
      '正文与附件引用');

    // 5. 枚举库根目录，确认临时目录能被列出来（枚举能力也验一遍）
    const names = [];
    for await (const entry of root.values()) names.push(entry.name);
    push('库根目录可枚举', names.includes(SELFTEST_DIR), `共 ${names.length} 个条目`);

    // 6. 清理
    const removed = await removeDir(root);
    let stillThere = false;
    try {
      await root.getDirectoryHandle(SELFTEST_DIR, { create: false });
      stillThere = true;
    } catch (err) {
      stillThere = false;
    }
    push('临时目录已清理', removed && !stillThere, removed ? '已删除' : '删除失败');
  } catch (err) {
    push('写盘过程出错', false, `${(err && err.name) || 'Error'}: ${(err && err.message) || err}`);
    // 出错也要清理，不能把自检产物留在用户库里
    await removeDir(root);
  }

  const ok = steps.every((s) => s.ok);
  return {
    ok,
    steps,
    cleanup: steps[steps.length - 1] && steps[steps.length - 1].name.includes('清理')
      ? steps[steps.length - 1].detail
      : '未知',
    ms: Date.now() - started,
  };
}
