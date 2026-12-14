import { tmpdir } from "node:os";
import { nodePath } from "./internal/HostProcess.test-support.ts";
import * as Effect from "effect/Effect";
import * as NodePathLayer from "@effect/platform-node/NodePath";
import * as ProcessRunner from "./internal/processRunner.ts";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect, it } from "@effect/vitest";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import toolVersions from "./deviceToolVersions.json" with { type: "json" };
import { pruneLocalDeviceTools, deviceToolMaintenanceScript } from "./deviceToolMaintenance.ts";

import * as NodeFS from "node:fs";
import { runInNewContext } from "node:vm";

const prune = async (
  root: string,
  name: string,
  version: string,
  flat: boolean,
  stdout = "node",
  status = 0,
  running: readonly number[] = [],
) => {
  let now = 0;
  let sequence = 0;
  const modules: Record<string, unknown> = {
    "node:fs": NodeFS,
    "node:path": NodePath,
    "node:crypto": {
      randomUUID: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
    },
    "node:child_process": {
      spawnSync: (command: string, args: string[]) => {
        expect([command, ...args]).toEqual(["ps", "-ax", "-o", "command="]);
        return { status, stdout };
      },
    },
  };
  await runInNewContext(
    `${deviceToolMaintenanceScript}\npruneTools(root, [[name, version]], flat)`,
    {
      require: (id: string) => modules[id],
      process: {
        pid: 42,
        platform: "linux",
        kill: (pid: number, signal: number) => {
          if (signal !== 0) throw new Error("Unexpected signal");
          if (pid === 42 || running.includes(pid)) return true;
          throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
        },
      },
      Date: { now: () => now },
      setTimeout: (resume: () => void, delay: number) => {
        expect(delay).toBe(50);
        now += delay;
        if (now > 30000) throw new Error("Lock retry exceeded deadline");
        queueMicrotask(resume);
      },
      root,
      name,
      version,
      flat,
    },
  );
};

