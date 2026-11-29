/**
 * 妙言剪藏 · 首次安装引导（需求池 REQ-02）
 *
 * 新用户装完不知道要干嘛：不知道要先选目录、不知道点图标就能剪。
 * 这里定义三步引导文案与「进度」判定：
 *   ① 选一次妙言库目录   → 目录已授权
 *   ② 点工具栏图标剪藏   → 已经剪过一次（草稿生成过）
 *   ③ 存进哪个分类       → 已经成功保存过一次
 *
 * 引导的显隐规则：
 *   · 首次安装（onInstalled reason === 'install'）自动打开一次设置页并显示引导
 *   · 选完目录（第 ① 步完成）后，引导卡片收起 —— 用户已经会用了
 *   · 首次保存成功后（第 ③ 步完成）彻底不再显示
 *   · 任何时候都能从「用法速查」里的「再看一次引导」把它调出来
 */

import { getSettings, setSettings } from './settings.js';

export const GUIDE_STEPS = [
  {
    id: 'root',
    title: '① 选一次妙言库目录',
    desc: '在上面的「妙言笔记库」里点「选择目录」，选到 iCloud Drive › 妙言 › Documents。授权一次长期有效，笔记不会离开你的电脑。',
  },
  {
    id: 'clip',
    title: '② 点地址栏旁的扩展图标',
    desc: '在任意文章页点扩展图标 = 直接剪藏整篇，页面上会出现可以拖动的范围框；右键菜单里还有框选、选中文字、截图剪藏。',
  },
  {
    id: 'save',
    title: '③ 选个分类存进去',
    desc: '剪藏后卡片里选「目标目录」，点「保存到妙言」，笔记就进了你的妙言库（图片会下载到同目录的 i/ 里）。',
  },
];

/** 读三步的完成情况 */
export async function getGuideProgress(rootAuthorized) {
  const settings = await getSettings();
  const done = {
    root: !!rootAuthorized,
    clip: settings.clippedOnce === true,
    save: settings.savedOnce === true,
  };
  return {
    done,
    // 选完目录（授权成功）就收起引导；保存过一次或用户点过「我知道了」就彻底不再出现
    visible: settings.onboarded !== true && !done.root,
    allDone: done.root && done.clip && done.save,
  };
}

/** 记一笔「剪藏过一次」 */
export async function markClippedOnce() {
  const settings = await getSettings();
  if (settings.clippedOnce) return;
  await setSettings({ clippedOnce: true });
}

/** 记一笔「成功保存过一次」 */
export async function markSavedOnce() {
  const settings = await getSettings();
  if (settings.savedOnce && settings.onboarded) return;
  await setSettings({ savedOnce: true, onboarded: true });
}

/** 用户主动「我知道了」/「再看一次引导」 */
export async function setOnboarded(value) {
  await setSettings({ onboarded: !!value });
}
