import { expect, it } from "vitest";

import { deviceLeaseTransitions, PENDING_LEASE } from "./device-lease-machine.ts";

it("deviceLeaseTransitions: closes a session that ends before attachment", () => {
  const closing = deviceLeaseTransitions.pending.endRequested(undefined, PENDING_LEASE);
  expect(closing.kind).toBe("closing");
  expect(deviceLeaseTransitions.closing.finished(undefined, closing).kind).toBe("closed");
});

it("deviceLeaseTransitions: only an explicit release ends an attached lease", () => {
  const leased = deviceLeaseTransitions.pending.attached(undefined, PENDING_LEASE);
  expect(leased.kind).toBe("leased");
  const afterTimeout = deviceLeaseTransitions.leased.endRequested(undefined, leased, "timeout");
  expect(afterTimeout.kind).toBe("leased");
  const ending = deviceLeaseTransitions.leased.endRequested(undefined, leased, "release");
  expect(ending.kind).toBe("closing");
  expect(
    ending.kind === "closing" && deviceLeaseTransitions.closing.finished(undefined, ending).kind,
  ).toBe("closed");
});
