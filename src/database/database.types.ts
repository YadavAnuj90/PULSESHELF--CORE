export type UserRole = "brand" | "ca" | "agency" | "ops" | "agency_buyer";
export type EffectiveRole = "founder" | "ca" | "ops" | "agency";
export type WorkspaceMode = "LIVE" | "SANDBOX";
export type SupplyModel = "OUTRIGHT" | "SOR";
export type GstSlab = 0 | 5 | 12 | 18 | 28;
export type QCommPlatform = "Blinkit" | "Zepto" | "Instamart" | "Minutes" | "BigBasket";
export type DisputeStatus =
  | "OPEN"
  | "DISPUTE_READY"
  | "DISPUTE_SUBMITTED"
  | "CLAIMS_SUSPENSE"
  | "PARTIAL_RECOVERED"
  | "RECOVERED"
  | "AUTO_WRITTEN_OFF";

export interface ToleranceRules {
  minClaimInr: number;
  roundingTolerancePct: number;
  autoWriteOffWithinTolerance: boolean;
}

export type AuditAction =
 | "FINANCE_CHECK" | "ACCESS_CHANGED" | "SUPPORT_CHANGED" | "SESSION_CHANGED" | "PAYMENT_FAILED"
  | "AUTH_SIGNUP"
  | "AUTH_LOGIN"
  | "PASSWORD_RESET"
  | "WORKSPACE_CREATED"
  | "WORKSPACE_SWITCHED"
  | "WORKSPACE_SETTINGS_UPDATED"
  | "SANDBOX_LOADED"
  | "SANDBOX_CLEARED"
  | "TEAM_INVITE_CREATED"
  | "TEAM_INVITE_ACCEPTED"
  | "TEAM_ROLE_UPDATED"
  | "MEMBER_ROLE_CHANGED"
  | "MEMBER_REVOKED"
  | "DPDP_WORKSPACE_PURGED"
  | "SKU_CREATED"
  | "SKU_UPDATED"
  | "SKU_DELETED"
  | "SKU_BULK_IMPORTED"
  | "UNMAPPED_SKU_RESOLVED"
  | "IMPORT_UPLOADED"
  | "RECONCILIATION_RUN"
  | "BANK_UTR_MATCHED"
  | "DISPUTE_STATUS_CHANGED"
  | "DISPUTE_APPROVED"
  | "ALLOCATION_LEDGER_APPENDED"
  | "DISPUTE_ESCALATED"
  | "TALLY_CSV_EXPORTED"
  | "TALLY_XML_EXPORTED"
  | "RECOVERY_VOUCHER_EXPORTED"
  | "EVIDENCE_DOWNLOADED"
  | "EVIDENCE_ATTACHED"
  | "INBOX_SYNCED"
  | "PINCODE_POLLED"
  | "AD_GUARDRAIL_EVALUATED"
  | "AD_GUARDRAIL_EXECUTED"
  | "BANK_STATEMENT_IMPORTED"
  | "CN_LIFECYCLE_UPDATED"
  | "VAULT_FILE_ACCESSED"
  | "INBOUND_EMAIL_INGESTED"
  | "RATE_CARD_CREATED"
  | "RATE_CARD_UPDATED"
  | "RATE_CARD_DELETED"
  | "BILLING_CHECKOUT_CREATED"
  | "BILLING_SUBSCRIBED"
  | "BILLING_REVIEW"
  | "BILLING_MANAGED"
  | "BILLING_INVOICE_EMAILED"
  | "BILLING_INVOICE_ZIP_EXPORTED"
  | "BILLING_REMINDER_SENT"
  | "PLATFORM_REFUND_REQUESTED"
  | "PLATFORM_BILLING_DUNNING_RUN"
  | "PLATFORM_OFFLINE_INVOICE_RECORDED"
  | "PLATFORM_GSTR1_EXPORTED"
  | "BRIEF_DISPATCHED"
  | "INVENTORY_BATCH_SAVED"
  | "DARK_STORE_SYNCED"
  | "ASN_MANIFEST_EXPORTED"
  | "AD_WASTE_ALERTED"
  | "STATUTORY_FILING_UPLOADED"
  | "TAX_WORKING_PAPER_EXPORTED"
  | "BOARD_PNL_PDF_EXPORTED"
  | "DISPUTE_CLAIM_DISPATCHED"
  | "DISPUTE_SLA_NUDGES_RUN"
  | "DISPUTE_BULK_UPDATED"
  | "REPLENISHMENT_PICKLIST_EXPORTED"
  | "RATE_CARD_DRIFT_AUDITED"
  | "WHAT_IF_SIMULATED"
  | "ERP_CONNECTOR_SAVED"
  | "ERP_CONNECTOR_TESTED"
  | "TAX_AUDIT_WORKBOOK_XLSX_EXPORTED"
  | "TAX_PERIOD_LOCKED"
  | "TAX_PERIOD_UNLOCKED"
  | "ERP_VOUCHER_VERIFIED"
  | "ERP_VOUCHER_PUSHED"
  | "OMS_CATALOG_SYNCED"
  | "PORTFOLIO_CLIENT_PDF_EXPORTED"
  | "DOCK_QC_VERIFIED"
  | "PROMO_EVENT_SAVED"
  | "WORKSPACE_DATA_EXPORTED"
  | "WORKSPACE_PURGED"
  | "AI_COPILOT_QUERIED"
  | "AI_RECOMMENDATION_SUPERSEDED"
  | "AI_RECOMMENDATION_PROPOSED"
  | "AI_RECOMMENDATION_APPROVED"
  | "AI_RECOMMENDATION_REJECTED"
  | "AI_RECOMMENDATION_EXECUTED"
  | "AI_AGREEMENT_ANALYZED"
  | "AI_ACCURACY_EVALUATED"
  | "SUPERADMIN_WORKSPACE_UPDATED"
  | "SUPERADMIN_SESSIONS_REVOKED"
  | "PLATFORM_LOGIN_SUCCESS"
  | "PLATFORM_LOGIN_FAILED"
  | "PLATFORM_AUTH_FAILURE_THROTTLED"
  | "PLATFORM_MFA_ENROLLED"
  | "PLATFORM_MFA_VERIFIED"
  | "PLATFORM_MFA_FAILED"
  | "PLATFORM_LOGOUT"
  | "PLATFORM_SESSION_REVOKED"
  | "PLATFORM_REAUTH_SUCCESS"
  | "PLATFORM_REAUTH_FAILED"
  | "PLATFORM_PASSWORD_CHANGED"
  | "PLATFORM_BACKUP_CODES_REGENERATED"
  | "PLATFORM_INVITE_ACCEPTED"
  | "PLATFORM_SUPER_ADMIN_BOOTSTRAPPED"
  | "PLATFORM_MFA_RESET"
  | "PLATFORM_MIGRATION_APPLIED"
  | "PLATFORM_MIGRATION_ROLLED_BACK"
  | "PLATFORM_ORG_UPDATED"
  | "PLATFORM_ORG_SUSPENDED"
  | "PLATFORM_ORG_UNSUSPENDED"
  | "PLATFORM_CUSTOMER_SESSIONS_REVOKED"
  | "PLATFORM_ORG_SESSIONS_REVOKED"
  | "PLATFORM_EMERGENCY_SWITCH_UPDATED"
  | "PLATFORM_STAFF_INVITED"
  | "PLATFORM_STAFF_ROLE_CHANGED"
  | "PLATFORM_STAFF_DEACTIVATED"
  | "PLATFORM_STAFF_ACTIVATED"
  | "PLATFORM_INVOICE_REFUNDED"
  | "PLATFORM_AUDIT_EXPORTED"
  | "PLATFORM_AUDIT_CHAIN_VERIFIED";

