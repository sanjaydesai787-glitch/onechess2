/** Shared coin pack tiers — keep in sync with COIN_PACKS in coinService.js / coinShop.ts */
export const COIN_PACK_TIERS = [
  { id: "starter", packId: "pack-starter", priceCents: 99, coins: 100 },
  { id: "popular", packId: "pack-popular", priceCents: 199, coins: 200 },
  { id: "mega", packId: "pack-mega", priceCents: 399, coins: 400 },
];

export function formatPriceCents(priceCents) {
  return `$${(priceCents / 100).toFixed(2)}`;
}

export function getTierForCoinAmount(coins) {
  const amount = Math.floor(Number(coins) || 0);
  if (amount >= 400) return COIN_PACK_TIERS[2];
  if (amount >= 200) return COIN_PACK_TIERS[1];
  return COIN_PACK_TIERS[0];
}

export function getTierForPriceCents(priceCents) {
  const cents = Math.floor(Number(priceCents) || 0);
  if (cents >= 399) return COIN_PACK_TIERS[2];
  if (cents >= 199) return COIN_PACK_TIERS[1];
  return COIN_PACK_TIERS[0];
}

export function calculatePriceCentsForCoins(coins) {
  const amount = Math.max(1, Math.floor(Number(coins) || 0));
  const tier = getTierForCoinAmount(amount);
  return Math.max(1, Math.ceil((amount * tier.priceCents) / tier.coins));
}

export function calculateCoinsForPriceCents(priceCents) {
  const cents = Math.max(1, Math.floor(Number(priceCents) || 0));
  const tier = getTierForPriceCents(cents);
  return Math.max(1, Math.floor((cents * tier.coins) / tier.priceCents));
}

export function quoteCustomCoinPack(coins) {
  const amount = Math.max(1, Math.floor(Number(coins) || 0));
  const tier = getTierForCoinAmount(amount);
  const priceCents = calculatePriceCentsForCoins(amount);
  return {
    coins: amount,
    priceCents,
    priceLabel: formatPriceCents(priceCents),
    tierId: tier.id,
    tierName: tier.id.charAt(0).toUpperCase() + tier.id.slice(1),
    rateLabel: `${tier.coins} coins / ${formatPriceCents(tier.priceCents)}`,
  };
}
