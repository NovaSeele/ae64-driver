// What the wallpaper layer shows (DESIGN J §3.5): the state the app shell reads. Small on purpose: the image, IndexedDB, the
// guard and the Worker are in wallpaperRuntime.ts, loaded after the first paint (startWallpaper) or by the settings card.
import { computed, reactive } from 'vue';
import { migrateWallPrefs, PANEL_MIN, type WallPrefs } from './wallpaperPrefs';

export interface WallMeta { name: string; type: string; size: number; w: number; h: number; animated: boolean }

export const wallState = reactive({
  /** A stored image is loaded (its file details); null: no wallpaper. */
  meta: null as WallMeta | null,
  /** The URL shown (blob: of the image, or of its first frame under reduced motion); set once decoded. */
  url: null as string | null,
  prefs: migrateWallPrefs() as WallPrefs,
  /** The panel floor of this image on the theme open now (PANEL_MIN..1). */
  floor: { panel: PANEL_MIN },
  reducedMotion: false,
});

/** The user's panel opacity stays in ae64.wallpaper; the applied value never goes below the floor or PANEL_MIN. */
export const panelApplied = computed(() => Math.max(wallState.prefs.panel, wallState.floor.panel, PANEL_MIN));

let started: Promise<unknown> | null = null;
/** Loads the runtime (and the stored image, if any) once the first page is painted: start-up never waits for IndexedDB. */
export function startWallpaper(): Promise<unknown> {
  if (!started) {
    started = new Promise<void>((resolve) => {
      const later = () => setTimeout(resolve, 0);
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(later);
      else later();
    }).then(() => import('./wallpaperRuntime')).then((m) => m.bootWallpaper()).catch(() => { /* no wallpaper */ });
  }
  return started;
}