export interface RateCard {
  id: string;
  organizationId: string;
  platform: QCommPlatform;
  categoryOrSku: string;
  commissionPct: number;
  handlingFeePerUnitInr: number;
  creditDays: number;
  fillRateSlaPct: number;
  dispatchSlaHours: number;
  disputeWindowDays: number;
  damageExpiryCapPct: number;
  minShelfLifePct?: number;
  brandStateGstin?: string;
  platformStateGstin?: string;
  effectiveFrom: string;
  effectiveTo?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type AuditActorType = "platform" | "customer" | "system";

export interface AuditLog {
  id: string;
  organizationId: string;
  sequence?: number;
  actorType?: AuditActorType;
  actorId?: string;
  orgId?: string;
  workspaceId?: string;
  actorUserId: string;
  actorEmail: string;
  actorRole: string;
  action: AuditAction;
  resourceType: string;
  resourceId?: string;
  reason?: string;
  ip?: string;
  userAgent?: string;
  details?: Record<string, unknown>;
  prevHash?: string;
  entryHash?: string;
  createdAt: string;
}

export type PlatformRole = "super_admin" | "support" | "billing" | "engineer_readonly";

export interface PlatformUser {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  role: PlatformRole;
  status: "ACTIVE" | "INVITED" | "DISABLED";
  mfaSecretEnc?: string;
  pendingMfaSecretEnc?: string;
  pendingMfaExpiresAt?: string;
  mfaEnabled: boolean;
  lastTotpStep?: number;
  backupCodesHashed: string[];
  tokenVersion: number;
  createdBy: string;
  createdAt: string;
  lastLoginAt?: string;
  failedAttempts: number;
  lockedUntil?: string;
  migrationTag?: string;
}

export interface PlatformInvite {
  id: string;
  tokenHash: string;
  email: string;
  role: PlatformRole;
  expiresAt: string;
  usedAt?: string;
  revokedAt?: string;
  createdBy: string;
  createdAt: string;
  migrationTag?: string;
}

export interface PlatformSession {
  id: string;
  userId: string;
  createdAt: string;
  lastSeenAt: string;
  absoluteExpiresAt: string;
  ip: string;
  userAgent: string;
  revokedAt?: string;
}

export interface PlatformMfaChallenge {
  id: string;
  tokenHash: string;
  userId: string;
  kind: "verify" | "enroll";
  attempts: number;
  maxAttempts: number;
  expiresAt: string;
  usedAt?: string;
  createdAt: string;
}

export interface OrgMember {
  userId: string;
  name: string;
  email: string;
  role: "founder" | "ca" | "ops" | "agency_buyer";
  joinedAt: string;
}

export interface TallyLedgerConfig {
  salesPrefix: string;
  commissionLedger: string;
  adSpendLedger: string;
  inputGstLedger: string;
  sec52TcsLedger: string;
  tds194OLedger: string;
  claimsSuspenseLedger: string;
  bankClearingLedger: string;
}

export interface Organization {
  pinSchedule?:{owner:string;minutes:number;email:boolean;next:string};
  pinNext?:string;
  financeRevision?:number;
  accessRules?: Array<{userId:string;department:string;profile:string;read:string[];write:string[];approve:boolean}>
  supportDays?: number
  meters?:{month:string;ai:number;api:number;automations:number};
  billingParent?: string;
  trialEndsAt?: string;
  billingProfile?: import("../modules/billing/policy").Profile;
  recurring?: import("../modules/billing/renewals").Recurring;
  paidUntil?: string
  suspended?: boolean

