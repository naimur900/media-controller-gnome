// SPDX-License-Identifier: GPL-2.0-or-later
/* spectrumTap.js: listens to the default output's monitor and reports band
 * levels. The device is always `<sink>.monitor`, so a microphone is never
 * opened. The pipeline runs only while the panel asks for it. */

import Gst from 'gi://Gst';
import GstApp from 'gi://GstApp';
import GLib from 'gi://GLib';

import {Analyzer, BAR_COUNT, SAMPLE_RATE} from './spectrum.js';

/* Matches the resampled chunk size closely enough that a poll usually finds
 * one fresh buffer, without redrawing the panel every frame. */
const INTERVAL_MS = 40;

/* PulseAudio units are microseconds. Short buffers keep the bars close to
 * the beat; the output itself may be running much faster and is resampled. */
const LATENCY_US = 40000;
const BUFFER_US = 80000;

let gstReady = false;

function ensureGst() {
    if (gstReady)
        return;
    Gst.init(null);
    gstReady = true;
}

function mustMake(factory, name) {
    const element = Gst.ElementFactory.make(factory, name);
    if (!element)
        throw new Error(`${factory} is not available`);
    return element;
}

export function monitorDevice(sinkName) {
    if (!sinkName)
        return null;
    return sinkName.endsWith('.monitor') ? sinkName : `${sinkName}.monitor`;
}

/* PipeWire opens some other source when the requested name does not exist,
 * and that source can be a microphone. An empty name means the pipeline has
 * not negotiated yet. */
export function openedDeviceIs(requested, opened) {
    if (!opened)
        return true;
    return opened === requested;
}

export function copyFloats(bytes) {
    const n = bytes.byteLength >> 2;
    const out = new Float32Array(n);
    if (n === 0)
        return out;
    if ((bytes.byteOffset & 3) === 0) {
        out.set(new Float32Array(bytes.buffer, bytes.byteOffset, n));
        return out;
    }
    const aligned = new Uint8Array(n * 4);
    aligned.set(bytes.subarray(0, n * 4));
    out.set(new Float32Array(aligned.buffer));
    return out;
}

/* The newest buffer waiting on an appsink, or null. Copies the samples
 * out before the buffer is unmapped. */
export function readLatest(appsink) {
    let sample = appsink.try_pull_sample(0);
    if (!sample)
        return null;
    for (;;) {
        const newer = appsink.try_pull_sample(0);
        if (!newer)
            break;
        sample = newer;
    }

    const buffer = sample.get_buffer();
    const mapped = buffer.map(Gst.MapFlags.READ);
    if (!mapped?.[0] || !mapped[1]?.data) {
        if (mapped?.[1])
            buffer.unmap(mapped[1]);
        return null;
    }
    try {
        return copyFloats(mapped[1].data);
    } finally {
        buffer.unmap(mapped[1]);
    }
}

export function makeMonitorPipeline(device) {
    ensureGst();
    const src = mustMake('pulsesrc', 'src');
    src.set_property('device', device);
    src.set_property('client-name', 'Media Controls');
    src.set_property('latency-time', LATENCY_US);
    src.set_property('buffer-time', BUFFER_US);

    const convert = mustMake('audioconvert', 'convert');
    const resample = mustMake('audioresample', 'resample');
    const caps = mustMake('capsfilter', 'caps');
    caps.set_property('caps', Gst.Caps.from_string(
        `audio/x-raw,format=F32LE,channels=1,rate=${SAMPLE_RATE}`));
    const appsink = mustMake('appsink', 'sink');
    if (!(appsink instanceof GstApp.AppSink))
        throw new Error('appsink is not available');
    appsink.set_property('emit-signals', false);
    appsink.set_property('max-buffers', 1);
    appsink.set_property('drop', true);
    appsink.set_property('sync', false);

    const pipeline = new Gst.Pipeline();
    const elements = [src, convert, resample, caps, appsink];
    for (const element of elements)
        pipeline.add(element);
    for (let i = 0; i < elements.length - 1; i++) {
        if (!elements[i].link(elements[i + 1]))
            throw new Error(`could not link ${elements[i].name}`);
    }
    return {pipeline, appsink, src};
}

