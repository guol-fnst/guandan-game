let audioCtx: AudioContext | undefined;
const STORAGE_KEY = 'guandan-sound';

export function isSoundEnabled(): boolean {
  try { return localStorage.getItem(STORAGE_KEY) !== '0'; } catch { return true; }
}

export function setSoundEnabled(enabled: boolean) {
  try { localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0'); } catch { /* Storage is optional. */ }
}

/** Browsers only start audio after a user gesture; call from pointer/key listeners. */
export function unlockSound() {
  try {
    audioCtx ??= new AudioContext();
    void audioCtx.resume().catch(() => {});
  } catch { /* The game stays playable without audio. */ }
}

interface ToneSpec {
  frequency: number;
  delay: number;
  duration: number;
  type?: OscillatorType;
  gain?: number;
  slideTo?: number;
}

function playTones(tones: ToneSpec[]) {
  if (!isSoundEnabled()) return;
  if (!audioCtx || audioCtx.state !== 'running') return;
  const base = audioCtx.currentTime;
  for (const tone of tones) {
    const start = base + tone.delay;
    const oscillator = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    oscillator.type = tone.type || 'sine';
    oscillator.frequency.setValueAtTime(tone.frequency, start);
    if (tone.slideTo) {
      oscillator.frequency.exponentialRampToValueAtTime(tone.slideTo, start + tone.duration);
    }
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(tone.gain ?? 0.12, start + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.001, start + tone.duration);
    oscillator.connect(gain);
    gain.connect(audioCtx.destination);
    oscillator.start(start);
    oscillator.stop(start + tone.duration + 0.02);
  }
}

/** Soft two-note chime when the turn passes to the local player. */
export function playYourTurn() {
  playTones([
    { frequency: 523.25, delay: 0, duration: 0.14 },
    { frequency: 783.99, delay: 0.15, duration: 0.18 },
  ]);
}

/** Short tick whenever cards hit the table. */
export function playCardPlaced() {
  playTones([{ frequency: 880, delay: 0, duration: 0.07, type: 'triangle', gain: 0.08 }]);
}

/** Low sweep for bombs and flush straights. */
export function playBomb() {
  playTones([
    { frequency: 300, delay: 0, duration: 0.35, type: 'sawtooth', gain: 0.16, slideTo: 90 },
    { frequency: 62, delay: 0.02, duration: 0.3, gain: 0.2 },
  ]);
}

/** Deeper sweep for the four-joker bomb. */
export function playKingBomb() {
  playTones([
    { frequency: 220, delay: 0, duration: 0.5, type: 'sawtooth', gain: 0.18, slideTo: 55 },
    { frequency: 48, delay: 0.02, duration: 0.45, gain: 0.22 },
  ]);
}

/** Table sound for a played pattern: bombs get the sweep, everything else a tick. */
export function playPatternSound(patternType: string) {
  if (patternType === 'king_bomb') return playKingBomb();
  if (patternType.startsWith('bomb') || patternType === 'flush_straight') return playBomb();
  playCardPlaced();
}

/** Ascending arpeggio when the local player's team wins the round. */
export function playWin() {
  playTones([523.25, 659.25, 783.99, 1046.5].map((frequency, index) => ({
    frequency, delay: index * 0.13, duration: 0.16, gain: 0.14,
  })));
}

/** Descending motif when the local player's team loses the round. */
export function playLose() {
  playTones([
    { frequency: 392, delay: 0, duration: 0.2 },
    { frequency: 311.13, delay: 0.2, duration: 0.32, gain: 0.1 },
  ]);
}

/** Double beep when a player reports their remaining card count. */
export function playReport() {
  playTones([
    { frequency: 660, delay: 0, duration: 0.14 },
    { frequency: 880, delay: 0.17, duration: 0.14 },
  ]);
}
