// SPDX-License-Identifier: GPL-3.0-or-later
//
// Installed as /etc/firefox/defaults/pref/buttery-smooth.js (spec §8).
//
// Buttery-Smooth's smooth output reaches apps as touchpad (finger) scrolling,
// and Firefox stretches the page past its top and bottom edges for touchpad
// scrolling ("elastic overscroll"). Only Firefox knows where a page ends, so
// it is turned off here. This is a default, not a lock: anyone can turn it
// back on in about:config.
pref("apz.overscroll.enabled", false);
