// The member manager of a space, on web and mobile (.specs/spaces.md →
// "Member manager"): the roles it gives and takes, their words, and what
// removing someone costs them. Shared with the server (spaceMembers router).

/** The roles the member manager toggles on a row. */
export const MANAGED_ROLES = ['OWNER', 'MODERATOR', 'BOARD'] as const;
export type ManagedRole = (typeof MANAGED_ROLES)[number];

export const MANAGED_ROLE_LABEL: Record<ManagedRole, string> = {
  OWNER: 'Owner',
  MODERATOR: 'Moderator',
  BOARD: 'Board team'
};

/** What each role gives, for the remove confirm. */
const ROLE_LOSS: Record<ManagedRole, string> = {
  OWNER: 'owner (settings, roles, deleting the space)',
  MODERATOR: 'moderator (bans, reports, lists)',
  BOARD: 'the board team (locked lists and their cards)'
};

export const LAST_OWNER_ERROR =
  'A space needs an owner. Make someone else an owner first.';

/** The remove confirm: what the member loses, in one step. */
export const removeMemberMessage = (
  username: string,
  roles: readonly ManagedRole[],
  invited: boolean
) => {
  if (invited)
    return `The invitation to @${username} will be cancelled. You can invite them again later.`;
  const lost = roles.map((role) => ROLE_LOSS[role]);
  return lost.length
    ? `@${username} leaves this space and loses their roles: ${lost.join(', ')}. They can be invited back later.`
    : `@${username} leaves this space. They can be invited back later.`;
};

/** Accounts made by the e2e tests (the deploy's sign-in smoke test makes
 *  `e2epk…` ones on production). They never join a space at signup, and the
 *  admin users list can hide them. */
export const TEST_ACCOUNT_PREFIX = 'e2e';

export const isTestAccount = (username: string) =>
  username.toLowerCase().startsWith(TEST_ACCOUNT_PREFIX);
