import test from "node:test";
import assert from "node:assert/strict";
import { requireMobileForCrew, CREW_MOBILE_MESSAGE } from "../src/services/crew-login-policy.js";

test("crew requires a native session", () => {
  assert.throws(() => requireMobileForCrew({ role: "crew" }), {
    status: 403, message: CREW_MOBILE_MESSAGE,
  });
  assert.doesNotThrow(() => requireMobileForCrew({ role: "crew" }, { id: "native" }));
});
test("other roles retain web access", () => {
  for (const role of ["owner", "manager", "staff", "customer"])
    assert.doesNotThrow(() => requireMobileForCrew({ role }));
});
