export const FILTER_PRESETS = Object.freeze({
  off: Object.freeze({
    id: 'off',
    label: 'Off',
    description: 'Disable all audio filters',
    payload: Object.freeze({}),
  }),
  bassboost: Object.freeze({
    id: 'bassboost',
    label: 'Bassboost',
    description: 'Enhance low-end bass frequencies',
    payload: Object.freeze({
      equalizer: Object.freeze([
        Object.freeze({ band: 0, gain: 0.25 }),
        Object.freeze({ band: 1, gain: 0.22 }),
        Object.freeze({ band: 2, gain: 0.15 }),
        Object.freeze({ band: 3, gain: 0.08 }),
        Object.freeze({ band: 4, gain: 0.0 }),
      ]),
    }),
  }),
  nightcore: Object.freeze({
    id: 'nightcore',
    label: 'Nightcore',
    description: 'Faster tempo and higher pitch',
    payload: Object.freeze({
      timescale: Object.freeze({ speed: 1.25, pitch: 1.25, rate: 1.0 }),
    }),
  }),
  vaporwave: Object.freeze({
    id: 'vaporwave',
    label: 'Vaporwave',
    description: 'Slower tempo and deeper pitch',
    payload: Object.freeze({
      timescale: Object.freeze({ speed: 0.85, pitch: 0.8, rate: 1.0 }),
    }),
  }),
  karaoke: Object.freeze({
    id: 'karaoke',
    label: 'Karaoke',
    description: 'Reduce center-panned vocals',
    payload: Object.freeze({
      karaoke: Object.freeze({
        level: 1.0,
        monoLevel: 1.0,
        filterBand: 220,
        filterWidth: 100,
      }),
    }),
  }),
  '8d': Object.freeze({
    id: '8d',
    label: '8D Audio',
    description: 'Slow stereo rotation around headphones',
    payload: Object.freeze({
      rotation: Object.freeze({ rotationHz: 0.2 }),
    }),
  }),
  lowpass: Object.freeze({
    id: 'lowpass',
    label: 'Lowpass',
    description: 'Muffle high frequencies for a warm lo-fi sound',
    payload: Object.freeze({
      lowPass: Object.freeze({ smoothing: 20.0 }),
    }),
  }),
});

export const FILTER_PRESET_KEYS = Object.freeze(Object.keys(FILTER_PRESETS));

export const FILTER_PRESET_CHOICES = Object.freeze(
  FILTER_PRESET_KEYS.map((key) => ({
    name: FILTER_PRESETS[key].label,
    value: key,
  })),
);

export function getFilterPreset(name) {
  const key = String(name || '').trim().toLowerCase();
  return FILTER_PRESETS[key] ?? null;
}

export function getActiveFilter(player) {
  const stored = player?.getData?.('activeFilter');
  if (stored && FILTER_PRESETS[stored]) return stored;

  const filters = player?.filterManager?.filters;
  if (!filters) return 'off';
  if (filters.nightcore) return 'nightcore';
  if (filters.vaporwave) return 'vaporwave';
  if (filters.karaoke) return 'karaoke';
  if (filters.rotation) return '8d';
  if (filters.lowPass) return 'lowpass';
  if (Array.isArray(player?.filterManager?.equalizerBands) && player.filterManager.equalizerBands.some((b) => b && b.gain !== 0)) {
    return 'bassboost';
  }
  return 'off';
}

export async function applyFilterPreset(player, presetName) {
  const preset = getFilterPreset(presetName);
  if (!preset) {
    throw new Error(`Unknown audio filter preset: ${presetName}`);
  }

  const fm = player?.filterManager;
  if (!fm) {
    throw new Error('Player filter manager is unavailable.');
  }

  // 2.11.3 resetFilters re-applies the stored equalizer bands.
  if (fm.equalizerBands.some(band => band?.gain)) await fm.clearEQ();
  await fm.resetFilters();
  player.setData?.('activeFilter', 'off');

  switch (preset.id) {
    case 'off':
      break;
    case 'bassboost':
      await fm.setEQ(preset.payload.equalizer.map((band) => ({ ...band })));
      break;
    case 'nightcore': {
      const { speed, pitch, rate } = preset.payload.timescale;
      await fm.toggleNightcore(speed, pitch, rate);
      break;
    }
    case 'vaporwave': {
      const { speed, pitch, rate } = preset.payload.timescale;
      await fm.toggleVaporwave(speed, pitch, rate);
      break;
    }
    case 'karaoke': {
      const { level, monoLevel, filterBand, filterWidth } = preset.payload.karaoke;
      await fm.toggleKaraoke(level, monoLevel, filterBand, filterWidth);
      break;
    }
    case '8d':
      await fm.toggleRotation(preset.payload.rotation.rotationHz);
      break;
    case 'lowpass':
      await fm.toggleLowPass(preset.payload.lowPass.smoothing);
      break;
  }

  player.setData?.('activeFilter', preset.id);
  return preset;
}
