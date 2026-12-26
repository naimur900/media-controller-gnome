// SPDX-License-Identifier: GPL-2.0-or-later
/* spectrumBars.js: the ten bars in the top panel. Heights are set outright,
 * a few times a second: easing them would repaint the panel on every frame. */

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {boxOrientation} from './compat.js';
import {BAR_COUNT, BAR_MIN, barHeight} from './spectrum.js';

export const SpectrumBars = GObject.registerClass(
class SpectrumBars extends St.BoxLayout {
    _init() {
        super._init({
            style_class: 'mc-spectrum',
            ...boxOrientation(Clutter.Orientation.HORIZONTAL),
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });

        this._bars = [];
        for (let i = 0; i < BAR_COUNT; i++) {
            const bar = new St.Widget({
                style_class: 'mc-spectrum-bar',
                y_align: Clutter.ActorAlign.END,
                y_expand: true,
                height: BAR_MIN,
            });
            this._bars.push(bar);
            this.add_child(bar);
        }
    }

    setLevels(levels) {
        for (let i = 0; i < BAR_COUNT; i++) {
            const level = Number.isFinite(levels?.[i]) ? levels[i] : 0;
            const height = barHeight(level);
            if (this._bars[i].height !== height)
                this._bars[i].height = height;
        }
    }

    flatten() {
        this.setLevels(null);
    }
});