  id: string;
  name: string;
  slug: string;
  ingestEmail: string;
  ownerUserId: string;
  memberIds: string[];
  members?: OrgMember[];
  channels: QCommPlatform[];
  plan: "pilot" | "growth" | "scale" | "partner";
  workspaceMode?: WorkspaceMode;
  gstin?: string;
  tallyLedgers?: TallyLedgerConfig;
  toleranceRules?: ToleranceRules;
  cogsHiddenForAgency?: boolean;
  whatsappNumber?: string;
  mondayBriefEnabled?: boolean;
  lockedTaxPeriods?: TaxPeriodLockRecord[];
  processedWebhookEventIds?: string[];
  lastWebhookEventCreatedAt?: number;
  createdAt: string;
}

export interface TaxPeriodLockRecord {
  taxPeriod: string;
  status: "LOCKED" | "UNLOCKED";
  lockedByUserId?: string;
  lockedByEmail?: string;
  lockedAt?: string;
  unlockedByUserId?: string;
  unlockedByEmail?: string;
  unlockedAt?: string;
  unlockReason?: string;
}

export interface User {
  revoked?:{hash:string;exp:number}[]
  ssoNonce?:string
  factor?: string
  pendingFactor?: string
  factorStep?: number
  factorUntil?: number
  recovery?: string[]

