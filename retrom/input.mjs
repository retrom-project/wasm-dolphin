// SPDX-License-Identifier: GPL-2.0-or-later

export const BUTTONS = Object.freeze({
  A: 1 << 0,
  B: 1 << 1,
  X: 1 << 2,
  Y: 1 << 3,
  START: 1 << 4,
  L: 1 << 5,
  R: 1 << 6,
  Z: 1 << 7,
  D_UP: 1 << 8,
  D_DOWN: 1 << 9,
  D_LEFT: 1 << 10,
  D_RIGHT: 1 << 11,
  STICK_UP: 1 << 12,
  STICK_DOWN: 1 << 13,
  STICK_LEFT: 1 << 14,
  STICK_RIGHT: 1 << 15,
  C_STICK_UP: 1 << 16,
  C_STICK_DOWN: 1 << 17,
  C_STICK_LEFT: 1 << 18,
  C_STICK_RIGHT: 1 << 19,
});

export const DEFAULT_PAD_STATE = Object.freeze({
  mask: 0,
  stickX: 0x80,
  stickY: 0x80,
  cStickX: 0x80,
  cStickY: 0x80,
  triggerLeft: 0,
  triggerRight: 0,
  analogA: 0,
  analogB: 0,
});

// Strictly 1:1 W3C Standard Gamepad button index -> single GameCube native button.
// Indices 4 (LB), 8 (Select/Back), 10 (L3), 11 (R3) are deliberately left unbound
// so no two physical buttons share a native target and host Select+Start chords stay clean.
export const STANDARD_GAMEPAD_DIGITAL_MAP = Object.freeze({
  0: 'A',       // Bottom face (primary confirm)
  1: 'B',       // Right face (secondary/cancel)
  2: 'X',       // Left face
  3: 'Y',       // Top face
  5: 'Z',       // Right shoulder bumper (GameCube Z sits above R)
  9: 'START',   // Start
  12: 'D_UP',
  13: 'D_DOWN',
  14: 'D_LEFT',
  15: 'D_RIGHT',
});

// Triggers 6 (LT) and 7 (RT) map 1:1 to GameCube analog+digital L and R triggers.
export const STANDARD_GAMEPAD_TRIGGER_LEFT = 6;
export const STANDARD_GAMEPAD_TRIGGER_RIGHT = 7;

// Independent keyboard controls (non-overlapping with Escape/Tab host shortcuts).
export const KEYBOARD_TO_GC = Object.freeze({
  KeyX: 'A',
  KeyZ: 'B',
  KeyV: 'X',
  KeyB: 'Y',
  Enter: 'START',
  NumpadEnter: 'START',
  KeyQ: 'L',
  KeyE: 'R',
  KeyC: 'Z',
  ArrowUp: 'D_UP',
  ArrowDown: 'D_DOWN',
  ArrowLeft: 'D_LEFT',
  ArrowRight: 'D_RIGHT',
  KeyW: 'STICK_UP',
  KeyS: 'STICK_DOWN',
  KeyA: 'STICK_LEFT',
  KeyD: 'STICK_RIGHT',
  KeyI: 'C_STICK_UP',
  KeyK: 'C_STICK_DOWN',
  KeyJ: 'C_STICK_LEFT',
  KeyL: 'C_STICK_RIGHT',
});

const ANALOG_DEADZONE = 0.18;
const TRIGGER_DIGITAL_THRESHOLD = 0xd8;

function clampByte(value) {
  return Math.max(0, Math.min(0xff, value | 0));
}

function unitToByte(value) {
  if (!Number.isFinite(value) || value <= 0.05) {
    return 0;
  }
  return clampByte(Math.round(Math.min(1, value) * 0xff));
}

function axisToPadByte(axis, invert) {
  if (!Number.isFinite(axis)) {
    return 0x80;
  }
  const mag = Math.abs(axis);
  if (mag < ANALOG_DEADZONE) {
    return 0x80;
  }
  const scaled = ((mag - ANALOG_DEADZONE) / (1 - ANALOG_DEADZONE)) * Math.sign(axis);
  const oriented = invert ? -scaled : scaled;
  return clampByte(Math.round(0x80 + oriented * 0x60));
}

/**
 * Sample a W3C Standard Gamepad strictly 1:1 into a GameCube controller state.
 * Analog sticks drive only analog axes (never duplicated onto D-Pad).
 */
export function sampleStandardGamepad(pad) {
  const state = { ...DEFAULT_PAD_STATE };
  if (!pad) {
    return state;
  }

  for (const [indexStr, buttonName] of Object.entries(STANDARD_GAMEPAD_DIGITAL_MAP)) {
    const btn = pad.buttons?.[Number(indexStr)];
    if (btn?.pressed) {
      state.mask |= BUTTONS[buttonName];
    }
  }

  const lt = pad.buttons?.[STANDARD_GAMEPAD_TRIGGER_LEFT];
  const rt = pad.buttons?.[STANDARD_GAMEPAD_TRIGGER_RIGHT];
  const ltVal = typeof lt?.value === 'number' && Number.isFinite(lt.value) ? lt.value : (lt?.pressed ? 1 : 0);
  const rtVal = typeof rt?.value === 'number' && Number.isFinite(rt.value) ? rt.value : (rt?.pressed ? 1 : 0);
  state.triggerLeft = unitToByte(ltVal);
  state.triggerRight = unitToByte(rtVal);
  if (lt?.pressed || state.triggerLeft >= TRIGGER_DIGITAL_THRESHOLD) {
    state.mask |= BUTTONS.L;
  }
  if (rt?.pressed || state.triggerRight >= TRIGGER_DIGITAL_THRESHOLD) {
    state.mask |= BUTTONS.R;
  }

  if (state.mask & BUTTONS.A) state.analogA = 0xff;
  if (state.mask & BUTTONS.B) state.analogB = 0xff;

  const [lx = 0, ly = 0, rx = 0, ry = 0] = pad.axes ?? [];
  state.stickX = axisToPadByte(lx, false);
  state.stickY = axisToPadByte(ly, true);
  state.cStickX = axisToPadByte(rx, false);
  state.cStickY = axisToPadByte(ry, true);
  state.mask = state.mask >>> 0;
  return state;
}

