// @effect-diagnostics nodeBuiltinImport:off - tests the same standalone script used by local and SSH hosts.
import { expect, it } from "@effect/vitest";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import { deviceToolMaintenanceScript } from "./deviceToolMaintenance.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

it("serializes competing maintenance processes after reclaiming a stale lock", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-tool-contention-"));
  try {
    const lock = NodePath.join(root, ".maintenance-lock");
    await NodeFSP.mkdir(lock);
    await NodeFSP.writeFile(
      NodePath.join(lock, "stale-owner.json"),
      JSON.stringify({ pid: 2147483647, identity: "dead" }),
    );
    const script =
      deviceToolMaintenanceScript +
      `
(async () => {
  const root = ${JSON.stringify(root)};
  const marker = maintenancePath.join(root, 'critical-section');
  for (let attempt = 0; attempt < 8; attempt++) await withToolMaintenance(root, () => {
    maintenanceFs.writeFileSync(marker, String(process.pid), { flag: 'wx' });
    for (let check = 0; check < 100; check++) {
      if (maintenanceFs.readFileSync(marker, 'utf8') !== String(process.pid)) throw Error('Overlapping maintenance');
    }
    maintenanceFs.unlinkSync(marker);
  });
})().catch(error => { console.error(error); process.exitCode = 1; });`;
    await Promise.all(Array.from({ length: 6 }, () => exec(process.execPath, ["-e", script])));
    await expect(NodeFSP.stat(lock)).rejects.toThrow();
    expect(await NodeFSP.readdir(root)).toEqual([]);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});
