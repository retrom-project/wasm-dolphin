// SPDX-License-Identifier: GPL-2.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLASSIC_BUTTONS,
  STANDARD_GAMEPAD_TO_CLASSIC,
  STANDARD_GAMEPAD_TO_WII_NUNCHUK,
  STANDARD_GAMEPAD_TO_WII_SIDEWAYS,
  WIIMOTE_BUTTONS,
  WIIMOTE_STATE_SLOT_COUNT,
  WII_CONTROLLER_MODES,
  bindWiiInput,
  defaultWiimoteState,
  mergeWiiPadAndKeyboard,
  readWiimoteStateSnapshot,
  sampleStandardGamepadWii,
  writeWiimoteStateSnapshot,
} from './wii-input.mjs';

test('standard gamepad Wii mappings are strictly 1:1 with no duplicate targets', () => {
  for (const map of [
    STANDARD_GAMEPAD_TO_WII_NUNCHUK,
    STANDARD_GAMEPAD_TO_WII_SIDEWAYS,
    STANDARD_GAMEPAD_TO_CLASSIC,
  ]) {
    const targets = Object.values(map);
    assert.equal(new Set(targets).size, targets.length);
  }
});

test('sampleStandardGamepadWii and mergeWiiPadAndKeyboard cover Nunchuk, Sideways, and Classic modes', () => {
  const buttons = Array.from({ length: 16 }, () => ({ pressed: false, value: 0 }));
  buttons[0] = { pressed: true, value: 1 };
  buttons[4] = { pressed: true, value: 1 };
  buttons[5] = { pressed: true, value: 1 };
  buttons[9] = { pressed: true, value: 1 };

  const nunchuk = sampleStandardGamepadWii(
    { connected: true, mapping: 'standard', buttons, axes: [1, -1, 0, 0] },
    'wiimote-nunchuk',
    { x: 0.5, y: -0.25, visible: true }
  );
  assert.equal(nunchuk.mode, WII_CONTROLLER_MODES['wiimote-nunchuk']);
  assert.equal(Boolean(nunchuk.buttons & WIIMOTE_BUTTONS.A), true);
  assert.equal(Boolean(nunchuk.buttons & WIIMOTE_BUTTONS.NUNCHUK_C), true);
  assert.equal(Boolean(nunchuk.buttons & WIIMOTE_BUTTONS.SHAKE), true);
  assert.equal(Boolean(nunchuk.buttons & WIIMOTE_BUTTONS.PLUS), true);
  assert.equal(nunchuk.nunchukX, 0xe0);
  assert.equal(nunchuk.nunchukY, 0xe0);
  assert.equal(nunchuk.irX, 2048);
  assert.equal(nunchuk.irY, -1024);

  const sideways = sampleStandardGamepadWii(
    { connected: true, mapping: 'standard', buttons, axes: [-0.8, 0.8, 0, 0] },
    'wiimote-sideways'
  );
  assert.equal(sideways.mode, WII_CONTROLLER_MODES['wiimote-sideways']);
  assert.equal(Boolean(sideways.buttons & WIIMOTE_BUTTONS.TWO), true);
  assert.equal(Boolean(sideways.buttons & WIIMOTE_BUTTONS.SHAKE), true);
  assert.equal(Boolean(sideways.buttons & WIIMOTE_BUTTONS.LEFT), true);
  assert.equal(Boolean(sideways.buttons & WIIMOTE_BUTTONS.DOWN), true);
  assert.equal(sideways.nunchukX, 0x80);
  assert.equal(sideways.nunchukY, 0x80);

  const sidewaysKeys = mergeWiiPadAndKeyboard(defaultWiimoteState('wiimote-sideways'), new Set(['KeyW', 'KeyD']));
  assert.equal(Boolean(sidewaysKeys.buttons & WIIMOTE_BUTTONS.UP), true);
  assert.equal(Boolean(sidewaysKeys.buttons & WIIMOTE_BUTTONS.RIGHT), true);

  const classic = sampleStandardGamepadWii(
    { connected: true, mapping: 'standard', buttons, axes: [1, -1, -1, 1] },
    'classic'
  );
  assert.equal(classic.mode, WII_CONTROLLER_MODES.classic);
  assert.equal(Boolean(classic.extButtons & CLASSIC_BUTTONS.A), true);
  assert.equal(Boolean(classic.extButtons & CLASSIC_BUTTONS.L), true);
  assert.equal(Boolean(classic.extButtons & CLASSIC_BUTTONS.R), true);
  assert.equal(classic.classicLT, 31);
  assert.equal(classic.classicRT, 31);
  assert.equal(classic.classicLX, 56);
  assert.equal(classic.classicLY, 56);
  assert.equal(classic.classicRX, 4);
  assert.equal(classic.classicRY, 4);

  const classicZlOnlyButtons = Array.from({ length: 16 }, () => ({ pressed: false, value: 0 }));
  classicZlOnlyButtons[6] = { pressed: true, value: 1 };
  const classicZlOnly = sampleStandardGamepadWii(
    { connected: true, mapping: 'standard', buttons: classicZlOnlyButtons, axes: [0, 0, 0, 0] },
    'classic'
  );
  assert.equal(Boolean(classicZlOnly.extButtons & CLASSIC_BUTTONS.ZL), true);
  assert.equal(classicZlOnly.classicLT, 0);

  const dualMotion = sampleStandardGamepadWii(
    { connected: true, mapping: 'standard', buttons, axes: [-1, -1, 1, 1] },
    'wiimote-nunchuk-motion'
  );
  assert.equal(dualMotion.mode, WII_CONTROLLER_MODES['wiimote-nunchuk-motion']);
  assert.equal(dualMotion.nunchukX, 0x80);
  assert.equal(dualMotion.nunchukY, 0x80);
  assert.equal(dualMotion.nunchukTiltX, -4096);
  assert.equal(dualMotion.nunchukTiltY, 4096);
  assert.equal(dualMotion.wiimoteTiltX, 4096);
  assert.equal(dualMotion.wiimoteTiltY, -4096);

  const dualMotionKeys = mergeWiiPadAndKeyboard(
    defaultWiimoteState('wiimote-nunchuk-motion'),
    new Set(['KeyW', 'KeyD', 'KeyK', 'KeyJ'])
  );
  assert.equal(dualMotionKeys.nunchukTiltX, 4096);
  assert.equal(dualMotionKeys.nunchukTiltY, 4096);
  assert.equal(dualMotionKeys.wiimoteTiltX, -4096);
  assert.equal(dualMotionKeys.wiimoteTiltY, -4096);

  const motionPlus = sampleStandardGamepadWii(
    { connected: true, mapping: 'standard', buttons, axes: [1, -1, -1, -1] },
    'wiimote-motionplus-nunchuk'
  );
  assert.equal(motionPlus.mode, WII_CONTROLLER_MODES['wiimote-motionplus-nunchuk']);
  assert.equal(motionPlus.nunchukX, 0xe0);
  assert.equal(motionPlus.nunchukY, 0xe0);
  assert.equal(motionPlus.wiimoteTiltX, -4096);
  assert.equal(motionPlus.wiimoteTiltY, 4096);

  const motionPlusSolo = sampleStandardGamepadWii(
    { connected: true, mapping: 'standard', buttons, axes: [-0.8, 0.8, 1, -1] },
    'wiimote-motionplus'
  );
  assert.equal(motionPlusSolo.mode, WII_CONTROLLER_MODES['wiimote-motionplus']);
  assert.equal(Boolean(motionPlusSolo.buttons & WIIMOTE_BUTTONS.LEFT), true);
  assert.equal(Boolean(motionPlusSolo.buttons & WIIMOTE_BUTTONS.DOWN), true);
  assert.equal(motionPlusSolo.nunchukX, 0x80);
  assert.equal(motionPlusSolo.nunchukY, 0x80);
  assert.equal(motionPlusSolo.wiimoteTiltX, 4096);
  assert.equal(motionPlusSolo.wiimoteTiltY, 4096);

  const motionPlusSoloKeys = mergeWiiPadAndKeyboard(
    defaultWiimoteState('wiimote-motionplus'),
    new Set(['KeyW', 'KeyD', 'KeyJ', 'KeyK'])
  );
  assert.equal(Boolean(motionPlusSoloKeys.buttons & WIIMOTE_BUTTONS.UP), true);
  assert.equal(Boolean(motionPlusSoloKeys.buttons & WIIMOTE_BUTTONS.RIGHT), true);
  assert.equal(motionPlusSoloKeys.wiimoteTiltX, -4096);
  assert.equal(motionPlusSoloKeys.wiimoteTiltY, -4096);

  const merged = mergeWiiPadAndKeyboard(defaultWiimoteState('wiimote-nunchuk'), new Set(['KeyX', 'Space', 'KeyW']));
  assert.equal(Boolean(merged.buttons & WIIMOTE_BUTTONS.A), true);
  assert.equal(Boolean(merged.buttons & WIIMOTE_BUTTONS.SHAKE), true);
  assert.equal(merged.nunchukY, 0xe0);
});

