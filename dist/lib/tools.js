import {
  DeviceToolCloseInput,
  DeviceToolError,
  DeviceToolListResult,
  DeviceToolOpenInput,
  DeviceToolOpenResult,
  DeviceToolScreenshotResult,
  DeviceToolTargetInput,
} from "./schemas.js";
import { OrchestratorMcpFailure } from "./internal/OrchestratorMcpFailure.js";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import { DeviceCaller } from "./DeviceCaller.js";

const DeviceToolFailure = Schema.Union([DeviceToolError, OrchestratorMcpFailure]);

export const DeviceListTool = Tool.make("device_list", {
  description:
    "List iOS Simulators, Android Emulators, host capabilities, and devices open in this thread's Device panel. Call before `device_open` if deviceId is unknown.",
  // An empty struct serializes as `anyOf [object, array]`, which some
  // providers reject and then drop every tool on the server with it.
  parameters: Schema.Struct({
    hostId: Schema.optional(
      Schema.String.annotate({ description: "Limit to one device host. Defaults to all hosts." }),
    ),
  }),
  success: DeviceToolListResult,
  failure: DeviceToolFailure,
})
  .annotate(Tool.Title, "List devices")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

export const DeviceOpenTool = Tool.make("device_open", {
  description:
    "Open a simulator or emulator in this thread’s Device panel (boot if needed, `deviceId` and `hostId` from `device_list`). Use the returned pinned `agent-device` CLI for all UI actions, screenshots, and recordings, not `simctl`, `idb`, `adb`, or `ssh` (fine for builds, installs, and logs). Only bypass these tools or reuse/close another session at the user’s explicit request (delegated recipes don’t count). On failure, quote the error and follow its advice once. If it persists, report and stop unless the user requested another route. Pass `hostId` and `deviceId` when delegating.",
  parameters: DeviceToolOpenInput,
  success: DeviceToolOpenResult,
  failure: DeviceToolFailure,
})
  .annotate(Tool.Title, "Open device")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

export const DeviceScreenshotTool = Tool.make("device_screenshot", {
  description: "PNG screenshot of an open device. Use `agent-device` CLI for input.",
  parameters: DeviceToolTargetInput,
  success: DeviceToolScreenshotResult,
  failure: DeviceToolFailure,
})
  .annotate(Tool.Title, "Screenshot device")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

export const DeviceCloseTool = Tool.make("device_close", {
  description: "Close a device in the Device panel (`shutdown=true` powers it off).",
  parameters: DeviceToolCloseInput,
  success: Schema.Record(Schema.String, Schema.Never),
  failure: DeviceToolFailure,
})
  .annotate(Tool.Title, "Close device")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

export const DeviceToolkit = Toolkit.make(
  DeviceListTool.addDependency(DeviceCaller),
  DeviceOpenTool.addDependency(DeviceCaller),
  DeviceScreenshotTool.addDependency(DeviceCaller),
  DeviceCloseTool.addDependency(DeviceCaller),
);
