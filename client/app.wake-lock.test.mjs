import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const wakeLockSource = (source) =>
  source.match(
    /\/\/ ── Wake Lock ─+([\s\S]*?)\/\/ ── Monitor View ─+/,
  )[1];

test("one wake lock is shared by capture and monitor mode", () => {
  const listeners = new Map();
  const sentinels = [];
  const released = [];
  const context = vm.createContext({
    captureActive: true,
    monitorActive: true,
    wakeLockState: { sentinel: null, request: null },
    document: { visibilityState: "visible" },
    navigator: {
      wakeLock: {
        request: () => {
          const sentinel = {
            addEventListener: (event, listener) =>
              listeners.set(sentinel, listener),
            release: () =>
              (released.push(sentinel),
              listeners.get(sentinel)?.(),
              Promise.resolve()),
          };
          sentinels.push(sentinel);
          return Promise.resolve(sentinel);
        },
      },
    },
    console,
  });

  return readFile(new URL("./app.js", import.meta.url), "utf8")
    .then((source) =>
      vm.runInContext(
        `${wakeLockSource(source)}\nglobalThis.wakeLockTestApi = { acquireWakeLock, releaseWakeLock };`,
        context,
      ),
    )
    .then(() => context.wakeLockTestApi.acquireWakeLock())
    .then(() => context.wakeLockTestApi.acquireWakeLock())
    .then(() => context.wakeLockTestApi.releaseWakeLock())
    .then(() => {
      assert.equal(sentinels.length, 1);
      assert.equal(released.length, 0);
      vm.runInContext("captureActive = false; monitorActive = false;", context);
      return context.wakeLockTestApi.releaseWakeLock();
    })
    .then(() => assert.equal(released.length, 1));
});
