import { graphFetch } from './graphFetch';

// Microsoft's device-code sign-in, run by a person's own runner
// (.specs/runner-vault.md "OneDrive on the runner"). A PUBLIC client: a client
// id and no secret, so nothing here needs Factiii's server. The person types a
// short code at microsoft.com on any device; the refresh token comes back to
// the runner and stays there.
//
// Read-only on purpose: a runner's token can read the drive and never change
// it. Putting files into OneDrive stays the server's (Files.ReadWrite).

// Personal Microsoft accounts, the registration the runner's client id is
// made for ("Personal Microsoft accounts only"; /common rejects it with
// AADSTS9002346).
const AUTH_BASE = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
export const ONEDRIVE_RUNNER_SCOPE = 'offline_access Files.Read';
const MS_PER_SECOND = 1000;

type Fetch = typeof fetch;

const form = (fields: Record<string, string>): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString()
});

export type DeviceCodeStart = {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  /** Seconds the code stays good. */
  expiresIn: number;
  /** Seconds to wait between polls. */
  interval: number;
};

/** Begin the sign-in: the code and the page to type it on. */
export async function startDeviceCode(
  clientId: string,
  fetchImpl: Fetch = fetch
): Promise<DeviceCodeStart> {
  const res = await graphFetch(
    `${AUTH_BASE}/devicecode`,
    form({ client_id: clientId, scope: ONEDRIVE_RUNNER_SCOPE }),
    { fetchImpl }
  );
  if (!res.ok) {
    throw new Error(
      `Microsoft did not start the sign-in (${res.status}): ${(await res.text()).slice(0, 300)}`
    );
  }
  const data = (await res.json()) as {
    device_code: string;
    user_code: string;
    verification_uri: string;
    expires_in: number;
    interval: number;
  };
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    expiresIn: data.expires_in,
    interval: data.interval
  };
}

export type OneDriveTokens = {
  accessToken: string;
  refreshToken: string;
  /** ms since the epoch. */
  expiresAt: number;
};

type TokenBody = {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
};

const tokensOf = (
  body: TokenBody,
  fallbackRefresh: string
): OneDriveTokens => ({
  accessToken: body.access_token,
  // Microsoft rotates the refresh token on each use; keep the old one when no
  // new one came back.
  refreshToken: body.refresh_token || fallbackRefresh,
  expiresAt: Date.now() + body.expires_in * MS_PER_SECOND
});

export type DevicePoll =
  | { status: 'pending' }
  | { status: 'expired' }
  | { status: 'declined' }
  | { status: 'error'; message: string }
  | { status: 'complete'; tokens: OneDriveTokens };

/** Ask once whether the person has typed the code yet. */
export async function pollDeviceCode(
  clientId: string,
  deviceCode: string,
  fetchImpl: Fetch = fetch
): Promise<DevicePoll> {
  const res = await graphFetch(
    `${AUTH_BASE}/token`,
    form({
      grant_type: DEVICE_CODE_GRANT,
      client_id: clientId,
      device_code: deviceCode
    }),
    { fetchImpl }
  );
  if (res.ok) {
    const body = (await res.json()) as TokenBody;
    if (!body.refresh_token) {
      return { status: 'error', message: 'Microsoft sent no refresh token.' };
    }
    return { status: 'complete', tokens: tokensOf(body, body.refresh_token) };
  }
  const err = (await res.json().catch(() => ({}))) as {
    error?: string;
    error_description?: string;
  };
  switch (err.error) {
    case 'authorization_pending':
    case 'slow_down':
      return { status: 'pending' };
    case 'expired_token':
    case 'code_expired':
      return { status: 'expired' };
    case 'authorization_declined':
    case 'access_denied':
      return { status: 'declined' };
    default:
      return {
        status: 'error',
        message: err.error_description || err.error || 'The sign-in failed.'
      };
  }
}

/** Microsoft refused the refresh token for good: the person signs in again. */
export class OneDriveSignedOutError extends Error {
  constructor() {
    super('Microsoft no longer accepts this sign-in.');
    this.name = 'OneDriveSignedOutError';
  }
}

/** A fresh access token from the refresh token. */
export async function refreshOneDriveTokens(
  clientId: string,
  refreshToken: string,
  fetchImpl: Fetch = fetch
): Promise<OneDriveTokens> {
  const res = await graphFetch(
    `${AUTH_BASE}/token`,
    form({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: refreshToken,
      scope: ONEDRIVE_RUNNER_SCOPE
    }),
    { fetchImpl }
  );
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    if (err.error === 'invalid_grant') throw new OneDriveSignedOutError();
    throw new Error(`Microsoft did not refresh the sign-in (${res.status}).`);
  }
  return tokensOf((await res.json()) as TokenBody, refreshToken);
}
