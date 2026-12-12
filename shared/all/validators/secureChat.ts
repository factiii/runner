import { z } from 'zod';

import {
  SECURE_DEVICE_PLATFORMS,
  SECURE_LIMITS,
  SECURE_REPORT_NO_TEXT,
  SECURE_SENDER_CHOSE_SERVER,
  SECURE_VAULT_LIMITS,
  type SecureEnvelopeInput,
  type SecureReportInput,
  type SecureSendInput,
  type SecureSendSealedInput,
  type SecureVaultAck,
  type SecureVaultDeliver,
  type SecureVaultFetch,
  type SecureVaultHello,
  type SecureVaultSetup
} from '../domains/secureChat';
import {
  b64Schema,
  e2eeDeviceIdSchema,
  e2eeDeviceKeysSchema,
  e2eePublicKeySchema,
  e2eeSignatureSchema
} from './e2ee';

// Inputs of the secure router (.specs/secure-chat.md → Server), matching the
// contract types in domains/secureChat.ts. Everything encrypted is opaque
// base64 to the server: it checks sizes and shapes only.

const userIdSchema = z.number().int().positive();
const chatIdSchema = z.string().min(1).max(64);
/** The name the person sees for a device ("Chrome on Mac", "iPhone 16"). */
const deviceNameSchema = z.string().trim().min(1).max(100);

/** What the device is (`E2eeDevice.platform`). Missing: an app older than
 *  the field, which is a phone or a browser being linked. */
const devicePlatformSchema = z.enum(SECURE_DEVICE_PLATFORMS).optional();

/** secure.registerPrimary: the device's keys, self-signed. A plain BROWSER
 *  is refused. `ifNoPrimary`: the desktop app, which becomes the main device
 *  only of someone who has none; with `startOver`, also in place of a main
 *  computer they no longer have (never a phone). */
export const secureRegisterPrimarySchema = e2eeDeviceKeysSchema.extend({
  name: deviceNameSchema,
  platform: devicePlatformSchema,
  ifNoPrimary: z.boolean().optional(),
  startOver: z.boolean().optional()
});

/** secure.linkStart: a browser's, desktop app's or second phone's keys,
 *  self-signed, to become a pending linked device. */
export const secureLinkStartSchema = e2eeDeviceKeysSchema.extend({
  name: deviceNameSchema,
  platform: devicePlatformSchema
});

/** The token inside the link QR (SECURE_LINK_QR_PREFIX + token). */
const linkTokenSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{32,128}$/, { message: 'Not a link code' });

export const secureLinkPreviewSchema = z.object({ linkToken: linkTokenSchema });

/** secure.linkApprove: the primary's signature over the linked device's keys
 *  (e2eeLinkSigningText). The server checks it against the caller's live
 *  primary. */
export const secureLinkApproveSchema = z.object({
  linkToken: linkTokenSchema,
  linkSignature: e2eeSignatureSchema
});

export const secureChatIdSchema = z.object({ chatId: chatIdSchema });

/** A group's name sealed under the chat's own key (base64): what the server
 *  stores in place of the name (.specs/secure-chat.md → Chat names). */
const nameSealedSchema = z.string().min(1).max(1000);

export const secureCreateChatSchema = z
  .object({
    kind: z.enum(['DM', 'GROUP']),
    /** Plaintext: apps older than sealed names. */
    name: z.string().trim().min(1).max(100).optional(),
    nameSealed: nameSealedSchema.optional(),
    /** The others; the caller is added as the chat's admin. */
    memberIds: z
      .array(userIdSchema)
      .min(1)
      .max(SECURE_LIMITS.maxMembers - 1)
  })
  .refine((v) => v.kind === 'GROUP' || v.memberIds.length === 1, {
    message: 'A DM is between two people.'
  });

export const secureAddMembersSchema = z.object({
  chatId: chatIdSchema,
  userIds: z
    .array(userIdSchema)
    .min(1)
    .max(SECURE_LIMITS.maxMembers - 1)
});

export const secureRemoveMemberSchema = z.object({
  chatId: chatIdSchema,
  userId: userIdSchema,
  /** The name sealed again under a new key the removed person never had. */
  nameSealed: nameSealedSchema.optional()
});

