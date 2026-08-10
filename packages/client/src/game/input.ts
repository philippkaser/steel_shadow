/**
 * Input sampling.
 *
 * Mouse look is applied to the camera angles *immediately*, at frame rate, and
 * only sampled into a command at tick boundaries. That keeps aiming as
 * responsive as the display allows while the simulation still consumes exactly
 * one command per tick.
 *
 * Commands are produced already quantised, because that is what the client must
 * predict with — see net/prediction.ts.
 */

import {
  BUTTON,
  TICK_MS,
  quantizeMoveAxis,
  quantizePitch,
  quantizeSubtick,
  quantizeYaw,
  type WireCommand,
} from "@steel/shared";

const HALF_PI = 1.5707963267948966;
const TWO_PI = 6.283185307179586;

/** radians per pixel of mouse movement at sensitivity 1. */
const BASE_SENSITIVITY = 0.0022;

/**
 * Keys we deliberately leave to the browser even while the pointer is captured.
 * Escape must work or the player cannot release the pointer, and the reload and
 * devtools keys are not ours to take.
 */
const PASSTHROUGH = new Set(["Escape", "F5", "F11", "F12"]);

/**
 * Should the game swallow this keydown?
 *
 * While the pointer is captured the page IS the game, so we swallow browser
 * shortcuts wholesale rather than allow-listing the keys we happen to use.
 *
 * Ctrl+D is the motivating case and it is not exotic: Ctrl is crouch and D is
 * strafe right, so crouch-strafing — a completely ordinary thing to do in a
 * shooter — opens the bookmark dialog. Same family: Ctrl+S (save page), Ctrl+P
 * (print), Ctrl+F (find), Ctrl+A, Ctrl+R, and the quick-find that Firefox
 * triggers on apostrophe.
 *
 * When the pointer is NOT captured the player is looking at a web page and
 * should get their browser back — we take only the keys that would scroll the
 * canvas out from under them.
 *
 * Worth knowing: Ctrl+W, Ctrl+T, Ctrl+N and Alt+F4 are handled by the browser
 * chrome above the page and are not cancelable from script. Nothing here can
 * stop those; only fullscreen or a packaged build can.
 *
 * Exported as a pure function so it can be tested without a DOM — headless
 * browsers will not grant pointer lock, so the captured branch is otherwise
 * unreachable in an automated test.
 */
export function shouldSwallowKey(code: string, pointerLocked: boolean): boolean {
  if (pointerLocked) return !PASSTHROUGH.has(code);
  return code === "Space" || code === "Tab";
}

export class InputSampler {
  /** Live look angles, updated at frame rate. The camera reads these. */
  yaw = 0;
  pitch = 0;
  sensitivity = 1;

  /** Accumulated mouse movement since the last `takeLookDelta`, radians. */
  private lookDeltaPitch = 0;
  private lookDeltaYaw = 0;

  private readonly down = new Set<string>();
  private pointerLocked = false;
  private attached = false;

  /**
   * Whether this sampler is listening at all.
   *
   * False exactly while the dev console has the keyboard. The alternative —
   * swallowing keys with `stopPropagation` from a capture-phase listener — does
   * not work and is worth recording why: stopping propagation during CAPTURE
   * prevents the event descending to its target, so the console's own text
   * field never receives a character. The event phases cannot express "this
   * element yes, that listener no".
   *
   * A flag can, and it says the rule plainly: while the console is open the
   * game receives nothing.
   */
  private enabled = true;

  /**
   * `performance.now()` of the most recent trigger PRESS, or -1.
   *
   * The sub-tick byte only means anything for the moment the trigger goes down.
   * Held automatic fire is paced by the weapon's own fire-rate accumulator, and
   * the sim derives that shot's offset itself — see `subtickFor` in
   * shared/sim/weapons.ts.
   */
  private firePressedAtMs = -1;

  /**
   * Weapon-selection presses waiting to be turned into a command bit.
   *
   * ── Why these are LATCHED and the movement keys are not ─────────────────────
   *
   * `down` is a level, sampled once per tick. A key held for less than 33 ms is
   * therefore never seen at all — which is fine for movement (a 30 ms tap of
   * `W` is not a step) and fine for the trigger (which has its own sub-tick
   * latch), and NOT fine here. Tapping `2` to get to your sidearm is a reflex,
   * it is fast, and a swap that silently does not happen is the worst possible
   * outcome of one: the player is now shooting the gun they thought they had
   * put away.
   *
   * So a weapon press is an EDGE, latched on keydown and cleared by the command
   * that carries it — one press is exactly one selection, however briefly the
   * key was held. The mouse wheel is in the same set because it has no key-up
   * at all.
   */
  private wheelSwap = false;
  private tapSlot1 = false;
  private tapSlot2 = false;
  /**
   * `V` cycles the throwable belt. LATCHED, for the same reason the weapon
   * selects are — one press is one step through the belt however briefly the
   * key was held.
   *
   * The THROW is deliberately not latched: `G` is a level, because holding it
   * is what cooks a frag and the server needs to see the hold as a hold. It
   * still throws on the release edge, which the server derives.
   */
  private tapThrowCycle = false;

