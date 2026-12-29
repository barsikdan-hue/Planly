import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { AnalyticsError, AnalyticsMetric, MetricObservation } from '../lib/contracts/analytics.ts';
import type { SchedulingPlanReceipt } from '../lib/contracts/scheduling-plan.ts';
import type { LibraryItemDto } from '../lib/contracts/library.ts';
import type { LibraryBatchIntent, LibraryBatchReceipt } from '../lib/contracts/library-batch.ts';
import type { MailEnvelope } from '../lib/contracts/account.ts';
import { adminAuditActions, adminAuditReasons, adminAuditOutcomes } from '../lib/contracts/admin-audit.ts';

const createdAt = timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow();
const updatedAt = timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow();

export const socialProviderEnum = pgEnum('social_provider', ['TELEGRAM', 'MAX', 'VK']);
export const vkRefreshStateEnum = pgEnum('vk_refresh_state', ['READY', 'UNCERTAIN']);
export const socialConnectionStatusEnum = pgEnum('social_connection_status', ['DISCONNECTED', 'CONNECTED', 'ERROR']);
export const postStatusEnum = pgEnum('post_status', ['DRAFT', 'READY', 'ARCHIVED']);
export const libraryItemStatusEnum = pgEnum('library_item_status', ['READY', 'USED', 'ARCHIVED']);
export const libraryCreationStateEnum = pgEnum('library_creation_state', ['CREATED', 'DELETED']);
export const mediaSourceEnum = pgEnum('media_source', ['UPLOAD', 'AI_GENERATED']);
export const publicationStatusEnum = pgEnum('publication_status', [
  'SCHEDULED',
  'QUEUED',
  'PUBLISHING',
  'PUBLISHED',
  'FAILED',
  'CANCELLED',
  'REQUIRES_RECONNECT',
  'BILLING_HOLD',
]);
export const publicationErrorTypeEnum = pgEnum('publication_error_type', [
  'TEMPORARY',
  'AUTH',
  'VALIDATION',
  'PERMANENT',
]);

export const userRoleEnum = pgEnum('user_role', ['ADMIN', 'USER']);
export const userAccessStateEnum = pgEnum('user_access_state', ['ACTIVE', 'BLOCKED']);
export const users = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  displayName: text('display_name').notNull(),
  role: userRoleEnum('role').notNull().default('USER'),
  accessState: userAccessStateEnum('access_state').notNull().default('BLOCKED'),
  accessExpiresAt: timestamp('access_expires_at', { withTimezone: true, mode: 'date' }),
  passwordHash: text('password_hash'),
  authInitialized: boolean('auth_initialized').notNull().default(false),
  legalReceipt: jsonb('legal_receipt').$type<import('../lib/server/auth/legal.ts').EnrollmentReceipt>(),
  sessionVersion: integer('session_version').notNull().default(0),
  createdAt,
  updatedAt,
});

export const passwordResetTokens = pgTable('password_reset_tokens', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  createdAt,
}, table => [index('password_reset_user_idx').on(table.userId)]);

export const accountActionPurposeEnum = pgEnum('account_action_purpose', ['VERIFY_EMAIL', 'RESET_PASSWORD']);
export const accountMailStatusEnum = pgEnum('account_mail_status', ['PENDING', 'SENDING', 'SENT', 'FAILED', 'UNKNOWN', 'INVALIDATED']);