export const secureRenameChatSchema = z
  .object({
    chatId: chatIdSchema,
    /** Plaintext: apps older than sealed names. */
    name: z.string().trim().min(1).max(100).optional(),
    nameSealed: nameSealedSchema.optional()
  })
  .refine((v) => (v.name === undefined) !== (v.nameSealed === undefined), {
    message: 'A name or a sealed name.'
  });

/** An older app sent the messages' text: refused whole, nothing stored. */
const noText = z.undefined({ message: SECURE_REPORT_NO_TEXT }).optional();

export const secureReportSchema = z
  .object({
    chatId: chatIdSchema,
    senderId: userIdSchema,
    reportIds: z
      .array(z.string().regex(/^[A-Za-z0-9_-]{22}$/))
      .min(1)
      .max(SECURE_LIMITS.maxReportMessages),
    ruleId: z.number().int().positive().optional(),
    childSafety: z.boolean().optional(),
    messages: noText,
    comment: noText
  })
  .strict() satisfies z.ZodType<SecureReportInput>;

export const secureLiftSendingLimitSchema = z.object({ userId: userIdSchema });

export const secureSetMutedSchema = z.object({
  chatId: chatIdSchema,
  muted: z.boolean()
});

const envelopeSchema = z.object({
  deviceId: e2eeDeviceIdSchema,
  type: z.union([z.literal(0), z.literal(1)]),
  body: b64Schema(SECURE_LIMITS.maxEnvelopeBytes),
  ref: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional()
}) satisfies z.ZodType<SecureEnvelopeInput>;

export const secureSendSchema = z
  .object({
    senderDeviceId: e2eeDeviceIdSchema,
    chatId: chatIdSchema.optional(),
    envelopes: z
      .array(envelopeSchema)
      .min(1)
      .max(SECURE_LIMITS.maxEnvelopesPerSend),
    notify: z.boolean(),
    notifyUserIds: z
      .array(userIdSchema)
      .max(SECURE_LIMITS.maxMembers)
      .optional(),
    retract: z.literal(true).optional(),
    vaultChoice: z.literal(SECURE_SENDER_CHOSE_SERVER).optional()
  })
  .refine((v) => !v.vaultChoice || v.chatId !== undefined, {
    message: 'A choice to use the server is for a message in a chat.'
  }) satisfies z.ZodType<SecureSendInput>;

/** secure.sendSealed: one person's devices, no session (Sealed sender). */
export const secureSendSealedSchema = z.object({
  chatId: chatIdSchema,
  deliveryKey: b64Schema(32),
  envelopes: z
    .array(
      z.object({
        deviceId: e2eeDeviceIdSchema,
        // v1 is base64; v2 (post-quantum, X-Wing) is "2." + base64
        // (shared/utils/e2ee/sealedSender.ts).
        body: z
          .string()
          .max(SECURE_LIMITS.maxSealedBytes)
          .regex(/^(2\.)?[A-Za-z0-9+/]+={0,2}$/, {
            message: 'Expected a sealed body'
          }),
        ref: envelopeSchema.shape.ref
      })
    )
    .min(1)
    .max(SECURE_LIMITS.maxLinkedDevices + 1),
  notify: z.boolean(),
  push: z.boolean(),
  vaultChoice: z.literal(SECURE_SENDER_CHOSE_SERVER).optional()
}) satisfies z.ZodType<SecureSendSealedInput>;

export const secureReportLevelSchema = z.object({
  deviceId: e2eeDeviceIdSchema,
  level: z.number().int().min(0).max(1000)
});

export const secureFetchSchema = z.object({
  deviceId: e2eeDeviceIdSchema,
  /** Rows after this id (the last one of the previous page). */
  cursor: z.number().int().min(0).optional()
});

// The Vault mailbox (.specs/secure-chat.md → Vault mailbox).

/** secure.vaultAddressSet: the caller's primary device signs where their
 *  mail goes (secureVaultAddressSigningText): a runner of theirs and its
 *  mailbox key, or both null for this server's mailbox again. */
