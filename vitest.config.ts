import { defineConfig } from "vitest/config";

const integration = "**/*.integration.test.ts";

export default defineConfig({
  test: {
    environment: "node",
    maxWorkers: 1,
    projects: [
      {
        extends: true,
        ssr: { noExternal: ["@effect/platform-node", "@effect/platform-node-shared"] },
        test: {
          name: "unit",
          setupFiles: ["./vitest.unit.setup.ts"],
          include: ["lib/**/*.test.ts"],
          exclude: [integration],
          isolate: false,
          execArgv: ["--experimental-vm-modules", "--permission", "--allow-fs-read=*"],
        },
      },
      {
        extends: true,
        test: {
          name: "integration",
          include: ["*.test.ts", "lib/**/*.integration.test.ts"],
          hookTimeout: 60_000,
          testTimeout: 60_000,
        },
      },
    ],
  },
});
