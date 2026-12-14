import type { DeviceToolUnavailableError } from "./schemas.ts";
import type { ThreadId } from "./baseSchemas.ts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export class DeviceCaller extends Context.Service<
  DeviceCaller,
  {
    readonly requireDeviceAccess: Effect.Effect<ThreadId, DeviceToolUnavailableError>;
    readonly workspaceRoot: (threadId: ThreadId) => Effect.Effect<string | undefined>;
  } & (
    | {
        readonly claimHolder: (
          threadId: ThreadId,
        ) => Effect.Effect<{ readonly title: string } | null, unknown>;
        /**
         * Hosts must take this same lock when activating the thread. DeviceService takes it
         * before its lifecycle lock, so hosts may call DeviceService methods while holding it.
         */
        readonly withClaimHolderLock: <A, E, R>(
          threadId: ThreadId,
          effect: Effect.Effect<A, E, R>,
        ) => Effect.Effect<A, E, R>;
      }
    | { readonly claimHolder?: never; readonly withClaimHolderLock?: never }
  )
>()("@dotfiles/device/DeviceCaller") {}
