import { setupNetwork } from "@msw/cloudflare";

/** One MSW network for the whole test file; outbound fetches from the Worker and its Durable Objects go through it. */
export const network = setupNetwork();