export class SpectrumTap {
    constructor(onLevels) {
        this._onLevels = onLevels;
        this._analyzer = new Analyzer();
        this._sinkName = null;
        this._wanted = false;
        this._runningDevice = null;
        this._failedDevice = null;
        this._pipeline = null;
        this._appsink = null;
        this._src = null;
        this._bus = null;
        this._busId = 0;
        this._busWatch = false;
        this._pollId = 0;
        this._inPoll = false;
        this._warned = false;
    }

    setSinkName(name) {
        const next = name || null;
        if (next === this._sinkName)
            return;
        this._sinkName = next;
        this._warned = false;
        this._failedDevice = null;
        this._sync();
    }

    setActive(active) {
        if (active === this._wanted)
            return;
        this._wanted = active;
        this._sync();
    }

    destroy() {
        this._wanted = false;
        this._stop();
        this._onLevels = null;
    }

    _sync() {
        const device = monitorDevice(this._sinkName);
        if (!this._wanted || !device) {
            this._failedDevice = null;
            this._warned = false;
            this._stop();
            return;
        }
        if (device === this._failedDevice)
            return;
        if (device === this._runningDevice && this._pipeline)
            return;
        this._start(device);
    }

    _start(device) {
        this._stop();
        try {
            const built = makeMonitorPipeline(device);
            this._pipeline = built.pipeline;
            this._appsink = built.appsink;
            this._src = built.src;
            this._watchBus(built.pipeline);
            const ret = built.pipeline.set_state(Gst.State.PLAYING);
            /* A bad device can fail through the bus before set_state returns,
             * and that handler has already torn the pipeline down. */
            if (this._pipeline !== built.pipeline)
                return;
            if (ret === Gst.StateChangeReturn.FAILURE)
                throw new Error(`could not listen to ${device}`);
            this._runningDevice = device;
            this._analyzer.reset();
            this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, INTERVAL_MS,
                () => this._poll());
        } catch (e) {
            this._failedDevice = device;
            this._fail(e);
        }
    }

    _watchBus(pipeline) {
        const bus = pipeline.get_bus();
        bus.add_signal_watch();
        this._bus = bus;
        this._busWatch = true;
        this._busId = bus.connect('message', (_bus, message) => {
            if (message.type !== Gst.MessageType.ERROR || this._pipeline !== pipeline)
                return;
            let text = 'spectrum pipeline failed';
            try {
                const [error] = message.parse_error();
                text = error.message;
            } catch (e) {
                text = e.message;
            }
            this._failedDevice = this._runningDevice;
            this._fail(new Error(text));
        });
    }

    _openedDevice() {
        try {
            return this._src?.current_device || '';
        } catch (e) {
            return '';
        }
    }

    _poll() {
        this._inPoll = true;
        try {
            const opened = this._openedDevice();
            if (!openedDeviceIs(this._runningDevice, opened)) {
                this._failedDevice = this._runningDevice;
                this._fail(new Error(`opened ${opened} instead of ${this._runningDevice}`));
            } else {
                const samples = readLatest(this._appsink);
                if (samples) {
                    const levels = this._analyzer.push(samples);
                    if (levels)
                        this._onLevels?.(levels);
                }
            }
        } catch (e) {
            this._failedDevice = this._runningDevice;
            this._fail(e);
        } finally {
            this._inPoll = false;
        }
        return this._pollId ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE;
    }

    _fail(error) {
        const device = this._failedDevice || this._runningDevice;
        this._stop();
        if (device)
            this._failedDevice = device;
        if (!this._warned) {
            this._warned = true;
            console.warn(`media-controls: spectrum: ${error.message}`);
        }
        this._onLevels?.(new Array(BAR_COUNT).fill(0));
    }

    /* Removing the timeout from inside its own callback is left to the
     * callback, which returns REMOVE once `_pollId` is cleared. */
    _stop() {
        const pollId = this._pollId;
        this._pollId = 0;
        if (pollId && !this._inPoll)
            GLib.Source.remove(pollId);

        const pipeline = this._pipeline;
        const bus = this._bus;
        this._pipeline = null;
        this._appsink = null;
        this._src = null;
        this._bus = null;
        this._runningDevice = null;
        if (bus) {
            if (this._busId) {
                bus.disconnect(this._busId);
                this._busId = 0;
            }
            if (this._busWatch) {
                bus.remove_signal_watch();
                this._busWatch = false;
            }
        }
        pipeline?.set_state(Gst.State.NULL);
    }
}
