// SPDX-License-Identifier: GPL-2.0-or-later

export const WII_CONTROLLER_MODES = Object.freeze({
  disabled: 0,
  'wiimote-nunchuk': 1,
  wiimote: 2,
  'wiimote-sideways': 3,
  classic: 4,
  'wiimote-motionplus-nunchuk': 5,
  'wiimote-nunchuk-motion': 6,
  'wiimote-motionplus': 7,
});

export const WIIMOTE_BUTTONS = Object.freeze({
  A: 1 << 0,
  B: 1 << 1,
  ONE: 1 << 2,
  TWO: 1 << 3,
  MINUS: 1 << 4,
  PLUS: 1 << 5,
  HOME: 1 << 6,
  UP: 1 << 7,
  DOWN: 1 << 8,
  LEFT: 1 << 9,
  RIGHT: 1 << 10,
  SHAKE: 1 << 11,
  NUNCHUK_C: 1 << 12,
  NUNCHUK_Z: 1 << 13,
  NUNCHUK_SHAKE: 1 << 14,
});

export const CLASSIC_BUTTONS = Object.freeze({
  A: 1 << 0,
  B: 1 << 1,
  X: 1 << 2,
  Y: 1 << 3,
  L: 1 << 4,
  R: 1 << 5,
  ZL: 1 << 6,
  ZR: 1 << 7,
  MINUS: 1 << 8,
  PLUS: 1 << 9,
  HOME: 1 << 10,
  UP: 1 << 11,
  DOWN: 1 << 12,
  LEFT: 1 << 13,
  RIGHT: 1 << 14,
});

export const WIIMOTE_STATE_SLOT_COUNT = 20;
export const WIIMOTE_STATE_SEQUENCE_SLOT = 19;

export function defaultWiimoteState(modeName = 'wiimote-nunchuk') {
  const mode = WII_CONTROLLER_MODES[modeName] ?? WII_CONTROLLER_MODES['wiimote-nunchuk'];
  return {
    mode,
    buttons: 0,
    irX: 0,
    irY: 0,
    irVisible: mode === WII_CONTROLLER_MODES.classic ? 0 : 1,
    nunchukX: 0x80,
    nunchukY: 0x80,
    extButtons: 0,
    classicLX: 32,
    classicLY: 32,
    classicRX: 16,
    classicRY: 16,
    classicLT: 0,
    classicRT: 0,
    wiimoteTiltX: 0,
    wiimoteTiltY: 0,
    nunchukTiltX: 0,
    nunchukTiltY: 0,
    generation: 0,
  };
}

export function writeWiimoteStateSnapshot(view, state) {
  if (!(view instanceof Int32Array) || view.length < WIIMOTE_STATE_SLOT_COUNT) {
    throw new TypeError(`wiimote state transport requires ${WIIMOTE_STATE_SLOT_COUNT} Int32 slots`);
  }
  const prev = Atomics.load(view, WIIMOTE_STATE_SEQUENCE_SLOT) >>> 0;
  const writeSeq = ((prev + 1) | 1) >>> 0;
  Atomics.store(view, WIIMOTE_STATE_SEQUENCE_SLOT, writeSeq | 0);
  Atomics.store(view, 0, state.mode | 0);
  Atomics.store(view, 1, state.buttons | 0);
  Atomics.store(view, 2, state.irX | 0);
  Atomics.store(view, 3, state.irY | 0);
  Atomics.store(view, 4, state.irVisible ? 1 : 0);
  Atomics.store(view, 5, state.nunchukX | 0);
  Atomics.store(view, 6, state.nunchukY | 0);
  Atomics.store(view, 7, state.extButtons | 0);
  Atomics.store(view, 8, state.classicLX | 0);
  Atomics.store(view, 9, state.classicLY | 0);
  Atomics.store(view, 10, state.classicRX | 0);
  Atomics.store(view, 11, state.classicRY | 0);
  Atomics.store(view, 12, state.classicLT | 0);
  Atomics.store(view, 13, state.classicRT | 0);
  Atomics.store(view, 14, state.wiimoteTiltX | 0);
  Atomics.store(view, 15, state.wiimoteTiltY | 0);
  Atomics.store(view, 16, state.nunchukTiltX | 0);
  Atomics.store(view, 17, state.nunchukTiltY | 0);
  Atomics.store(view, 18, state.generation | 0);
  Atomics.store(view, WIIMOTE_STATE_SEQUENCE_SLOT, (writeSeq + 1) | 0);
}

