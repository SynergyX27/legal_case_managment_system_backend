import { env } from "../config/env.js";
import { assert } from "../utils/errors.js";
import { id } from "../validators/schemas.js";
import {
  stripeClient,
  stripeCredentials,
  changePaymentMode,
  paymentConfiguration,
  createCheckout,
  paymentStatus,
  processStripeEvent,
} from "../services/payments.service.js";
export const configuration = async (req, res) =>
  res.json(await paymentConfiguration());
export const setMode = async (req, res) =>
  res.json(await changePaymentMode(req.user, req.body.mode));
export const checkout = async (req, res) =>
  res.json(
    await createCheckout(
      {
        ...req.user,
        mobileReturn: !!req.nativeSession,
        expectedPaymentMode: req.body?.paymentMode,
      },
      id.parse(req.params.id),
    ),
  );
export const status = async (req, res) =>
  res.json(await paymentStatus(req.user, id.parse(req.params.id)));
export async function webhook(req, res) {
  let event;
  for (const mode of ["test", "live"]) {
    const { key, secret } = stripeCredentials(mode);
    if (!key || !secret) continue;
    try {
      const candidate = stripeClient(mode).webhooks.constructEvent(
        req.body,
        req.headers["stripe-signature"],
        secret,
      );
      if (candidate.livemode === (mode === "live")) {
        event = candidate;
        break;
      }
    } catch {}
  }
  if (!event)
    return res
      .status(400)
      .json({ error: "Invalid Stripe webhook signature or mode" });
  await processStripeEvent(event);
  res.json({ received: true });
}