export const accountEmailVerifications = pgTable('account_email_verifications', {
  userId: text('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  verifiedAt: timestamp('verified_at', { withTimezone: true, mode: 'date' }).notNull(),
});

export const accountActionTokens = pgTable('account_action_tokens', {
  id: uuid('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  purpose: accountActionPurposeEnum('purpose').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
  createdAt,
}, table => [
  unique('account_action_token_binding').on(table.id, table.userId, table.purpose),
  index('account_action_token_user_purpose').on(table.userId, table.purpose),
  check('account_action_token_digest', sql`${table.tokenHash} ~ '^[0-9a-f]{64}$'`),
  check('account_action_token_expiry', sql`${table.expiresAt} > ${table.createdAt}`),
]);

export const accountMailOutbox = pgTable('account_mail_outbox', {
  id: uuid('id').primaryKey(),
  userId: text('user_id').notNull(),
  tokenId: uuid('token_id').notNull().unique(),
  purpose: accountActionPurposeEnum('purpose').notNull(),
  recipientHash: text('recipient_hash').notNull(),
  envelope: jsonb('envelope').$type<MailEnvelope>(),
  keyVersion: text('key_version').notNull(),
  status: accountMailStatusEnum('status').notNull().default('PENDING'),
  attempts: integer('attempts').notNull().default(0),
  leaseUntil: timestamp('lease_until', { withTimezone: true, mode: 'date' }),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  createdAt,
  updatedAt,
}, table => [
  foreignKey({
    name: 'account_mail_token_binding_fk',
    columns: [table.tokenId, table.userId, table.purpose],
    foreignColumns: [accountActionTokens.id, accountActionTokens.userId, accountActionTokens.purpose],
  }).onDelete('cascade'),
  index('account_mail_dispatch_idx').on(table.status, table.createdAt),
  check('account_mail_recipient_digest', sql`${table.recipientHash} ~ '^[0-9a-f]{64}$'`),
  check('account_mail_key_version', sql`${table.keyVersion} ~ '^[A-Za-z0-9_-]{1,32}$'`),
  check('account_mail_expiry', sql`${table.expiresAt} > ${table.createdAt}`),
  check('account_mail_dispatch_state', sql`
    (${table.status} = 'PENDING' AND ${table.attempts} = 0 AND ${table.leaseUntil} IS NULL AND ${table.envelope} IS NOT NULL)
    OR (${table.status} = 'SENDING' AND ${table.attempts} = 1 AND ${table.leaseUntil} IS NOT NULL AND ${table.envelope} IS NOT NULL)
    OR (${table.status} IN ('SENT', 'FAILED', 'UNKNOWN', 'INVALIDATED') AND ${table.attempts} BETWEEN 0 AND 1
      AND ${table.leaseUntil} IS NULL AND ${table.envelope} IS NULL)
  `),
]);

// Survives account deletion until all external objects and queued jobs are gone.
// Contains technical IDs only; completed tasks are removed rather than retained.
export const accountDeletionTasks = pgTable('account_deletion_tasks', {
  id: uuid('id').primaryKey(),
  userId: text('user_id').notNull(),
  storageKeys: jsonb('storage_keys').$type<string[]>().notNull(),
  publicationIds: jsonb('publication_ids').$type<string[]>().notNull(),
  createdAt,
});

// Registered before external PUT. Unknown outcomes remain held for readback.
// Cleanup-ready intents cover confirmed PUTs with failed metadata, or known
// owned objects whose media metadata was deleted in the same transaction.
export const mediaUploadIntents = pgTable('media_upload_intents', {
  id: uuid('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  storageKey: text('storage_key').notNull().unique(),
  cleanupReady: boolean('cleanup_ready').notNull().default(false),
  createdAt,
}, table => [index('media_upload_intents_user_idx').on(table.userId)]);

export const schedulingPlanOperations = pgTable('scheduling_plan_operations', {
  userId: text('user_id').notNull().references(() => users.id, {onDelete:'cascade'}),
  operationId: uuid('operation_id').notNull(),
  requestHash: text('request_hash').notNull(),
  receipt: jsonb('receipt').$type<SchedulingPlanReceipt>().notNull(),
  createdAt,
}, table => [primaryKey({columns:[table.userId,table.operationId]}),check('scheduling_plan_request_hash_format',sql`${table.requestHash} ~ '^[a-f0-9]{64}$'`)]);

// Historical result IDs are retained in JSON without source/result cascading FKs.
export const libraryBatchConsentOperations = pgTable('library_batch_consent_operations', {
  userId:text('user_id').notNull().references(()=>users.id,{onDelete:'cascade'}),
  operationId:uuid('operation_id').notNull(),
  requestHash:text('request_hash').notNull(),
  canonicalIntent:jsonb('canonical_intent').$type<LibraryBatchIntent>().notNull(),
  acceptedSnapshotFingerprint:text('accepted_snapshot_fingerprint').notNull(),
  receipt:jsonb('receipt').$type<LibraryBatchReceipt>().notNull(),
  createdAt,
}, table=>[primaryKey({columns:[table.userId,table.operationId]}),
  check('library_batch_request_hash_format',sql`${table.requestHash} ~ '^[a-f0-9]{64}$'`),
  check('library_batch_snapshot_hash_format',sql`${table.acceptedSnapshotFingerprint} ~ '^[a-f0-9]{64}$'`)]);

export const sessions = pgTable('sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  sessionVersion: integer('session_version').notNull().default(0),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  createdAt,
}, (table) => [
  index('sessions_user_id_idx').on(table.userId),
  index('sessions_expires_at_idx').on(table.expiresAt),
]);

export const loginRateLimits = pgTable('login_rate_limits', {
  keyHash: text('key_hash').primaryKey(),
  failedCount: integer('failed_count').notNull().default(0),
  windowStartedAt: timestamp('window_started_at', { withTimezone: true, mode: 'date' }).notNull(),
  reservationId: uuid('reservation_id'),
  updatedAt,
});

export const userInvitations = pgTable('user_invitations', {
  id: text('id').primaryKey(),
  email: text('email').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  createdBy: text('created_by').notNull().references(() => users.id, { onDelete: 'cascade' }),
  status: text('status').$type<'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED'>().notNull().default('PENDING'),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true, mode: 'date' }),
  createdAt,
}, table => [
  uniqueIndex('user_invitations_pending_email_uidx').on(table.email).where(sql`${table.status} = 'PENDING'`),
  check('user_invitations_status_check', sql`${table.status} IN ('PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED')`),
  check('user_invitations_hash_format', sql`${table.tokenHash} ~ '^[a-f0-9]{64}$'`),
]);