export function readWiimoteStateSnapshot(view) {
  if (!(view instanceof Int32Array) || view.length < WIIMOTE_STATE_SLOT_COUNT) {
    return null;
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const seqBefore = Atomics.load(view, WIIMOTE_STATE_SEQUENCE_SLOT) >>> 0;
    if (seqBefore & 1) {
      return null;
    }
    const snapshot = {
      mode: Atomics.load(view, 0) | 0,
      buttons: Atomics.load(view, 1) >>> 0,
      irX: Atomics.load(view, 2) | 0,
      irY: Atomics.load(view, 3) | 0,
      irVisible: Atomics.load(view, 4) | 0,
      nunchukX: Atomics.load(view, 5) | 0,
      nunchukY: Atomics.load(view, 6) | 0,
      extButtons: Atomics.load(view, 7) >>> 0,
      classicLX: Atomics.load(view, 8) | 0,
      classicLY: Atomics.load(view, 9) | 0,
      classicRX: Atomics.load(view, 10) | 0,
      classicRY: Atomics.load(view, 11) | 0,
      classicLT: Atomics.load(view, 12) | 0,
      classicRT: Atomics.load(view, 13) | 0,
      wiimoteTiltX: Atomics.load(view, 14) | 0,
      wiimoteTiltY: Atomics.load(view, 15) | 0,
      nunchukTiltX: Atomics.load(view, 16) | 0,
      nunchukTiltY: Atomics.load(view, 17) | 0,
      generation: Atomics.load(view, 18) >>> 0,
    };
    const seqAfter = Atomics.load(view, WIIMOTE_STATE_SEQUENCE_SLOT) >>> 0;
    if (seqBefore === seqAfter && !(seqAfter & 1)) {
      return snapshot;
    }
  }
  return null;
}

// Strictly 1:1 W3C Standard Gamepad button index -> single Wii Remote target.
export const STANDARD_GAMEPAD_TO_WII_NUNCHUK = Object.freeze({
  0: 'A',
  1: 'B',
  2: 'ONE',
  3: 'TWO',
  4: 'NUNCHUK_C',
  5: 'SHAKE',
  6: 'NUNCHUK_Z',
  7: 'NUNCHUK_SHAKE',
  8: 'MINUS',
  9: 'PLUS',
  12: 'UP',
  13: 'DOWN',
  14: 'LEFT',
  15: 'RIGHT',
});

export const STANDARD_GAMEPAD_TO_WII_SIDEWAYS = Object.freeze({
  0: 'TWO',
  1: 'ONE',
  2: 'A',
  3: 'B',
  5: 'SHAKE',
  8: 'MINUS',
  9: 'PLUS',
  12: 'UP',
  13: 'DOWN',
  14: 'LEFT',
  15: 'RIGHT',
});

export const STANDARD_GAMEPAD_TO_CLASSIC = Object.freeze({
  0: 'A',
  1: 'B',
  2: 'X',
  3: 'Y',
  4: 'L',
  5: 'R',
  6: 'ZL',
  7: 'ZR',
  8: 'MINUS',
  9: 'PLUS',
  12: 'UP',
  13: 'DOWN',
  14: 'LEFT',
  15: 'RIGHT',
});

export const KEYBOARD_TO_WII = Object.freeze({
  KeyX: 'A',
  KeyZ: 'B',
  KeyV: 'ONE',
  Digit1: 'ONE',
  KeyB: 'TWO',
  Digit2: 'TWO',
  Backspace: 'MINUS',
  Minus: 'MINUS',
  Enter: 'PLUS',
  NumpadEnter: 'PLUS',
  Equal: 'PLUS',
  KeyH: 'HOME',
  ArrowUp: 'UP',
  ArrowDown: 'DOWN',
  ArrowLeft: 'LEFT',
  ArrowRight: 'RIGHT',
  Space: 'SHAKE',
  KeyQ: 'NUNCHUK_C',
  KeyE: 'NUNCHUK_Z',
  KeyR: 'NUNCHUK_SHAKE',
});

export const KEYBOARD_TO_CLASSIC = Object.freeze({
  KeyX: 'A',
  KeyZ: 'B',
  KeyV: 'X',
  KeyB: 'Y',
  KeyQ: 'L',
  KeyE: 'R',
  KeyC: 'ZL',
  KeyF: 'ZR',
  Backspace: 'MINUS',
  Enter: 'PLUS',
  NumpadEnter: 'PLUS',
  KeyH: 'HOME',
  ArrowUp: 'UP',
  ArrowDown: 'DOWN',
  ArrowLeft: 'LEFT',
  ArrowRight: 'RIGHT',
});