  oauthChallenge?: string;
  id: string;
  name: string;
  email: string;
  role: UserRole;
  passwordHash: string;
  activeOrganizationId: string;
  tokenVersion?: number;
  isSuperAdmin?: boolean;
  createdAt: string;
  lastLoginAt?: string;
}

export interface PasswordResetToken {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: string;
  usedAt?: string;
  createdAt: string;
}

export interface PlatformSkuMapping {
  platform: QCommPlatform;
  platformSkuId: string;
  platformTitle?: string;
}

export interface SkuMaster {
  id: string;
  organizationId: string;
  internalSku: string;
  title: string;
  mrp: number;
  baseCogs: number;
  hsnCode: string;
  gstSlab: GstSlab;
  shelfLifeDays: number;
  supplyModel: SupplyModel;
  ean13Barcode?: string;
  fssaiLicense?: string;
  unitsPerCarton?: number;
  platformMappings: PlatformSkuMapping[];
  createdAt: string;
  updatedAt: string;
}

export interface UnmappedPlatformItem {
  id: string;
  organizationId: string;
  platform: QCommPlatform;
  platformSkuId: string;
  platformTitle: string;
  seenInBatchId: string;
  status: "PENDING" | "RESOLVED";
  resolvedSkuId?: string;
  createdAt: string;
}

export interface ImportBatch {
  sourceHashes?: string[];
  id: string;
  batchId: string;
  organizationId: string;
  platform: QCommPlatform | "SKU_MASTER";
  docType?:
    | "PO"
    | "GRN"
    | "DEBIT_NOTE"
    | "CREDIT_NOTE"
    | "PAYOUT"
    | "BANK_UTR"
    | "SOR_STOCK"
    | "SKU_MASTER";
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  storageKey: string;
  storageDriver: "local" | "s3";
  parserVersion: string;
  status: "QUEUED" | "PROCESSING" | "COMPLETED" | "FAILED";
  rowCount: number;
  skippedDuplicateRows?: number;
  selectedSheet?: string;
  sheetNames?: string[];
  columnMappingUsed?: Record<string, string>;
  errorMessage?: string;
  errorCategory?: "TERMINAL" | "RETRYABLE";
  failureReason?: string;
  uploadedByUserId: string;
  createdAt: string;
  completedAt?: string;
}

export interface ColumnMappingTemplate {
  id: string;
  organizationId: string;
  platform: QCommPlatform;
  docType: string;
  mapping: Record<string, string>;
  updatedAt: string;
}

export interface PoRecord {
  id: string;
  organizationId: string;
  batchId: string;
  platform: QCommPlatform;
  poNumber: string;
  internalSku: string;
  skuTitle: string;
  supplyModel: SupplyModel;
  poQty: number;
  unitLandingPriceInr: number;
  fillRatePenaltyPct: number;
  expiryDaysLeft: number;
  creditDays: number;
  status: "OPEN" | "PARTIAL" | "FULFILLED";
  createdAt: string;
}

export interface GrnRecord {
  id: string;
  organizationId: string;
  batchId: string;
  platform: QCommPlatform;
  poNumber: string;
  internalSku: string;
  grnDate: string;
  invoicedQty: number;
  grnAcceptedQty: number;
  grnRejectedQty: number;
  createdAt: string;
}

export interface DebitNoteRecord {
  id: string;
  organizationId: string;
  batchId: string;
  platform: QCommPlatform;
  poNumber: string;
  debitNoteNumber: string;
  internalSku: string;
  reason: "RTV" | "SHORT_RECEIPT" | "EXPIRY" | "MARGIN_DIFF";
  qtyDeducted: number;
  amountInr: number;
  createdAt: string;
}

export interface CreditNoteRecord {
  id: string;
  organizationId: string;
  batchId: string;
  platform: QCommPlatform;
  poNumber: string;
  creditNoteNumber: string;
  linkedDebitNoteNumber?: string;
  internalSku: string;
  amountInr: number;
  issueDate: string;
  createdAt: string;
}

export interface BankSettlementRecord {
 recoveryClaimId?:string;
  id: string;
  organizationId: string;
  batchId: string;
  platform: QCommPlatform;
  utrNumber: string;
  settlementDate: string;
  bankCreditInr: number;
  expectedSettlementInr?: number;
  matchedPoNumbers: string[];
  discrepancyInr: number;
  status: "MATCHED" | "SHORT_SETTLED" | "UNMATCHED";
  createdAt: string;
}

export interface PayoutRecord {
  id: string;
  organizationId: string;
  batchId: string;
  platform: QCommPlatform;
  poNumber: string;
  internalSku: string;
  grossSalesInr: number;
  commissionInr: number;
  adSpendInr: number;
  netPaidInr: number;
  expectedNetInr: number;
  payoutDate: string;
  createdAt: string;
}

export interface SorStockRecord {
  reportDate?: string;
  id: string;
  organizationId: string;
  batchId: string;
  platform: QCommPlatform;
  poNumber: string;
  internalSku: string;
  openingStock: number;
  grnIn: number;
  soldUnits: number;
  rtvUnits: number;
  reportedClosingStock: number;
  unitValueInr: number;
  createdAt: string;
}

export interface InventoryBatchRecord {
  id: string;
  organizationId: string;
  internalSku: string;
  batchNumber: string;
  warehouseLocation: string;
  manufacturedDate: string;
  expiryDate: string;
  qtyAvailable: number;
  cartonCount: number;
  mrpInr?: number;
  ean13Verified?: boolean;
  fssaiPrinted?: boolean;
  mrpStickerVerified?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DarkStoreStockRecord {
  id: string;
  organizationId: string;
  platform: QCommPlatform;
  city: string;
  darkStoreCode: string;
  internalSku: string;
  skuTitle?: string;
  onHandUnits: number;
  dailyRunRate: number;
  safetyStockDays: number;
  dailyAdSpendInr: number;
  lastSyncedAt: string;
  observationSource?:string;
  createdAt: string;
}

export interface StatutoryFilingRecord {
  id: string;
  organizationId: string;
  filingType: "GSTR_2B" | "GSTR_8" | "FORM_26AS";
  platform: QCommPlatform;
  period: string;
  counterpartyGstin?: string;
  documentRef?: string;
  taxableBaseInr: number;
  igstCreditInr: number;
  cgstCreditInr: number;
  sgstCreditInr: number;
  totalTaxCreditInr: number;
  igstCreditPaisa?: number;
  cgstCreditPaisa?: number;
  sgstCreditPaisa?: number;
  totalTaxCreditPaisa?: number;
  invoiceKey?: string;
  duplicateItcBlocked?: boolean;
  duplicateOfPeriod?: string;
  createdAt: string;
}

export interface FinancialSnapshot {
  revision: number;
  at: string;
  actor: string;
  reason: string;
  status: DisputeStatus;
  amountPaisa: number;
  recoveredPaisa: number;
  writtenOffPaisa: number;
  outstandingPaisa: number;
  expectedPaisa: number;
  actualPaisa: number;
  source: string;
  issue: string;
  inactive: boolean;
}
export interface ReconciliationItem {
 workflow?:import("../modules/reconciliation/claims").Workflow;
  revision?: number;
  history?: FinancialSnapshot[];
  inactive?: boolean;
  caseKey?: string;
  sourceBatches?: string[];
  reviewReason?: string;

