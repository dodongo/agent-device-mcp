import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "./internal/HostProcess.ts";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { runDeviceAction } from "./DeviceActions.ts";
import { makeReady } from "./DeviceActions.test-support.ts";

describe("runDeviceAction", () => {
  it.live.each([
    "https://example.com/it's a test?code=1&state=2",
  ])("opens the complete Android URL %s", (url) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const { ready, calls } = makeReady();
      yield* runDeviceAction(ready, "android", {
        type: "openUrl",
        deviceId: "emulator-5554",
        url,
      });
      const args = calls[0]!.args;
      expect(args.slice(0, 3)).toEqual(["-s", "emulator-5554", "shell"]);
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      // adb joins arguments verbatim before the Android shell parses them.
      const stdout = yield* spawner.string(
        ChildProcess.make("/bin/sh", [
          "-c",
          `am() { printf '%s\\0' "$@"; }\n${args.slice(3).join(" ")}`,
        ]),
      );
      expect(stdout.split("\0").slice(0, -1)).toEqual([
        "start",
        "-a",
        "android.intent.action.VIEW",
        "-d",
        url,
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
