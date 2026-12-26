// SPDX-License-Identifier: GPL-2.0-or-later
/* spectrum.js: ten frequency bands for the panel bars.
 *
 * GJS cannot unpack the GStreamer spectrum element's magnitude list, so
 * spectrumTap.js hands this PCM and the transform lives here, where it can
 * be tested without the shell. Bands run logarithmically from 40 Hz, so a
 * kick lands on the left and cymbals on the right. */

export const BAR_COUNT = 10;

/* The panel row is this tall (stylesheet). Bars grow inside it, in whole
 * pixels, so the row never changes height. */
export const BAR_MIN = 2;
export const BAR_MAX = 16;

export const FFT_SIZE = 1024;
export const SAMPLE_RATE = 22050;

/* Below this, a band draws as silence. A full-scale sine is 0 dB. */
export const THRESHOLD_DB = -55;

/* How far a falling bar moves toward the new level on one update. A rise
 * happens on the update that contains the hit, so a beat is not smeared. */
export const RELEASE = 0.45;

const MIN_HZ = 40;
const MAX_HZ = 10000;

/* Half-open bin ranges, one per bar, skipping bin 0 (DC). */
export function bandRanges() {
    const binHz = SAMPLE_RATE / FFT_SIZE;
    const maxHz = Math.min(MAX_HZ, SAMPLE_RATE / 2);
    const ranges = [];
    for (let i = 0; i < BAR_COUNT; i++) {
        const low = MIN_HZ * Math.pow(maxHz / MIN_HZ, i / BAR_COUNT);
        const high = MIN_HZ * Math.pow(maxHz / MIN_HZ, (i + 1) / BAR_COUNT);
        const start = Math.max(1, Math.floor(low / binHz));
        const end = Math.min(
            FFT_SIZE / 2,
            Math.max(start + 1, Math.ceil(high / binHz)));
        ranges.push([start, end]);
    }
    return ranges;
}

function hannWindow(size) {
    const window = new Float32Array(size);
    for (let i = 0; i < size; i++)
        window[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (size - 1)));
    return window;
}

/* A sine at one bin would otherwise leak into every bar. */
const WINDOW = hannWindow(FFT_SIZE);
const RANGES = bandRanges();

/* Real radix-2 FFT. Returns magnitudes for bins 0 .. n/2. */
function magnitudes(frame) {
    const n = frame.length;
    const re = new Float32Array(n);
    const im = new Float32Array(n);
    for (let i = 0; i < n; i++)
        re[i] = frame[i] * WINDOW[i];

    for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;
        while (j & bit) {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if (i < j) {
            const swap = re[i];
            re[i] = re[j];
            re[j] = swap;
        }
    }

    for (let len = 2; len <= n; len <<= 1) {
        const half = len >> 1;
        const angle = -2 * Math.PI / len;
        const stepRe = Math.cos(angle);
        const stepIm = Math.sin(angle);
        for (let i = 0; i < n; i += len) {
            let wRe = 1;
            let wIm = 0;
            for (let k = 0; k < half; k++) {
                const even = i + k;
                const odd = even + half;
                const vRe = re[odd] * wRe - im[odd] * wIm;
                const vIm = re[odd] * wIm + im[odd] * wRe;
                re[odd] = re[even] - vRe;
                im[odd] = im[even] - vIm;
                re[even] += vRe;
                im[even] += vIm;
                const nextRe = wRe * stepRe - wIm * stepIm;
                wIm = wRe * stepIm + wIm * stepRe;
                wRe = nextRe;
            }
        }
    }

    const bins = n >> 1;
    const out = new Float32Array(bins);
    for (let i = 0; i < bins; i++)
        out[i] = Math.hypot(re[i], im[i]);
    return out;
}

/* Levels in 0..1 for one FFT_SIZE frame, before smoothing. A full-scale
 * sine centered on a bin is about 1. */
export function levelsFromFrame(frame) {
    const mags = magnitudes(frame);
    /* Hann's coherent gain is 1/2, so a full-scale sine peaks near n/4. */
    const ref = FFT_SIZE / 4;
    const levels = new Array(BAR_COUNT);
    for (let i = 0; i < BAR_COUNT; i++) {
        const [start, end] = RANGES[i];
        let peak = 0;
        for (let bin = start; bin < end; bin++)
            peak = Math.max(peak, mags[bin]);
        const db = 20 * Math.log10(peak / ref + 1e-8);
        const unit = (db - THRESHOLD_DB) / -THRESHOLD_DB;
        levels[i] = Math.max(0, Math.min(1, unit));
    }
    return levels;
}

export function smoothLevels(previous, next) {
    const out = new Array(BAR_COUNT);
    for (let i = 0; i < BAR_COUNT; i++) {
        const before = previous?.[i] ?? 0;
        const after = next?.[i] ?? 0;
        out[i] = after >= before ? after : before + (after - before) * RELEASE;
    }
    return out;
}

export function barHeight(level) {
    if (!Number.isFinite(level))
        return BAR_MIN;
    const clamped = Math.max(0, Math.min(1, level));
    return Math.round(BAR_MIN + clamped * (BAR_MAX - BAR_MIN));
}

/* Keeps the last FFT_SIZE samples and smooths band levels across pushes.
 * `push` returns null until a whole frame has arrived. */
export class Analyzer {
    constructor() {
        this._frame = new Float32Array(FFT_SIZE);
        this._filled = 0;
        this._levels = new Array(BAR_COUNT).fill(0);
    }

    reset() {
        this._filled = 0;
        this._levels.fill(0);
    }

    push(samples) {
        this._append(samples);
        if (this._filled < FFT_SIZE)
            return null;
        const next = levelsFromFrame(this._frame);
        this._levels = smoothLevels(this._levels, next);
        return this._levels;
    }

    _append(samples) {
        const have = this._filled;
        const total = have + samples.length;
        if (total < FFT_SIZE) {
            this._frame.set(samples, have);
            this._filled = total;
            return;
        }

        const next = new Float32Array(FFT_SIZE);
        const drop = total - FFT_SIZE;
        if (drop >= have) {
            next.set(samples.subarray(samples.length - FFT_SIZE));
        } else {
            next.set(this._frame.subarray(drop, have), 0);
            next.set(samples, have - drop);
        }
        this._frame = next;
        this._filled = FFT_SIZE;
    }
}