export const socialAccounts = pgTable('social_accounts', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  provider: socialProviderEnum('provider').notNull(),
  providerAccountId: text('provider_account_id'),
  displayName: text('display_name').notNull(),
  enabled: boolean('enabled').notNull().default(false),
  connectionStatus: socialConnectionStatusEnum('connection_status').notNull().default('DISCONNECTED'),
  connectionGeneration: integer('connection_generation').notNull().default(0),
  bindingRevision: integer('binding_revision').notNull().default(0),
  connectionAttemptCount: integer('connection_attempt_count').notNull().default(0),
  connectionAttemptWindow: timestamp('connection_attempt_window', { withTimezone: true, mode: 'date' }),
  createdAt,
  updatedAt,
}, (table) => [
  uniqueIndex('social_accounts_user_provider_uidx').on(table.userId, table.provider),
  index('social_accounts_user_id_idx').on(table.userId),
]);

// Only authenticated ciphertext is stored; account/provider/purpose/version are AAD.
export const vkCredentials = pgTable('vk_credentials', {
  accountId: text('account_id').primaryKey().references(() => socialAccounts.id, { onDelete: 'cascade' }),
  ciphertext: text('ciphertext').notNull(),
  iv: text('iv').notNull(),
  tag: text('tag').notNull(),
  keyVersion: text('key_version').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  refreshState: vkRefreshStateEnum('refresh_state').notNull().default('READY'),
  updatedAt,
});

export type SocialConnectionReceipt = {
  operationId: string; accountId: string; provider: 'TELEGRAM' | 'MAX';
  destinationId: string; bindingRevision: number; state: 'VERIFIED_DISABLED';
};

