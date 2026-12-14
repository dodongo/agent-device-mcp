import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { readDeviceDetail, runDeviceAction } from "./DeviceActions.ts";
import { makeReady } from "./DeviceActions.test-support.ts";

const udid = "SIM-1";

describe("runDeviceAction", () => {
  it.effect.each([
    [
      "https://example.com/callback?code=1&state=2",
      "'https://example.com/callback?code=1&state=2'",
    ],
    ["https://example.com/it's?a=1&b=2", "'https://example.com/it'\\''s?a=1&b=2'"],
    ["https://example.com/a b?key=value", "'https://example.com/a b?key=value'"],
    ["https://example.com/plain", "https://example.com/plain"],
  ] as const)("quotes the Android URL %s for adb shell", ([url, word]) =>
    Effect.gen(function* () {
      const { ready, calls } = makeReady();
      yield* runDeviceAction(ready, "android", { type: "openUrl", deviceId: "emulator-5554", url });
      expect(calls).toEqual([
        {
          command: "adb",
          args: [
            "-s",
            "emulator-5554",
            "shell",
            "am",
            "start",
            "-a",
            "android.intent.action.VIEW",
            "-d",
            word,
          ],
        },
      ]);
    }),
  );

  it.effect.each([
    ["emulator-5554", "Physical size: 2560x1600", "portrait", "-9.81:0:0"],
    ["emulator-5554", "Physical size: 2560x1600", "landscape_left", "0:9.81:0"],
    ["R5CT1234", "Physical size: 2560x1600", "portrait", "3"],
    ["R5CT1234", "Physical size: 2560x1600", "landscape_left", "0"],
    ["R5CT1234", "Physical size: 1080x1920\nOverride size: 1920x1080", "portrait", "3"],
  ] as const)(
    "rotates from the natural orientation reported by wm size: %s %j %s",
    ([deviceId, wmSize, value, expected]) =>
      Effect.gen(function* () {
        const { ready, calls } = makeReady((call) =>
          call.args.join(" ").endsWith("shell wm size") ? { stdout: `${wmSize}\n` } : {},
        );
        yield* runDeviceAction(ready, "android", { type: "setOrientation", deviceId, value });
        expect(calls.at(-1)?.args.at(-1)).toBe(expected);
      }),
  );

  it.effect.each([
    ["camera", "grant", "android.permission.CAMERA"],
    ["photos", "revoke", "android.permission.READ_MEDIA_IMAGES"],
  ] as const)(
    "reports an Android %s %s that no pm command applied",
    ([permission, decision, firstPermission]) =>
      Effect.gen(function* () {
        const { ready, calls } = makeReady((call) => ({
          code: 1,
          stderr: `Unknown package: ${call.args.at(-2)}`,
        }));
        const error = yield* Effect.flip(
          runDeviceAction(ready, "android", {
            type: "setPermission",
            deviceId: "emulator-5554",
            appId: "com.example.missing",
            permission,
            decision,
          }),
        );
        expect(error._tag).toBe("DeviceOperationError");
        expect(error.operation).toBe("permission");
        expect(calls[0]?.args.at(-1)).toBe(firstPermission);
        expect(error._tag === "DeviceOperationError" && error.cause).toMatchObject({
          stderr: "Unknown package: com.example.missing",
        });
      }),
  );

  it.effect.each([
    [
      "photos",
      ["android.permission.READ_MEDIA_IMAGES", "android.permission.READ_EXTERNAL_STORAGE"],
      1,
    ],
    ["contacts", ["android.permission.READ_CONTACTS", "android.permission.WRITE_CONTACTS"], 0],
  ] as const)(
    "keeps a partially applied %s permission change",
    ([permission, permissions, success]) =>
      Effect.gen(function* () {
        const { ready, calls } = makeReady((call) => ({
          code: call.args.at(-1) === permissions[success] ? 0 : 1,
        }));
        const result = yield* runDeviceAction(ready, "android", {
          type: "setPermission",
          deviceId: "emulator-5554",
          appId: "com.example.app",
          permission,
          decision: "grant",
        });
        expect(result).toBeUndefined();
        expect(calls.map((call) => call.args.at(-1))).toEqual(permissions);
      }),
  );
});

