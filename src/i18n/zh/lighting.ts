// Chinese strings for the lighting area. Must have exactly the keys of lightingVi (../lighting.ts).
import type { lightingVi } from '../lighting';

export const lightingZh: Record<keyof typeof lightingVi, string> = {
  // Navigation & tabs
  'lighting.tabKeys': '键盘',
  'lighting.tabStrip': '边缘灯带',
  'lighting.tabKeysSub': '每个按键上方与下方的 LED',
  'lighting.tabStripSub': '外壳边缘的 38 颗 LED',
  'lighting.tabsLabel': '选择灯光区域',
  'lighting.ringLabel': '边缘灯带，38 颗 LED',
  'lighting.ledLabel': 'LED {n}，{side}',
  'lighting.sideTop': '顶边',
  'lighting.sideRight': '右边',
  'lighting.sideBottom': '底边',
  'lighting.sideLeft': '左边',

  // Live preview
  'lighting.livePreview': '实时预览',
  'lighting.livePreviewHint': '持续从键盘读取（最高约 60 Hz）',
  'lighting.liveStatus': '实时',
  'lighting.simStatus': '模拟',
  'lighting.pausedStatus': '已暂停',
  'lighting.liveError': '读取错误',

  // Power / Open mode
  'lighting.powerTitle': '灯光电源',
  'lighting.modeOff': '关',
  'lighting.modeBottom': '下方',
  'lighting.modeTop': '上方',
  'lighting.modeBoth': '两者',
  'lighting.modeOn': '开',
  'lighting.readOnly': '板卡不在写入白名单 — 仅查看，无法更改灯光。',
  'lighting.powerHintKeys': '每个按键上下都有 LED；选择点亮哪些。',
  'lighting.powerHintStrip': '开关边缘灯带。',
  'lighting.powerOffHint': '灯光已关闭。在「灯光电源」中打开后才能更改灯效、亮度和颜色。',

  // Effects
  'lighting.effectsTitle': '灯光效果',
  'lighting.effectsShort': '灯效',
  'lighting.effectsDesc': '为当前灯光区域选择灯效模式。',
  'lighting.demoSimNote': '演示：预览仅模拟运动，以便你查看灯效、亮度、速度、方向和颜色的变化。在真实键盘上，它直接读取键盘 LED，灯效可能看起来不同。',
  'lighting.effectN': '灯效 {n}',
  'lighting.experimentalEffect': '实验性',

  // Effect previews (FXP)
  'lighting.fx.view': '预览',
  'lighting.fx.viewOff': '关',
  'lighting.fx.viewLite': '简洁',
  'lighting.fx.viewDetail': '详细',
  'lighting.fx.viewTip': '灯效按钮的绘制方式。在「简洁」和「详细」中，将指针悬停或 Tab 到按钮上，即可在上方键盘上试用；「关」仅显示数字，无预览。只有点击才会写入键盘。',
  'lighting.fx.gridHint': '将指针悬停或 Tab 到灯效上，即可在键盘上试用。点击选择。',
  'lighting.fx.gridHintOff': '点击灯效进行选择。要在选择前试用，请将预览设为「简洁」或「详细」。',
  'lighting.fx.unknown': '未知',
  'lighting.fx.noPreview': '暂无预览：我们尚不清楚此灯效在真实键盘上的样子。',
  'lighting.fx.trying': '正在试用 {label}：模拟，未写入键盘',
  'lighting.fx.tryingNone': '灯效 {n} 暂无预览',
  'lighting.liveBadge.try': '预览',

  // Tuning (Brightness, Speed, Direction)
  'lighting.tuningTitle': '效果调节',
  'lighting.tuningShort': '调节',
  'lighting.tuningDesc': '调节亮度、动画速度和方向。',
  'lighting.brightness': '亮度',
  'lighting.speed': '速度',
  'lighting.direction': '方向',
  'lighting.directionShort': '方向',
  'lighting.directionForward': '正向',
  'lighting.directionBackward': '反向',

  // Palette
  'lighting.paletteTitle': '调色板',
  'lighting.paletteDesc': '八个固件颜色。槽位 0 为彩虹；槽位 1–7 为可自定义 RGB 颜色。',
  'lighting.rainbow': '彩虹',
  'lighting.rainbowSlot': 'RGB 彩虹',
  'lighting.paletteSlot': '颜色 {n}',
  'lighting.rainbowHint': '彩虹模式的色谱由固件自动计算。',
  'lighting.editColorBtn': '编辑…',
  'lighting.editColorAria': '编辑颜色 {n}',
  'lighting.editColorTitle': '编辑颜色 {n} · {area} 调色板',
  'lighting.activeSlot': '已选：{name}',

  // Per-key custom colors
  'lighting.perKeyTitle': '逐键自定义颜色',
  'lighting.perKeyDesc': '在键盘上选择按键，在灯效之上应用静态颜色覆盖。',
  'lighting.selectedKeyOne': '已选 1 键',
  'lighting.selectedKeys': '已选 {count} 键',
  'lighting.pickColor': '选择颜色',
  'lighting.applyKeysN': '应用到 {count|# 键|# 键}',
  'lighting.applyLedsN': '应用到 {count|# 颗 LED|# 颗 LED}',
  'lighting.applyColor': '应用颜色',
  'lighting.clearShort': '清除',
  'lighting.clearAll': '清除所有自定义颜色…',
  'lighting.clearAllN': '清除所有自定义颜色（{count}）…',
  'lighting.clearKeyColor': '清除选中按键覆盖',
  'lighting.clearAllKeyColors': '清除所有按键覆盖',
  'lighting.confirmClearKeysTitle': '清除所有按键颜色覆盖？',
  'lighting.confirmClearKeysBody': '每个按键将恢复为跟随基础灯效。可用 Ctrl+Z 撤销。',
  'lighting.spaceNote': '空格键在 PCB 上跨 5 颗 RGB LED；颜色在全部 5 颗 LED 上同步。',

  // Strip custom colors
  'lighting.stripHint': '点击边缘的 LED 进行选中或取消',
  'lighting.stripCustomTitle': '逐 LED 颜色',
  'lighting.stripCustomDesc': '为 38 颗 LED 的边缘灯带逐颗指定静态颜色。',
  'lighting.selectedLedNone': '未选择 LED',
  'lighting.selectedLedOne': '已选 1 颗 LED',
  'lighting.selectedLeds': '已选 {count} 颗 LED',
  'lighting.selectTop': '顶边',
  'lighting.selectBottom': '底边',
  'lighting.selectLeft': '左边',
  'lighting.selectRight': '右边',
  'lighting.clearStripColor': '清除选中 LED 覆盖',
  'lighting.clearAllStripColors': '清除所有 LED 覆盖',
  'lighting.confirmClearStripTitle': '清除所有 LED 颜色覆盖？',
  'lighting.confirmClearStripBody': '边缘灯带上的每颗 LED 将恢复为跟随基础灯效。可用 Ctrl+Z 撤销。',

  // Loading & status
  'lighting.loading': '正在加载灯光设置…',
  'lighting.loadFailed': '加载灯光设置失败',
  'lighting.reload': '重新加载',

  // Sync labels for history / status
  'lighting.syncBase': '更改灯光设置（{area}）',
  'lighting.syncPalette': '更改调色板（{area}）',
  'lighting.syncMatrix': '更改 LED 颜色（{area}）',
  'lighting.showsLive': '实时读取的 LED 颜色',
  'lighting.showsSim': '模拟的 LED 颜色',
  'lighting.showsSaved': '设置中的 LED 颜色',
  'lighting.showsOwn': '自定义颜色',
};