// A verified grant survives logout; session epoch is evidence, not a session FK.
export const socialBindings = pgTable('social_bindings', {
  accountId: text('account_id').primaryKey().references(() => socialAccounts.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  provider: socialProviderEnum('provider').notNull(),
  destinationId: text('destination_id').notNull(),
  humanId: text('human_id').notNull(),
  botId: text('bot_id').notNull(),
  configRevision: text('config_revision').notNull(),
  sessionVersion: integer('session_version').notNull(),
  revision: integer('revision').notNull(),
  checkedAt: timestamp('checked_at', { withTimezone: true, mode: 'date' }).notNull(),
  createdAt, updatedAt,
}, table => [uniqueIndex('social_bindings_provider_destination_uidx').on(table.provider, table.destinationId),
  check('social_bindings_provider_check', sql`${table.provider} IN ('TELEGRAM','MAX')`)]);

export const socialConnectionIntents = pgTable('social_connection_intents', {
  id: uuid('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  accountId: text('account_id').notNull().references(() => socialAccounts.id, { onDelete: 'cascade' }),
  sessionId: text('session_id').notNull().references(() => sessions.id, { onDelete: 'cascade' }),
  sessionVersion: integer('session_version').notNull(),
  provider: socialProviderEnum('provider').notNull(),
  destinationId: text('destination_id').notNull(),
  destinationName: text('destination_name').notNull(),
  generation: integer('generation').notNull(),
  bindingRevision: integer('binding_revision').notNull(),
  configRevision: text('config_revision').notNull(),
  nonceHash: text('nonce_hash').notNull(),
  ticketHash: text('ticket_hash'),
  replayDigest: text('replay_digest'),
  humanId: text('human_id'),
  humanName: text('human_name'),
  authDate: timestamp('auth_date', { withTimezone: true, mode: 'date' }),
  ticketExpiresAt: timestamp('ticket_expires_at', { withTimezone: true, mode: 'date' }),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  state: text('state').$type<'PENDING'|'CANDIDATE'|'VERIFYING'|'COMPLETED'|'CANCELLED'|'FAILED'>().notNull().default('PENDING'),
  attempts: integer('attempts').notNull().default(0),
  createdAt,
}, table => [
  uniqueIndex('social_connection_nonce_uidx').on(table.nonceHash),
  uniqueIndex('social_connection_ticket_uidx').on(table.ticketHash),
  uniqueIndex('social_connection_replay_uidx').on(table.replayDigest),
  uniqueIndex('social_connection_current_uidx').on(table.accountId).where(sql`${table.state} IN ('PENDING','CANDIDATE','VERIFYING')`),
  index('social_connection_account_created_idx').on(table.accountId,table.createdAt),
  check('social_connection_state_check',sql`${table.state} IN ('PENDING','CANDIDATE','VERIFYING','COMPLETED','CANCELLED','FAILED')`),
  check('social_connection_provider_check',sql`${table.provider} IN ('TELEGRAM','MAX')`),
]);

export const socialConnectionReceipts = pgTable('social_connection_receipts', {
  operationId: uuid('operation_id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  accountId: text('account_id').notNull().references(() => socialAccounts.id, { onDelete: 'cascade' }),
  sessionId: text('session_id').notNull(),
  sessionVersion: integer('session_version').notNull(),
  generation: integer('generation').notNull(),
  configRevision: text('config_revision').notNull(),
  ticketHash: text('ticket_hash').notNull(),
  receipt: jsonb('receipt').$type<SocialConnectionReceipt>().notNull(),
  createdAt,
}, table => [uniqueIndex('social_connection_receipt_ticket_uidx').on(table.ticketHash)]);

// Two bounded ingress buckets, independent of login rate limits.
export const socialProofRateLimits = pgTable('social_proof_rate_limits', {
  provider: socialProviderEnum('provider').primaryKey(),
  count: integer('count').notNull(),
  windowStartedAt: timestamp('window_started_at', { withTimezone: true, mode: 'date' }).notNull(),
});

export const vkOAuthIntents = pgTable('vk_oauth_intents', {
  stateHash: text('state_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  accountId: text('account_id').notNull().references(() => socialAccounts.id, { onDelete: 'cascade' }),
  communityId: text('community_id').notNull(),
  ciphertext: text('ciphertext').notNull(),
  iv: text('iv').notNull(),
  tag: text('tag').notNull(),
  keyVersion: text('key_version').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  createdAt,
}, table => [uniqueIndex('vk_oauth_intents_account_uidx').on(table.accountId), index('vk_oauth_intents_expiry_idx').on(table.expiresAt)]);

export const libraryItems = pgTable('library_items', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  title: text('title'),
  bodyText: text('body_text').notNull(),
  status: libraryItemStatusEnum('status').notNull().default('READY'),
  createdAt,
  updatedAt,
}, (table) => [
  index('library_items_user_id_idx').on(table.userId),
]);

// A publication pointer has its own public identity; private item IDs stay private.
export const sharedLibraryItems = pgTable('shared_library_items', {
  id: uuid('id').primaryKey(),
  sourceId: text('source_id').notNull().references(() => libraryItems.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }),
  createdAt,
}, table => [uniqueIndex('shared_library_items_source_uidx').on(table.sourceId), index('shared_library_items_expiry_idx').on(table.expiresAt)]);

// Result snapshots survive source/result deletion and never reference another owner.
export const sharedLibraryCopyReceipts = pgTable('shared_library_copy_receipts', {
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  operationId: uuid('operation_id').notNull(),
  inputHash: text('input_hash').notNull(),
  items: jsonb('items').$type<LibraryItemDto[]>().notNull(),
  createdAt,
}, table => [primaryKey({ columns: [table.userId, table.operationId] }),
  check('shared_library_copy_hash_format', sql`${table.inputHash} ~ '^[a-f0-9]{64}$'`)]);

export const libraryCreationAttempts = pgTable('library_creation_attempts', {
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  creationKey: text('creation_key').notNull(),
  inputHash: text('input_hash').notNull(),
  // Deliberately retained after item deletion; no cascading item FK.
  itemId: text('item_id').notNull(),
  state: libraryCreationStateEnum('state').notNull().default('CREATED'),
  createdAt,
  updatedAt,
}, table => [
  primaryKey({ columns: [table.userId, table.creationKey] }),
  index('library_creation_attempts_owner_item_idx').on(table.userId, table.itemId),
]);

export const posts = pgTable('posts', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  title: text('title'),
  baseText: text('base_text').notNull(),
  status: postStatusEnum('status').notNull().default('DRAFT'),
  creationKey: text('creation_key'),
  creationInputHash: text('creation_input_hash'),
  sourceLibraryItemId: text('source_library_item_id').references(() => libraryItems.id, { onDelete: 'set null' }),
  createdAt,
  updatedAt,
}, (table) => [
  index('posts_user_id_idx').on(table.userId),
  index('posts_status_idx').on(table.status),
  uniqueIndex('posts_user_creation_key_uidx').on(table.userId, table.creationKey),
]);

export const postTargets = pgTable('post_targets', {
  id: text('id').primaryKey(),
  postId: text('post_id').notNull().references(() => posts.id, { onDelete: 'cascade' }),
  socialAccountId: text('social_account_id').notNull().references(() => socialAccounts.id),
  textOverride: text('text_override'),
  scheduledAt: timestamp('scheduled_at', { withTimezone: true, mode: 'date' }),
  approvalCancelledAt: timestamp('approval_cancelled_at', { withTimezone: true, mode: 'date' }),
  active: boolean('active').notNull().default(true),
  createdAt,
  updatedAt,
}, (table) => [
  uniqueIndex('post_targets_post_account_uidx').on(table.postId, table.socialAccountId),
  index('post_targets_scheduled_at_idx').on(table.scheduledAt),
]);

export const mediaAssets = pgTable('media_assets', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  storageKey: text('storage_key').notNull().unique(),
  originalName: text('original_name').notNull(),
  mimeType: text('mime_type').notNull(),
  byteSize: integer('byte_size').notNull(),
  checksum: text('checksum').notNull(),
  width: integer('width'),
  height: integer('height'),
  durationMs: integer('duration_ms'),
  source: mediaSourceEnum('source').notNull().default('UPLOAD'),
  createdAt,
  updatedAt,
}, (table) => [
  index('media_assets_user_id_idx').on(table.userId),
]);

