// Generates the Desk's two call sounds from plain sine waves, so there is nothing to license:
//
//   public/ringback.wav  what a caller hears until the call is answered: the standard North American
//                        ringback, 440 Hz and 480 Hz together, 2 s on and 4 s off (one 6 s loop).
//   public/ringtone.wav  what rings on an incoming call: a short two-note chime and a pause, looped.
//
// Both are 8-bit mono PCM at a low sample rate, which is plenty for tones and keeps the files small.
// Run `node apps/web/scripts/make-call-tones.mjs` after changing a tone; commit the two .wav files.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const RATE = 11_025;
/** Fade in and out of every tone, so the loop never clicks. */
const FADE_S = 0.02;

/** A buffer of `seconds` of silence, in floats from -1 to 1. */
const silence = (seconds) => new Float32Array(Math.round(seconds * RATE));

/** Adds a sine of each frequency to `buffer` from `startS`, `lengthS` long, at `level` in all. */
function addTone(buffer, startS, lengthS, freqs, level) {
  const from = Math.round(startS * RATE);
  const length = Math.round(lengthS * RATE);
  const fade = Math.round(FADE_S * RATE);
  for (let i = 0; i < length && from + i < buffer.length; i += 1) {
    const edge = Math.min(1, i / fade, (length - 1 - i) / fade);
    let sample = 0;
    for (const freq of freqs) sample += Math.sin((2 * Math.PI * freq * i) / RATE);
    buffer[from + i] += (sample / freqs.length) * level * edge;
  }
}

/** A mono 8-bit PCM WAV: a 44-byte header, then one unsigned byte per sample. */
function wav(buffer) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + buffer.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE, 28); // bytes per second: one byte per sample
  header.writeUInt16LE(1, 32); // block align
  header.writeUInt16LE(8, 34); // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(buffer.length, 40);
  const data = Buffer.alloc(buffer.length);
  for (let i = 0; i < buffer.length; i += 1) {
    const clipped = Math.max(-1, Math.min(1, buffer[i]));
    data[i] = Math.round(128 + clipped * 127);
  }
  return Buffer.concat([header, data]);
}

// Ringback: 440 + 480 Hz for 2 s, then 4 s of quiet.
const ringback = silence(6);
addTone(ringback, 0, 2, [440, 480], 0.5);

// Ringtone: two soft chimes (A5 then E5, a descending fifth) and a pause, 3 s in all.
const ringtone = silence(3);
addTone(ringtone, 0, 0.35, [880], 0.45);
addTone(ringtone, 0.4, 0.35, [659.25], 0.45);
addTone(ringtone, 1, 0.35, [880], 0.45);
addTone(ringtone, 1.4, 0.35, [659.25], 0.45);

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(join(OUT_DIR, 'ringback.wav'), wav(ringback));
writeFileSync(join(OUT_DIR, 'ringtone.wav'), wav(ringtone));
process.stdout.write('Wrote public/ringback.wav and public/ringtone.wav\n');
