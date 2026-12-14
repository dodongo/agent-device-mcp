import * as NodeChildProcess from "node:child_process";
import { expect, it } from "vitest";
import packageJson from "./package.json" with { type: "json" };

it("loads every export in Node without type stripping, as it does under node_modules", () => {
  const imports = Object.keys(packageJson.exports)
    .map((subpath) =>
      subpath.endsWith(".json")
        ? `await import("@dotfiles/device/${subpath.slice(2)}", { with: { type: "json" } });`
        : `await import("@dotfiles/device/${subpath.slice(2)}");`,
    )
    .join("\n");
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    ["--no-strip-types", "--input-type=module", "--eval", imports],
    { cwd: import.meta.dirname, encoding: "utf8" },
  );
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
});