describe("readDeviceDetail", () => {
  it.effect("reads the smallest iOS text size as small", () =>
    Effect.gen(function* () {
      const { ready } = makeReady((call) =>
        call.args.join(" ").endsWith("ui SIM-1 content_size")
          ? { stdout: "extra-small\n" }
          : { code: 1 },
      );
      const detail = yield* readDeviceDetail(ready, "ios", udid);
      expect(detail.settings.textSize).toBe("small");
    }),
  );

  it.effect("reads iOS settings from simctl and the accessibility helper", () =>
    Effect.gen(function* () {
      const { ready } = makeReady((call) => {
        const key = call.args.join(" ");
        if (key.endsWith("ui SIM-1 appearance")) return { stdout: "dark\n" };
        if (key.endsWith("ui SIM-1 content_size")) return { stdout: "extra-extra-large\n" };
        if (key.endsWith("ui SIM-1 increase_contrast")) return { stdout: "enabled\n" };
        if (key.includes("serve-sim-ax-settings status")) {
          return {
            stdout:
              '{"reduce-motion":"on","reduce-transparency":"off","show-borders":"off","voiceover":"off","liquid-glass":"tinted","color-filter":"grayscale"}',
          };
        }
        return { code: 1 };
      });
      const detail = yield* readDeviceDetail(ready, "ios", udid);
      expect(detail.settings).toEqual({
        appearance: "dark",
        textSize: "large",
        increaseContrast: true,
        reduceMotion: true,
        reduceTransparency: false,
        showBorders: false,
        voiceOver: false,
        liquidGlass: "tinted",
        colorFilter: "grayscale",
      });
    }),
  );

  it.effect("degrades unreadable values to unknown instead of failing", () =>
    Effect.gen(function* () {
      const { ready } = makeReady(() => ({ code: 1, stderr: "boom" }));
      const detail = yield* readDeviceDetail(ready, "ios", udid);
      expect(detail.settings).toEqual({});
      expect(detail.foregroundApp).toBeNull();
    }),
  );

  it.effect("reads Android settings and the focused package", () =>
    Effect.gen(function* () {
      const { ready } = makeReady((call) => {
        const key = call.args.join(" ");
        if (key.endsWith("cmd uimode night")) return { stdout: "Night mode: yes\n" };
        if (key.endsWith("font_scale")) return { stdout: "0.85\n" };
        if (key.endsWith("animator_duration_scale")) return { stdout: "0\n" };
        if (key.endsWith("wifi_on")) return { stdout: "1\n" };
        if (key.endsWith("dumpsys window")) {
          return {
            stdout:
              "  mFocusedApp=ActivityRecord{155579877 u0 com.example.app/.MainActivity t15}\n  mCurrentFocus=Window{1a2b u0 com.example.app/com.example.app.MainActivity}\n",
          };
        }
        return { code: 1 };
      });
      const detail = yield* readDeviceDetail(ready, "android", "emulator-5554");
      expect(detail.settings).toEqual({
        appearance: "dark",
        textSize: "small",
        reduceMotion: true,
        networkEnabled: true,
      });
      expect(detail.foregroundApp).toEqual({ id: "com.example.app" });
    }),
  );
});

it.effect("makeReady: rejects unscripted commands and invalid process results as defects", () =>
  Effect.gen(function* () {
    const unknown = yield* Effect.exit(
      makeReady().ready.run("adb", ["-s", "phone", "shell", "unknown"]),
    );
    expect(unknown._tag).toBe("Failure");
    const invalid = yield* Effect.exit(
      makeReady(() => ({ code: 1.5 })).ready.run("adb", ["-s", "phone", "shell", "wm", "size"]),
    );
    expect(invalid._tag).toBe("Failure");
  }),
);

it.effect.each(["ios", "android"] as const)(
  "makeReady: %s keeps device settings isolated and only applies successful commands",
  (platform) =>
    Effect.gen(function* () {
      let denied = true;
      const { ready } = makeReady((call) =>
        denied && ["yes", "dark"].includes(call.args.at(-1) ?? "")
          ? { code: 1, stderr: "Permission denied" }
          : undefined,
      );
      const change = runDeviceAction(ready, platform, {
        type: "setAppearance",
        deviceId: "one",
        value: "dark",
      });
      expect((yield* Effect.flip(change))._tag).toBe("DeviceOperationError");
      expect((yield* readDeviceDetail(ready, platform, "one")).settings.appearance).toBe("light");
      denied = false;
      yield* change;
      expect((yield* readDeviceDetail(ready, platform, "one")).settings.appearance).toBe("dark");
      expect((yield* readDeviceDetail(ready, platform, "two")).settings.appearance).toBe("light");
    }),
);

it.effect("makeReady: records push payloads only on execution", () =>
  Effect.gen(function* () {
    const { ready, calls } = makeReady();
    const push = runDeviceAction(ready, "ios", {
      type: "sendPush",
      deviceId: udid,
      appId: "com.example.demo",
      payload: "Hello",
    });
    expect(calls).toEqual([]);
    yield* push;
    expect(calls).toEqual([
      {
        command: "xcrun",
        args: ["simctl", "push", udid, "com.example.demo", "-"],
        stdin: '{"aps":{"alert":"Hello"}}',
      },
    ]);
  }),
);
