// Marketing email consent (.specs/marketing-email.md). Platform-free: the
// server, factiii.com, the Factiii app and both Oakbox clients read these.

/**
 * A brand's consent is its own: Factiii and Oakbox share accounts, but saying
 * yes to one says nothing about the other. The values are the email sign-in app
 * keys (`emailLogin.apps`), so a sign-up maps to its brand as is.
 */
export const MARKETING_BRANDS = ['factiii', 'oakbox'] as const;
export type MarketingBrand = (typeof MARKETING_BRANDS)[number];

/** The sign-up checkbox. Always starts unchecked (EU/UK consent rules). */
export const MARKETING_OPT_IN_LABEL =
  'Email me product news and tips (you can unsubscribe any time)';

/** The Settings toggle. */
export const MARKETING_TOGGLE_TITLE = 'Product news and tips';
export const MARKETING_TOGGLE_DESCRIPTION =
  'Occasional emails about what is new. Sign-in and security emails always come, whatever this says.';
