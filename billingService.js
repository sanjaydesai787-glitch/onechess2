export const PREMIUM_PLANS = {
  monthly: {
    id: "monthly",
    name: "Monthly",
    priceLabel: "$4.99/mo",
    priceCents: 499,
    interval: "month",
    includedCoins: 500,
    description: "Billed every month. Includes 500 coins. Cancel anytime.",
  },
  yearly: {
    id: "yearly",
    name: "Yearly",
    priceLabel: "$39.99/yr",
    priceCents: 3999,
    interval: "year",
    includedCoins: 4000,
    savings: "Save 33%",
    description: "Best value — about $3.33 per month. Includes 4,000 coins.",
  },
};

export const PREMIUM_BENEFITS = [
  "500 coins with Monthly · 4,000 coins with Yearly",
  "Earn coins & invite rewards (Premium only)",
  "Coin games, coin rooms & coin shop spending",
  "100 puzzles/day (Monthly) · Unlimited (Yearly)",
  "Unlimited ONECHESS game reviews",
  "Full OneChess review & analysis board",
  "Exclusive premium tournaments & early registration",
];

export function getPremiumIncludedCoins(plan) {
  const selected = PREMIUM_PLANS[plan === "yearly" ? "yearly" : "monthly"];
  return Number(selected?.includedCoins) || 0;
}

export function isPremiumActive(player) {
  if (!player) return false;
  if (player.role === "organizer") return true;
  if (!player.isPremium) return false;
  if (!player.premiumExpiresAt) return true;
  return new Date(player.premiumExpiresAt).getTime() > Date.now();
}

export function getPremiumStatus(player) {
  const active = isPremiumActive(player);
  return {
    isPremium: active,
    premiumExpiresAt: player?.premiumExpiresAt ?? null,
    premiumPlan: active ? (player?.premiumPlan ?? null) : null,
    billingMode: getBillingMode(),
  };
}

export function isStripeCheckoutConfigured() {
  return Boolean(
    process.env.STRIPE_SECRET_KEY
    && process.env.STRIPE_PRICE_MONTHLY
    && process.env.STRIPE_PRICE_YEARLY,
  );
}

export function isStripeWebhookConfigured() {
  return Boolean(process.env.STRIPE_WEBHOOK_SECRET);
}

export function isStripeConfigured() {
  return isStripeCheckoutConfigured() && isStripeWebhookConfigured();
}

export function getBillingMode() {
  return isStripeCheckoutConfigured() ? "stripe" : "demo";
}

function addDays(date, days) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next.toISOString();
}

function creditPremiumCoins(player, plan, grantKey) {
  const amount = getPremiumIncludedCoins(plan);
  if (!amount || !grantKey) {
    return { player, coinsGranted: 0 };
  }
  const keys = Array.isArray(player.premiumCoinGrantKeys) ? player.premiumCoinGrantKeys : [];
  if (keys.includes(grantKey)) {
    return { player, coinsGranted: 0 };
  }
  return {
    player: {
      ...player,
      coinBalance: (player.coinBalance || 0) + amount,
      coinLifetimeEarned: (player.coinLifetimeEarned || 0) + amount,
      premiumCoinGrantKeys: [...keys.slice(-40), grantKey],
    },
    coinsGranted: amount,
  };
}

export function activatePremium(
  player,
  { plan = "monthly", days = null, grantCoins = false, grantKey = null } = {},
) {
  const resolvedPlan = plan === "yearly" ? "yearly" : "monthly";
  const durationDays = days ?? (resolvedPlan === "yearly" ? 365 : 30);
  let next = {
    ...player,
    isPremium: true,
    premiumPlan: resolvedPlan,
    premiumExpiresAt: addDays(new Date(), durationDays),
    premiumActivatedAt: new Date().toISOString(),
  };

  let coinsGranted = 0;
  if (grantCoins) {
    const credited = creditPremiumCoins(
      next,
      resolvedPlan,
      grantKey || `activate:${resolvedPlan}:${next.premiumActivatedAt}`,
    );
    next = credited.player;
    coinsGranted = credited.coinsGranted;
  }

  next.lastPremiumCoinsGranted = coinsGranted;
  return next;
}

export function deactivatePremium(player) {
  return {
    ...player,
    isPremium: false,
    premiumPlan: null,
    premiumExpiresAt: null,
    stripeSubscriptionId: null,
  };
}

let stripeClient = null;

async function getStripe() {
  if (!isStripeCheckoutConfigured()) return null;
  if (!stripeClient) {
    const { default: Stripe } = await import("stripe");
    stripeClient = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: "2024-06-20" });
  }
  return stripeClient;
}

export async function createCheckoutSession({
  player,
  plan,
  successUrl,
  cancelUrl,
}) {
  const selected = PREMIUM_PLANS[plan];
  if (!selected) {
    throw new Error("invalid_plan");
  }

  if (!isStripeCheckoutConfigured()) {
    return {
      mode: "demo",
      plan: selected.id,
      message: "Stripe is not configured. Use demo activation for local testing.",
    };
  }

  const stripe = await getStripe();
  const priceId = plan === "yearly"
    ? process.env.STRIPE_PRICE_YEARLY
    : process.env.STRIPE_PRICE_MONTHLY;

  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    payment_method_types: ["card"],
    line_items: [{ price: priceId, quantity: 1 }],
    success_url: successUrl,
    cancel_url: cancelUrl,
    client_reference_id: player.username,
    metadata: {
      username: player.username,
      plan: selected.id,
    },
    subscription_data: {
      metadata: {
        username: player.username,
        plan: selected.id,
      },
    },
  });

  return {
    mode: "stripe",
    url: session.url,
    sessionId: session.id,
  };
}

