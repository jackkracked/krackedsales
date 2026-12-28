/**
 * Absolute base URL for links we hand to Stripe and to clients.
 *
 * Never taken from the request. These links are stored and emailed later, and an Origin header is
 * whatever the caller says it is.
 */
export const APP_ORIGIN: string = (process.env.NEXT_PUBLIC_APP_URL || "https://kracked-sales.vercel.app").replace(/\/$/, "");