export const secureVaultAddressSetSchema = z
  .object({
    deviceId: e2eeDeviceIdSchema,
    version: z.number().int().positive(),
    runnerId: z.number().int().positive().nullable(),
    mailKey: e2eePublicKeySchema.nullable(),
    signature: e2eeSignatureSchema
  })
  .refine((v) => (v.runnerId === null) === (v.mailKey === null), {
    message: 'A Vault address names a runner and its mailbox key together.'
  });

/** secure.vaultAddresses: the signed addresses of some people. */
export const secureVaultAddressesSchema = z.object({
  userIds: z.array(userIdSchema).min(1).max(SECURE_LIMITS.maxMembers)
});

/** secure.vaultRunnerSocket: one of the caller's own runners. */
export const secureVaultRunnerSchema = z.object({
  runnerId: z.number().int().positive()
});

// What a runner's Vault mailbox is sent over its direct link (the `mail*`
// actions, apps/runner/src/mail/daemonMail.ts).

const nonceSchema = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);

export const secureVaultHelloSchema = z.object({
  nonce: nonceSchema
}) satisfies z.ZodType<SecureVaultHello['payload']>;

const vaultDeviceAuthSchema = z.object({
  deviceId: e2eeDeviceIdSchema,
  curve25519: e2eePublicKeySchema,
  ed25519: e2eePublicKeySchema,
  linkSignature: e2eeSignatureSchema.optional(),
  at: z.number().int().positive(),
  signature: e2eeSignatureSchema
});

export const secureVaultSetupSchema = z.object({
  userId: userIdSchema,
  enabled: z.boolean(),
  primary: z.object({
    deviceId: e2eeDeviceIdSchema,
    curve25519: e2eePublicKeySchema,
    ed25519: e2eePublicKeySchema
  }),
  primarySignature: e2eeSignatureSchema,
  at: z.number().int().positive(),
  signature: e2eeSignatureSchema
}) satisfies z.ZodType<SecureVaultSetup['payload']>;

export const secureVaultDeliverSchema = z.object({
  deliveryId: nonceSchema,
  senderDeviceId: e2eeDeviceIdSchema,
  senderCurve25519: e2eePublicKeySchema,
  chatId: chatIdSchema.optional(),
  envelopes: z
    .array(envelopeSchema)
    .min(1)
    .max(SECURE_VAULT_LIMITS.maxEnvelopesPerDeliver),
  notify: z.boolean()
}) satisfies z.ZodType<SecureVaultDeliver['payload']>;

export const secureVaultFetchSchema = z.object({
  auth: vaultDeviceAuthSchema,
  cursor: z.number().int().min(0).optional(),
  muted: z.array(chatIdSchema).max(SECURE_VAULT_LIMITS.maxMutedChats).optional()
}) satisfies z.ZodType<SecureVaultFetch['payload']>;

export const secureVaultAckSchema = z.object({
  auth: vaultDeviceAuthSchema,
  ids: z.array(z.number().int().positive()).min(1).max(500)
}) satisfies z.ZodType<SecureVaultAck['payload']>;

// The history backup (.specs/secure-chat.md → History). Opaque base64.

/** One sealed backup item (a chunk of a chat's messages), base64. */
const SECURE_BACKUP_ITEM_MAX = 512 * 1024;

export const secureBackupCreateSchema = z.object({
  salt: b64Schema(64),
  wrappedKey: b64Schema(256),
  /** Start over (a forgotten passphrase): the old items are dropped. */
  replace: z.boolean().optional()
});

export const secureBackupUploadSchema = z.object({
  version: z.number().int().positive(),
  items: z
    .array(
      z.object({
        /** The device's own name for the item; the same one replaces it. */
        itemId: z
          .string()
          .min(1)
          .max(128)
          .regex(/^[A-Za-z0-9:_-]+$/),
        data: b64Schema(SECURE_BACKUP_ITEM_MAX)
      })
    )
    .min(1)
    .max(20)
});

export const secureBackupFetchSchema = z.object({
  version: z.number().int().positive(),
  cursor: z.number().int().min(0).optional()
});
