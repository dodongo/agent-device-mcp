import type * as Scope from "effect/Scope";

import type {
  StateMachine,
  StateOf,
} from "./state-machine.ts";
import type * as DeviceHost from "./DeviceHost.ts";

type SshHostReady = DeviceHost.DeviceHostReady & {
  readonly agentDevice?: DeviceHost.DeviceHostAgentReady["agentDevice"];
};

export type SshHostLifecycle =
  | { readonly kind: "idle" }
  | { readonly kind: "active"; readonly run: symbol; readonly retryScope: Scope.Closeable }
  | {
      readonly kind: "connected";
      readonly run: symbol;
      readonly forward: Scope.Closeable;
      readonly ready: SshHostReady;
    };

export type SshHostActive = StateOf<SshHostLifecycle, "active">;
export type SshHostConnected = StateOf<SshHostLifecycle, "connected">;

type Events = {
  idle: { activating: [run: symbol, retryScope: Scope.Closeable] };
  active: { connected: [forward: Scope.Closeable, ready: SshHostReady]; stopped: [] };
  connected: { disconnected: [retryScope: Scope.Closeable] };
};

export const IDLE_SSH_HOST: StateOf<SshHostLifecycle, "idle"> = { kind: "idle" };

export const sshHostTransitions = {
  idle: {
    activating: (_ctx, _state, run, retryScope): SshHostActive => ({
      kind: "active",
      run,
      retryScope,
    }),
  },
  active: {
    connected: (_ctx, state, forward, ready): SshHostConnected => ({
      kind: "connected",
      run: state.run,
      forward,
      ready,
    }),
    stopped: (_ctx, _state): typeof IDLE_SSH_HOST => IDLE_SSH_HOST,
  },
  connected: {
    disconnected: (_ctx, state, retryScope): SshHostActive => ({
      kind: "active",
      run: state.run,
      retryScope,
    }),
  },
} satisfies StateMachine<undefined, SshHostLifecycle, Events, "idle">;