function applyKeyboardStick(state, pressedKeys, negKey, posKey, field) {
  const neg = pressedKeys.has(negKey);
  const pos = pressedKeys.has(posKey);
  if (neg !== pos) {
    state[field] = pos ? 0xe0 : 0x20;
  }
}

export function mergePadAndKeyboard(padState, pressedKeys) {
  const state = { ...padState };
  if (!pressedKeys || pressedKeys.size === 0) {
    return state;
  }
  const activeButtons = new Set();
  for (const code of pressedKeys) {
    const button = KEYBOARD_TO_GC[code];
    if (button) {
      activeButtons.add(button);
      state.mask = (state.mask | BUTTONS[button]) >>> 0;
    }
  }
  applyKeyboardStick(state, activeButtons, 'STICK_LEFT', 'STICK_RIGHT', 'stickX');
  applyKeyboardStick(state, activeButtons, 'STICK_DOWN', 'STICK_UP', 'stickY');
  applyKeyboardStick(state, activeButtons, 'C_STICK_LEFT', 'C_STICK_RIGHT', 'cStickX');
  applyKeyboardStick(state, activeButtons, 'C_STICK_DOWN', 'C_STICK_UP', 'cStickY');
  if (activeButtons.has('L')) state.triggerLeft = 0xff;
  if (activeButtons.has('R')) state.triggerRight = 0xff;
  if (activeButtons.has('A')) state.analogA = 0xff;
  if (activeButtons.has('B')) state.analogB = 0xff;
  return state;
}

function statesEqual(a, b) {
  return a.mask === b.mask &&
    a.stickX === b.stickX &&
    a.stickY === b.stickY &&
    a.cStickX === b.cStickX &&
    a.cStickY === b.cStickY &&
    a.triggerLeft === b.triggerLeft &&
    a.triggerRight === b.triggerRight &&
    a.analogA === b.analogA &&
    a.analogB === b.analogB;
}

export function bindInput(sendState, canvas, win, onGesture) {
  let stopped = false;
  let paused = false;
  let focused = true;
  let rafId = 0;
  const pressedKeys = new Set();
  let lastSent = { ...DEFAULT_PAD_STATE };

  const emitIfChanged = (next) => {
    if (statesEqual(lastSent, next)) {
      return;
    }
    const activated = next.mask !== 0 || next.triggerLeft > 0 || next.triggerRight > 0 ||
      next.stickX !== 0x80 || next.stickY !== 0x80 || next.cStickX !== 0x80 || next.cStickY !== 0x80;
    if (activated) {
      onGesture?.();
    }
    lastSent = { ...next };
    sendState(lastSent);
  };

  const releaseAll = () => {
    pressedKeys.clear();
    emitIfChanged(DEFAULT_PAD_STATE);
  };

  const tick = () => {
    if (stopped) {
      return;
    }
    const active = !paused && focused && !win.document.hidden;
    if (!active) {
      emitIfChanged(DEFAULT_PAD_STATE);
    } else {
      const pads = [...(win.navigator.getGamepads?.() ?? [])]
        .filter((pad) => pad?.connected && pad.mapping === 'standard');
      const padState = sampleStandardGamepad(pads[0] ?? null);
      emitIfChanged(mergePadAndKeyboard(padState, pressedKeys));
    }
    rafId = win.requestAnimationFrame(tick);
  };

  const onKeyDown = (event) => {
    onGesture?.();
    focused = true;
    if (stopped || paused || event.ctrlKey || event.altKey || event.metaKey) {
      return;
    }
    if (Object.hasOwn(KEYBOARD_TO_GC, event.code)) {
      pressedKeys.add(event.code);
      event.preventDefault();
    }
  };
  const onKeyUp = (event) => {
    if (Object.hasOwn(KEYBOARD_TO_GC, event.code)) {
      pressedKeys.delete(event.code);
      event.preventDefault();
    }
  };
  const onPointerDown = () => {
    onGesture?.();
    focused = true;
    canvas.focus?.();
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

  canvas.addEventListener('pointerdown', onPointerDown);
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
      canvas.removeEventListener('pointerdown', onPointerDown);
      win.removeEventListener('keydown', onKeyDown);
      win.removeEventListener('keyup', onKeyUp);
      win.removeEventListener('blur', onBlur);
      win.removeEventListener('focus', onFocus);
      win.document.removeEventListener('visibilitychange', onVisibilityChange);
    },
  };
}
