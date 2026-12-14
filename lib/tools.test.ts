import { describe, expect, it } from "@effect/vitest";
import { DeviceOpenTool } from "./tools.ts";

describe("DeviceOpenTool", () => {
  it("keeps one concise description of targeting, UI ownership, and failure handling", () => {
    const description = DeviceOpenTool.description ?? "";
    expect(description.split(/\s+/).length).toBeLessThanOrEqual(95);
    expect(description).toContain("`deviceId` and `hostId` from `device_list`");
    expect(description).toContain("Device panel");
    expect(description).toContain("pinned `agent-device`");
    expect(description).toContain("all UI actions, screenshots, and recordings");
    expect(description).toContain("`simctl`, `idb`, `adb`, or `ssh`");
    expect(description).toContain("builds, installs, and logs");
    expect(description).toContain("Only bypass these tools or reuse/close another session at the user’s explicit request");
    expect(description).toContain("delegated recipes don’t count");
    expect(description).toContain("quote the error and follow its advice once");
    expect(description).toContain("report and stop unless the user requested another route");
    expect(description).toContain("Pass `hostId` and `deviceId` when delegating");
  });
});
