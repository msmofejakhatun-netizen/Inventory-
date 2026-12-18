export type ScannerSoundVolume = 'LOW' | 'MEDIUM' | 'HIGH';
export type ScannerSoundOutcome = 'SUCCESS' | 'WARNING' | 'ERROR';

export interface ScannerSoundPreferences {
  enabled: boolean;
  volume: ScannerSoundVolume;
}

const STORAGE_KEY_ENABLED = 'stoqo_scanner_sound_enabled_v1';
const STORAGE_KEY_VOLUME = 'stoqo_scanner_sound_volume_v1';

export const SCANNER_VOLUME_LEVELS: ReadonlyArray<{
  value: ScannerSoundVolume;
  label: string;
  gain: number;
}> = [
  { value: 'LOW', label: 'Low', gain: 0.08 },
  { value: 'MEDIUM', label: 'Medium', gain: 0.22 },
  { value: 'HIGH', label: 'High', gain: 0.42 },
];

export const SCANNER_VOLUME_GAIN: Record<ScannerSoundVolume, number> = {
  LOW: 0.08,
  MEDIUM: 0.22,
  HIGH: 0.42,
};

interface ToneSegment {
  frequency: number;
  startOffsetSec: number;
  durationSec: number;
  type: OscillatorType;
  gainScale?: number;
}

/**
 * Distinct non-blocking synthesized tone patterns (zero external audio URLs or network calls).
 */
export const SCANNER_SOUND_PATTERNS: Record<ScannerSoundOutcome, ReadonlyArray<ToneSegment>> = {
  // Single crisp high-pitched POS beep for successful barcode scan
  SUCCESS: [
    { frequency: 1280, startOffsetSec: 0, durationSec: 0.095, type: 'sine', gainScale: 1.0 },
  ],
  // Two-tone attention chime for warnings (insufficient stock, item already queued, limit reached)
  WARNING: [
    { frequency: 660, startOffsetSec: 0, durationSec: 0.09, type: 'triangle', gainScale: 0.95 },
    { frequency: 480, startOffsetSec: 0.13, durationSec: 0.11, type: 'triangle', gainScale: 0.95 },
  ],
  // Distinct low double-buzz for invalid, unrecognized, or inactive barcodes
  ERROR: [
    { frequency: 280, startOffsetSec: 0, durationSec: 0.11, type: 'sawtooth', gainScale: 0.62 },
    { frequency: 210, startOffsetSec: 0.145, durationSec: 0.14, type: 'sawtooth', gainScale: 0.62 },
  ],
};

let sharedAudioContext: AudioContext | null = null;
let audioUnlockedOnce = false;
let lastPlayedSignature = '';
let lastPlayedAtMs = 0;

function getAudioContextConstructor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return win.AudioContext || win.webkitAudioContext || null;
}

function getOrCreateAudioContext(): AudioContext | null {
  const AudioCtx = getAudioContextConstructor();
  if (!AudioCtx) return null;

  if (sharedAudioContext && sharedAudioContext.state === 'closed') {
    sharedAudioContext = null;
  }

  if (!sharedAudioContext) {
    try {
      sharedAudioContext = new AudioCtx();
    } catch {
      return null;
    }
  }
  return sharedAudioContext;
}

export function loadScannerSoundPreferences(): ScannerSoundPreferences {
  const defaults: ScannerSoundPreferences = {
    enabled: true,
    volume: 'MEDIUM',
  };
  if (typeof window === 'undefined') return defaults;

  try {
    const rawEnabled = window.localStorage.getItem(STORAGE_KEY_ENABLED);
    const rawVolume = window.localStorage.getItem(STORAGE_KEY_VOLUME);
    const enabled = rawEnabled === null ? true : rawEnabled === 'true';
    const volume: ScannerSoundVolume =
      rawVolume === 'LOW' || rawVolume === 'MEDIUM' || rawVolume === 'HIGH'
        ? rawVolume
        : 'MEDIUM';
    return { enabled, volume };
  } catch {
    return defaults;
  }
}

export function saveScannerSoundPreferences(prefs: ScannerSoundPreferences): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY_ENABLED, String(Boolean(prefs.enabled)));
    window.localStorage.setItem(STORAGE_KEY_VOLUME, prefs.volume);
  } catch {
    // Ignore storage quota / privacy mode restrictions
  }
}

