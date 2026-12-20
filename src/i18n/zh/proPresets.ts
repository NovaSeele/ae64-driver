// Pro player Rapid Trigger presets strings (Chinese). Same keys as ../proPresets.ts.
import type { proPresetsVi } from '../proPresets';

export const proPresetsZh: Record<keyof typeof proPresetsVi, string> = {
  'pro.button': '职业选手预设…',
  'pro.title': '职业选手预设',
  'pro.otherKeys': '其他按键',
  'pro.source': '数值取自 prosettings.net 为该选手列出的 Wooting 配置（{date}）。轴体不同，手感可能不同。EverDriver 与该选手或 Wooting 无关联。',
  'pro.scope': '将写入当前配置的所有按键，无论选中了哪些按键。按键映射、高级键和灯光保持不变。按一次 Ctrl+Z 即可全部撤销。',
  'pro.cs2Note': 'Valve 的 CS2 服务器可能会踢出使用 SOCD 或 Rappy Snappy 的玩家。此预设两者均不开启。',
  'pro.tenzNote': 'TenZ 还在 A/D 和 W/S 上使用 Rappy Snappy。此预设不会开启该功能。',
  'pro.keysCapped': '{n} 个按键的行程较短，因此已降低触发点以适配。',
  'pro.noMode2': '此固件仅有连续 Rapid Trigger，因此该预设使用此模式。',
  'pro.noKeymap': '需要先读取此配置的按键映射。',
  'pro.apply': '应用到全部按键',
};