  id: string;
  organizationId: string;
  batchId: string;
  sourceRowNumber: number;
  platform: QCommPlatform;
  poNumber: string;
  debitNoteNumber?: string;
  sku: string;
  internalSku: string;
  model: SupplyModel;
  issueType: string;
  poQty: number;
  invoicedQty: number;
  grnAcceptedQty: number;
  soldUnits?: number;
  closingStock?: number;
  expectedPayoutInr: number;
  actualPayoutInr: number;
  amountInr: number;
  deadlineHours: number;
  parserVersion: string;
  lineItemHash?: string;
  status: DisputeStatus;
  docDate?: string;
  slaExpiresAt?: string;
  creditNoteNumbers?: string[];
  portalTicketId?: string;
  claimTicketId?: string;
  kamEmail?: string;
  submittedAt?: string;
  submittedByUserId?: string;
  approvedByUserId?: string;
  approvedByEmail?: string;
  approvedAt?: string;
  makerCheckerStatus?: "PENDING_APPROVAL" | "APPROVED";
  allocationLedger?: AllocationLedgerEntry[];
  lastEscalatedAt?: string;
  nudgeCount?: number;
  recoveredAmountInr?: number;
  recoveryUtrNumber?: string;
  cnLifecycleStage?: "DN_RAISED" | "DISPUTE_WON" | "CN_PROMISED" | "CN_ISSUED" | "TIED_GSTR2B";
  cnReferenceNumber?: string;
  cnExpectedDate?: string;
  evidenceAttachments?: ClaimEvidenceAttachment[];
  notes?: Array<{ at: string; actorEmail: string; text: string }>;
  createdAt: string;
}

export interface AllocationLedgerEntry {
  id: string;
  entryType:
    | "CREDIT_NOTE"
    | "BANK_UTR"
    | "PARTIAL_SETTLEMENT"
    | "WRITE_OFF"
    | "REVERSAL"
    | "ADJUSTMENT";
  reverses?: string;
  writeOff?: boolean;
  referenceNumber: string;
  amountPaisa: number;
  idempotencyKey?: string;
  recordedByUserId: string;
  recordedByEmail: string;
  recordedAt: string;
  note?: string;
}

export interface ClaimEvidenceAttachment {
  id: string;
  kind: "POD_SCAN" | "QC_PHOTO" | "PACKING_VIDEO";
  label: string;
  fileName?: string;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string;
  storageKey?: string;
  storageDriver?: "local" | "s3";
  videoUrl?: string;
  uploadedByEmail: string;
  uploadedAt: string;
}

export interface TeamInvite {
  id: string;
  organizationId: string;
  organizationName: string;
  email: string;
  role: "founder" | "ca" | "ops" | "agency_buyer";
  token?: string;
  tokenHash: string;
  invitedByUserId: string;
  status: "PENDING" | "ACCEPTED" | "REVOKED";
  expiresAt: string;
  createdAt: string;
}

export interface BriefLog {
  id: string;
  organizationId: string;
  channel: "whatsapp" | "email";
  recipient: string;
  messageText: string;
  status: "SENDING" | "SENT_SIMULATED" | "SENT_CLOUD_API" | "SENT_EMAIL" | "FAILED";
  externalMessageId?: string;
  errorMessage?: string;
  isoWeek?: string;
  reportFrom?: string;
  attempt?:number;
  sentAt: string;
}

export interface InvoiceTaxSnapshot {
  capturedAt: string;
  supplierName: string;
  supplierGstin: string;
  supplierAddress?: string;
  supplierStateCode: string;
  buyerLegalName: string;
  buyerGstin?: string;
  buyerAddress?: string;
  buyerStateCode?: string;
  buyerEmail?: string;
  sacCode: "998314";
  gstRatePct: 18;
  isInterState: boolean;
  taxablePaisa: number;
  cgstPaisa: number;
  sgstPaisa: number;
  igstPaisa: number;
  totalPaisa: number;
  snapshotHash: string;
}

export interface BillingSequenceRecord {
  id: string;
  seq: number;
  updatedAt: string;
}

export interface SubscriptionInvoice {
  terms?: import("../modules/billing/policy").Terms;
  refunds?: import("../modules/billing/policy").Refund[];
  notifiedAt?: string;
  lastEventAt?: number;
  review?: string;
  liveCapture?:boolean;
  draftReference?: string;
  creditNoteNumber?: string;
  paymentMethod?: "RAZORPAY" | "AUTOPAY" | "NEFT" | "SANDBOX";
  utrNumber?: string;
  tdsDeductedInr?: number;
  notes?: string;
  expiredAt?: string;
  taxSnapshot?: InvoiceTaxSnapshot;
  id: string;
  organizationId: string;
  plan: "growth" | "scale" | "partner";
  billingCycle: "monthly" | "annual";
  baseAmountInr: number;
  gstAmountInr: number;
  totalAmountInr: number;
  gstin?: string;
  razorpayOrderId: string;
  razorpayPaymentId?: string;
  invoiceNumber: string;
  status: "PAID" | "PENDING" | "FAILED" | "REFUNDED" | "EXPIRED";
  issuedAt: string;
  paidAt?: string;
  refundedAt?: string;
  refundReason?: string;
  refundedByPlatformUserId?: string;
}

export interface BackgroundJob {
  id: string;
  organizationId: string;
  type: "SKU_CSV_IMPORT" | "PORTAL_RECONCILE" | "BATCH_REPARSE" | "CROSS_BATCH_MATCH";
  driver: "memory" | "bullmq";
  status: "QUEUED" | "PROCESSING" | "COMPLETED" | "FAILED";
  attempts?: number;
  maxAttempts?: number;
  deadLettered?: boolean;
  dedupeKey?: string;
  errorCategory?: "TERMINAL" | "RETRYABLE";
  payload: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PilotLead {
  id: string;
  name: string;
  email: string;
  role: string;
  createdAt: string;
}

export interface ContactMessage {
  id: string;
  name: string;
  email: string;
  message: string;
  createdAt: string;
}

export interface LeakException {
  id: string;
  platform: QCommPlatform;
  poNumber: string;
  sku: string;
  model: SupplyModel;
  issueType: string;
  amountInr: number;
  deadlineHours: number;
  parserVersion: string;
  lineItemHash?: string;
  status: DisputeStatus;
}

export interface LeakageScan {
  id: string;
  batchId: string;
  organizationId: string | null;
  fileName: string;
  sha256: string;
  platformFilter: string;
  totalRecoverableInr: number;
  exceptions: LeakException[];
  createdAt: string;
}

export type ErpProvider =
  | "ZOHO_BOOKS"
  | "BUSY" | "ERP_NEXT_JOURNAL" | "SAP_JOURNAL"
  | "TALLY_PRIME"
  | "UNICOMMERCE"
  | "SHOPIFY"
  | "GMAIL_INBOX"
  | "OUTLOOK_INBOX"
  | "EASYECOM"
  | "ERPNEXT"
  | "ODOO"
  | "SAP"
  | "BLINKIT"
  | "ZEPTO"
  | "INSTAMART"
  | "MINUTES"
  | "BIGBASKET";

export interface ReportLayout {
  key:string; digest:string; headers:string[]; mapping:Record<string,string>;
  reviewedBy?:string; reviewedAt?:string;
}
export interface ErpConnectionRecord {
  layouts?: ReportLayout[];
  pendingLayout?: ReportLayout | null;
  lastReportAt?: string;
  lastIssue?:string;
  notifyFailures?:boolean;
  receiptCheckAt?:string;