/**
 * Unlocks/resumes the shared AudioContext synchronously inside a user interaction
 * (click, tap, or key press) so Android Chrome and desktop browsers allow instant
 * beep playback during subsequent camera barcode recognition events.
 */
export function unlockScannerAudio(): boolean {
  const ctx = getOrCreateAudioContext();
  if (!ctx) return false;

  try {
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      const resumeResult = ctx.resume();
      if (resumeResult && typeof resumeResult.catch === 'function') {
        resumeResult.catch(() => {});
      }
    }

    if (!audioUnlockedOnce && typeof ctx.createBuffer === 'function' && typeof ctx.createBufferSource === 'function') {
      // Tiny silent buffer reliably unlocks audio output on mobile WebKit/Chromium
      const buffer = ctx.createBuffer(1, 1, 22050);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start(0);
      audioUnlockedOnce = true;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns true if the given sound playback should proceed (suppressing accidental
 * duplicate beeps within `dedupeMs` for the same barcode/outcome).
 */
export function shouldPlayScannerBeep(params: {
  signature: string;
  nowMs: number;
  lastSignature: string;
  lastAtMs: number;
  dedupeMs?: number;
}): boolean {
  const dedupeMs = params.dedupeMs ?? 350;
  if (!params.signature) return true;
  if (params.signature === params.lastSignature && params.nowMs - params.lastAtMs < dedupeMs) {
    return false;
  }
  return true;
}

export function resetScannerBeepDedupeForTests(): void {
  lastPlayedSignature = '';
  lastPlayedAtMs = 0;
}

/**
 * Plays an immediate synthesized scanner tone without blocking barcode scanning.
 * Returns `true` if audio playback was scheduled, or `false` if muted, deduped, or unavailable.
 */
export function playScannerTone(
  outcome: ScannerSoundOutcome,
  options?: {
    enabled?: boolean;
    volume?: ScannerSoundVolume;
    dedupeKey?: string;
    dedupeMs?: number;
    bypassDedupe?: boolean;
  }
): boolean {
  const prefs = loadScannerSoundPreferences();
  const enabled = options?.enabled ?? prefs.enabled;
  if (!enabled) return false;

  const volume = options?.volume ?? prefs.volume;
  const baseGain = SCANNER_VOLUME_GAIN[volume] ?? SCANNER_VOLUME_GAIN.MEDIUM;
  const signature = options?.dedupeKey ? `${outcome}::${options.dedupeKey}` : outcome;
  const nowMs = Date.now();

  if (
    !options?.bypassDedupe &&
    !shouldPlayScannerBeep({
      signature,
      nowMs,
      lastSignature: lastPlayedSignature,
      lastAtMs: lastPlayedAtMs,
      dedupeMs: options?.dedupeMs ?? 280,
    })
  ) {
    return false;
  }

  const ctx = getOrCreateAudioContext();
  if (!ctx) return false;

  try {
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      const resumeResult = ctx.resume();
      if (resumeResult && typeof resumeResult.catch === 'function') {
        resumeResult.catch(() => {});
      }
    }

    const pattern = SCANNER_SOUND_PATTERNS[outcome] || SCANNER_SOUND_PATTERNS.SUCCESS;
    const baseTime = ctx.currentTime + 0.005;

    for (const seg of pattern) {
      const osc = ctx.createOscillator();
      const gainNode = ctx.createGain();
      const startTime = baseTime + seg.startOffsetSec;
      const peakGain = Math.max(0.01, Math.min(0.6, baseGain * (seg.gainScale ?? 1)));
      const endTime = startTime + seg.durationSec;

      osc.type = seg.type;
      osc.frequency.setValueAtTime(seg.frequency, startTime);

      // Smooth 6ms attack & exponential decay to eliminate speaker clicks/pops
      gainNode.gain.setValueAtTime(0.0001, startTime);
      gainNode.gain.linearRampToValueAtTime(peakGain, startTime + 0.006);
      gainNode.gain.exponentialRampToValueAtTime(0.0001, endTime);

      osc.connect(gainNode);
      gainNode.connect(ctx.destination);

      osc.start(startTime);
      osc.stop(endTime + 0.015);

      osc.onended = () => {
        try {
          osc.disconnect();
          gainNode.disconnect();
        } catch {
          // ignore cleanup failures
        }
      };
    }

    lastPlayedSignature = signature;
    lastPlayedAtMs = nowMs;
    return true;
  } catch {
    return false;
  }
}