export const postMedia = pgTable('post_media', {
  postId: text('post_id').notNull().references(() => posts.id, { onDelete: 'cascade' }),
  mediaId: text('media_id').notNull().references(() => mediaAssets.id, { onDelete: 'cascade' }),
  position: integer('position').notNull(),
}, (table) => [
  primaryKey({ columns: [table.postId, table.mediaId] }),
  uniqueIndex('post_media_post_position_uidx').on(table.postId, table.position),
]);

export const libraryItemMedia = pgTable('library_item_media', {
  libraryItemId: text('library_item_id').notNull().references(() => libraryItems.id, { onDelete: 'cascade' }),
  mediaId: text('media_id').notNull().references(() => mediaAssets.id, { onDelete: 'cascade' }),
  position: integer('position').notNull(),
}, (table) => [
  primaryKey({ columns: [table.libraryItemId, table.mediaId] }),
  uniqueIndex('library_item_media_item_position_uidx').on(table.libraryItemId, table.position),
]);

export const publications = pgTable('publications', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  postId: text('post_id').notNull().references(() => posts.id, { onDelete: 'cascade' }),
  postTargetId: text('post_target_id').notNull().references(() => postTargets.id, { onDelete: 'cascade' }),
  provider: socialProviderEnum('provider').notNull(),
  status: publicationStatusEnum('status').notNull().default('SCHEDULED'),
  scheduledAt: timestamp('scheduled_at', { withTimezone: true, mode: 'date' }),
  publishedAt: timestamp('published_at', { withTimezone: true, mode: 'date' }),
  providerRemoteId: text('provider_remote_id'),
  analyticsDestinationId: text('analytics_destination_id'),
  socialBindingRevision: integer('social_binding_revision'),
  socialBindingDestinationId: text('social_binding_destination_id'),
  providerUrl: text('provider_url'),
  attemptCount: integer('attempt_count').notNull().default(0),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true, mode: 'date' }),
  nextRetryAt: timestamp('next_retry_at', { withTimezone: true, mode: 'date' }),
  normalizedErrorType: publicationErrorTypeEnum('normalized_error_type'),
  providerErrorCode: text('provider_error_code'),
  providerErrorMessage: text('provider_error_message'),
  idempotencyKey: text('idempotency_key').notNull().unique(),
  createdAt,
  updatedAt,
}, (table) => [
  index('publications_user_id_idx').on(table.userId),
  index('publications_status_idx').on(table.status),
  index('publications_scheduled_at_idx').on(table.scheduledAt),
]);