  autoSync?: boolean;
  syncOwner?: string;
  nextSyncAt?: string;
  lockUntil?: string;
  runId?: string;
  lastError?: string;
  lastAttemptAt?: string;
  failures?: number;
  retryFrom?: string;
  cursorAt?: string;
  expectedReports?: string[];

  id: string;
  organizationId: string;
  provider: ErpProvider;
  label: string;
  endpointUrl?: string;
  externalOrgId?: string;
  senderFilters?: string[];
  syncIntervalMinutes?: number;
  maskedSecret: string;
  encryptedConfig: string;
  status: "CONNECTED" | "DISCONNECTED";
  lastSyncedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PinCodeMonitorRecord {
  id: string;
  organizationId: string;
  platform: QCommPlatform;
  city: string;
  pinCode: string;
  darkStoreCode: string;
  internalSku: string;
  skuTitle?: string;
  dailyRunRate: number;
  safetyStockDays: number;
  dailyAdSpendInr: number;
  enabled: boolean;
  lastStatus?: "IN_STOCK" | "LOW_STOCK" | "OOS";
  lastOnHandEstimate?: number;
  lastEtaMinutes?: number;
  lastCheckedAt?: string;
  observationSource?: string;
  createdAt: string;
}

export interface AdGuardrailRuleRecord {
  id: string;
  organizationId: string;
  platform: QCommPlatform;
  internalSku: string;
  campaignName: string;
  minDohThreshold: number;
  maxAcosPct: number;
  autoPauseOnOos: boolean;
  dailyBudgetInr: number;
  webhookUrl?: string;
  enabled: boolean;
  status: "ACTIVE" | "PAUSED_BY_GUARDRAIL" | "PAUSE_RECOMMENDED";
  lastReason?: string;
  lastTriggeredAt?: string;
  totalSavedInr: number;
  createdAt: string;
}

export interface AdExecutionLogRecord {
  id: string;
  organizationId: string;
  ruleId: string;
  platform: QCommPlatform;
  internalSku: string;
  campaignName: string;
  action: "PAUSE" | "RESUME";
  reason: string;
  estimatedDailySavingsInr: number;
  driver: "WEBHOOK_LIVE" | "BULK_SHEET_READY";
  createdAt: string;
}

export interface PromoEventRecord {
  id: string;
  organizationId: string;
  platform: QCommPlatform;
  eventName: string;
  internalSku: string;
  startDate: string;
  endDate: string;
  baselineDailyUnits: number;
  eventDailyUnits: number;
  regularSellingPriceInr: number;
  promoSellingPriceInr: number;
  platformFundingPct: number;
  additionalAdSpendInr: number;
  status: "ACTIVE" | "COMPLETED" | "PAUSED";
  createdAt: string;
}

export interface ErpSyncLogRecord {
  id: string;
  organizationId: string;
  connectionId: string;
  provider: ErpProvider;
  syncType: "RECEIPT_CHECK" | "VOUCHER_PUSH" | "RECOVERY_PUSH" | "CATALOG_PULL" | "INBOX_PULL" | "REPORT_PULL";
  verification?: {digest:string; reference:string; day:string; destination:string; state:"UNVERIFIED"|"MATCHED"|"CONFLICT"|"UNAVAILABLE";checkedAt?:string;reason?:string};
  recordsAffected: number;
  status: "PUSHED_LIVE" | "PUSHED_SIMULATED" | "FAILED" | "PENDING";
  externalRef?: string;
  payloadSummary?: Record<string, unknown>;
  createdAt: string;
}

export interface InvestigationEvent {
  id: string;
  organizationId: string;
  actor: string;
  authorId: string;
  createdAt: string;
  sequence: number;
  payload: import("../modules/reconciliation/intelligence").EventData;
}
export interface AiEvidenceRef {
  collection: string;
  id: string;
  label: string;
  platform?: string;
  amountPaisa?: number;
  route?: string;
}

export interface AiDecisionRecord {
  claimRevision?: number;
  modelVersion?: string;
  id: string;
  organizationId: string;
  actionType:
    | "DISPATCH_CLAIM"
    | "ESCALATE_DISPUTE"
    | "PREPARE_EVIDENCE"
    | "PAUSE_OOS_ADS"
    | "RENEGOTIATE_CLAUSE"
    | "REPLENISH_STOCK";
  targetId: string;
  platform?: QCommPlatform;
  title: string;
  rationale: string;
  formula: string;
  confidencePct: number;
  predictedProbabilityPct: number;
  expectedImpactPaisa: number;
  priorityScore: number;
  sourceRefs: AiEvidenceRef[];
  requiresHumanApproval: boolean;
  status: "PROPOSED" | "APPROVED" | "REJECTED" | "EXECUTED";
  proposedByUserId: string;
  proposedByEmail: string;
  approvedByUserId?: string;
  approvedByEmail?: string;
  decisionNote?: string;
  executionResult?: Record<string, unknown>;
  actualOutcomePaisa?: number;
  evaluatedAt?: string;
  createdAt: string;
  decidedAt?: string;
  executedAt?: string;
}

export type GrowthProviderKind =
  | "SELLER_PORTAL_UPLOAD"
  | "INBOUND_EMAIL_FEED"
  | "LICENSED_PARTNER_WEBHOOK"
  | "NICHE_SANDBOX_DEMO";

export interface GrowthKeywordWatchlistRecord {
  id: string;
  organizationId: string;
  keyword: string;
  normalizedKeyword: string;
  niche?: "snacks" | "beauty" | "supplements" | "general";
  targetPlatforms: QCommPlatform[];
  targetCities: string[];
  targetPinCodes: string[];
  heroSkus: string[];
  competitorBrands: string[];
  fold1Cutoff: number;
  rankDropThreshold: number;
  estimatedDailyOrdersAtRank1: number;
  heroUnitPricePaisa: number;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface GrowthRankObservationRecord {
  id: string;
  organizationId: string;
  dedupHash: string;
  provider: GrowthProviderKind;
  batchRef: string;
  platform: QCommPlatform;
  city: string;
  pinCode: string;
  keyword: string;
  normalizedKeyword: string;
  brandName: string;
  isOwnBrand: boolean;
  skuCode: string;
  productTitle: string;
  organicRank: number | null;
  sponsoredRank: number | null;
  slotPosition: number;
  slotType: "ORGANIC" | "SPONSORED";
  stockKnown?: boolean;
  inStock: boolean;
  mrpPaisa: number;
  sellingPricePaisa: number;
  observedAt: string;
  createdAt: string;
}

export interface GrowthPriceObservationRecord {
  id: string;
  organizationId: string;
  dedupHash: string;
  provider: GrowthProviderKind;
  batchRef: string;
  platform: QCommPlatform;
  city: string;
  pinCode: string;
  skuCode: string;
  brandName: string;
  isOwnBrand: boolean;
  matchedOwnSku?: string;
  productTitle: string;
  packSizeValue: number;
  packSizeUnit: "g" | "ml" | "unit";
  mrpPaisa: number;
  sellingPricePaisa: number;
  discountPaisa: number;
  discountPct: number;
  effectivePer100Paisa: number;
  promoTag: string;
  stockKnown?: boolean;
  inStock: boolean;
  observedAt: string;
  createdAt: string;
}

export type GrowthAdPlatform = "Blinkit" | "Zepto" | "Instamart" | "BigBasket";

export type GrowthAdSourceKind =
  | "AUTHORIZED_FEED"
  | "PORTAL_CSV_XLSX"
  | "INBOUND_EMAIL_SYNC"
  | "DEMO_SANDBOX_SEED";

export interface GrowthAdUploadBatchRecord {
  id: string;
  organizationId: string;
  fileHash: string;
  fileName: string;
  sourceKind: GrowthAdSourceKind;
  detectedPlatform: GrowthAdPlatform | "MULTI";
  parsedRowsCount: number;
  insertedCount: number;
  updatedCount: number;
  skippedUnchangedCount: number;
  uploadedByUserId: string;
  createdAt: string;
}

export interface GrowthAdPerformanceRecord {
  id: string;
  organizationId: string;
  lineHash: string;
  lastFileHash: string;
  sourceKind: GrowthAdSourceKind;
  platform: GrowthAdPlatform;
  campaignName: string;
  adGroupName: string;
  keyword: string;
  normalizedKeyword: string;
  skuCode: string;
  productTitle: string;
  city: string;
  date: string;
  attributionKnown?:boolean;
  clicksKnown?:boolean;
  impressionsKnown?:boolean;
  impressions: number;
  clicks: number;
  ctr: number;
  spendPaise: number;
  directSalesPaise: number;
  indirectSalesPaise: number;
  totalSalesPaise: number;
  roas: number | null;
  acos: number | null;
  cpcPaise: number;
  orders: number;
  dailyBudgetPaise: number;
  createdAt: string;
  updatedAt: string;
}

export type GrowthAdActionType =
  | "PAUSE_OOS_BLEED"
  | "CUT_BLEEDING_KEYWORD"
  | "SCALE_WINNER"
  | "DEFEND_SHELF_RANK"
  | "TRIM_CANNIBALIZATION";

export type GrowthAdActionStatus = "OPEN" | "APPROVED" | "APPLIED" | "DISMISSED";

export type GrowthAdDataConfidence = "COLD_START" | "INDICATIVE" | "CALIBRATED";

export interface GrowthAdActionRecord {
  id: string;
  organizationId: string;
  actionKey: string;
  actionType: GrowthAdActionType;
  status: GrowthAdActionStatus;
  platform: GrowthAdPlatform;
  city: string;
  campaignName: string;
  adGroupName: string;
  keyword: string;
  skuCode: string;
  headline: string;
  recommendedConsoleStep: string;
  currentDailySpendPaise: number;
  recommendedDailyBudgetPaise: number;
  recommendedBidDeltaPct: number;
  dailyBurnSavedPaise: number;
  estimatedMonthlyImpactPaise: number;
  currentRoas: number;
  currentAcos: number | null;
  breakevenAcosPct: number | null;
  oosSharePct: number;
  inStockSharePct: number;
  organicRank: number | null;
  sponsoredRank: number | null;
  competitorSponsoredCount: number;
  reportFrom?:string;
  reportTo?:string;
  stockKnown?:boolean;
  history?:{by:string;at:string;status:string;note?:string}[];
  observedDaysCount: number;
  observedClicksCount: number;
  dataConfidence: GrowthAdDataConfidence;
  exactFormulaExplanation: string;
  maskedFormulaExplanation: string;
  decisionNote?: string;
  decidedByUserId?: string;
  decidedByEmail?: string;
  decidedAt?: string;
  appliedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface GrowthManagedAdsConfigRecord {
  id: string;
  organizationId: string;
  enabled: boolean;
  feePercentage: number;
  monthlyAdBudgetPaise: number;
  targetRoas: number;
  accountManager: string;
  updatedByUserId: string;
  createdAt: string;
  updatedAt: string;
}

export interface DatabaseSchema {
  growthAdUploads: GrowthAdUploadBatchRecord[];
  growthAdRecords: GrowthAdPerformanceRecord[];
  growthAdPlans: import("../modules/growth-ads/ad-budget").AdPlan[];
  growthPriceEvents: import("../modules/growth-intelligence/price-decisions").PriceEvent[];
  growthShelfActions: import("../modules/growth-intelligence/shelf-actions").ShelfAction[];
  growthAdActions: GrowthAdActionRecord[];
  growthManagedAdsConfigs: GrowthManagedAdsConfigRecord[];
  growthKeywords: GrowthKeywordWatchlistRecord[];
  growthRankObservations: GrowthRankObservationRecord[];
  growthPriceObservations: GrowthPriceObservationRecord[];
  aiDecisions: AiDecisionRecord[];
  financialChecks:import("../modules/auth/assurance.service").CheckRun[];
  platformEvents: import("../modules/auth/platform").PlatformEvent[];
  benchmarkEvents: import("../modules/profitability/benchmarks").BenchmarkEvent[];
  collectionStates: import("../modules/connectors/coverage").CollectionState[];
  marketplaceRuns: import("../modules/connectors/marketplace").FeedRun[];
  commerceEvents: import("../modules/connectors/commerce").CommerceEvent[];
  revenueEvents: import("../modules/reconciliation/revenue.controller").RevenueEvent[];
  successEvents: import("../modules/billing/success.controller").SuccessEvent[];
  tickets: import("../modules/auth/enterprise.controller").Ticket[];
  actionEvents: import("../modules/reconciliation/action-centre").ActionEvent[];
  marketEvents: import("../modules/profitability/market").MarketEvent[];
  operationsEvents: import("../modules/simulator/operations").OperationsEvent[];
  supplyEvents: import("../modules/simulator/supply").SupplyEvent[];
  marginEvents: import("../modules/profitability/margins").MarginEvent[];
  financeEvents: import("../modules/tax/finance").BookEvent[];
  investigations: InvestigationEvent[];
  users: User[];
  organizations: Organization[];
  resetTokens: PasswordResetToken[];
  skus: SkuMaster[];
  rateCards: RateCard[];
  unmappedItems: UnmappedPlatformItem[];
  importBatches: ImportBatch[];
  columnMappings: ColumnMappingTemplate[];
  poRecords: PoRecord[];
  grnRecords: GrnRecord[];
  debitNotes: DebitNoteRecord[];
  creditNotes: CreditNoteRecord[];
  payoutRecords: PayoutRecord[];
  bankSettlements: BankSettlementRecord[];
  sorSnapshots: SorStockRecord[];
  inventoryBatches: InventoryBatchRecord[];
  darkStoreStocks: DarkStoreStockRecord[];
  pinCodeMonitors: PinCodeMonitorRecord[];
  adGuardrailRules: AdGuardrailRuleRecord[];
  adExecutionLogs: AdExecutionLogRecord[];
  statutoryFilings: StatutoryFilingRecord[];
  erpConnections: ErpConnectionRecord[];
  erpSyncLogs: ErpSyncLogRecord[];
  promoEvents: PromoEventRecord[];
  reconciliations: ReconciliationItem[];
  teamInvites: TeamInvite[];
  growthDesk: import("../modules/growth-intelligence/command").DeskRecord[];
  weeklyReports: import("../modules/notifications/weekly").WeeklyRecord[];
  briefLogs: BriefLog[];
  subscriptionInvoices: SubscriptionInvoice[];
  billingSequences: BillingSequenceRecord[];
  jobs: BackgroundJob[];
  pilotLeads: PilotLead[];
  contactMessages: ContactMessage[];
  scans: LeakageScan[];
  auditLogs: AuditLog[];
  platformUsers: PlatformUser[];
  platformInvites: PlatformInvite[];
  platformSessions: PlatformSession[];
  platformMfaChallenges: PlatformMfaChallenge[];
  platformControls: PlatformControlsRecord[];
}

export interface PlatformControlsRecord {
  id: "global";
  pauseSignups: boolean;
  pauseOutboundAlerts: boolean;
  pauseConnectorSyncs: boolean;
  outboundAlertsPausedAt?: string | null;
  outboundAlertsResumedAt?: string | null;
  updatedAt: string;
  updatedBy: string;
  updatedByEmail: string;
  reason: string;
}

export interface SessionPayload {
  jti?: string;
  aud?: "customer" | "platform" | "developer";
  sub: string;
  email: string;
  role: UserRole;
  orgId: string;
  tokenVersion?: number;
  iat: number;
  exp: number;
}
