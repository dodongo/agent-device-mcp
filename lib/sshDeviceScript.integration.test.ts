// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off - verifies generated remote scripts using real shell and Node processes.
import * as Effect from "effect/Effect";
import * as HostProcess from "./internal/HostProcess.ts";
import { expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { AGENT_DEVICE_VERSION, DEVICE_HUB_VERSION } from "./DeviceToolchain.ts";
import { quoteRemoteArg, remoteDeviceEnvironment, remoteDeviceScript } from "./sshDeviceScript.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

const executable = async (file: string, body = "exit 0") => {
  await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
  await NodeFSP.writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
};

const hostFreeEnvironment = remoteDeviceEnvironment
  .replace(":/opt/homebrew/bin:/usr/local/bin", "")
  .replace(" /opt/android-studio/jbr", "")
  .replace(" /Applications/Android\\ Studio.app/Contents/jbr/Contents/Home", "");

const runJava = (home: string, path: string, script: string) =>
  exec("/bin/sh", ["-c", `${hostFreeEnvironment}\n${script}`], {
    env: { HOME: home, PATH: path, JAVA_HOME: "" },
  });

const completeSdk = async (sdk: string, adb = "echo Android Debug Bridge") => {
  await executable(NodePath.join(sdk, "platform-tools/adb"), adb);
  await executable(NodePath.join(sdk, "emulator/emulator"));
  await executable(NodePath.join(sdk, "cmdline-tools/latest/bin/avdmanager"));
};

/** Runs the probe through the SSH shell setup, then `after` in that same shell. */
const probeAndroid = (setup: (home: string) => Promise<Record<string, string>>, after = "true") =>
  Effect.promise(async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-sdk-"));
    try {
      const env = await setup(home);
      await executable(NodePath.join(home, "bin/npm"), "echo 10.0.0");
      const probe = NodePath.join(home, "probe.cjs");
      await NodeFSP.writeFile(probe, remoteDeviceScript("fixture", "probe", AGENT_DEVICE_VERSION));
      const result = await exec(
        "/bin/sh",
        ["-c", `${remoteDeviceEnvironment}\n"$NODE" "$PROBE" && ${after}`],
        {
          env: {
            HOME: home,
            PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
            NODE: process.execPath,
            PROBE: probe,
            ...env,
          },
        },
      );
      const [inventory = "", ...rest] = result.stdout.trim().split("\n");
      const android = JSON.parse(inventory).platforms.find(
        (entry: { platform: string }) => entry.platform === "android",
      );
      return { android, after: rest.join("\n") };
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

it.effect("does not offer Android when the SDK adb cannot run", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const { android } = yield* probeAndroid(async (home) => {
      const sdk = NodePath.join(home, "sdk");
      await completeSdk(sdk, "exit 1");
      return { ANDROID_HOME: sdk };
    });
    expect(android).toEqual({ platform: "android", available: false, reason: expect.any(String) });
  }),
);

it.effect("does not offer Android when SDK tools are directories", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const { android } = yield* probeAndroid(async (home) => {
      const sdk = NodePath.join(home, "sdk");
      await executable(NodePath.join(sdk, "platform-tools/adb"), "echo Android Debug Bridge");
      await NodeFSP.mkdir(NodePath.join(sdk, "emulator/emulator"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(sdk, "cmdline-tools/latest/bin/avdmanager"), {
        recursive: true,
      });
      return { ANDROID_HOME: sdk };
    });
    expect(android).toEqual({
      platform: "android",
      available: false,
      reason: expect.stringContaining("Android Emulator"),
    });
  }),
);

it.effect("uses the SDK the probe accepted for later SSH commands", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    let sdk = "";
    const result = yield* probeAndroid(async (home) => {
      // Incomplete default locations must not shadow the configured SDK.
      await NodeFSP.mkdir(NodePath.join(home, "Library/Android/sdk"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(home, "Android/Sdk"), { recursive: true });
      sdk = NodePath.join(home, "custom-sdk");
      await completeSdk(sdk);
      return { ANDROID_SDK_ROOT: sdk };
    }, "command -v emulator");
    expect(result.android).toEqual({ platform: "android", available: true });
    expect(result.after).toBe(NodePath.join(sdk, "emulator/emulator"));
  }),
);

