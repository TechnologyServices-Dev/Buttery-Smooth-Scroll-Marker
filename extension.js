// SPDX-License-Identifier: GPL-3.0-or-later
//
// Buttery-Smooth GNOME Shell extension (spec §7).
//
// Connects to the Buttery-Smooth service's output socket and turns the
// velocity it sends into frame-synced finger scrolling, which apps apply
// pixel for pixel. Protocol (spec §4.7.1), UTF-8 lines:
//   service → extension:  "hello 1", then "start" | "v <vx> <vy>" | "stop"
//   extension → service:  "output 1", and "end <reason>" when GNOME Shell's
//                         own UI takes the pointer while scroll mode is on
// Velocities are px/s in page terms: +x scrolls right, +y scrolls down.
//
// GNOME Shell UI that takes the pointer (Alt+Tab switcher, Activities
// overview, top-bar menus, lock screen) would receive our scroll events: the
// switcher, for one, moves a step per ~10 px and spins wildly. So when such a
// grab starts during scroll mode we ask the service to end scroll mode (as
// Windows ends autoscroll on Alt+Tab), and never send scroll events while a
// grab is active.
//
// While scroll mode is on, the origin marker (the Buttery-Smooth icon) sits
// at the frozen pointer, as on Windows, and the pointer itself is hidden.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

const RUN_DIR = '/run';
const SOCKET_DIR_NAME = 'buttery-smooth';
const SOCKET_NAME = 'output.sock';
const SOCKET_DIR = `${RUN_DIR}/${SOCKET_DIR_NAME}`;
const SOCKET_PATH = `${SOCKET_DIR}/${SOCKET_NAME}`;
const PROTOCOL_VERSION = '1';

// Deltas reach apps as Wayland axis values in wl_fixed (1/256 px), 1:1 with
// what we send. Sending whole multiples of 1/256 and carrying the rest means
// very slow speeds still move, in tiny steps, instead of rounding to nothing.
const QUANTUM = 1 / 256;
const MAX_FRAME_US = 50_000;     // after a stall, don't jump more than 50 ms worth
const MAX_SPEED = 100_000;       // px/s, same limit as the service's config
const STOP_DELAY_MS = 250;       // quiet time before ending the gesture: no fling
const RECONNECT_DELAY_MS = 1000; // one retry after a dropped connection
// Marker size in device pixels on a 1080-line screen; it grows with the
// screen's real pixel height (64 on 2160 lines), so it looks about the same
// size on every screen whatever its resolution and scale setting.
const MARKER_BASE_PX = 32;
const MARKER_BASE_HEIGHT = 1080;
const MARKER_FILE_SIZES = [16, 32, 64, 128, 256];  // icons/buttery-smooth-<N>.png

/** True while GNOME Shell UI holds a grab (Alt+Tab, overview, menu, lock screen). */
function shellHasPointer() {
    return global.stage.get_grab_actor() !== null;
}

/** Frame-synced finger scrolling through a Clutter virtual pointer. */
class SmoothScroller {
    constructor() {
        const seat = Clutter.get_default_backend().get_default_seat();
        this._device = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        this._vx = 0;
        this._vy = 0;
        this._restX = 0;   // px not yet sent
        this._restY = 0;
        this._lastUs = 0;
        this._inGesture = false;
        this._finishId = 0;

        // Attached to the stage, the timeline runs on the display's frame
        // clock: one callback per frame while playing, none while stopped.
        this._timeline = new Clutter.Timeline({
            actor: global.stage,
            duration: 1000,
            repeat_count: -1,
        });
        this._timeline.connect('new-frame', () => this._onFrame());
    }

    setVelocity(vx, vy) {
        const clamp = v => (Number.isFinite(v) ? Math.max(-MAX_SPEED, Math.min(MAX_SPEED, v)) : 0);
        this._vx = clamp(vx);
        this._vy = clamp(vy);

        if (this._vx !== 0 || this._vy !== 0) {
            this._cancelFinish();
            if (!this._timeline.is_playing()) {
                this._lastUs = GLib.get_monotonic_time();
                this._timeline.start();
            }
            this._inGesture = true;
        } else if (this._timeline.is_playing()) {
            this._timeline.stop();
            this._restX = this._restY = 0;
            this._scheduleFinish();
        }
    }