export async function createBillingPortalSession({ player, returnUrl }) {
  if (!isStripeCheckoutConfigured() || !player.stripeCustomerId) {
    throw new Error("billing_portal_unavailable");
  }
  const stripe = await getStripe();
  const session = await stripe.billingPortal.sessions.create({
    customer: player.stripeCustomerId,
    return_url: returnUrl,
  });
  return { url: session.url };
}

export async function confirmCheckoutSession(sessionId, expectedUsername, { findPlayer, savePlayer }) {
  if (!isStripeCheckoutConfigured()) {
    throw new Error("stripe_not_configured");
  }
  if (!sessionId) {
    throw new Error("session_id_required");
  }

  const stripe = await getStripe();
  const session = await stripe.checkout.sessions.retrieve(sessionId, {
    expand: ["subscription"],
  });

  if (session.payment_status !== "paid" && session.status !== "complete") {
    throw new Error("payment_not_complete");
  }

  const username = session.metadata?.username || session.client_reference_id;
  if (!username) {
    throw new Error("session_user_missing");
  }
  if (expectedUsername && username !== expectedUsername) {
    throw new Error("session_user_mismatch");
  }

  const player = findPlayer(username);
  if (!player) {
    throw new Error("user_not_found");
  }

  const plan = session.metadata?.plan === "yearly" ? "yearly" : "monthly";
  const updated = activatePremium(player, {
    plan,
    grantCoins: true,
    grantKey: `checkout:${session.id}`,
  });
  updated.stripeCustomerId = session.customer || player.stripeCustomerId;
  updated.stripeSubscriptionId = typeof session.subscription === "object"
    ? session.subscription?.id
    : session.subscription || player.stripeSubscriptionId;

  const subscription = typeof session.subscription === "object" ? session.subscription : null;
  if (subscription?.current_period_end) {
    updated.premiumExpiresAt = new Date(subscription.current_period_end * 1000).toISOString();
  }

  savePlayer(updated);
  return getPremiumStatus(updated);
}

export async function handleStripeWebhook(rawBody, signature, { findPlayer, savePlayer }) {
  if (!isStripeWebhookConfigured()) {
    throw new Error("stripe_webhook_not_configured");
  }
  const stripe = await getStripe();
  const event = stripe.webhooks.constructEvent(
    rawBody,
    signature,
    process.env.STRIPE_WEBHOOK_SECRET,
  );

  if (event.type === "checkout.session.completed") {
    const session = event.data.object;
    const username = session.metadata?.username || session.client_reference_id;
    const plan = session.metadata?.plan || "monthly";
    const player = findPlayer(username);
    if (player) {
      const updated = activatePremium(player, {
        plan,
        grantCoins: true,
        grantKey: `checkout:${session.id}`,
      });
      updated.stripeCustomerId = session.customer || player.stripeCustomerId;
      updated.stripeSubscriptionId = session.subscription || player.stripeSubscriptionId;
      savePlayer(updated);
    }
  }

  if (event.type === "invoice.paid") {
    const invoice = event.data.object;
    if (invoice.billing_reason === "subscription_cycle") {
      const subscriptionId = typeof invoice.subscription === "string"
        ? invoice.subscription
        : invoice.subscription?.id;
      let username =
        invoice.subscription_details?.metadata?.username
        || invoice.metadata?.username
        || null;
      if (!username && subscriptionId) {
        try {
          const sub = await stripe.subscriptions.retrieve(subscriptionId);
          username = sub.metadata?.username || null;
        } catch {
          username = null;
        }
      }
      const player = username ? findPlayer(username) : null;
      if (player) {
        const plan = player.premiumPlan === "yearly" ? "yearly" : "monthly";
        const updated = activatePremium(player, {
          plan,
          grantCoins: true,
          grantKey: `invoice:${invoice.id}`,
        });
        if (invoice.lines?.data?.[0]?.period?.end) {
          updated.premiumExpiresAt = new Date(invoice.lines.data[0].period.end * 1000).toISOString();
        }
        savePlayer(updated);
      }
    }
  }

  if (event.type === "customer.subscription.updated") {
    const subscription = event.data.object;
    const username = subscription.metadata?.username;
    const player = username ? findPlayer(username) : null;
    if (player) {
      const active = subscription.status === "active" || subscription.status === "trialing";
      const updated = active
        ? activatePremium(player, {
            plan: subscription.metadata?.plan || player.premiumPlan || "monthly",
            grantCoins: false,
          })
        : deactivatePremium(player);
      updated.stripeCustomerId = subscription.customer || player.stripeCustomerId;
      updated.stripeSubscriptionId = subscription.id;
      if (subscription.current_period_end) {
        updated.premiumExpiresAt = new Date(subscription.current_period_end * 1000).toISOString();
      }
      savePlayer(updated);
    }
  }

  if (event.type === "customer.subscription.deleted") {
    const subscription = event.data.object;
    const username = subscription.metadata?.username;
    const player = username ? findPlayer(username) : null;
    if (player) {
      savePlayer(deactivatePremium(player));
    }
  }

  return { received: true };
}