const ANALOG_DEADZONE = 0.18;
const IR_STICK_STEP_Q12 = 110;

function scaleAxis(axis, invert) {
  if (!Number.isFinite(axis)) {
    return 0;
  }
  const mag = Math.abs(axis);
  if (mag < ANALOG_DEADZONE) {
    return 0;
  }
  const scaled = ((mag - ANALOG_DEADZONE) / (1 - ANALOG_DEADZONE)) * Math.sign(axis);
  return invert ? -scaled : scaled;
}

function axisToByte(axis, invert, center, radius, max) {
  const oriented = scaleAxis(axis, invert);
  return Math.max(0, Math.min(max, Math.round(center + oriented * radius)));
}

export function sampleStandardGamepadWii(pad, modeName = 'wiimote-nunchuk', irCursor = { x: 0, y: 0, visible: true }) {
  const state = defaultWiimoteState(modeName);
  state.irX = Math.max(-4096, Math.min(4096, Math.round(irCursor.x * 4096)));
  state.irY = Math.max(-4096, Math.min(4096, Math.round(irCursor.y * 4096)));
  state.irVisible = irCursor.visible ? 1 : 0;

  if (!pad) {
    return state;
  }

  const [lx = 0, ly = 0, rx = 0, ry = 0] = pad.axes ?? [];
  if (state.mode === WII_CONTROLLER_MODES.classic) {
    for (const [idxStr, name] of Object.entries(STANDARD_GAMEPAD_TO_CLASSIC)) {
      if (pad.buttons?.[Number(idxStr)]?.pressed) {
        state.extButtons = (state.extButtons | CLASSIC_BUTTONS[name]) >>> 0;
      }
    }
    state.classicLX = axisToByte(lx, false, 32, 24, 63);
    state.classicLY = axisToByte(ly, true, 32, 24, 63);
    state.classicRX = axisToByte(rx, false, 16, 12, 31);
    state.classicRY = axisToByte(ry, true, 16, 12, 31);
    const lPressed = Boolean(state.extButtons & CLASSIC_BUTTONS.L);
    const rPressed = Boolean(state.extButtons & CLASSIC_BUTTONS.R);
    state.classicLT = lPressed ? 31 : 0;
    state.classicRT = rPressed ? 31 : 0;
    return state;
  }

  const map = state.mode === WII_CONTROLLER_MODES['wiimote-sideways']
    ? STANDARD_GAMEPAD_TO_WII_SIDEWAYS
    : STANDARD_GAMEPAD_TO_WII_NUNCHUK;
  for (const [idxStr, name] of Object.entries(map)) {
    if (pad.buttons?.[Number(idxStr)]?.pressed) {
      state.buttons = (state.buttons | WIIMOTE_BUTTONS[name]) >>> 0;
    }
  }
  if (state.mode === WII_CONTROLLER_MODES.wiimote || state.mode === WII_CONTROLLER_MODES['wiimote-sideways'] ||
      state.mode === WII_CONTROLLER_MODES['wiimote-motionplus']) {
    // D-pad-only Wii modes have no Nunchuk analog stick; mirror left stick to D-pad (same 0.4 threshold as Retrom standard joypads).
    if (lx < -0.4) state.buttons = (state.buttons | WIIMOTE_BUTTONS.LEFT) >>> 0;
    if (lx > 0.4) state.buttons = (state.buttons | WIIMOTE_BUTTONS.RIGHT) >>> 0;
    if (ly < -0.4) state.buttons = (state.buttons | WIIMOTE_BUTTONS.UP) >>> 0;
    if (ly > 0.4) state.buttons = (state.buttons | WIIMOTE_BUTTONS.DOWN) >>> 0;
    if (state.mode === WII_CONTROLLER_MODES['wiimote-motionplus']) {
      // Standalone MotionPlus: Right Stick drives Wiimote MotionPlus orientation/slash.
      state.wiimoteTiltX = Math.max(-4096, Math.min(4096, Math.round(scaleAxis(rx, false) * 4096)));
      state.wiimoteTiltY = Math.max(-4096, Math.min(4096, Math.round(scaleAxis(ry, true) * 4096)));
    }
  } else if (state.mode === WII_CONTROLLER_MODES['wiimote-nunchuk-motion']) {
    // Dual-stick 3D pose mode: Left Stick -> Nunchuk orientation, Right Stick -> Wiimote orientation.
    state.nunchukTiltX = Math.max(-4096, Math.min(4096, Math.round(scaleAxis(lx, false) * 4096)));
    state.nunchukTiltY = Math.max(-4096, Math.min(4096, Math.round(scaleAxis(ly, true) * 4096)));
    state.wiimoteTiltX = Math.max(-4096, Math.min(4096, Math.round(scaleAxis(rx, false) * 4096)));
    state.wiimoteTiltY = Math.max(-4096, Math.min(4096, Math.round(scaleAxis(ry, true) * 4096)));
  } else if (state.mode === WII_CONTROLLER_MODES['wiimote-motionplus-nunchuk']) {
    // MotionPlus + Nunchuk: Left Stick -> Nunchuk stick, Right Stick -> Wiimote MotionPlus orientation/slash.
    state.nunchukX = axisToByte(lx, false, 0x80, 0x60, 0xff);
    state.nunchukY = axisToByte(ly, true, 0x80, 0x60, 0xff);
    state.wiimoteTiltX = Math.max(-4096, Math.min(4096, Math.round(scaleAxis(rx, false) * 4096)));
    state.wiimoteTiltY = Math.max(-4096, Math.min(4096, Math.round(scaleAxis(ry, true) * 4096)));
  } else {
    state.nunchukX = axisToByte(lx, false, 0x80, 0x60, 0xff);
    state.nunchukY = axisToByte(ly, true, 0x80, 0x60, 0xff);
  }
  return state;
}