test('wiimote SAB snapshot round-trips cleanly', () => {
  const sab = new SharedArrayBuffer(WIIMOTE_STATE_SLOT_COUNT * Int32Array.BYTES_PER_ELEMENT);
  const view = new Int32Array(sab);
  const expected = {
    ...defaultWiimoteState('wiimote-nunchuk-motion'),
    buttons: WIIMOTE_BUTTONS.A | WIIMOTE_BUTTONS.PLUS,
    irX: -1234,
    irY: 2345,
    nunchukX: 0x30,
    nunchukY: 0xd0,
    wiimoteTiltX: 2048,
    wiimoteTiltY: -4096,
    nunchukTiltX: -1024,
    nunchukTiltY: 3072,
    generation: 7,
  };
  writeWiimoteStateSnapshot(view, expected);
  assert.deepEqual(readWiimoteStateSnapshot(view), expected);
});

test('bindWiiInput sends initial mode, tracks pointer IR and releases on pause/blur/stop', () => {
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
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 450 }),
    addEventListener: (t, fn) => canvasListeners.set(t, fn),
    removeEventListener: (t) => canvasListeners.delete(t),
  };
  const handle = bindWiiInput((s) => sent.push({ ...s }), canvas, win, 'wiimote-nunchuk');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].mode, WII_CONTROLLER_MODES['wiimote-nunchuk']);

  canvasListeners.get('pointerdown')({ clientX: 600, clientY: 112.5, button: 0 });
  rafCb();
  assert.equal(Boolean(sent.at(-1).buttons & WIIMOTE_BUTTONS.A), true);
  assert.equal(sent.at(-1).irX, 2048);
  assert.equal(sent.at(-1).irY, 2048);

  handle.pause();
  assert.equal(sent.at(-1).buttons, 0);

  handle.resume();
  listeners.get('keydown')({ code: 'Enter', preventDefault() {} });
  rafCb();
  assert.equal(Boolean(sent.at(-1).buttons & WIIMOTE_BUTTONS.PLUS), true);

  listeners.get('blur')();
  assert.equal(sent.at(-1).buttons, 0);

  handle.stop();
  assert.equal(listeners.size, 0);
  assert.equal(docListeners.size, 0);
  assert.equal(canvasListeners.size, 0);
});
