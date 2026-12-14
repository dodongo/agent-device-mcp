import { nodePath } from "./internal/HostProcess.test-support.ts";
import * as Effect from "effect/Effect";
import type { DeviceHostReady } from "./DeviceHost.ts";

type Call = { command: string; args: ReadonlyArray<string>; stdin?: string };

export const makeReady = (
  respond?: (call: Call) => { stdout?: string; stderr?: string; code?: number } | undefined,
  helpers: DeviceHostReady["helpers"] = {
    serveSimAxSettings: "/hub/simax/serve-sim-ax-settings",
    serveSimCli: "/hub/serve-sim.js",
  },
) => {
  const calls: Call[] = [];
  const appearance = new Map<string, string>();
  const unused = Effect.die("Device actions run host commands, never device operations");
  const ready: DeviceHostReady = {
    nodePath,
    hub: { origin: "http://127.0.0.1:41000" },
    devices: {
      list: unused,
      boot: () => unused,
      attach: () => unused,
      shutdown: () => unused,
      screenshot: () => unused,
    },
    helpers,
    run: (command, args, options) =>
      Effect.sync(() => {
        const call = {
          command,
          args,
          ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
        };
        calls.push(call);
        const android = command === "adb" && args[0] === "-s" && args[1];
        const ios = command === "xcrun" && args[0] === "simctl" && args[2];
        const key = `${command}:${android || ios}`;
        const current = appearance.get(key) ?? "light";
        let next: string | undefined;
        let stdout: string | undefined;
        if (android) {
          const action = args.slice(2).join(" ");
          if (action === "shell cmd uimode night")
            stdout = `Night mode: ${current === "dark" ? "yes" : "no"}\n`;
          else if (/^shell cmd uimode night (yes|no)$/.test(action)) {
            next = args.at(-1) === "yes" ? "dark" : "light";
            stdout = "";
          } else if (action === "shell wm size") stdout = "Physical size: 1080x1920\n";
          else if (action === "shell settings get system font_scale") stdout = "1.0\n";
          else if (
            action === "shell settings get global animator_duration_scale" ||
            action === "shell settings get global wifi_on"
          )
            stdout = "1\n";
          else if (action === "shell dumpsys window") stdout = "  mCurrentFocus=null\n";
          else if (/^shell am start -a android\.intent\.action\.VIEW -d .+/s.test(action))
            stdout = "Starting: Intent { act=android.intent.action.VIEW }\n";
          else if (
            /^shell pm (grant|revoke) \S+ android\.permission\.\w+$/.test(action) ||
            /^shell cmd window user-rotation (free|lock [0-3])$/.test(action) ||
            action === "shell settings put system accelerometer_rotation 1"
          )
            stdout = "";
          else if (
            android.startsWith("emulator-") &&
            /^emu sensor set acceleration \S+$/.test(action)
          )
            stdout = "OK\n";
        } else if (ios) {
          if (args[1] === "ui") {
            if (args[3] === "appearance") {
              if (args.length === 4) stdout = `${current}\n`;
              else if (args[4] === "light" || args[4] === "dark") {
                next = args[4];
                stdout = "";
              }
            } else if (args[3] === "content_size" && args.length === 4) stdout = "large\n";
            else if (args[3] === "increase_contrast" && args.length === 4) stdout = "disabled\n";
          } else if (
            args[1] === "spawn" &&
            args[3] === helpers.serveSimAxSettings &&
            args[4] === "status"
          )
            stdout = '{"reduce-motion":"off","voiceover":"off"}\n';
          else if (args[1] === "push" && args[4] === "-" && call.stdin)
            stdout = `Notification sent to '${args[3]}'\n`;
        }
        if (stdout === undefined)
          throw new Error(`Unsupported device command: ${command} ${args.join(" ")}`);
        const result = respond?.(call);
        const code = result?.code ?? 0;
        if (!Number.isInteger(code) || code < 0 || code > 255)
          throw new RangeError(`Invalid exit code: ${code}`);
        if (next && code === 0) appearance.set(key, next);
        return {
          stdout: result?.stdout ?? (code === 0 ? stdout : ""),
          stderr: result?.stderr ?? "",
          code,
        };
      }),
  };
  return { ready, calls };
};
