// @effect-diagnostics nodeBuiltinImport:off - exercises concurrent real CLI subprocesses.
import * as HostProcess from "./internal/HostProcess.ts";
import { describe, expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";
import * as NodeUtil from "node:util";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  bindAgentDeviceLauncher,
  ensureAgentDeviceShim,
} from "./AgentDeviceShim.ts";
import {
  agentDeviceConfigPath,
  agentDeviceSession,
  writeAgentDeviceConfig,
} from "./AgentDeviceTarget.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

/** A loopback port that accepts connections until the scope closes, like T3's device connection. */
const listeningPort = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<NodeNet.Server>((resolve) => {
        const server = NodeNet.createServer((socket) => socket.destroy());
        server.listen(0, "127.0.0.1", () => resolve(server));
      }),
  ),
  (server) => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
).pipe(Effect.map((server) => (server.address() as NodeNet.AddressInfo).port));

describe("host-bound agent commands", () => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "runs both desktop hops as Node with a stripped environment, preserving arguments and exit code",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-target-" });
        const dir = path.join(temp, "quotes '\" $HOME `literal`");
        yield* fs.makeDirectory(dir);
        const desktopApp = path.join(dir, "T3 Code");
        // Dropping Node mode after checking it forces each hop to set it independently.
        yield* fs.writeFileString(
          desktopApp,
          `#!/bin/sh
if [ "\${ELECTRON_RUN_AS_NODE:-}" != "1" ]; then
  echo "started the desktop app" >&2
  exit 134
fi
unset ELECTRON_RUN_AS_NODE
exec '${process.execPath.replaceAll("'", "'\"'\"'")}' "$@"
`,
        );
        yield* fs.chmod(desktopApp, 0o755);
        const entryPath = path.join(dir, "cli.mjs");
        yield* fs.writeFileString(
          entryPath,
          "console.log(JSON.stringify(process.argv.slice(2))); process.exitCode = 23;",
        );
        const shim = yield* ensureAgentDeviceShim({ entryPath, stateDir: dir }).pipe(
          Effect.provideService(HostProcess.ExecutablePath, desktopApp),
          Effect.provideService(HostProcess.IsExecutable, false),
        );
        const args = [
          "snapshot",
          "--config",
          path.join(dir, "config.json"),
          "--session",
          "a!b!c",
          "",
        ];
        const hostPath = (yield* HostProcess.Environment).PATH ?? "";
        yield* Effect.promise(() =>
          expect(
            exec(path.join(shim, "agent-device"), args, {
              env: { PATH: hostPath, HOME: temp },
            }),
          ).rejects.toMatchObject({ code: 23, stdout: `${JSON.stringify(args)}\n`, stderr: "" }),
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("stops before agent-device when T3's device connection is down", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-endpoint-" });
      const entryPath = path.join(dir, "cli.mjs");
      yield* fs.writeFileString(entryPath, "console.log(JSON.stringify(process.argv.slice(2)));");
      const configPath = path.join(dir, "device", "config", "host.json");
      // A port that was just free: nothing listens on it, so a connect is refused.
      const port = yield* Effect.promise(
        () =>
          new Promise<number>((resolve) => {
            const server = NodeNet.createServer();
            server.listen(0, "127.0.0.1", () => {
              const address = server.address() as NodeNet.AddressInfo;
              server.close(() => resolve(address.port));
            });
          }),
      );
      yield* writeAgentDeviceConfig(dir, configPath, {
        baseUrl: `http://127.0.0.1:${port}`,
        token: "secret",
      });
      const command = yield* bindAgentDeviceLauncher({
        entryPath,
        stateDir: dir,
        session: "t3-a",
        targetArgs: ["--config", configPath, "--session", "t3-a"],
      });
      const launch = (args: ReadonlyArray<string>) =>
        exec(process.execPath, [
          path.join(path.dirname(command), "agent-device-launcher.mjs"),
          ...args,
        ]);
      yield* Effect.promise(() =>
        expect(launch(["screenshot", "/tmp/shot.png"])).rejects.toMatchObject({
          code: 1,
          stdout: "",
          stderr: `T3 Code's device connection at 127.0.0.1:${port} is not reachable from this shell (connect ECONNREFUSED). Call device_open again to reconnect; if that succeeds and this repeats, this shell runs in a network sandbox, so run the command with network access, outside the sandbox.\n`,
        }),
      );
      // An explicit --daemon-base-url wins over the config, as it does in agent-device.
      const override = `http://127.0.0.1:${yield* listeningPort}`;
      for (const flag of [["--daemon-base-url", override], [`--daemon-base-url=${override}`]]) {
        expect(
          JSON.parse(
            (yield* Effect.promise(() => launch(["screenshot", "/tmp/shot.png", ...flag]))).stdout,
          ),
        ).toEqual([
          "screenshot",
          "/tmp/shot.png",
          ...flag,
          "--config",
          configPath,
          "--session",
          "t3-a",
        ]);
      }
      // cdp talks to Metro, not to T3's connection, so it still runs.
      expect(
        JSON.parse((yield* Effect.promise(() => launch(["cdp", "target", "list"]))).stdout),
      ).toEqual(["cdp", "target", "list"]);
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.IsExecutable, false),
      Effect.provideService(HostProcess.ExecutablePath, process.execPath),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "tells the agent to reopen the device when the runtime it was bound to is gone",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-stale-" });
        const runtime = path.join(dir, "old-node");
        yield* fs.writeFileString(runtime, "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(runtime, 0o755);
        const command = yield* bindAgentDeviceLauncher({
          entryPath: path.join(dir, "cli.mjs"),
          stateDir: dir,
          session: "t3-a",
          targetArgs: ["--config", "/h.json", "--session", "t3-a"],
        }).pipe(Effect.provideService(HostProcess.ExecutablePath, runtime));
        yield* fs.remove(runtime);
        yield* Effect.promise(() =>
          expect(exec(command, ["snapshot"])).rejects.toMatchObject({
            code: 1,
            stderr: expect.stringContaining("Call device_open again"),
          }),
        );
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
  );

  it.effect("runs two hosts concurrently and only updates the reconnected host", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-target-" });
      const platform = yield* HostProcess.Platform;
      const dir = path.join(
        temp,
        platform === "win32" ? "paths with spaces" : "quotes '\" $HOME `literal`",
      );
      yield* fs.makeDirectory(dir);
      const entryPath = path.join(dir, "cli.mjs");
      yield* fs.writeFileString(
        entryPath,
        `import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
console.log(readFileSync(args[args.indexOf('--config') + 1], 'utf8'));
if (process.env.AGENT_DEVICE_DAEMON_BASE_URL) process.exit(2);`,
      );
      const shim = yield* ensureAgentDeviceShim({ entryPath, stateDir: dir });
      const files = yield* Effect.forEach(["mini", "android"], (host) =>
        agentDeviceConfigPath(dir, host, path),
      );
      const ports = [yield* listeningPort, yield* listeningPort, yield* listeningPort];
      for (const [index, file] of files.entries())
        yield* writeAgentDeviceConfig(dir, file, {
          baseUrl: `http://127.0.0.1:${ports[index]}`,
          token: `token-${index}`,
        });
      const invoke = (file: string) =>
        exec(
          platform === "win32" ? process.execPath : path.join(shim, "agent-device"),
          [
            ...(platform === "win32" ? [path.join(shim, "agent-device-launcher.mjs")] : []),
            "snapshot",
            "--config",
            file,
            "--session",
            "test-session",
          ],
          { env: { ...process.env, AGENT_DEVICE_DAEMON_BASE_URL: "http://wrong-host" } },
        ).then((result) => JSON.parse(result.stdout));
      expect(yield* Effect.promise(() => Promise.all(files.map(invoke)))).toEqual([
        { daemonBaseUrl: `http://127.0.0.1:${ports[0]}`, daemonAuthToken: "token-0" },
        { daemonBaseUrl: `http://127.0.0.1:${ports[1]}`, daemonAuthToken: "token-1" },
      ]);
      const second = yield* fs.readFileString(files[1]!);
      yield* writeAgentDeviceConfig(dir, files[0]!, {
        baseUrl: `http://127.0.0.1:${ports[2]}`,
        token: "new",
      });
      expect((yield* Effect.promise(() => invoke(files[0]!))).daemonAuthToken).toBe("new");
      expect(yield* fs.readFileString(files[1]!)).toBe(second);
      // Hosts with a daemon per device get a file per device, apart from the host's own.
      const perDevice = yield* Effect.forEach(["udid-1", "udid-2"], (device) =>
        agentDeviceConfigPath(dir, "eas", path, device),
      );
      expect(new Set([...perDevice, yield* agentDeviceConfigPath(dir, "eas", path)]).size).toBe(3);
      expect(yield* agentDeviceSession("thread", "mini", "same-id")).not.toBe(
        yield* agentDeviceSession("thread", "android", "same-id"),
      );
      for (const args of [
        ["snapshot"],
        ["snapshot", "--config", files[0]!],
        ["snapshot", "--config", "help"],
        ["--device-needs", "help", "open", "Demo"],
        ["--label", "help", "alert", "accept"],
        ["--modifiers", "version", "keyboard", "press", "A"],
        ["snapshot", "--config", files[0]!, "--session"],
      ]) {
        yield* Effect.promise(() =>
          expect(
            exec(process.execPath, [path.join(shim, "agent-device-launcher.mjs"), ...args]),
          ).rejects.toThrow("Call device_open first"),
        );
      }
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.IsExecutable, true),
      Effect.provideService(HostProcess.ExecutablePath, "/packaged/t3"),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );
  it.effect.each(["SIGTERM", "SIGINT"] as const)(
    "stops agent-device and reports %s when the launcher is terminated",
    (signal) =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-signals-" });
        const entryPath = path.join(dir, "cli.mjs");
        yield* fs.writeFileString(
          entryPath,
          "console.log(process.pid); setInterval(() => {}, 10_000);",
        );
        const cmd = yield* bindAgentDeviceLauncher({
          entryPath,
          stateDir: dir,
          session: "t3-signals",
          targetArgs: ["--config", "/h.json", "--session", "t3-signals"],
        });
        const launcher = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeChildProcess.spawn(
              process.execPath,
              [path.join(path.dirname(cmd), "agent-device-launcher.mjs"), "snapshot"],
              { stdio: ["ignore", "pipe", "ignore"] },
            ),
          ),
          (launcher) => Effect.sync(() => launcher.kill("SIGKILL")),
        );
        const exited = new Promise((resolve) =>
          launcher.once("exit", (code, signal) => resolve({ code, signal })),
        );
        const childPid = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<number>((resolve) =>
                launcher.stdout.once("data", (chunk: Buffer) => resolve(Number(chunk.toString()))),
              ),
          ),
          // Without forwarding, the child would outlive the test.
          (pid) =>
            Effect.sync(() => {
              try {
                process.kill(pid, "SIGKILL");
              } catch {}
            }),
        );
        launcher.kill(signal);
        expect(yield* Effect.promise(() => exited)).toEqual({ code: null, signal });
        expect(() => process.kill(childPid, 0)).toThrow();
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provideService(HostProcess.ExecutablePath, process.execPath),
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
  );

});