describe.each([false, true])("device tool cleanup, flat=%s", (flat) => {
  it("keeps current, previous, active and incomplete installs, pruning unused completed versions", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(tmpdir(), "t3-tool-cleanup-"));
    const name = "expo-device-hub";
    const directory = (version: string) =>
      flat ? NodePath.join(root, `${name}@${version}`) : NodePath.join(root, name, version);
    try {
      for (const version of ["0.1.0", "0.2.0", "0.3.0", "0.4.0", "0.5.0", "0.6.0"]) {
        await NodeFSP.mkdir(directory(version), { recursive: true });
        if (version === "0.5.0") continue;
        const sentinel = NodePath.join(directory(version), ".install-complete");
        await NodeFSP.writeFile(sentinel, version);
        await NodeFSP.utimes(
          sentinel,
          Number(version.split(".")[1]),
          Number(version.split(".")[1]),
        );
      }
      await prune(
        root,
        name,
        "0.6.0",
        flat,
        NodePath.join(directory("0.2.0"), "active-helper.cjs"),
      );
      await expect(NodeFSP.stat(directory("0.1.0"))).rejects.toThrow();
      await expect(NodeFSP.stat(directory("0.3.0"))).rejects.toThrow();
      for (const version of ["0.2.0", "0.4.0", "0.5.0", "0.6.0"])
        expect((await NodeFSP.stat(directory(version))).isDirectory()).toBe(true);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("prunes against the agent-device pin, whose version carries build metadata", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(tmpdir(), "t3-tool-cleanup-"));
    const name = "agent-device";
    const required = toolVersions["agent-device"];
    const directory = (version: string) =>
      flat ? NodePath.join(root, `${name}@${version}`) : NodePath.join(root, name, version);
    try {
      for (const [index, version] of ["0.21.30", "0.21.41", required].entries()) {
        await NodeFSP.mkdir(directory(version), { recursive: true });
        const sentinel = NodePath.join(directory(version), ".install-complete");
        await NodeFSP.writeFile(sentinel, version);
        await NodeFSP.utimes(sentinel, index + 1, index + 1);
      }
      await prune(root, name, required, flat);
      await expect(NodeFSP.stat(directory("0.21.30"))).rejects.toThrow();
      for (const version of ["0.21.41", required])
        expect((await NodeFSP.stat(directory(version))).isDirectory()).toBe(true);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps every install when the process scan fails", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(tmpdir(), "t3-tool-scan-"));
    try {
      for (const version of ["0.1.0", "0.2.0", "0.3.0"]) {
        const dir = flat
          ? NodePath.join(root, `expo-device-hub@${version}`)
          : NodePath.join(root, "expo-device-hub", version);
        await NodeFSP.mkdir(dir, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(dir, ".install-complete"), version);
      }
      await prune(root, "expo-device-hub", "0.3.0", flat, "", 1);
      const parent = flat ? root : NodePath.join(root, "expo-device-hub");
      expect((await NodeFSP.readdir(parent)).length).toBe(3);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("does not prune before the required version has completed installation", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(tmpdir(), "t3-tool-cleanup-"));
    try {
      const dir = flat
        ? NodePath.join(root, "expo-device-hub@0.1.0")
        : NodePath.join(root, "expo-device-hub/0.1.0");
      await NodeFSP.mkdir(dir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(dir, ".install-complete"), "0.1.0");
      await prune(root, "expo-device-hub", "0.6.0", flat);
      expect((await NodeFSP.stat(dir)).isDirectory()).toBe(true);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

it.effect("maintenance failures retain safe context and the original process result", () =>
  Effect.gen(function* () {
    const output = {
      code: ChildProcessSpawner.ExitCode(1),
      stdout: "",
      stderr: "private child diagnostics",
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    };
    for (const [operation, run] of [["prune", pruneLocalDeviceTools]] as const) {
      const error = yield* run("/tools", nodePath, "hub").pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, { run: () => Effect.succeed(output) }),
        Effect.flip,
      );
      expect(error).toMatchObject({
        _tag: "DeviceToolMaintenanceError",
        operation,
        tool: "hub",
        exitCode: 1,
        cause: output,
      });
      expect(error.message).toBe(`Device tool ${operation} failed for hub (exit code 1).`);
      expect(error.message).not.toContain(output.stderr);
    }
  }).pipe(Effect.provide(NodePathLayer.layer)),
);

it.effect("pruneLocalDeviceTools: prunes against the fork pin without installing", () =>
  Effect.gen(function* () {
    const seen: string[] = [];
    yield* pruneLocalDeviceTools("/state", "node", "agent").pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: ({ command, args }) => {
          seen.push(command);
          expect(args?.[1]).toContain(
            JSON.stringify([["agent-device", toolVersions["agent-device"]]]),
          );
          expect(args?.[1]).not.toContain("npm install");
          return Effect.succeed({
            code: ChildProcessSpawner.ExitCode(0),
            stdout: "",
            stderr: "",
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          });
        },
      }),
    );
    expect(seen).toEqual(["node"]);
  }).pipe(Effect.provide(NodePathLayer.layer)),
);

it.each([true, false])(
  "prune: waits for live owners and reclaims dead locks (alive=%s)",
  async (alive) => {
    const root = await NodeFSP.mkdtemp(NodePath.join(tmpdir(), "t3-tool-lock-"));
    try {
      const lock = NodePath.join(root, ".maintenance-lock");
      await NodeFSP.mkdir(lock);
      await NodeFSP.writeFile(NodePath.join(lock, "owner.json"), JSON.stringify({ pid: 43 }));
      const result = prune(root, "agent-device", "1.0.0", true, "node", 0, alive ? [43] : []);
      if (alive) {
        await expect(result).rejects.toThrow("Device tool maintenance is locked");
        expect(await NodeFSP.readdir(lock)).toEqual(["owner.json"]);
      } else await result;
      expect(await NodeFSP.readdir(root)).toEqual(alive ? [".maintenance-lock"] : []);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);
