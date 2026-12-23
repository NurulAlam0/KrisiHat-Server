import Stripe from "stripe";
import { env, isTestStripeSecretKey } from "../../config/env";
import { AppError } from "../../utils/AppError";

export interface CheckoutSessionInput {
  readonly paymentId: string;
  readonly paymentRef: string;
  readonly orderId: string;
  readonly orderRef: string;
  readonly buyerEmail: string;
  readonly batchTitle: string;
  readonly quantityKg: number;
  readonly amount: number;
}

export interface CheckoutSessionResult {
  readonly id: string;
  readonly url: string | null;
  readonly expires_at: number | null;
  readonly payment_intent: string | { readonly id: string } | null;
  readonly customer: string | { readonly id: string } | null;
}

export interface StripeGateway {
  assertTestBdtEligibility(): Promise<void>;
  createCheckoutSession(
    input: CheckoutSessionInput,
    idempotencyKey: string,
  ): Promise<CheckoutSessionResult>;
  retrieveCheckoutSession?(sessionId: string): Promise<Stripe.Checkout.Session | null>;
  constructWebhookEvent(payload: Buffer, signature: string): Stripe.Event;
}

function configurationError(code: string, message: string): AppError {
  return new AppError(503, message, true, { code });
}

function isLiveStripeSecretKey(value: string): boolean {
  return /^sk_live_/.test(value);
}

function resolvedCheckoutCurrency(): string {
  const currency = (env.STRIPE_CURRENCY ?? "").trim().toLowerCase();
  if (currency !== "bdt") {
    throw configurationError(
      "PAYMENT_CURRENCY_UNAVAILABLE",
      "Stripe Checkout is available only when BDT is explicitly configured.",
    );
  }
  return currency;
}

export function isStripeCheckoutUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "checkout.stripe.com";
  } catch {
    return false;
  }
}

export interface StripeAccountIdentity {
  readonly id: string;
  readonly country: string | null;
  readonly default_currency: string | null;
  readonly charges_enabled: boolean;
  readonly details_submitted: boolean;
}

/**
 * Test-mode configuration validation, deliberately separate from live
 * merchant activation validation.
 *
 * Live secret keys are rejected unconditionally. A test key only needs to be
 * an explicit sk_test_ key with BDT configured. Account activation fields
 * (charges_enabled, details_submitted), default_currency and country payment
 * capabilities are live-account conditions: they must not prevent a Test Mode
 * Checkout Session from being attempted. Stripe's Create Checkout Session
 * response remains authoritative for whether the session can actually be
 * created, and its errors are surfaced to the caller.
 */
export function assertStripeTestEligibility(input: {
  readonly secretKey: string | undefined;
  readonly currency: string | undefined;
  readonly accountId: string | undefined;
  readonly account: StripeAccountIdentity;
}): { readonly accountId: string; readonly currency: string } {
  if (input.secretKey === undefined || input.secretKey === "") {
    throw new AppError(503, "Stripe test payments are not configured.", true, {
      code: "PAYMENT_CONFIGURATION_MISSING",
    });
  }
  if (isLiveStripeSecretKey(input.secretKey)) {
    throw new AppError(
      503,
      "Live Stripe secret keys are not permitted; use an sk_test_ key.",
      true,
      { code: "PAYMENT_LIVE_KEY_REJECTED" },
    );
  }
  if (!isTestStripeSecretKey(input.secretKey)) {
    throw new AppError(503, "Stripe test payments are not configured.", true, {
      code: "PAYMENT_CONFIGURATION_MISSING",
    });
  }
  const currency = (input.currency ?? "").trim().toLowerCase();
  if (currency !== "bdt") {
    throw new AppError(
      503,
      "Stripe Checkout is available only when BDT is explicitly configured.",
      true,
      { code: "PAYMENT_CURRENCY_UNAVAILABLE" },
    );
  }
  if (input.accountId !== undefined && input.account.id !== input.accountId) {
    throw new AppError(
      503,
      "The Stripe API key does not belong to the configured test account.",
      true,
      { code: "PAYMENT_ACCOUNT_NOT_ELIGIBLE" },
    );
  }
  return { accountId: input.account.id, currency };
}