it.effect("finds Android Studio Java for a non-interactive SSH session", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-java-"));
      try {
        const javaHome = NodePath.join(home, ".local/opt/android-studio/jbr");
        await NodeFSP.mkdir(NodePath.join(javaHome, "bin"), { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(javaHome, "bin/java"),
          "#!/bin/sh\necho test-java\n",
          { mode: 0o755 },
        );
        const result = await runJava(home, "/nonexistent", "java");
        expect(result.stdout.trim()).toBe("test-java");
        expect(await NodeFSP.readdir(home)).toEqual([".local"]);
      } finally {
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("finds Android Studio Java on macOS when the java launcher has no JDK", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-java-"));
      try {
        await executable(NodePath.join(home, "bin/java"), "exit 1");
        const javaHome = NodePath.join(home, "Applications/Android Studio.app/Contents/jbr/Contents/Home");
        await executable(NodePath.join(javaHome, "bin/java"), "echo working-java");
        const result = await runJava(home, NodePath.join(home, "bin"), 'echo "$JAVA_HOME"; java');
        expect(result.stdout.trim()).toBe(`${javaHome}\nworking-java`);
      } finally {
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("preserves shell metacharacters and newlines in remote arguments", () =>

  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const value = "quotes ' \" ; $(echo expanded) $HOME\nnext line";
      const result = await exec("sh", ["-c", `printf %s ${quoteRemoteArg(value)}`]);
      expect(result.stdout).toBe(value);
    });
  }),
);

it.effect("rejects a Node release below the pinned agent-device engine floor", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const probe = NodeChildProcess.spawnSync(process.execPath, [], {
      input:
        `Object.defineProperty(process.versions, "node", { value: "22.11.0" });\n` +
        remoteDeviceScript("owner", "probe", AGENT_DEVICE_VERSION),
      env: { HOME: NodeOS.tmpdir(), PATH: NodePath.dirname(process.execPath) },
      encoding: "utf8",
    });
    expect(probe.status).not.toBe(0);
    expect(probe.stderr).toContain("Node 22.12 or newer");
  }),
);

