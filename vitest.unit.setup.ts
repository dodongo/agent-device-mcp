import { tmpdir } from "node:os";
import { vol } from "memfs";
import { beforeEach, vi } from "vitest";

vi.mock("node:fs", async () => {
  const { fs } = await import("memfs");
  type Write = Parameters<typeof fs.writeFile>;
  const writeFile = (path: Write[0], data: Write[1], ...args: [Write[3]] | [Write[2], Write[3]]) => {
    if (args.length === 1) return fs.writeFile(path, data, args[0]);
    const [options, done] = args;
    return fs.writeFile(path, data, typeof options === "string" ? options :
      { ...options, flag: options?.flag ?? "w", mode: options?.mode ?? 0o666 }, done);
  };
  const mock = { ...fs, writeFile };
  return { ...mock, default: mock };
});
vi.mock("node:fs/promises", async () => {
  const { fs } = await import("memfs");
  return { ...fs.promises, default: fs.promises };
});

beforeEach(() => {
  vol.reset();
  vol.mkdirSync(tmpdir(), { recursive: true });
});
