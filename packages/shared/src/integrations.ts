import type { Provider } from "./schemas";

/**
 * External sync points that are interface stubs in v0.1 (listed in KNOWN_LIMITS.md).
 * Implement these to pull revenue from Stripe and invoice totals from the providers;
 * the Margins page already renders whatever they return.
 */

export interface RevenueSync {
  readonly name: string;
  /** Revenue per customer for one month ("YYYY-MM"). */
  fetchMonth(month: string): Promise<{ kind: "user" | "org"; externalId: string; amountMicro: bigint }[]>;
}

export interface ProviderUsageSync {
  readonly provider: Provider;
  /** The provider's billed total for one month ("YYYY-MM"), or null when not connected. */
  monthTotalMicro(month: string): Promise<bigint | null>;
}

export const stripeRevenueSync: RevenueSync = {
  name: "stripe",
  async fetchMonth() {
    throw new Error("Stripe revenue sync is not implemented in v0.1; use manual entry or CSV upload");
  },
};

const notConnected = (provider: Provider): ProviderUsageSync => ({ provider, monthTotalMicro: async () => null });

export const providerUsageSync: Record<Provider, ProviderUsageSync> = {
  openai: notConnected("openai"),
  anthropic: notConnected("anthropic"),
  gemini: notConnected("gemini"),
};