  constructor(private readonly canvasProvider: () => HTMLElement | null) {}

  attach(): void {
    if (this.attached) return;
    this.attached = true;
    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    window.addEventListener("mousemove", this.onMouseMove);
    window.addEventListener("mousedown", this.onMouseDown);
    window.addEventListener("mouseup", this.onMouseUp);
    window.addEventListener("wheel", this.onWheel, { passive: false });
    window.addEventListener("contextmenu", this.onContextMenu);
    document.addEventListener("pointerlockchange", this.onPointerLockChange);
    window.addEventListener("blur", this.onBlur);
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    window.removeEventListener("mousemove", this.onMouseMove);
    window.removeEventListener("mousedown", this.onMouseDown);
    window.removeEventListener("mouseup", this.onMouseUp);
    window.removeEventListener("wheel", this.onWheel);
    window.removeEventListener("contextmenu", this.onContextMenu);
    document.removeEventListener("pointerlockchange", this.onPointerLockChange);
    window.removeEventListener("blur", this.onBlur);
  }

  requestPointerLock(): void {
    this.canvasProvider()?.requestPointerLock();
  }

  /**
   * Hand the keyboard to something else, or take it back.
   *
   * Everything held is released on the way out. Without that, opening the
   * console mid-sprint leaves `ShiftLeft` and `KeyW` latched, and the player
   * walks into a wall for as long as they are typing — the same failure
   * `onBlur` already exists to prevent, arriving through a different door.
   */
  setEnabled(on: boolean): void {
    if (this.enabled === on) return;
    this.enabled = on;
    if (!on) {
      this.down.clear();
      this.wheelSwap = false;
      this.tapSlot1 = false;
      this.tapSlot2 = false;
      this.firePressedAtMs = -1;
      this.lookDeltaPitch = 0;
      this.lookDeltaYaw = 0;
    }
  }

  get locked(): boolean {
    return this.pointerLocked;
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if (!this.enabled) return;
    // Auto-repeat must not re-latch: holding `1` is one selection, not thirty.
    if (!e.repeat) {
      if (e.code === "Digit1") this.tapSlot1 = true;
      else if (e.code === "Digit2") this.tapSlot2 = true;
      else if (e.code === "KeyX") this.wheelSwap = true;
      else if (e.code === "KeyV") this.tapThrowCycle = true;
    }
    this.down.add(e.code);
    if (shouldSwallowKey(e.code, this.pointerLocked)) e.preventDefault();
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    // Not gated: a key released while the console is open must still be
    // forgotten, or it stays latched when the console closes.
    this.down.delete(e.code);
  };

  private onMouseDown = (e: MouseEvent): void => {
    if (!this.enabled) return;
    if (!this.pointerLocked) {
      this.requestPointerLock();
      return;
    }
    if (e.button === 0 && !this.down.has("Mouse0")) this.firePressedAtMs = performance.now();
    this.down.add(`Mouse${e.button}`);
  };

  private onMouseUp = (e: MouseEvent): void => {
    this.down.delete(`Mouse${e.button}`);
  };

  /**
   * Mouse wheel: swap weapons.
   *
   * Direction is deliberately ignored. With exactly two slots, "up is primary,
   * down is secondary" and "either way is the other one" produce the same
   * result in every case except spinning the wheel while already on the slot
   * you asked for — where the first does nothing and the second does nothing.
   * The day there is a third slot this becomes a signed value; until then a
   * direction check would be code that cannot be wrong because it cannot run.
   */
  private onWheel = (e: WheelEvent): void => {
    if (!this.enabled || !this.pointerLocked) return;
    e.preventDefault();
    if (e.deltaY !== 0 || e.deltaX !== 0) this.wheelSwap = true;
  };

