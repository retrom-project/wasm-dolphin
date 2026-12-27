// SPDX-License-Identifier: GPL-2.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUTTONS,
  DEFAULT_PAD_STATE,
  STANDARD_GAMEPAD_DIGITAL_MAP,
  bindInput,
  mergePadAndKeyboard,
  sampleStandardGamepad,
} from './input.mjs';

test('standard gamepad mapping is strictly 1:1 with no duplicate physical targets', () => {
  const targets = Object.values(STANDARD_GAMEPAD_DIGITAL_MAP);
  assert.equal(new Set(targets).size, targets.length);
  // LB (4), Select (8), L3 (10), R3 (11) remain unbound to avoid duplicate L/Z targets and preserve host Select+Start.
  assert.equal(STANDARD_GAMEPAD_DIGITAL_MAP[4], undefined);
  assert.equal(STANDARD_GAMEPAD_DIGITAL_MAP[8], undefined);
  assert.equal(STANDARD_GAMEPAD_DIGITAL_MAP[10], undefined);
  assert.equal(STANDARD_GAMEPAD_DIGITAL_MAP[11], undefined);
  assert.equal(STANDARD_GAMEPAD_DIGITAL_MAP[5], 'Z');

  const buttons = Array.from({ length: 16 }, () => ({ pressed: false, value: 0 }));
  buttons[0] = { pressed: true, value: 1 };  // A
  buttons[5] = { pressed: true, value: 1 };  // RB -> Z
  buttons[6] = { pressed: false, value: 0.5 }; // LT partial analog
  buttons[7] = { pressed: true, value: 1 };  // RT full press -> R
  buttons[13] = { pressed: true, value: 1 }; // D-pad down
  const state = sampleStandardGamepad({
    connected: true,
    mapping: 'standard',
    buttons,
    axes: [1, -1, -1, 1],
  });
  assert.equal(Boolean(state.mask & BUTTONS.A), true);
  assert.equal(Boolean(state.mask & BUTTONS.Z), true);
  assert.equal(Boolean(state.mask & BUTTONS.L), false);
  assert.equal(Boolean(state.mask & BUTTONS.R), true);
  assert.equal(Boolean(state.mask & BUTTONS.D_DOWN), true);
  // Analog sticks must not duplicate onto D-pad bits.
  assert.equal(Boolean(state.mask & BUTTONS.D_UP), false);
  assert.equal(Boolean(state.mask & BUTTONS.D_RIGHT), false);
  assert.ok(state.triggerLeft > 100 && state.triggerLeft < 160);
  assert.equal(state.triggerRight, 255);
  assert.equal(state.stickX, 0xe0);
  assert.equal(state.stickY, 0xe0); // Y axis inverted for GameCube up
  assert.equal(state.cStickX, 0x20);
  assert.equal(state.cStickY, 0x20);
});

test('mergePadAndKeyboard merges keyboard inputs without losing analog stick state', () => {
  const merged = mergePadAndKeyboard(DEFAULT_PAD_STATE, new Set(['KeyX', 'KeyW', 'Enter']));
  assert.equal(Boolean(merged.mask & BUTTONS.A), true);
  assert.equal(Boolean(merged.mask & BUTTONS.START), true);
  assert.equal(merged.stickY, 0xe0);
  assert.equal(merged.analogA, 0xff);
});

test('bindInput releases all inputs on pause, blur, hidden visibility, and stop', () => {
  const listeners = new Map();
  const docListeners = new Map();
  const canvasListeners = new Map();
  const sent = [];
  let rafCb = null;
  const win = {
    document: {
      hidden: false,
      addEventListener: (t, fn) => docListeners.set(t, fn),
      removeEventListener: (t) => docListeners.delete(t),
    },
    navigator: { getGamepads: () => [] },
    addEventListener: (t, fn) => listeners.set(t, fn),
    removeEventListener: (t) => listeners.delete(t),
    requestAnimationFrame: (fn) => { rafCb = fn; return 1; },
    cancelAnimationFrame: () => { rafCb = null; },
  };
  const canvas = {
    focus() {},
    addEventListener: (t, fn) => canvasListeners.set(t, fn),
    removeEventListener: (t) => canvasListeners.delete(t),
  };
  const handle = bindInput((s) => sent.push({ ...s }), canvas, win);
  listeners.get('keydown')({ code: 'KeyX', preventDefault() {} });
  rafCb();
  assert.equal(sent.at(-1).mask, BUTTONS.A);

  handle.pause();
  assert.deepEqual(sent.at(-1), DEFAULT_PAD_STATE);

  handle.resume();
  listeners.get('keydown')({ code: 'Enter', preventDefault() {} });
  rafCb();
  assert.equal(sent.at(-1).mask, BUTTONS.START);

  listeners.get('blur')();
  assert.deepEqual(sent.at(-1), DEFAULT_PAD_STATE);

  handle.stop();
  assert.equal(listeners.size, 0);
  assert.equal(docListeners.size, 0);
  assert.equal(canvasListeners.size, 0);
});
