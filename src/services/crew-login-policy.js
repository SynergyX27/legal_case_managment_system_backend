import { assert } from "../utils/errors.js";
export const CREW_MOBILE_MESSAGE = "Please download and sign in to the relmm mobile app to access your crew account.";
export function requireMobileForCrew(user, nativeSession = null) {
  assert(user?.role !== "crew" || !!nativeSession, 403, CREW_MOBILE_MESSAGE);
}
