import type {
  StateMachine,
  StateOf,
} from "./state-machine.ts";

export type DeviceLease =
  | { readonly kind: "pending" }
  | { readonly kind: "leased" }
  | { readonly kind: "closing" }
  | { readonly kind: "closed" };

type State<K extends DeviceLease["kind"]> = StateOf<DeviceLease, K>;

export type LeaseEnd = "timeout" | "release";

type Events = {
  pending: { attached: []; endRequested: [] };
  leased: { endRequested: [reason: LeaseEnd] };
  closing: { finished: [] };
  closed: Record<PropertyKey, never>;
};

export const PENDING_LEASE: State<"pending"> = { kind: "pending" };
const LEASED: State<"leased"> = { kind: "leased" };
const CLOSING: State<"closing"> = { kind: "closing" };
const CLOSED: State<"closed"> = { kind: "closed" };

export const deviceLeaseTransitions = {
  pending: {
    attached: (_ctx, _state): State<"leased"> => LEASED,
    endRequested: (_ctx, _state): State<"closing"> => CLOSING,
  },
  leased: {
    endRequested: (_ctx, state, reason): State<"leased"> | State<"closing"> =>
      reason === "timeout" ? state : CLOSING,
  },
  closing: {
    finished: (_ctx, _state): State<"closed"> => CLOSED,
  },
  closed: {},
} satisfies StateMachine<undefined, DeviceLease, Events, "pending", ["release","leased","closing"] | ["requires","closing","closed"] | ["forbids","closing","leased"] | ["progress","leased","wait"]>;