export function mergeWiiPadAndKeyboard(padState, pressedKeys, pointerDown = false) {
  const state = { ...padState };
  if (pointerDown && state.mode !== WII_CONTROLLER_MODES.classic) {
    state.buttons = (state.buttons | WIIMOTE_BUTTONS.A) >>> 0;
  }
  if (!pressedKeys || pressedKeys.size === 0) {
    return state;
  }

  if (state.mode === WII_CONTROLLER_MODES.classic) {
    for (const code of pressedKeys) {
      const btn = KEYBOARD_TO_CLASSIC[code];
      if (btn) {
        state.extButtons = (state.extButtons | CLASSIC_BUTTONS[btn]) >>> 0;
      }
    }
    const left = pressedKeys.has('KeyA');
    const right = pressedKeys.has('KeyD');
    const up = pressedKeys.has('KeyW');
    const down = pressedKeys.has('KeyS');
    if (left !== right) state.classicLX = right ? 56 : 8;
    if (up !== down) state.classicLY = up ? 56 : 8;
    const rLeft = pressedKeys.has('KeyJ');
    const rRight = pressedKeys.has('KeyL');
    const rUp = pressedKeys.has('KeyI');
    const rDown = pressedKeys.has('KeyK');
    if (rLeft !== rRight) state.classicRX = rRight ? 28 : 4;
    if (rUp !== rDown) state.classicRY = rUp ? 28 : 4;
    if (state.extButtons & CLASSIC_BUTTONS.L) state.classicLT = 31;
    if (state.extButtons & CLASSIC_BUTTONS.R) state.classicRT = 31;
    return state;
  }

  for (const code of pressedKeys) {
    const btn = KEYBOARD_TO_WII[code];
    if (btn) {
      state.buttons = (state.buttons | WIIMOTE_BUTTONS[btn]) >>> 0;
    }
  }
  const left = pressedKeys.has('KeyA');
  const right = pressedKeys.has('KeyD');
  const up = pressedKeys.has('KeyW');
  const down = pressedKeys.has('KeyS');
  const rLeft = pressedKeys.has('KeyJ');
  const rRight = pressedKeys.has('KeyL');
  const rUp = pressedKeys.has('KeyI');
  const rDown = pressedKeys.has('KeyK');
  if (state.mode === WII_CONTROLLER_MODES.wiimote || state.mode === WII_CONTROLLER_MODES['wiimote-sideways'] ||
      state.mode === WII_CONTROLLER_MODES['wiimote-motionplus']) {
    if (left && !right) state.buttons = (state.buttons | WIIMOTE_BUTTONS.LEFT) >>> 0;
    if (right && !left) state.buttons = (state.buttons | WIIMOTE_BUTTONS.RIGHT) >>> 0;
    if (up && !down) state.buttons = (state.buttons | WIIMOTE_BUTTONS.UP) >>> 0;
    if (down && !up) state.buttons = (state.buttons | WIIMOTE_BUTTONS.DOWN) >>> 0;
    if (state.mode === WII_CONTROLLER_MODES['wiimote-motionplus']) {
      if (rLeft !== rRight) state.wiimoteTiltX = rRight ? 4096 : -4096;
      if (rUp !== rDown) state.wiimoteTiltY = rUp ? 4096 : -4096;
    }
  } else if (state.mode === WII_CONTROLLER_MODES['wiimote-nunchuk-motion']) {
    if (left !== right) state.nunchukTiltX = right ? 4096 : -4096;
    if (up !== down) state.nunchukTiltY = up ? 4096 : -4096;
    if (rLeft !== rRight) state.wiimoteTiltX = rRight ? 4096 : -4096;
    if (rUp !== rDown) state.wiimoteTiltY = rUp ? 4096 : -4096;
  } else if (state.mode === WII_CONTROLLER_MODES['wiimote-motionplus-nunchuk']) {
    if (left !== right) state.nunchukX = right ? 0xe0 : 0x20;
    if (up !== down) state.nunchukY = up ? 0xe0 : 0x20;
    if (rLeft !== rRight) state.wiimoteTiltX = rRight ? 4096 : -4096;
    if (rUp !== rDown) state.wiimoteTiltY = rUp ? 4096 : -4096;
  } else {
    if (left !== right) state.nunchukX = right ? 0xe0 : 0x20;
    if (up !== down) state.nunchukY = up ? 0xe0 : 0x20;
  }
  return state;
}