  /** Right mouse is ADS. It must not also open the context menu. */
  private onContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
  };

  /** Apply camera recoil to the live look angles. See feel/recoil.ts. */
  applyRecoil(deltaPitch: number, deltaYaw: number): void {
    this.pitch += deltaPitch;
    if (this.pitch > HALF_PI) this.pitch = HALF_PI;
    else if (this.pitch < -HALF_PI) this.pitch = -HALF_PI;
    this.yaw += deltaYaw;
    this.yaw -= Math.floor(this.yaw / TWO_PI) * TWO_PI;
  }

  /** Mouse movement since the last read, radians. Consumed by the recoil model. */
  takeLookDelta(out: { pitch: number; yaw: number }): void {
    out.pitch = this.lookDeltaPitch;
    out.yaw = this.lookDeltaYaw;
    this.lookDeltaPitch = 0;
    this.lookDeltaYaw = 0;
  }

  private onBlur = (): void => {
    // Without this, alt-tabbing mid-strafe leaves the key latched and the
    // player walks into a wall until they come back.
    this.down.clear();
    // And a weapon press that arrived on the way out would swap their weapon
    // the moment they came back.
    this.wheelSwap = false;
    this.tapSlot1 = false;
    this.tapSlot2 = false;
  };

  private onPointerLockChange = (): void => {
    this.pointerLocked = document.pointerLockElement !== null;
    if (!this.pointerLocked) this.down.clear();
  };

  private onMouseMove = (e: MouseEvent): void => {
    if (!this.enabled || !this.pointerLocked) return;
    const k = BASE_SENSITIVITY * this.sensitivity;
    this.lookDeltaYaw -= e.movementX * k;
    this.lookDeltaPitch -= e.movementY * k;
    this.yaw -= e.movementX * k;
    this.pitch -= e.movementY * k;
    if (this.pitch > HALF_PI) this.pitch = HALF_PI;
    else if (this.pitch < -HALF_PI) this.pitch = -HALF_PI;
    this.yaw -= Math.floor(this.yaw / TWO_PI) * TWO_PI;
  };

  /**
   * Build the command for one tick, quantised exactly as it will go on the wire.
   *
   * `tickStartMs` is when the tick being sampled nominally began, so a trigger
   * press part-way through it lands with the right sub-tick offset instead of
   * being rounded to the tick boundary. A 30 Hz grid is 33 ms, which at a
   * 250–400 ms TTK is 8–13% of a kill (docs/architecture.md §3).
   */
  /** Last sampled move intent, -1..1. View-only; the sim reads the command. */
  lastMoveX = 0;
  lastMoveY = 0;

  sample(tickStartMs = performance.now()): WireCommand {
    let moveX = 0;
    let moveY = 0;
    if (this.down.has("KeyW")) moveY += 1;
    if (this.down.has("KeyS")) moveY -= 1;
    if (this.down.has("KeyD")) moveX += 1;
    if (this.down.has("KeyA")) moveX -= 1;

    // Normalise here rather than in the sim: diagonal movement must not be
    // faster, and the sim should receive intent, not a raw key combination.
    if (moveX !== 0 && moveY !== 0) {
      const inv = 0.7071067811865476;
      moveX *= inv;
      moveY *= inv;
    }

    // Kept for the view layer. The viewmodel leans off INTENT rather than off
    // velocity — see feel/locomotion.ts — and intent only exists here, because
    // the command that carries it is quantised on its way out.
    this.lastMoveX = moveX;
    this.lastMoveY = moveY;

    let buttons = 0;
    if (this.down.has("Mouse0")) buttons |= 1 << BUTTON.Fire;
    if (this.down.has("Mouse2")) buttons |= 1 << BUTTON.Ads;
    if (this.down.has("KeyR")) buttons |= 1 << BUTTON.Reload;
    if (this.down.has("Space")) buttons |= 1 << BUTTON.Jump;
    if (this.down.has("ControlLeft") || this.down.has("KeyC")) buttons |= 1 << BUTTON.Crouch;
    if (this.down.has("ShiftLeft")) buttons |= 1 << BUTTON.Sprint;
    // `Q` uses a health pack. `BUTTON.Use` was already reserved on the wire;
    // `Interact` stays free for M3's looting and the extraction channel.
    if (this.down.has("KeyQ")) buttons |= 1 << BUTTON.Use;
    // `F` interacts: take a weapon off a rack today, loot a body in M3.
    // `BUTTON.Interact` has been reserved on the wire since M0 for exactly this.
    if (this.down.has("KeyF")) buttons |= 1 << BUTTON.Interact;
    // Weapon selection. `1`/`2` name a slot, `X` and the mouse wheel are "the
    // other one" — the thumb-and-forefinger version, which is what actually
    // gets used under pressure. All three go on the wire as separate bits and
    // are resolved by `sim/loadout.ts`, so both sides agree on what "the other
    // one" meant on the tick it was pressed.
    if (this.tapSlot1) buttons |= 1 << BUTTON.Slot1;
    if (this.tapSlot2) buttons |= 1 << BUTTON.Slot2;
    if (this.wheelSwap) buttons |= 1 << BUTTON.Swap;
    // `G` throws, `V` cycles the belt. `G` is a LEVEL: holding it cooks a frag,
    // and the server throws on the release — so the client must report the hold
    // rather than an edge, or a cooked grenade would leave the hand on the
    // press and cooking would not exist.
    if (this.down.has("KeyG")) buttons |= 1 << BUTTON.Throw;
    if (this.tapThrowCycle) buttons |= 1 << BUTTON.ThrowCycle;
    // Consumed by the command that carries them, so one press is one selection
    // however short it was. See the field comment.
    this.tapSlot1 = false;
    this.tapSlot2 = false;
    this.wheelSwap = false;
    this.tapThrowCycle = false;

    let subtick = 0;
    if (this.firePressedAtMs >= 0) {
      const offset = this.firePressedAtMs - tickStartMs;
      subtick = quantizeSubtick(offset < 0 ? 0 : offset > TICK_MS ? TICK_MS : offset);
      this.firePressedAtMs = -1;
    }

    return {
      buttons,
      qMoveX: quantizeMoveAxis(moveX),
      qMoveY: quantizeMoveAxis(moveY),
      qYaw: quantizeYaw(this.yaw),
      qPitch: quantizePitch(this.pitch),
      subtick,
    };
  }
}
