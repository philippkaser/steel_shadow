/**
 * Key capture.
 *
 * A headless browser will not grant pointer lock, so the captured branch is
 * unreachable through the DOM in an automated test. The decision is therefore a
 * pure function and this tests it directly.
 */

import { describe, expect, test } from "bun:test";
import { shouldSwallowKey } from "../src/game/input.ts";

describe("while the pointer is captured", () => {
  test("swallows the browser shortcuts that collide with movement", () => {
    // Ctrl is crouch and D is strafe right, so Ctrl+D happens by accident every
    // time a player crouch-strafes right. Unhandled, it opens the bookmark
    // dialog mid-fight. This is the bug that started this test file.
    for (const code of ["KeyD", "KeyS", "KeyP", "KeyF", "KeyA", "KeyR", "KeyW", "KeyT"]) {
      expect(shouldSwallowKey(code, true)).toBe(true);
    }
  });

  test("swallows the keys that would scroll or move focus", () => {
    for (const code of ["Space", "Tab", "ArrowDown", "PageDown", "Home", "Quote", "Slash"]) {
      expect(shouldSwallowKey(code, true)).toBe(true);
    }
  });

  test("leaves Escape alone, or the player cannot let go of the mouse", () => {
    expect(shouldSwallowKey("Escape", true)).toBe(false);
  });

  test("leaves reload and devtools alone — those are not ours to take", () => {
    for (const code of ["F5", "F11", "F12"]) {
      expect(shouldSwallowKey(code, true)).toBe(false);
    }
  });
});

describe("while the pointer is free", () => {
  test("gives the browser back its shortcuts", () => {
    // The player is looking at a web page, not playing. Bookmarking should work.
    for (const code of ["KeyD", "KeyS", "KeyP", "KeyF", "Escape"]) {
      expect(shouldSwallowKey(code, false)).toBe(false);
    }
  });

  test("still stops the page scrolling out from under the canvas", () => {
    expect(shouldSwallowKey("Space", false)).toBe(true);
    expect(shouldSwallowKey("Tab", false)).toBe(true);
  });
});