export const publicationMetrics = pgTable('publication_metrics', {
  publicationId: text('publication_id').primaryKey().references(() => publications.id, {onDelete:'cascade'}),
  remoteMessageId: text('remote_message_id').notNull(),
  destinationId: text('destination_id').notNull(),
  metric: text('metric').$type<AnalyticsMetric>().notNull(),
  source: text('source').$type<'MAX_MESSAGE'|'TELEGRAM_AGGREGATE'|'VK_WALL_POST'>().notNull(),
  value: bigint('value',{mode:'number'}),
  coverage: text('coverage').$type<MetricObservation['coverage']>().notNull().default('NO_DATA'),
  observedAt: timestamp('observed_at',{withTimezone:true,mode:'date'}),
  providerEventAt: timestamp('provider_event_at',{withTimezone:true,mode:'date'}),
  lastUpdateId: bigint('last_update_id',{mode:'number'}),
  collectionError: text('collection_error').$type<AnalyticsError>(),
  attemptedAt: timestamp('attempted_at',{withTimezone:true,mode:'date'}),
  nextAttemptAt: timestamp('next_attempt_at',{withTimezone:true,mode:'date'}),
}, table=>[
  check('publication_metrics_value_check', sql`${table.value} IS NULL OR (${table.value} >= 0 AND ${table.value} <= 9007199254740991)`),
]);
// Retained safe snapshots: source/result deletion must never erase a decision.
export const swipeDecisionReceipts = pgTable('swipe_decision_receipts', {
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  operationId: uuid('operation_id').notNull(),
  requestHash: text('request_hash').notNull(),
  sourceId: text('source_id').notNull(),
  sourceRevision: timestamp('source_revision', {withTimezone:true,mode:'date'}).notNull(),
  contentFingerprint: text('content_fingerprint').notNull(),
  textLength: integer('text_length').notNull(),
  mediaTypes: jsonb('media_types').$type<string[]>().notNull(),
  mediaCount: integer('media_count').notNull(),
  decision: text('decision').$type<'LIKE'|'DISLIKE'>().notNull(),
  origin: text('origin').$type<'swipe-planner'>().notNull(),
  inputMethod: text('input_method').$type<'gesture'|'button'|'keyboard'>().notNull(),
  confirmedAt: timestamp('confirmed_at',{withTimezone:true,mode:'date'}).notNull(),
  providers: jsonb('providers').$type<('telegram'|'max'|'vk')[]>().notNull(),
  scheduledAt: timestamp('scheduled_at',{withTimezone:true,mode:'date'}),
  resultPostId: text('result_post_id'),
}, table=>[primaryKey({columns:[table.userId,table.operationId]}),index('swipe_receipts_owner_source_idx').on(table.userId,table.sourceId)]);
export const swipeCurrentFeedback = pgTable('swipe_current_feedback', {
  userId: text('user_id').notNull().references(() => users.id,{onDelete:'cascade'}),
  sourceId: text('source_id').notNull(),
  operationId: uuid('operation_id').notNull(),
},table=>[primaryKey({columns:[table.userId,table.sourceId]})]);

// Source and result IDs intentionally have no cascading foreign keys: deletion
// remains a terminal historical result, never permission to create it again.
export const sharedFeedDecisions=pgTable('shared_feed_decisions',{
 userId:text('user_id').notNull().references(()=>users.id,{onDelete:'cascade'}),
 operationId:uuid('operation_id').notNull(),
 inputHash:text('input_hash').notNull(),
 shareId:uuid('share_id').notNull(),
 sourceRevision:timestamp('source_revision',{withTimezone:true,mode:'date'}).notNull(),
 decision:text('decision').$type<'LIKE'|'DISLIKE'>().notNull(),
 personalItemId:text('personal_item_id'),
 postId:text('post_id'),
 scheduledAt:timestamp('scheduled_at',{withTimezone:true,mode:'date'}),
 createdAt:timestamp('created_at',{withTimezone:true,mode:'date'}).notNull().defaultNow(),
},table=>[
 primaryKey({columns:[table.userId,table.operationId]}),
 uniqueIndex('shared_feed_owner_source_revision_uq').on(table.userId,table.shareId,table.sourceRevision),
 check('shared_feed_result_shape',sql`(${table.decision}='DISLIKE' AND ${table.postId} IS NULL AND ${table.scheduledAt} IS NULL) OR (${table.decision}='LIKE' AND ${table.personalItemId} IS NOT NULL AND ${table.postId} IS NOT NULL AND ${table.scheduledAt} IS NOT NULL)`),
]);

