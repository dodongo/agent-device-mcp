import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { resolutionContract } from "./localSshDeviceHost.test-support.ts";

it.live("isLocalSshDeviceHost: matches isolated ssh configuration and localhost resolution", () =>
  resolutionContract.pipe(Effect.provide(NodeServices.layer)),
);
