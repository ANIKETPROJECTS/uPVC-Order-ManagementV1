import assert from "node:assert/strict";
import test from "node:test";
import { hasApplicableShutters, isWindowReadyForProduction } from "./window-readiness";

const baseWindow = {
  frameStatus: "ready" as const,
  shutterStatus: "pending" as const,
  glassStatus: "received" as const,
  glassShutterCount: null,
  meshShutterCount: null,
  pieces: [],
};

test("windows with no shutter counts do not wait for shutter readiness", () => {
  assert.equal(hasApplicableShutters(baseWindow), false);
  assert.equal(isWindowReadyForProduction(baseWindow), true);
});

test("zero shutter counts are not applicable", () => {
  assert.equal(isWindowReadyForProduction({
    ...baseWindow,
    glassShutterCount: 0,
    meshShutterCount: 0,
  }), true);
});

test("a specified shutter count still requires the shutter to be ready", () => {
  assert.equal(isWindowReadyForProduction({
    ...baseWindow,
    meshShutterCount: 2,
  }), false);
  assert.equal(isWindowReadyForProduction({
    ...baseWindow,
    meshShutterCount: 2,
    shutterStatus: "ready",
  }), true);
});

test("recorded shutter pieces remain applicable even when counts are missing", () => {
  assert.equal(hasApplicableShutters({
    ...baseWindow,
    pieces: [{ kind: "glass_shutter" } as never],
  }), true);
});

test("frame and glass readiness remain required", () => {
  assert.equal(isWindowReadyForProduction({
    ...baseWindow,
    frameStatus: "pending",
  }), false);
  assert.equal(isWindowReadyForProduction({
    ...baseWindow,
    glassStatus: "pending",
  }), false);
});