export const billingModeEnum = pgEnum('billing_mode', ['TEST', 'LIVE']);
export const billingInvoiceStatusEnum = pgEnum('billing_invoice_status', ['PENDING', 'CONFIRMED']);

export const billingInvoices = pgTable('billing_invoices', {
  id: uuid('id').primaryKey().defaultRandom(),
  invId: bigint('inv_id', { mode: 'bigint' }).notNull().generatedAlwaysAsIdentity(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  mode: billingModeEnum('mode').notNull(),
  merchantLogin: text('merchant_login'),
  operationId: uuid('operation_id').notNull(),
  requestHash: text('request_hash').notNull(),
  amountKopeks: integer('amount_kopeks').notNull(),
  currency: text('currency').notNull(),
  tariffVersion: integer('tariff_version').notNull(),
  status: billingInvoiceStatusEnum('status').notNull().default('PENDING'),
  createdAt,
}, table => [
  unique('billing_invoice_inv_id_uq').on(table.invId),
  unique('billing_invoice_operation_uq').on(table.userId, table.mode, table.operationId),
  unique('billing_invoice_binding_uq').on(table.id, table.userId, table.mode),
  check('billing_invoice_positive_id', sql`${table.invId} > 0`),
  check('billing_invoice_tariff', sql`${table.amountKopeks} = 100000 AND ${table.currency} = 'RUB' AND ${table.tariffVersion} = 1`),
]);

export const billingPayments = pgTable('billing_payments', {
  id: uuid('id').primaryKey().defaultRandom(),
  invoiceId: uuid('invoice_id').notNull().unique(),
  userId: text('user_id').notNull(),
  mode: billingModeEnum('mode').notNull(),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true, mode: 'date' }).notNull(),
}, table => [
  unique('billing_payment_binding_uq').on(table.id, table.userId, table.mode),
  foreignKey({ name: 'billing_payment_invoice_fk', columns: [table.invoiceId, table.userId, table.mode],
    foreignColumns: [billingInvoices.id, billingInvoices.userId, billingInvoices.mode] }).onDelete('restrict'),
]);

export const billingPeriods = pgTable('billing_periods', {
  paymentId: uuid('payment_id').primaryKey(),
  userId: text('user_id').notNull(),
  mode: billingModeEnum('mode').notNull(),
  startsAt: timestamp('starts_at', { withTimezone: true, mode: 'date' }).notNull(),
  endsAt: timestamp('ends_at', { withTimezone: true, mode: 'date' }).notNull(),
}, table => [
  foreignKey({ name: 'billing_period_payment_fk', columns: [table.paymentId, table.userId, table.mode],
    foreignColumns: [billingPayments.id, billingPayments.userId, billingPayments.mode] }).onDelete('restrict'),
  check('billing_period_order', sql`${table.endsAt} > ${table.startsAt}`),
  index('billing_period_user_mode_start_idx').on(table.userId, table.mode, table.startsAt),
]);

export const billingEntitlements = pgTable('billing_entitlements', {
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  mode: billingModeEnum('mode').notNull(),
  paidThrough: timestamp('paid_through', { withTimezone: true, mode: 'date' }).notNull(),
  updatedAt,
}, table => [
  primaryKey({ columns: [table.userId, table.mode] }),
]);

