// Public, non-sensitive vocabulary; no arbitrary free-form reason or outcome.
export const adminAuditActions = [
  'USER_BLOCK','USER_RESTORE','USER_SET_EXPIRY','USER_UNLIMITED','USER_DELETE',
  'USER_RESET_PASSWORD','USER_REVOKE_SESSIONS','INVITATION_CREATE','INVITATION_REVOKE',
  'LIBRARY_SHARE','LIBRARY_UNSHARE','LIBRARY_EXPIRE','POST_RESCHEDULE',
  'SUBSCRIPTION_SETTINGS_UPDATE','PROMO_CREATE','PROMO_UPDATE','USER_GRANT_TRIAL',
] as const;
export type AdminAuditAction = typeof adminAuditActions[number];
export const adminAuditReasons = [
  'OWNER_REQUEST','SECURITY','SUPPORT','INVITE_MANAGEMENT','CATALOG_CHANGE','CATALOG_EXPIRY','SCHEDULE_CHANGE',
] as const;
export type AdminAuditReason = typeof adminAuditReasons[number];
export const adminAuditOutcomes = [
  'DB_COMMITTED','NO_CHANGE','CLEANUP_PENDING','QUEUE_RECONCILE_PENDING',
  'REJECTED','FAILED','UNKNOWN',
] as const;
export type AdminAuditOutcome = typeof adminAuditOutcomes[number];
export type AdminAuditMutationOutcome = Extract<AdminAuditOutcome,'DB_COMMITTED'|'NO_CHANGE'|'CLEANUP_PENDING'|'QUEUE_RECONCILE_PENDING'>;
export type AdminAuditObservationOutcome = Extract<AdminAuditOutcome,'REJECTED'|'FAILED'|'UNKNOWN'>;
type Subject = { subjectId: string; targetUserId?: string };
type BaseEvent = Subject & { action: AdminAuditAction; reason: AdminAuditReason };
export type AdminAuditMutation = BaseEvent & { outcome: AdminAuditMutationOutcome };
export type AdminAuditObservation = BaseEvent & { outcome: AdminAuditObservationOutcome };
export type AdminAuditEventDto = {
  operationId: string; relatedOperationId: string|null;
  actorRef: string; subjectRef: string; targetUserRef: string|null;
  action: AdminAuditAction; reason: AdminAuditReason; outcome: AdminAuditOutcome;
  occurredAt: string;
};