    _onFrame() {
        const now = GLib.get_monotonic_time();
        const dtUs = Math.min(now - this._lastUs, MAX_FRAME_US);
        this._lastUs = now;
        if (dtUs <= 0 || shellHasPointer())
            return;   // never scroll GNOME Shell's own UI

        const dt = dtUs / 1e6;
        this._restX += this._vx * dt;
        this._restY += this._vy * dt;
        const sendX = Math.trunc(this._restX / QUANTUM) * QUANTUM;
        const sendY = Math.trunc(this._restY / QUANTUM) * QUANTUM;
        if (sendX === 0 && sendY === 0)
            return;
        this._restX -= sendX;
        this._restY -= sendY;
        this._device.notify_scroll_continuous(
            now, sendX, sendY, Clutter.ScrollSource.FINGER, Clutter.ScrollFinishFlags.NONE);
    }

    // Apps start a kinetic fling at the end of a finger scroll, from the
    // speed just before it. Ending the gesture only after a quiet pause
    // makes that speed 0, so the page stops dead.
    _scheduleFinish() {
        this._cancelFinish();
        this._finishId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, STOP_DELAY_MS, () => {
            this._finishId = 0;
            this._finish();
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelFinish() {
        if (this._finishId) {
            GLib.source_remove(this._finishId);
            this._finishId = 0;
        }
    }

    _finish() {
        if (!this._inGesture)
            return;
        this._inGesture = false;
        this._device.notify_scroll_continuous(
            GLib.get_monotonic_time(), 0, 0, Clutter.ScrollSource.FINGER,
            Clutter.ScrollFinishFlags.HORIZONTAL | Clutter.ScrollFinishFlags.VERTICAL);
    }

    destroy() {
        this._timeline.stop();
        this._cancelFinish();
        this._finish();
        this._timeline = null;
        this._device = null;
    }
}

/**
 * The origin marker: the Buttery-Smooth icon at the frozen pointer, with the
 * pointer itself hidden (spec §7). Every way scroll mode ends calls hide().
 */
class Marker {
    constructor(dir) {
        this._iconsDir = dir.get_child('icons');
        this._icon = null;
        this._cursorTracker = global.backend.get_cursor_tracker();
        this._seat = Clutter.get_default_backend().get_default_seat();
        this._cursorHidden = false;
    }

    show() {
        this.hide();
        const [x, y] = global.get_pointer();
        const monitor = global.display.get_current_monitor();
        const scale = global.display.get_monitor_scale(monitor);
        // St's own scale: 1 when GNOME lays monitors out in logical pixels
        // (fractional scaling, Ubuntu's default); the integer scale otherwise,
        // in which case monitor geometry is already in device pixels.
        const themeScale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const deviceHeight = global.display.get_monitor_geometry(monitor).height * scale / themeScale;
        const devicePx = Math.round(MARKER_BASE_PX * Math.max(1, deviceHeight / MARKER_BASE_HEIGHT));
        // Sharpest file: the smallest one with at least that many pixels.
        const size = MARKER_FILE_SIZES.find(n => n >= devicePx) ?? MARKER_FILE_SIZES.at(-1);
        const iconSize = Math.max(1, Math.round(devicePx / scale));   // St units
        this._icon = new St.Icon({
            gicon: new Gio.FileIcon({file: this._iconsDir.get_child(`buttery-smooth-${size}.png`)}),
            icon_size: iconSize,
            // Not reactive: never picked, so it can't take scroll events or
            // clicks from the window underneath.
            reactive: false,
            can_focus: false,
            track_hover: false,
        });
        const half = iconSize * themeScale / 2;   // in stage coordinates
        this._icon.set_position(Math.round(x - half), Math.round(y - half));
        Main.layoutManager.uiGroup.add_child(this._icon);   // last child: above everything
        // Fullscreen apps (video, games) may bypass compositing; this keeps
        // the marker visible over them while it's shown.
        global.compositor.disable_unredirect();
        // Hide the pointer. Counted, like GNOME Shell's own magnifier and
        // lock screen use it, so we never fight them over visibility.
        // A hidden pointer normally loses its focus on the window below it,
        // and scroll events without a focus go nowhere; inhibiting unfocus
        // first keeps the window focused, so our scrolling still reaches it.
        this._seat.inhibit_unfocus();
        this._cursorTracker.inhibit_cursor_visibility();
        this._cursorHidden = true;
    }

    hide() {
        if (this._cursorHidden) {
            this._cursorHidden = false;
            this._cursorTracker.uninhibit_cursor_visibility();
            this._seat.uninhibit_unfocus();
        }
        if (!this._icon)
            return;
        this._icon.destroy();
        this._icon = null;
        global.compositor.enable_unredirect();
    }
}

/** The connection to the service's output socket (spec §4.7.1, §7). */
class ServiceLink {
    constructor(scroller, marker) {
        this._scroller = scroller;
        this._marker = marker;
        this._cancellable = new Gio.Cancellable();
        this._conn = null;
        this._input = null;
        this._connecting = false;
        this._runMonitor = null;
        this._dirMonitor = null;
        this._retryId = 0;
        this._warnedVersion = false;
        this._scrollMode = false;  // between "start" and "stop"
        this._ended = false;       // we asked the service to end this scroll mode

        this._watch();
        this._connect();
    }

    // ---- finding the socket without polling ------------------------------

    _watch() {
        if (!this._runMonitor) {
            this._runMonitor = Gio.File.new_for_path(RUN_DIR)
                .monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
            this._runMonitor.connect('changed', (_m, file, other, type) => {
                if (!this._names(file, other).includes(SOCKET_DIR_NAME))
                    return;
                if (type === Gio.FileMonitorEvent.DELETED || type === Gio.FileMonitorEvent.MOVED_OUT)
                    this._unwatchDir();
                else
                    this._watchDir();
            });
        }
        this._watchDir();
    }

    _watchDir() {
        if (this._dirMonitor || !GLib.file_test(SOCKET_DIR, GLib.FileTest.IS_DIR))
            return;
        this._dirMonitor = Gio.File.new_for_path(SOCKET_DIR)
            .monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
        this._dirMonitor.connect('changed', (_m, file, other, type) => {
            const appeared = [Gio.FileMonitorEvent.CREATED, Gio.FileMonitorEvent.MOVED_IN,
                Gio.FileMonitorEvent.RENAMED].includes(type);
            if (appeared && this._names(file, other).includes(SOCKET_NAME))
                this._connect();
        });
        this._connect();   // it may already be there
    }

    _unwatchDir() {
        this._dirMonitor?.cancel();
        this._dirMonitor = null;
    }

    _unwatch() {
        this._unwatchDir();
        this._runMonitor?.cancel();
        this._runMonitor = null;
    }

    _names(file, other) {
        return [file, other].filter(f => f).map(f => f.get_basename());
    }

    // ---- connection ------------------------------------------------------

    _connect() {
        if (this._conn || this._connecting || !GLib.file_test(SOCKET_PATH, GLib.FileTest.EXISTS))
            return;
        this._connecting = true;
        const client = new Gio.SocketClient();
        client.connect_async(Gio.UnixSocketAddress.new(SOCKET_PATH), this._cancellable,
            (c, res) => {
                this._connecting = false;
                let conn;
                try {
                    conn = c.connect_finish(res);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        this._watch();   // not accepting yet: wait for it to reappear
                    return;
                }
                this._conn = conn;
                this._input = new Gio.DataInputStream({
                    base_stream: conn.get_input_stream(),
                    close_base_stream: false,
                });
                this._unwatch();
                console.log('Buttery-Smooth: connected to the service');
                this._readLine();
            });
    }

    _readLine() {
        this._input.read_line_async(GLib.PRIORITY_DEFAULT, this._cancellable, (stream, res) => {
            let line;
            try {
                [line] = stream.read_line_finish_utf8(res);
            } catch (e) {
                if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    return;
                line = null;
            }
            if (line === null) {
                this._disconnected();
                return;
            }
            this._handle(line.trim());
            if (this._conn)
                this._readLine();
        });
    }

    _handle(line) {
        const parts = line.split(' ');
        switch (parts[0]) {
        case 'hello':
            if (parts[1] === PROTOCOL_VERSION) {
                this._send(`output ${PROTOCOL_VERSION}\n`);
            } else if (!this._warnedVersion) {
                this._warnedVersion = true;
                console.warn(`Buttery-Smooth: service speaks protocol ${parts[1]}, ` +
                    `this extension ${PROTOCOL_VERSION}; not scrolling`);
            }
            break;
        case 'start':
            this._scrollMode = true;
            this._ended = false;
            if (shellHasPointer())
                this.shellGrabbed(global.stage.get_grab_actor());
            else
                this._marker.show();
            break;
        case 'v':
            if (!this._ended)   // velocity already in flight when we sent "end"
                this._scroller.setVelocity(Number(parts[1]), Number(parts[2]));
            break;
        case 'stop':
            this._scrollMode = false;
            this._scroller.setVelocity(0, 0);
            this._marker.hide();
            break;
        // Unknown lines: ignored, so the protocol can grow.
        }
    }

    /** GNOME Shell UI took the pointer: stop at once and ask the service to end scroll mode. */
    shellGrabbed(actor) {
        if (!this._conn || !this._scrollMode || this._ended)
            return;
        this._ended = true;
        this._scroller.setVelocity(0, 0);
        this._marker.hide();
        const what = actor?.constructor?.name ?? 'unknown';
        this._send(`end GNOME Shell UI took the pointer (${what})\n`);
    }

    _send(text) {
        const bytes = new GLib.Bytes(new TextEncoder().encode(text));
        this._conn.get_output_stream().write_bytes_async(bytes, GLib.PRIORITY_DEFAULT,
            this._cancellable, (stream, res) => {
                try {
                    stream.write_bytes_finish(res);
                } catch {
                    // A broken connection also ends the read loop, which handles it.
                }
            });
    }

    _disconnected() {
        // Never keep scrolling without a live service (spec §4.10).
        this._scrollMode = false;
        this._scroller.setVelocity(0, 0);
        this._marker.hide();
        this._closeConnection();
        console.log('Buttery-Smooth: disconnected from the service');
        this._watch();
        // The socket may still be there (we were dropped, not the service):
        // that makes no inotify event, so retry once after a pause.
        this._retryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RECONNECT_DELAY_MS, () => {
            this._retryId = 0;
            this._connect();
            return GLib.SOURCE_REMOVE;
        });
    }

    _closeConnection() {
        this._input = null;
        if (this._conn) {
            this._conn.close_async(GLib.PRIORITY_DEFAULT, null, null);
            this._conn = null;
        }
    }

    destroy() {
        this._cancellable.cancel();
        if (this._retryId) {
            GLib.source_remove(this._retryId);
            this._retryId = 0;
        }
        this._unwatch();
        this._closeConnection();
    }
}

export default class ButterySmoothExtension extends Extension {
    enable() {
        this._scroller = new SmoothScroller();
        this._marker = new Marker(this.dir);
        this._link = new ServiceLink(this._scroller, this._marker);

        // Every GNOME Shell UI that takes the pointer (Main.pushModal and
        // friends) goes through Clutter.Stage.grab(); there is no signal for it.
        const link = this._link;
        this._injections = new InjectionManager();
        this._injections.overrideMethod(Clutter.Stage.prototype, 'grab', original =>
            function (actor) {
                const grab = original.call(this, actor);
                link.shellGrabbed(actor);
                return grab;
            });
    }

    disable() {
        this._injections?.clear();
        this._injections = null;
        this._link?.destroy();
        this._link = null;
        this._marker?.hide();
        this._marker = null;
        this._scroller?.destroy();
        this._scroller = null;
    }
}