function wiimoteStatesEqual(a, b) {
  return a.mode === b.mode &&
    a.buttons === b.buttons &&
    a.irX === b.irX &&
    a.irY === b.irY &&
    a.irVisible === b.irVisible &&
    a.nunchukX === b.nunchukX &&
    a.nunchukY === b.nunchukY &&
    a.extButtons === b.extButtons &&
    a.classicLX === b.classicLX &&
    a.classicLY === b.classicLY &&
    a.classicRX === b.classicRX &&
    a.classicRY === b.classicRY &&
    a.classicLT === b.classicLT &&
    a.classicRT === b.classicRT &&
    a.wiimoteTiltX === b.wiimoteTiltX &&
    a.wiimoteTiltY === b.wiimoteTiltY &&
    a.nunchukTiltX === b.nunchukTiltX &&
    a.nunchukTiltY === b.nunchukTiltY;
}

const TRACKED_KEYBOARD_CODES = new Set([
  ...Object.keys(KEYBOARD_TO_WII),
  ...Object.keys(KEYBOARD_TO_CLASSIC),
  'KeyW', 'KeyA', 'KeyS', 'KeyD',
  'KeyI', 'KeyJ', 'KeyK', 'KeyL',
]);

export function bindWiiInput(sendState, canvas, win, modeName = 'wiimote-nunchuk', onGesture) {
  let stopped = false;
  let paused = false;
  let focused = true;
  let rafId = 0;
  let pointerDown = false;
  const pressedKeys = new Set();
  const irCursor = { x: 0, y: 0, visible: true };
  let lastSent = defaultWiimoteState(modeName);
  // Push initial mode immediately so Wiimote 0 connects with the requested extension.
  sendState(lastSent);

  const emitIfChanged = (next) => {
    if (wiimoteStatesEqual(lastSent, next)) {
      return;
    }
    if (next.buttons !== 0 || next.extButtons !== 0 ||
        next.nunchukX !== 0x80 || next.nunchukY !== 0x80 ||
        next.wiimoteTiltX !== 0 || next.wiimoteTiltY !== 0 ||
        next.nunchukTiltX !== 0 || next.nunchukTiltY !== 0) {
      onGesture?.();
    }
    lastSent = { ...next };
    sendState(lastSent);
  };

  const releaseAll = () => {
    pressedKeys.clear();
    pointerDown = false;
    emitIfChanged({
      ...defaultWiimoteState(modeName),
      irX: lastSent.irX,
      irY: lastSent.irY,
      irVisible: lastSent.irVisible,
    });
  };

  const updateIrFromPointerEvent = (event) => {
    const rect = canvas.getBoundingClientRect?.();
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      return;
    }
    const nx = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    const ny = 1 - ((event.clientY - rect.top) / rect.height) * 2;
    irCursor.x = Math.max(-1, Math.min(1, nx));
    irCursor.y = Math.max(-1, Math.min(1, ny));
    irCursor.visible = true;
  };

  const tick = () => {
    if (stopped) {
      return;
    }
    const active = !paused && focused && !win.document.hidden;
    if (!active) {
      releaseAll();
    } else {
      const pads = [...(win.navigator.getGamepads?.() ?? [])]
        .filter((pad) => pad?.connected && pad.mapping === 'standard');
      const pad = pads[0] ?? null;
      const irStickActive = modeName !== 'classic' &&
        modeName !== 'wiimote-nunchuk-motion' &&
        modeName !== 'wiimote-motionplus-nunchuk' &&
        modeName !== 'wiimote-motionplus';
      if (pad && irStickActive) {
        const rx = scaleAxis(pad.axes?.[2] ?? 0, false);
        const ry = scaleAxis(pad.axes?.[3] ?? 0, true);
        if (rx !== 0 || ry !== 0) {
          irCursor.x = Math.max(-1, Math.min(1, irCursor.x + (rx * IR_STICK_STEP_Q12) / 4096));
          irCursor.y = Math.max(-1, Math.min(1, irCursor.y + (ry * IR_STICK_STEP_Q12) / 4096));
          irCursor.visible = true;
        }
      }
      if (irStickActive) {
        const ix = (pressedKeys.has('KeyL') ? 1 : 0) - (pressedKeys.has('KeyJ') ? 1 : 0);
        const iy = (pressedKeys.has('KeyI') ? 1 : 0) - (pressedKeys.has('KeyK') ? 1 : 0);
        if (ix !== 0 || iy !== 0) {
          irCursor.x = Math.max(-1, Math.min(1, irCursor.x + (ix * IR_STICK_STEP_Q12) / 4096));
          irCursor.y = Math.max(-1, Math.min(1, irCursor.y + (iy * IR_STICK_STEP_Q12) / 4096));
          irCursor.visible = true;
        }
      }
      const padState = sampleStandardGamepadWii(pad, modeName, irCursor);
      emitIfChanged(mergeWiiPadAndKeyboard(padState, pressedKeys, pointerDown));
    }
    rafId = win.requestAnimationFrame(tick);
  };

  const onKeyDown = (event) => {
    onGesture?.();
    focused = true;
    if (stopped || paused || event.ctrlKey || event.altKey || event.metaKey) {
      return;
    }
    if (TRACKED_KEYBOARD_CODES.has(event.code)) {
      pressedKeys.add(event.code);
      event.preventDefault();
    }
  };
  const onKeyUp = (event) => {
    if (TRACKED_KEYBOARD_CODES.has(event.code)) {
      pressedKeys.delete(event.code);
      event.preventDefault();
    }
  };
  const onPointerMove = (event) => {
    if (stopped || paused) {
      return;
    }
    updateIrFromPointerEvent(event);
  };
  const onPointerDown = (event) => {
    onGesture?.();
    focused = true;
    canvas.focus?.();
    if (stopped || paused) {
      return;
    }
    updateIrFromPointerEvent(event);
    if (event.button === 0) {
      pointerDown = true;
    }
  };
  const onPointerUp = (event) => {
    if (event.button === 0) {
      pointerDown = false;
    }
  };
  const onBlur = () => {
    focused = false;
    releaseAll();
  };
  const onFocus = () => {
    focused = true;
  };
  const onVisibilityChange = () => {
    if (win.document.hidden) {
      releaseAll();
    }
  };

  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerdown', onPointerDown);
  win.addEventListener('pointerup', onPointerUp);
  win.addEventListener('keydown', onKeyDown);
  win.addEventListener('keyup', onKeyUp);
  win.addEventListener('blur', onBlur);
  win.addEventListener('focus', onFocus);
  win.document.addEventListener('visibilitychange', onVisibilityChange);
  tick();

  return {
    pause() {
      paused = true;
      releaseAll();
    },
    resume() {
      paused = false;
    },
    stop() {
      stopped = true;
      win.cancelAnimationFrame(rafId);
      releaseAll();
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerdown', onPointerDown);
      win.removeEventListener('pointerup', onPointerUp);
      win.removeEventListener('keydown', onKeyDown);
      win.removeEventListener('keyup', onKeyUp);
      win.removeEventListener('blur', onBlur);
      win.removeEventListener('focus', onFocus);
      win.document.removeEventListener('visibilitychange', onVisibilityChange);
    },
  };
}