it.effect("stops a daemon left for its owner when starting without agent tools", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-start-"));
      try {
        const state = NodePath.join(home, ".t3/device/hosts/owner");
        const daemonFile = NodePath.join(state, "daemon.json");
        const calls = NodePath.join(home, "calls");
        const failMarker = NodePath.join(home, "fail-stop");
        const entry = NodePath.join(home, "agent-device.mjs");
        await NodeFSP.mkdir(NodePath.join(home, "bin"));
        await NodeFSP.mkdir(state, { recursive: true });
        await NodeFSP.writeFile(
          entry,
          `import * as fs from "node:fs";
fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");
if (fs.existsSync(${JSON.stringify(failMarker)})) process.exitCode = 1;`,
        );
        await NodeFSP.writeFile(
          NodePath.join(state, "agent.json"),
          JSON.stringify({ entryPath: entry }),
        );
        await NodeFSP.writeFile(daemonFile, JSON.stringify({ httpPort: 1, token: "claims" }));
        // An empty PATH leaves no platforms, so the script ends right after the daemon check.
        const start = () =>
          NodeChildProcess.spawnSync(process.execPath, [], {
            input: remoteDeviceScript("owner", "start", AGENT_DEVICE_VERSION),
            env: { HOME: home, PATH: NodePath.join(home, "bin") },
            encoding: "utf8",
          });
        await NodeFSP.writeFile(failMarker, "");
        expect(start().stderr).toContain("Could not stop the agent-device daemon");
        expect(await NodeFSP.readFile(daemonFile, "utf8")).toContain("claims");
        await NodeFSP.rm(failMarker);
        expect(start().stderr).toContain("Android SDK was not found");
        await expect(NodeFSP.access(daemonFile)).rejects.toThrow();
        expect(await NodeFSP.readFile(calls, "utf8")).toBe(
          `daemon stop --state-dir ${state}\ndaemon stop --state-dir ${state}\n`,
        );
      } finally {
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("keeps a daemon record its missing agent CLI cannot stop", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-start-"));
      try {
        const state = NodePath.join(home, ".t3/device/hosts/owner");
        const daemonFile = NodePath.join(state, "daemon.json");
        await NodeFSP.mkdir(NodePath.join(home, "bin"));
        await NodeFSP.mkdir(state, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(state, "agent.json"),
          JSON.stringify({ entryPath: NodePath.join(home, "missing/agent-device.mjs") }),
        );
        const start = async (pid: number) => {
          await NodeFSP.writeFile(
            daemonFile,
            JSON.stringify({ pid, httpPort: 1, token: "claims" }),
          );
          return NodeChildProcess.spawnSync(process.execPath, [], {
            input: remoteDeviceScript("owner", "start", AGENT_DEVICE_VERSION),
            env: { HOME: home, PATH: NodePath.join(home, "bin") },
            encoding: "utf8",
          });
        };
        // This test process stands in for a daemon that is still running.
        expect((await start(process.pid)).stderr).toContain(
          "Could not stop the agent-device daemon",
        );
        expect(await NodeFSP.readFile(daemonFile, "utf8")).toContain("claims");
        const exited = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]).pid;
        expect((await start(exited)).stderr).toContain("Android SDK was not found");
        await expect(NodeFSP.access(daemonFile)).rejects.toThrow();
      } finally {
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("starts the hub with its printed token and installs agent-device from stdin", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-hub-"));
      const run = (mode: "start" | "stop" | "agent-start", archive?: Buffer) =>
        NodeChildProcess.spawnSync(process.execPath, ["-e", remoteDeviceScript("owner", mode, AGENT_DEVICE_VERSION)], {
          input: archive,
          env: {
            HOME: home,
            PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
            ANDROID_HOME: NodePath.join(home, "sdk"),
          },
          encoding: "utf8",
        });
      try {
        const state = NodePath.join(home, ".t3/device/hosts/owner");
        const install = NodePath.join(
          home,
          ".t3/device/tools",
          `expo-device-hub@${DEVICE_HUB_VERSION}`,
        );
        const entry = NodePath.join(install, "node_modules/expo-device-hub/dist/server/cli.mjs");
        await completeSdk(NodePath.join(home, "sdk"));
        await NodeFSP.mkdir(NodePath.dirname(entry), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(install, ".install-complete"), DEVICE_HUB_VERSION);
        // Stands in for the hub: it serves /readyz and prints its startup link.
        await NodeFSP.writeFile(
          entry,
          `import * as http from "node:http";
setTimeout(() => process.exit(0), 60_000);
const args = process.argv.slice(2);
const token = args.includes("--require-token") ? "printed-token" : undefined;
http.createServer((_request, response) => response.end("ok")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
  console.log("  Local:   http://localhost/" + (token ? "?token=" + token : "") + "\\n" + ".".repeat(80) + "\\nold token=incorrect");
  console.log("state-dir=" + process.env.EXPO_DEVICE_HUB_STATE_DIR);
});`,
        );

        await NodeFSP.mkdir(state, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(state, "hub.log"), "”".repeat(24) + "\n", {
          mode: 0o600,
        });
        const started = run("start");
        expect(started.stderr).toBe("");
        expect(JSON.parse(started.stdout).hubToken).toBe("printed-token");
        expect(
          JSON.parse(await NodeFSP.readFile(NodePath.join(state, "hub.json"), "utf8")).token,
        ).toBe("printed-token");
        expect((await NodeFSP.stat(NodePath.join(state, "hub.log"))).mode & 0o077).toBe(0);
        expect(await NodeFSP.readFile(NodePath.join(state, "hub.log"), "utf8")).toContain(
          `state-dir=${state}\n`,
        );
        const packageDir = NodePath.join(home, "package");
        const version = AGENT_DEVICE_VERSION;
        await NodeFSP.mkdir(NodePath.join(packageDir, "bin"), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(packageDir, "package.json"), JSON.stringify({ version: "0.0.0-g456" }));
        const agentSource = `import fs from 'node:fs';
const state = process.env.AGENT_DEVICE_STATE_DIR;
if (state) {
  const { port } = JSON.parse(fs.readFileSync(state + '/hub.json', 'utf8'));
  fs.writeFileSync(state + '/daemon.json', JSON.stringify({ httpPort: port, token: 'agent-token' }));
}`;
        await NodeFSP.writeFile(NodePath.join(packageDir, "bin/agent-device.mjs"), agentSource);
        const pack = async () => (await exec("tar", ["-czf", "-", "-C", packageDir, "."], { encoding: "buffer" })).stdout;
        const tools = NodePath.join(home, ".t3/device/tools");
        expect(run("agent-start", await pack()).stderr).toContain("agent-device package version mismatch");
        expect(await NodeFSP.readdir(tools)).toEqual([`expo-device-hub@${DEVICE_HUB_VERSION}`]);
        await NodeFSP.writeFile(NodePath.join(packageDir, "package.json"), JSON.stringify({ version }));
        const installed = run("agent-start", await pack());
        expect(installed.stderr).toBe("");
        const installDir = NodePath.join(tools, `agent-device@${version}`);
        const entryPath = NodePath.join(installDir, "node_modules/agent-device/bin/agent-device.mjs");
        expect(JSON.parse(installed.stdout)).toMatchObject({ entryPath, token: "agent-token" });
        expect(await NodeFSP.readFile(entryPath, "utf8")).toBe(agentSource);
        expect(await NodeFSP.readFile(NodePath.join(installDir, ".install-complete"), "utf8")).toBe(version);
        expect(run("agent-start", Buffer.from("already installed")).status).toBe(0);

      } finally {
        run("stop");
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);


it.effect.each([false, true])("stop handles a hub that ignores SIGTERM (survives SIGKILL=%s)", (stuck) =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-hub-stop-"));
      const entry = NodePath.join(home, "hub.mjs");
      const state = NodePath.join(home, ".t3/device/hosts/owner");
      await NodeFSP.mkdir(state, { recursive: true });
      await NodeFSP.writeFile(entry, 'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000);');
      const hub = NodeChildProcess.spawn(process.execPath, [entry, "12345"]);
      try {
        await new Promise<void>((resolve, reject) => {
          hub.stdout.once("data", () => resolve());
          hub.once("error", reject);
          hub.once("exit", () => reject(Error("Hub exited before readiness")));
        });
        await NodeFSP.writeFile(NodePath.join(state, "hub.json"), JSON.stringify({
          owner: "owner", entryPath: entry, port: 12345, pid: hub.pid,
        }));
        const preload = NodePath.join(home, "unkillable.cjs");
        const agent = NodePath.join(home, "agent.mjs");
        const marker = NodePath.join(home, "agent-stopped");
        await NodeFSP.writeFile(preload, `
const kill = process.kill.bind(process);
process.kill = (pid, signal) => signal === "SIGKILL" ? true : kill(pid, signal);
`);
        await NodeFSP.writeFile(agent, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "");`);
        await NodeFSP.writeFile(NodePath.join(state, "agent.json"), JSON.stringify({ entryPath: agent }));
        const stop = exec(process.execPath, ["-e", remoteDeviceScript("owner", "stop", AGENT_DEVICE_VERSION)], {
          env: { HOME: home, PATH: "/usr/bin:/bin", ...(stuck ? { NODE_OPTIONS: `--require "${preload}"` } : {}) },
        });
        const record = NodePath.join(state, "hub.json");
        if (stuck) {
          await expect(stop).rejects.toThrow("is still running after SIGKILL");
          expect(JSON.parse(await NodeFSP.readFile(record, "utf8")).pid).toBe(hub.pid);
          expect(hub.signalCode).toBeNull();
        } else {
          await stop;
          expect(hub.signalCode).toBe("SIGKILL");
          await expect(NodeFSP.access(record)).rejects.toMatchObject({ code: "ENOENT" });
        }
        await expect(NodeFSP.access(marker)).resolves.toBeUndefined();
      } finally {
        hub.kill("SIGKILL");
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);
