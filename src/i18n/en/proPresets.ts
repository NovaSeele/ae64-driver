// Pro player Rapid Trigger presets strings (English). Same keys as ../proPresets.ts.
import type { proPresetsVi } from '../proPresets';

export const proPresetsEn: Record<keyof typeof proPresetsVi, string> = {
  'pro.button': 'From pro players…',
  'pro.title': 'Pro player presets',
  'pro.otherKeys': 'Other keys',
  'pro.source': 'Values from the Wooting profile that prosettings.net lists for this player ({date}). Switches differ, so it may feel different. EverDriver is not affiliated with the player or Wooting.',
  'pro.scope': 'Writes every key of the active profile, whatever is selected. Keymap, advanced keys and lighting stay as they are. One Ctrl+Z undoes it all.',
  'pro.cs2Note': "Valve's CS2 servers can kick players who use SOCD or Rappy Snappy. This preset turns on neither.",
  'pro.tenzNote': 'TenZ also uses Rappy Snappy on A/D and W/S. This preset does not turn it on.',
  'pro.keysCapped': '{n|# key has|# keys have} a shorter travel, so the actuation point is lowered to fit.',
  'pro.noMode2': 'This firmware only has continuous Rapid Trigger, so the preset uses that.',
  'pro.noKeymap': 'The keymap of this profile has to be read first.',
  'pro.apply': 'Apply to all keys',
};