// TEST subscription controls are deliberately separate from paid invoices,
// payments, periods and entitlements. No row in these tables proves payment.
export const testSubscriptionSettings = pgTable('test_subscription_settings', {
  id: integer('id').primaryKey().default(1),
  trialDays: integer('trial_days').notNull().default(7),
  discountPercent: integer('discount_percent').notNull().default(10),
  usesPerUser: integer('uses_per_user').notNull().default(1),
  validDays: integer('valid_days').notNull().default(30),
  updatedAt,
}, table => [
  check('test_subscription_settings_singleton', sql`${table.id}=1`),
  check('test_subscription_settings_bounds', sql`${table.trialDays} BETWEEN 1 AND 30 AND ${table.discountPercent} BETWEEN 1 AND 90 AND ${table.usesPerUser} BETWEEN 1 AND 10 AND ${table.validDays} BETWEEN 1 AND 365`),
]);
export const testPromoCodes = pgTable('test_promo_codes', {
  id: uuid('id').primaryKey().defaultRandom(),
  code: text('code').notNull().unique('test_promo_codes_code_unique'),
  discountPercent: integer('discount_percent').notNull(),
  usesPerUser: integer('uses_per_user').notNull(),
  validDays: integer('valid_days').notNull(),
  active: boolean('active').notNull().default(true),
  createdAt,
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
}, table => [
  check('test_promo_code_format', sql`${table.code} ~ '^[A-Z0-9][A-Z0-9_-]{2,31}$'`),
  check('test_promo_bounds', sql`${table.discountPercent} BETWEEN 1 AND 90 AND ${table.usesPerUser} BETWEEN 1 AND 10 AND ${table.validDays} BETWEEN 1 AND 365`),
  check('test_promo_expiry', sql`extract(epoch from (${table.expiresAt}-${table.createdAt})) = ${table.validDays} * 86400`),
]);
export const testTrialGrants = pgTable('test_trial_grants', {
  userId: text('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  startsAt: timestamp('starts_at', { withTimezone: true, mode: 'date' }).notNull(),
  endsAt: timestamp('ends_at', { withTimezone: true, mode: 'date' }).notNull(),
  grantedDays: integer('granted_days').notNull(),
}, table => [
  check('test_trial_grant_duration', sql`${table.grantedDays} BETWEEN 1 AND 30 AND extract(epoch from (${table.endsAt}-${table.startsAt})) = ${table.grantedDays} * 86400`),
]);

// Pseudonymous immutable admin events survive deletion of business rows.
// Time precision matches the JS Date cursor; operation UUID breaks ties.
// No user/content/provider/credential FK or raw request payload is retained.
export const adminAuditActionEnum = pgEnum('admin_audit_action', adminAuditActions);
export const adminAuditReasonEnum = pgEnum('admin_audit_reason', adminAuditReasons);
export const adminAuditOutcomeEnum = pgEnum('admin_audit_outcome', adminAuditOutcomes);
export const adminAuditEvents = pgTable('admin_audit_events', {
  operationId: uuid('operation_id').primaryKey(),
  relatedOperationId: uuid('related_operation_id'),
  actorRef: text('actor_ref').notNull(),
  subjectRef: text('subject_ref').notNull(),
  targetUserRef: text('target_user_ref'),
  action: adminAuditActionEnum('action').notNull(),
  reason: adminAuditReasonEnum('reason').notNull(),
  outcome: adminAuditOutcomeEnum('outcome').notNull(),
  occurredAt: timestamp('occurred_at',{withTimezone:true,mode:'date',precision:3}).notNull().defaultNow(),
}, table=>[
  index('admin_audit_order_idx').on(table.occurredAt,table.operationId),
  index('admin_audit_user_order_idx').on(table.targetUserRef,table.occurredAt,table.operationId),
  index('admin_audit_actor_order_idx').on(table.actorRef,table.occurredAt,table.operationId),
  check('admin_audit_ref_format',sql`${table.actorRef} ~ '^[0-9a-f]{64}$' AND ${table.subjectRef} ~ '^[0-9a-f]{64}$' AND (${table.targetUserRef} IS NULL OR ${table.targetUserRef} ~ '^[0-9a-f]{64}$')`),
  check('admin_audit_scope',sql`
    (${table.action} NOT IN ('USER_BLOCK','USER_RESTORE','USER_SET_EXPIRY','USER_UNLIMITED','USER_DELETE','USER_RESET_PASSWORD','USER_REVOKE_SESSIONS')
      OR (${table.targetUserRef} IS NOT NULL AND ${table.targetUserRef} = ${table.subjectRef}))
    AND (${table.action} <> 'POST_RESCHEDULE' OR ${table.targetUserRef} IS NOT NULL)
  `),
  check('admin_audit_outcome_scope',sql`
    (${table.relatedOperationId} IS NOT NULL AND ${table.relatedOperationId} <> ${table.operationId} AND ${table.outcome} IN ('REJECTED','FAILED','UNKNOWN'))
    OR (${table.relatedOperationId} IS NULL AND (
      (${table.action} = 'USER_DELETE' AND ${table.outcome} = 'CLEANUP_PENDING')
      OR (${table.action} = 'POST_RESCHEDULE' AND ${table.outcome} IN ('QUEUE_RECONCILE_PENDING','NO_CHANGE'))
      OR (${table.action} NOT IN ('USER_DELETE','POST_RESCHEDULE') AND ${table.outcome} IN ('DB_COMMITTED','NO_CHANGE'))
    ))
  `),
]);