function stripeClient(): Stripe {
  const secretKey = env.STRIPE_SECRET_KEY;
  if (secretKey === undefined || !isTestStripeSecretKey(secretKey)) {
    throw configurationError(
      "PAYMENT_CONFIGURATION_MISSING",
      "Stripe test payments are not configured.",
    );
  }
  return new Stripe(secretKey);
}

export function createStripeGateway(): StripeGateway {
  let client: Stripe | undefined;

  const getClient = (): Stripe => {
    client ??= stripeClient();
    return client;
  };

  return {
    async assertTestBdtEligibility(): Promise<void> {
      const secretKey = env.STRIPE_SECRET_KEY;
      if (secretKey === undefined) {
        throw configurationError(
          "PAYMENT_CONFIGURATION_MISSING",
          "Stripe test payments are not configured.",
        );
      }
      if (isLiveStripeSecretKey(secretKey)) {
        throw configurationError(
          "PAYMENT_LIVE_KEY_REJECTED",
          "Live Stripe secret keys are not permitted; use an sk_test_ key.",
        );
      }
      if (!isTestStripeSecretKey(secretKey)) {
        throw configurationError(
          "PAYMENT_CONFIGURATION_MISSING",
          "Stripe test payments are not configured.",
        );
      }
      const accountId = env.STRIPE_TEST_ACCOUNT_ID;
      try {
        const account = await getClient().accounts.retrieveCurrent();
        assertStripeTestEligibility({
          secretKey,
          currency: env.STRIPE_CURRENCY,
          accountId,
          account: {
            id: account.id,
            country: account.country ?? null,
            default_currency: account.default_currency ?? null,
            charges_enabled: account.charges_enabled === true,
            details_submitted: account.details_submitted === true,
          },
        });
        console.info("[payments] Stripe test account identity:", {
          accountId: account.id,
          country: account.country,
          defaultCurrency: account.default_currency,
          chargesEnabled: account.charges_enabled,
          detailsSubmitted: account.details_submitted,
        });
      } catch (error) {
        if (error instanceof AppError) throw error;
        console.error("[payments] Stripe account identity lookup failed.", {
          errorType: error instanceof Error ? error.name : "UnknownError",
        });
        throw configurationError(
          "PAYMENT_ELIGIBILITY_UNAVAILABLE",
          "Stripe account identity could not be verified.",
        );
      }
    },

    async createCheckoutSession(
      input: CheckoutSessionInput,
      idempotencyKey: string,
    ): Promise<Stripe.Checkout.Session> {
      const successUrl = new URL("/payment/success", env.CLIENT_URL).toString();
      const cancelUrl = new URL("/payment/cancel", env.CLIENT_URL).toString();
      const currency = resolvedCheckoutCurrency();
      const metadata = {
        paymentId: input.paymentId,
        paymentRef: input.paymentRef,
        orderId: input.orderId,
        orderRef: input.orderRef,
      };
      return getClient().checkout.sessions.create(
        {
          mode: "payment",
          currency,
          customer_email: input.buyerEmail,
          client_reference_id: input.orderId,
          success_url: `${successUrl}?session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: cancelUrl,
          metadata,
          payment_intent_data: { metadata },
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency,
                unit_amount: input.amount,
                product_data: {
                  name: input.batchTitle,
                  description: `${input.quantityKg} kg harvest order`,
                },
              },
            },
          ],
        },
        { idempotencyKey },
      );
    },

    async retrieveCheckoutSession(sessionId: string): Promise<Stripe.Checkout.Session | null> {
      if (!/^cs_test_[A-Za-z0-9_]{8,}$/.test(sessionId)) {
        return null;
      }
      return getClient().checkout.sessions.retrieve(sessionId);
    },

    constructWebhookEvent(payload: Buffer, signature: string): Stripe.Event {
      const signingSecret = env.STRIPE_WEBHOOK_SECRET;
      if (signingSecret === undefined) {
        throw configurationError(
          "PAYMENT_WEBHOOK_NOT_CONFIGURED",
          "Stripe webhook verification is not configured.",
        );
      }
      return getClient().webhooks.constructEvent(payload, signature, signingSecret);
    },
  };
}

export const stripeGateway = createStripeGateway();
