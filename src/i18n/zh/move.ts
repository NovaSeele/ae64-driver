// Data move strings (Chinese). Same keys as ../move.ts.
import type { moveVi } from '../move';

export const moveZh: Record<keyof typeof moveVi, string> = {
  'move.waiting': '正在从旧地址迁移你的数据…',
  'move.busy': '键盘已在旧地址的标签页中打开。请关闭该标签页，然后点击「重试」。',
  'move.failed': '无法从旧地址获取数据。',
  'move.retry': '重试',
  'move.skip': '不使用旧数据继续',
  'move.skipNote': '旧地址的设置、自动备份和「写入已停止」状态将不会迁移。',
  'move.doneToast': '已从旧地址迁移你的设置和备份。请点击「连接键盘」并重新选择一次你的键盘。',
  'move.wallFailed': '无法迁移壁纸，请重新选择。',
};
