import type { BillingMode } from './billing.ts';

export const operationProviders = ['telegram','max','vk'] as const;
export type AdminOperationProvider = typeof operationProviders[number];
export const operationPublicationStatuses = ['SCHEDULED','QUEUED','PUBLISHING','PUBLISHED','FAILED','CANCELLED','REQUIRES_RECONNECT','BILLING_HOLD'] as const;
export type AdminOperationPublicationStatus = typeof operationPublicationStatuses[number];
export const operationPublicationIssues = ['AMBIGUOUS','SCOPE_MISMATCH','INCOMPLETE_RECEIPT','FAILED','RECONNECT','BILLING_HOLD','PUBLISHING','OVERDUE','DUE_WHILE_BLOCKED'] as const;
export type AdminOperationPublicationIssue = typeof operationPublicationIssues[number];
export const operationErrorTypes = ['TEMPORARY','AUTH','VALIDATION','PERMANENT'] as const;
export type AdminOperationsPublication = {
  id:string; userId:string; provider:AdminOperationProvider; status:AdminOperationPublicationStatus;
  scheduledAt:string|null; nextRetryAt:string|null; lastAttemptAt:string|null; updatedAt:string;
  attemptCount:number; issue:AdminOperationPublicationIssue|null; errorType:typeof operationErrorTypes[number]|null;
  targetCurrent:boolean; scopeConsistent:boolean; hasRecordedReceipt:boolean;
  retryEligible:boolean; retryReason:'NOT_AVAILABLE'|'DISPATCH_BLOCKED';
};
export type AdminOperationsPublications = {
  asOf:string; dispatchBlocked:boolean; scope:'CURRENT_DATABASE_UNCLASSIFIED';
  items:AdminOperationsPublication[]; nextCursor:string|null;
};
export const operationReceiptStatuses = ['LOCAL_CONFIRMED','PENDING','INCONSISTENT'] as const;
export const operationSubscriptionStatuses = ['ACTIVE_LOCAL_PERIOD','EXPIRED_LOCAL_PERIOD','FUTURE_LOCAL_PERIOD','NO_LOCAL_PERIOD','INCONSISTENT'] as const;
export type AdminOperationsInvoice = {
  id:string; userId:string; mode:BillingMode; amountKopeks:number; currency:'RUB';
  status:'PENDING'|'CONFIRMED'; createdAt:string; confirmedAt:string|null; startsAt:string|null;
  endsAt:string|null; paidThrough:string|null; receiptStatus:typeof operationReceiptStatuses[number];
  subscriptionStatus:typeof operationSubscriptionStatuses[number];
};
export type AdminOperationsBillingAnalytics = {
  scope:'LOCAL_LEDGER_SELECTED_MODE_CURRENT_AGENTS';
  invoiceConversion:{invoiceUsers:number;confirmedUsers:number;percent:number|null};
  firstPaidPeriodRenewal:{maturedUsers:number;renewedWithoutGapUsers:number;notMaturedUsers:number;unassessableUsers:number;percent:number|null};
};
export type AdminOperationsBillingSummary = {
  monthStartMoscow:string; recordedActivePaidUsers:number; confirmedReceiptCount:number; grossConfirmedKopeks:string;
  analytics:AdminOperationsBillingAnalytics;
};
export type AdminOperationsBilling = {
  asOf:string; mode:BillingMode|null; configuredMode:BillingMode|null;
  status:'CONFIG_UNAVAILABLE'|'LOCAL_LEDGER_ONLY'; items:AdminOperationsInvoice[];
  nextCursor:string|null; providerReconciled:false; summary:AdminOperationsBillingSummary|null;
};
export type AdminOperationsConnection = { provider:AdminOperationProvider; connected:number; connectedEnabled:number; connectedDisabled:number; disconnected:number; error:number };
export type AdminOperationsStatus = {
  asOf:string; database:'REACHABLE'; dispatch:'BLOCKED'|'ENABLED_CONFIG';
  redis:'REACHABLE'|'UNAVAILABLE'|'UNKNOWN'; redisObservedAt:string|null; redisLatencyMs:number|null;
  queue:'UNKNOWN'; worker:'UNKNOWN'; workerAdmission:'BLOCKED_CONFIG'|'ENABLED_CONFIG';
  provider:'NOT_CHECKED'; billingMode:BillingMode|null;
  webProcess:{rssBytes:number;heapUsedBytes:number;uptimeSeconds:number}; responseMs:number; host:null;
  connections:AdminOperationsConnection[];
  lastRecordedPublicationAt:Record<AdminOperationProvider,string|null>;
};
