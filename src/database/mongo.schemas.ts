import { Schema, model, models } from "mongoose";

export const UserMongoSchema = new Schema(
  {
    revoked:[Schema.Types.Mixed],ssoNonce:String,oauthChallenge: String, tokenVersion:Number, isSuperAdmin: Boolean, factor:String, pendingFactor:String, factorStep:Number, factorUntil:Number, recovery:[String],
    id: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    role: { type: String, required: true },
    passwordHash: { type: String, required: true },
    activeOrganizationId: { type: String, required: true, index: true },
    createdAt: { type: String, required: true },
    lastLoginAt: { type: String },
  },
  { versionKey: false },
);

export const OrganizationMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    slug: { type: String, required: true, unique: true },
    ingestEmail: { type: String, required: true, unique: true },
    ownerUserId: { type: String, required: true },
    memberIds: { type: [String], default: [], index: true },
    members: { type: [Schema.Types.Mixed], default: undefined },
    channels: { type: [String], default: ["Blinkit", "Zepto"] },
    plan: { type: String, default: "pilot" },
    auditRevision:Number,
    meters: Schema.Types.Mixed,billingParent:String,trialEndsAt:String,billingProfile:Schema.Types.Mixed,
    pinSchedule: Schema.Types.Mixed, pinNext:String, financeRevision: Number,accessRules:[Schema.Types.Mixed], supportDays:Number, recurring:Schema.Types.Mixed, paidUntil:String, suspended: Boolean, processedWebhookEventIds:[String], lastWebhookEventCreatedAt:Number,
    lockedTaxPeriods: [Schema.Types.Mixed],
    workspaceMode: { type: String, enum: ["LIVE", "SANDBOX"], default: "LIVE" },
    gstin: { type: String },
    tallyLedgers: { type: Schema.Types.Mixed },
    toleranceRules: { type: Schema.Types.Mixed },
    cogsHiddenForAgency: { type: Boolean, default: true },
    whatsappNumber: { type: String },
    mondayBriefEnabled: { type: Boolean, default: true },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);

export const ResetTokenMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    userId: { type: String, required: true, index: true },
    tokenHash: { type: String, required: true, index: true },
    expiresAt: { type: String, required: true },
    usedAt: { type: String },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);

export const SkuMasterMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    internalSku: { type: String, required: true },
    title: { type: String, required: true },
    mrp: { type: Number, required: true },
    baseCogs: { type: Number, required: true },
    hsnCode: { type: String, required: true },
    gstSlab: { type: Number, enum: [0, 5, 12, 18, 28], required: true },
    shelfLifeDays: { type: Number, default: 180 },
    supplyModel: { type: String, enum: ["OUTRIGHT", "SOR"], default: "OUTRIGHT" },
    ean13Barcode: { type: String },
    fssaiLicense: { type: String },
    unitsPerCarton: { type: Number },
    platformMappings: { type: [Schema.Types.Mixed], default: [] },
    createdAt: { type: String, required: true },
    updatedAt: { type: String, required: true },
  },
  { versionKey: false },
);
SkuMasterMongoSchema.index({ organizationId: 1, internalSku: 1 }, { unique: true });
SkuMasterMongoSchema.index({ organizationId: 1, supplyModel: 1 });

export const UnmappedItemMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    platform: { type: String, required: true },
    platformSkuId: { type: String, required: true },
    platformTitle: { type: String, required: true },
    seenInBatchId: { type: String, required: true },
    status: { type: String, enum: ["PENDING", "RESOLVED"], default: "PENDING" },
    resolvedSkuId: { type: String },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
UnmappedItemMongoSchema.index({ organizationId: 1, status: 1 });
UnmappedItemMongoSchema.index({ organizationId: 1, platform: 1, platformSkuId: 1 });

export const ImportBatchMongoSchema = new Schema(
  {
    sourceHashes: { type: [String], default: undefined },
    skippedDuplicateRows: Number,
    id: { type: String, required: true, unique: true },
    batchId: { type: String, required: true },
    organizationId: { type: String, required: true, index: true },
    platform: { type: String, required: true },
    docType: { type: String },
    fileName: { type: String, required: true },
    mimeType: { type: String, required: true },
    sizeBytes: { type: Number, required: true },
    sha256: { type: String, required: true },
    storageKey: { type: String, required: true },
    storageDriver: { type: String, enum: ["local", "s3"], required: true },
    parserVersion: { type: String, required: true },
    status: { type: String, default: "QUEUED" },
    rowCount: { type: Number, default: 0 },
    selectedSheet: String,
    sheetNames: { type: [String], default: undefined },
    columnMappingUsed: { type: Schema.Types.Mixed },
    errorMessage: { type: String },
    uploadedByUserId: { type: String, required: true },
    createdAt: { type: String, required: true },
    completedAt: { type: String },
  },
  { versionKey: false },
);
ImportBatchMongoSchema.index({ organizationId: 1, sha256: 1 });
ImportBatchMongoSchema.index({ organizationId: 1, batchId: 1 }, { unique: true });

export const ColumnMappingMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    platform: { type: String, required: true },
    docType: { type: String, required: true },
    mapping: { type: Schema.Types.Mixed, required: true },
    updatedAt: { type: String, required: true },
  },
  { versionKey: false },
);
ColumnMappingMongoSchema.index({ organizationId: 1, platform: 1, docType: 1 }, { unique: true });

export const PoRecordMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    batchId: { type: String, required: true },
    platform: { type: String, required: true },
    poNumber: { type: String, required: true },
    internalSku: { type: String, required: true },
    skuTitle: { type: String, required: true },
    supplyModel: { type: String, enum: ["OUTRIGHT", "SOR"], required: true },
    poQty: { type: Number, required: true },
    unitLandingPriceInr: { type: Number, required: true },
    fillRatePenaltyPct: { type: Number, required: true },
    expiryDaysLeft: { type: Number, required: true },
    creditDays: { type: Number, required: true },
    status: { type: String, required: true },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
PoRecordMongoSchema.index({ organizationId: 1, poNumber: 1, internalSku: 1 });

export const GrnRecordMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    batchId: { type: String, required: true },
    platform: { type: String, required: true },
    poNumber: { type: String, required: true },
    internalSku: { type: String, required: true },
    grnDate: { type: String, required: true },
    invoicedQty: { type: Number, required: true },
    grnAcceptedQty: { type: Number, required: true },
    grnRejectedQty: { type: Number, required: true },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
GrnRecordMongoSchema.index({ organizationId: 1, poNumber: 1, internalSku: 1 });

export const DebitNoteMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    batchId: { type: String, required: true },
    platform: { type: String, required: true },
    poNumber: { type: String, required: true },
    debitNoteNumber: { type: String, required: true },
    internalSku: { type: String, required: true },
    reason: { type: String, required: true },
    qtyDeducted: { type: Number, required: true },
    amountInr: { type: Number, required: true },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
DebitNoteMongoSchema.index({ organizationId: 1, poNumber: 1, internalSku: 1 });
DebitNoteMongoSchema.index({ organizationId: 1, debitNoteNumber: 1 });

export const CreditNoteMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    batchId: { type: String, required: true },
    platform: { type: String, required: true },
    poNumber: { type: String, required: true },
    creditNoteNumber: { type: String, required: true },
    linkedDebitNoteNumber: { type: String },
    internalSku: { type: String, required: true },
    amountInr: { type: Number, required: true },
    issueDate: { type: String, required: true },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
CreditNoteMongoSchema.index({ organizationId: 1, poNumber: 1, internalSku: 1 });

export const BankSettlementMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    batchId: { type: String, required: true },
    platform: { type: String, required: true },
    utrNumber: { type: String, required: true },
    settlementDate: { type: String, required: true },
    recoveryClaimId:String,
    bankCreditInr: { type: Number, required: true },
    expectedSettlementInr: { type: Number },
    matchedPoNumbers: { type: [String], default: [] },
    discrepancyInr: { type: Number, default: 0 },
    status: { type: String, required: true },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
BankSettlementMongoSchema.index({ organizationId: 1, utrNumber: 1 });

export const PayoutRecordMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    batchId: { type: String, required: true },
    platform: { type: String, required: true },
    poNumber: { type: String, required: true },
    internalSku: { type: String, required: true },
    grossSalesInr: { type: Number, required: true },
    commissionInr: { type: Number, required: true },
    adSpendInr: { type: Number, required: true },
    netPaidInr: { type: Number, required: true },
    expectedNetInr: { type: Number, required: true },
    payoutDate: { type: String, required: true },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
PayoutRecordMongoSchema.index({ organizationId: 1, platform: 1 });
PayoutRecordMongoSchema.index({ organizationId: 1, poNumber: 1, internalSku: 1 });

export const SorStockMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    batchId: { type: String, required: true },
    platform: { type: String, required: true },
    poNumber: { type: String, required: true },
    internalSku: { type: String, required: true },
    openingStock: { type: Number, required: true },
    grnIn: { type: Number, required: true },
    soldUnits: { type: Number, required: true },
    rtvUnits: { type: Number, required: true },
    reportedClosingStock: { type: Number, required: true },
    unitValueInr: { type: Number, required: true },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
SorStockMongoSchema.index({ organizationId: 1, internalSku: 1 });

export const ReconciliationMongoSchema = new Schema(
  {
    revision: Number,
    history: { type: [Schema.Types.Mixed], default: undefined },
    inactive: Boolean,
    caseKey: String,
    sourceBatches: { type: [String], default: undefined },
    reviewReason: String,
    workflow:Schema.Types.Mixed,
    allocationLedger: { type: [Schema.Types.Mixed], default: undefined },
    lineItemHash: String,
    submittedByUserId: String,
    approvedByUserId: String,
    approvedByEmail: String,
    approvedAt: String,
    makerCheckerStatus: String,
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    batchId: { type: String, required: true },
    sourceRowNumber: { type: Number, required: true },
    platform: { type: String, required: true },
    poNumber: { type: String, required: true },
    debitNoteNumber: { type: String },
    sku: { type: String, required: true },
    internalSku: { type: String, required: true },
    model: { type: String, required: true },
    issueType: { type: String, required: true },
    poQty: { type: Number, required: true },
    invoicedQty: { type: Number, required: true },
    grnAcceptedQty: { type: Number, required: true },
    soldUnits: { type: Number },
    closingStock: { type: Number },
    expectedPayoutInr: { type: Number, required: true },
    actualPayoutInr: { type: Number, required: true },
    amountInr: { type: Number, required: true },
    deadlineHours: { type: Number, required: true },
    parserVersion: { type: String, required: true },
    status: { type: String, required: true },
    docDate: { type: String },
    slaExpiresAt: { type: String },
    creditNoteNumbers: { type: [String], default: undefined },
    portalTicketId: { type: String },
    claimTicketId: { type: String },
    kamEmail: { type: String },
    submittedAt: { type: String },
    lastEscalatedAt: { type: String },
    nudgeCount: { type: Number },
    recoveredAmountInr: { type: Number },
    recoveryUtrNumber: { type: String },
    cnLifecycleStage: { type: String },
    cnReferenceNumber: { type: String },
    cnExpectedDate: { type: String },
    evidenceAttachments: { type: [Schema.Types.Mixed], default: undefined },
    notes: { type: [Schema.Types.Mixed], default: undefined },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
ReconciliationMongoSchema.index({ organizationId: 1, model: 1, status: 1 });
ReconciliationMongoSchema.index({ organizationId: 1, batchId: 1 });
ReconciliationMongoSchema.index({organizationId:1,createdAt:-1,id:1});
ReconciliationMongoSchema.index({organizationId:1,platform:1,status:1,inactive:1});
ReconciliationMongoSchema.index({organizationId:1,id:1});

ReconciliationMongoSchema.index(
  { organizationId: 1, caseKey: 1 },
  { unique: true, partialFilterExpression: { caseKey: { $type: "string" } } },
);

export const TeamInviteMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    organizationName: { type: String, required: true },
    email: { type: String, required: true },
    role: { type: String, required: true },
    token: { type: String },
    tokenHash: { type: String },
    invitedByUserId: { type: String, required: true },
    status: { type: String, required: true },
    expiresAt: { type: String, required: true },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
TeamInviteMongoSchema.index({ organizationId: 1, status: 1 });
TeamInviteMongoSchema.index({ tokenHash: 1 }, { unique: true, sparse: true });

export const BriefLogMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    channel: { type: String, required: true },
    recipient: { type: String, required: true },
    messageText: { type: String, required: true },
    status: { type: String, required: true },
    sentAt: { type: String, required: true },
  },
  { versionKey: false },
);
BriefLogMongoSchema.index({ organizationId: 1, sentAt: -1 });

export const SubscriptionInvoiceMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    plan: { type: String, required: true },
    billingCycle: { type: String, required: true },
    baseAmountInr: { type: Number, required: true },
    gstAmountInr: { type: Number, required: true },
    totalAmountInr: { type: Number, required: true },
    gstin: { type: String },
    razorpayOrderId: { type: String, required: true },
    terms: Schema.Types.Mixed, refunds: Schema.Types.Mixed, notifiedAt:String,lastEventAt:Number,review:String,
    liveCapture:Boolean,invoiceNumber: { type: String, required: true },paidAt:String,razorpayPaymentId:String,
    draftReference: String,
    creditNoteNumber: String,
    paymentMethod: String,
    utrNumber: String,
    tdsDeductedInr: Number,
    notes: String,
    expiredAt: String,
    taxSnapshot: Schema.Types.Mixed,
    refundedAt: String,
    refundReason: String,
    refundedByPlatformUserId: String,
    status: { type: String, required: true },
    issuedAt: { type: String, required: true },
  },
  { versionKey: false },
);
SubscriptionInvoiceMongoSchema.index({ organizationId: 1, issuedAt: -1 });

export const JobMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    type: { type: String, required: true },
    driver: { type: String, required: true },
    status: { type: String, required: true },
    payload: { type: Schema.Types.Mixed, required: true },
    result: { type: Schema.Types.Mixed },
    error: { type: String },
    createdAt: { type: String, required: true },
    updatedAt: { type: String, required: true },
  },
  { versionKey: false },
);
JobMongoSchema.index({ organizationId: 1, createdAt: -1 });

export const PilotLeadMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    email: { type: String, required: true },
    role: { type: String, required: true },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);

export const ContactMessageMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    email: { type: String, required: true },
    message: { type: String, required: true },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);

export const LeakageScanMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    batchId: { type: String, required: true },
    organizationId: { type: String, default: null, index: true },
    fileName: { type: String, required: true },
    sha256: { type: String, required: true },
    platformFilter: { type: String, required: true },
    totalRecoverableInr: { type: Number, required: true },
    exceptions: { type: [Schema.Types.Mixed], default: [] },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
LeakageScanMongoSchema.index({ organizationId: 1, createdAt: -1 });

export const RateCardMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    platform: { type: String, required: true },
    categoryOrSku: { type: String, required: true },
    commissionPct: { type: Number, required: true },
    handlingFeePerUnitInr: { type: Number, default: 0 },
    creditDays: { type: Number, required: true },
    fillRateSlaPct: { type: Number, required: true },
    dispatchSlaHours: { type: Number, required: true },
    disputeWindowDays: { type: Number, required: true },
    damageExpiryCapPct: { type: Number, default: 2 },
    minShelfLifePct: { type: Number, default: 65 },
    brandStateGstin: { type: String },
    platformStateGstin: { type: String },
    effectiveFrom: { type: String, required: true },
    effectiveTo: { type: String },
    createdAt: { type: String, required: true },
    updatedAt: { type: String, required: true },
  },
  { versionKey: false },
);
RateCardMongoSchema.index({ organizationId: 1, platform: 1, categoryOrSku: 1 }, { unique: true });

export const InventoryBatchMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    internalSku: { type: String, required: true },
    batchNumber: { type: String, required: true },
    warehouseLocation: { type: String, required: true },
    manufacturedDate: { type: String, required: true },
    expiryDate: { type: String, required: true },
    qtyAvailable: { type: Number, required: true },
    cartonCount: { type: Number, default: 1 },
    mrpInr: { type: Number },
    ean13Verified: { type: Boolean, default: false },
    fssaiPrinted: { type: Boolean, default: false },
    mrpStickerVerified: { type: Boolean, default: false },
    createdAt: { type: String, required: true },
    updatedAt: { type: String, required: true },
  },
  { versionKey: false },
);
InventoryBatchMongoSchema.index(
  { organizationId: 1, internalSku: 1, batchNumber: 1 },
  { unique: true },
);

export const DarkStoreStockMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    platform: { type: String, required: true },
    city: { type: String, required: true },
    darkStoreCode: { type: String, required: true },
    internalSku: { type: String, required: true },
    skuTitle: { type: String },
    onHandUnits: { type: Number, required: true },
    dailyRunRate: { type: Number, required: true },
    safetyStockDays: { type: Number, default: 4 },
    dailyAdSpendInr: { type: Number, default: 0 },
    lastSyncedAt: { type: String, required: true },
    observationSource:String,
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
DarkStoreStockMongoSchema.index(
  { organizationId: 1, platform: 1, darkStoreCode: 1, internalSku: 1 },
  { unique: true },
);

export const StatutoryFilingMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    filingType: { type: String, enum: ["GSTR_2B", "GSTR_8", "FORM_26AS"], required: true },
    platform: { type: String, required: true },
    period: { type: String, required: true },
    counterpartyGstin: { type: String },
    documentRef: { type: String },
    taxableBaseInr: { type: Number, required: true },
    igstCreditInr: { type: Number, default: 0 },
    cgstCreditInr: { type: Number, default: 0 },
    sgstCreditInr: { type: Number, default: 0 },
    totalTaxCreditInr: { type: Number, required: true },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
StatutoryFilingMongoSchema.index(
  { organizationId: 1, filingType: 1, platform: 1, period: 1 },
  { unique: true },
);

SubscriptionInvoiceMongoSchema.index({razorpayOrderId:1});
export const AuditLogMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    sequence: { type: Number },
    actorType: { type: String, enum: ["platform", "customer", "system"] },
    actorId: { type: String },
    orgId: { type: String },
    workspaceId: { type: String },
    prevHash: String,
    entryHash: String,
    actorUserId: { type: String, required: true },
    actorEmail: { type: String, required: true },
    actorRole: { type: String, required: true },
    action: { type: String, required: true },
    resourceType: { type: String, required: true },
    resourceId: { type: String },
    reason: { type: String },
    ip: { type: String },
    userAgent: { type: String },
    details: { type: Schema.Types.Mixed },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
AuditLogMongoSchema.index({ organizationId: 1, createdAt: -1 });
AuditLogMongoSchema.index({ organizationId: 1, action: 1, createdAt: -1 });
AuditLogMongoSchema.index({ organizationId: 1, sequence: 1 }, { unique: true, sparse: true });

export const UserModel = models.User || model("User", UserMongoSchema);
OrganizationMongoSchema.index({pinNext:1},{sparse:true});
export const OrganizationModel =
  models.Organization || model("Organization", OrganizationMongoSchema);
export const ResetTokenModel = models.ResetToken || model("ResetToken", ResetTokenMongoSchema);
export const SkuMasterModel = models.SkuMaster || model("SkuMaster", SkuMasterMongoSchema);
export const UnmappedItemModel =
  models.UnmappedItem || model("UnmappedItem", UnmappedItemMongoSchema);
export const ImportBatchModel = models.ImportBatch || model("ImportBatch", ImportBatchMongoSchema);
export const ColumnMappingModel =
  models.ColumnMapping || model("ColumnMapping", ColumnMappingMongoSchema);
export const PoRecordModel = models.PoRecord || model("PoRecord", PoRecordMongoSchema);
export const GrnRecordModel = models.GrnRecord || model("GrnRecord", GrnRecordMongoSchema);
export const DebitNoteModel = models.DebitNote || model("DebitNote", DebitNoteMongoSchema);
export const CreditNoteModel = models.CreditNote || model("CreditNote", CreditNoteMongoSchema);
export const BankSettlementModel =
  models.BankSettlement || model("BankSettlement", BankSettlementMongoSchema);
export const PayoutRecordModel =
  models.PayoutRecord || model("PayoutRecord", PayoutRecordMongoSchema);
export const SorStockModel = models.SorStock || model("SorStock", SorStockMongoSchema);
export const ReconciliationModel =
  models.Reconciliation || model("Reconciliation", ReconciliationMongoSchema);
export const TeamInviteModel = models.TeamInvite || model("TeamInvite", TeamInviteMongoSchema);
export const BriefLogModel = models.BriefLog || model("BriefLog", BriefLogMongoSchema);
export const SubscriptionInvoiceModel =
  models.SubscriptionInvoice || model("SubscriptionInvoice", SubscriptionInvoiceMongoSchema);
export const JobModel = models.Job || model("Job", JobMongoSchema);
export const PilotLeadModel = models.PilotLead || model("PilotLead", PilotLeadMongoSchema);
export const ContactMessageModel =
  models.ContactMessage || model("ContactMessage", ContactMessageMongoSchema);
export const LeakageScanModel = models.LeakageScan || model("LeakageScan", LeakageScanMongoSchema);
export const AuditLogModel = models.AuditLog || model("AuditLog", AuditLogMongoSchema);
export const ErpConnectionMongoSchema = new Schema(
  {
    layouts:[Schema.Types.Mixed],
    pendingLayout:Schema.Types.Mixed,
    lastReportAt:String,
    receiptCheckAt:String,
    lastIssue:String,
    notifyFailures:Boolean,
    autoSync: Boolean,
    syncOwner: String,
    nextSyncAt: String,
    lockUntil: String,
    runId: String,
    lastError: String,
    lastAttemptAt: String,
    failures: Number,
    retryFrom: String,
    cursorAt: String,
    expectedReports: [String],
    senderFilters: [String],
    syncIntervalMinutes: Number,
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    provider: { type: String, required: true },
    label: { type: String, required: true },
    endpointUrl: { type: String },
    externalOrgId: { type: String },
    maskedSecret: { type: String, required: true },
    encryptedConfig: { type: String, required: true },
    status: { type: String, required: true },
    lastSyncedAt: { type: String },
    createdAt: { type: String, required: true },
    updatedAt: { type: String, required: true },
  },
  { versionKey: false },
);
ErpConnectionMongoSchema.index({ autoSync: 1, nextSyncAt: 1 });
ErpConnectionMongoSchema.index({ organizationId: 1, provider: 1 }, { unique: true });

export const ErpSyncLogMongoSchema = new Schema(
  {
    verification:Schema.Types.Mixed,
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    connectionId: { type: String, required: true },
    provider: { type: String, required: true },
    syncType: { type: String, required: true },
    recordsAffected: { type: Number, required: true },
    status: { type: String, required: true },
    externalRef: { type: String },
    payloadSummary: { type: Schema.Types.Mixed },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
ErpSyncLogMongoSchema.index({ organizationId: 1, createdAt: -1 });

export const ErpConnectionModel =
  models.ErpConnection || model("ErpConnection", ErpConnectionMongoSchema);
export const ErpSyncLogModel = models.ErpSyncLog || model("ErpSyncLog", ErpSyncLogMongoSchema);

export const PromoEventMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    platform: { type: String, required: true },
    eventName: { type: String, required: true },
    internalSku: { type: String, required: true },
    startDate: { type: String, required: true },
    endDate: { type: String, required: true },
    baselineDailyUnits: { type: Number, required: true },
    eventDailyUnits: { type: Number, required: true },
    regularSellingPriceInr: { type: Number, required: true },
    promoSellingPriceInr: { type: Number, required: true },
    platformFundingPct: { type: Number, default: 0 },
    additionalAdSpendInr: { type: Number, default: 0 },
    status: { type: String, required: true },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
PromoEventMongoSchema.index({ organizationId: 1, createdAt: -1 });

export const PromoEventModel = models.PromoEvent || model("PromoEvent", PromoEventMongoSchema);
export const RateCardModel = models.RateCard || model("RateCard", RateCardMongoSchema);
export const InventoryBatchModel =
  models.InventoryBatch || model("InventoryBatch", InventoryBatchMongoSchema);
export const DarkStoreStockModel =
  models.DarkStoreStock || model("DarkStoreStock", DarkStoreStockMongoSchema);
export const PinCodeMonitorMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    platform: { type: String, required: true },
    city: { type: String, required: true },
    pinCode: { type: String, required: true },
    darkStoreCode: { type: String, required: true },
    internalSku: { type: String, required: true },
    skuTitle: { type: String },
    dailyRunRate: { type: Number, required: true },
    safetyStockDays: { type: Number, required: true },
    dailyAdSpendInr: { type: Number, default: 0 },
    enabled: { type: Boolean, default: true },
    lastStatus: { type: String },
    lastOnHandEstimate: { type: Number },
    lastEtaMinutes: { type: Number },
    lastCheckedAt: { type: String },
    observationSource:String,
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
PinCodeMonitorMongoSchema.index({ organizationId: 1, platform: 1, pinCode: 1, internalSku: 1 });
export const PinCodeMonitorModel =
  models.PinCodeMonitor || model("PinCodeMonitor", PinCodeMonitorMongoSchema);

export const AdGuardrailRuleMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    platform: { type: String, required: true },
    internalSku: { type: String, required: true },
    campaignName: { type: String, required: true },
    minDohThreshold: { type: Number, required: true },
    maxAcosPct: { type: Number, required: true },
    autoPauseOnOos: { type: Boolean, default: true },
    dailyBudgetInr: { type: Number, required: true },
    webhookUrl: { type: String },
    enabled: { type: Boolean, default: true },
    status: { type: String, required: true },
    lastReason: { type: String },
    lastTriggeredAt: { type: String },
    totalSavedInr: { type: Number, default: 0 },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
AdGuardrailRuleMongoSchema.index({ organizationId: 1, platform: 1, internalSku: 1 });
export const AdGuardrailRuleModel =
  models.AdGuardrailRule || model("AdGuardrailRule", AdGuardrailRuleMongoSchema);

export const AdExecutionLogMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    organizationId: { type: String, required: true, index: true },
    ruleId: { type: String, required: true },
    platform: { type: String, required: true },
    internalSku: { type: String, required: true },
    campaignName: { type: String, required: true },
    action: { type: String, required: true },
    reason: { type: String, required: true },
    estimatedDailySavingsInr: { type: Number, required: true },
    driver: { type: String, required: true },
    createdAt: { type: String, required: true },
  },
  { versionKey: false },
);
AdExecutionLogMongoSchema.index({ organizationId: 1, createdAt: -1 });
export const AdExecutionLogModel =
  models.AdExecutionLog || model("AdExecutionLog", AdExecutionLogMongoSchema);

export const StatutoryFilingModel =
  models.StatutoryFiling || model("StatutoryFiling", StatutoryFilingMongoSchema);

const investigationSchema = new Schema(
  {
    id: { type: String, unique: true, required: true },
    organizationId: { type: String, required: true },
    sequence: { type: Number, required: true },
    actor: String,
    authorId: String,
    createdAt: String,
    payload: Schema.Types.Mixed,
  },
  { versionKey: false },
);
investigationSchema.index({ organizationId: 1, sequence: 1 }, { unique: true });
export const InvestigationModel =
  models.Investigation || model("Investigation", investigationSchema);

const financeEventSchema = new Schema(
  {
    id: { type: String, unique: true, required: true },
    organizationId: { type: String, required: true },
    sequence: { type: Number, required: true },
    actor: String,
    authorId: String,
    createdAt: String,
    payload: Schema.Types.Mixed,
  },
  { versionKey: false },
);
financeEventSchema.index({ organizationId: 1, sequence: 1 }, { unique: true });
export const FinanceEventModel =
  models.FinanceEvent || model("FinanceEvent", financeEventSchema);

const marginEventSchema = new Schema(
  {
    id: { type: String, unique: true, required: true },
    organizationId: { type: String, required: true },
    sequence: { type: Number, required: true },
    actor: String,
    authorId: String,
    createdAt: String,
    payload: Schema.Types.Mixed,
  },
  { versionKey: false },
);
marginEventSchema.index({ organizationId: 1, sequence: 1 }, { unique: true });
export const MarginEventModel =
  models.MarginEvent || model("MarginEvent", marginEventSchema);

const supplyEventSchema = new Schema(
  {
    id: { type: String, unique: true, required: true },
    organizationId: { type: String, required: true },
    sequence: { type: Number, required: true },
    actor: String,
    authorId: String,
    createdAt: String,
    payload: Schema.Types.Mixed,
  },
  { versionKey: false },
);
supplyEventSchema.index({ organizationId: 1, sequence: 1 }, { unique: true });
export const OperationsEventModel = models.OperationsEvent || model("OperationsEvent", supplyEventSchema.clone());
export const SupplyEventModel =
  models.SupplyEvent || model("SupplyEvent", supplyEventSchema);

const platformEventSchema=new Schema({
 id:{type:String,required:true,unique:true},organizationId:{type:String,required:true},sequence:{type:Number,required:true},
 createdAt:String,actor:String,vault:String,payload:Schema.Types.Mixed
},{versionKey:false});
platformEventSchema.index({organizationId:1,sequence:1},{unique:true});
export const PlatformEventModel=models.PlatformEvent||model("PlatformEvent",platformEventSchema);
const benchmarkEventSchema=new Schema({
 id:{type:String,required:true,unique:true},organizationId:{type:String,required:true},sequence:{type:Number,required:true},
 createdAt:String,actor:String,payload:Schema.Types.Mixed
},{versionKey:false});
benchmarkEventSchema.index({organizationId:1,sequence:1},{unique:true});
export const BenchmarkEventModel=models.BenchmarkEvent||model("BenchmarkEvent",benchmarkEventSchema);
const marketplaceRunSchema = new Schema({
  id:{type:String,required:true,unique:true},organizationId:{type:String,required:true},
  source:String,platform:String,createdAt:String,actor:String,payload:Schema.Types.Mixed
},{versionKey:false});
marketplaceRunSchema.index({organizationId:1,createdAt:-1});
export const MarketplaceRunModel=models.MarketplaceRun||model("MarketplaceRun",marketplaceRunSchema);
const commerceEventSchema=new Schema({
 id:{type:String,required:true,unique:true},organizationId:{type:String,required:true},sequence:{type:Number,required:true},
 createdAt:String,actor:String,payload:Schema.Types.Mixed
},{versionKey:false});
commerceEventSchema.index({organizationId:1,sequence:1},{unique:true});
export const CommerceEventModel=models.CommerceEvent||model("CommerceEvent",commerceEventSchema);
const revenueEventSchema=new Schema({
 id:{type:String,required:true,unique:true},organizationId:{type:String,required:true},sequence:{type:Number,required:true},
 createdAt:String,actor:String,payload:Schema.Types.Mixed
},{versionKey:false});
revenueEventSchema.index({organizationId:1,sequence:1},{unique:true});
export const RevenueEventModel=models.RevenueEvent||model("RevenueEvent",revenueEventSchema);
const successEventSchema=new Schema({
 id:{type:String,required:true,unique:true},organizationId:{type:String,required:true},sequence:{type:Number,required:true},
 createdAt:String,actor:String,payload:Schema.Types.Mixed
},{versionKey:false});
successEventSchema.index({organizationId:1,sequence:1},{unique:true});
export const SuccessEventModel=models.SuccessEvent||model("SuccessEvent",successEventSchema);
const marketEventSchema = new Schema(
  {
    id: { type: String, unique: true, required: true },
    organizationId: { type: String, required: true },
    sequence: { type: Number, required: true },
    actor: String,
    authorId: String,
    createdAt: String,
    payload: Schema.Types.Mixed,
  },
  { versionKey: false },
);
marketEventSchema.index({ organizationId: 1, sequence: 1 }, { unique: true });
export const MarketEventModel =
  models.MarketEvent || model("MarketEvent", marketEventSchema);

const actionEventSchema = new Schema(
  {
    id: { type: String, unique: true, required: true },
    organizationId: { type: String, required: true },
    sequence: { type: Number, required: true },
    actor: String,
    authorId: String,
    createdAt: String,
    payload: Schema.Types.Mixed,
  },
  { versionKey: false },
);
actionEventSchema.index({ organizationId: 1, sequence: 1 }, { unique: true });
export const ActionEventModel =
  models.ActionEvent || model("ActionEvent", actionEventSchema);

const ticketSchema=new Schema({id:{type:String,unique:true},organizationId:String,createdAt:String,updatedAt:String,author:String,subject:String,details:String,owner:String,status:String,comments:[Schema.Types.Mixed]}, {versionKey:false})
ticketSchema.index({organizationId:1,updatedAt:-1})
export const TicketModel=models.Ticket||model("Ticket",ticketSchema)

const financialCheckSchema=new Schema({
 id:{type:String,unique:true},organizationId:{type:String,required:true},start:String,finished:String,
 status:String,requestedBy:String,token:String,expires:String,output:Schema.Types.Mixed,review:Schema.Types.Mixed
},{versionKey:false});
financialCheckSchema.index({organizationId:1,start:-1});
export const FinancialCheckModel=models.FinancialCheck||model("FinancialCheck",financialCheckSchema);

const aiDecisionSchema = new Schema(
  {
    claimRevision:Number,modelVersion:String,
    id: { type: String, unique: true, required: true },
    organizationId: { type: String, required: true, index: true },
    actionType: { type: String, required: true },
    targetId: { type: String, required: true },
    platform: String,
    title: { type: String, required: true },
    rationale: { type: String, required: true },
    formula: { type: String, required: true },
    confidencePct: { type: Number, required: true },
    predictedProbabilityPct: { type: Number, required: true },
    expectedImpactPaisa: { type: Number, required: true },
    priorityScore: { type: Number, required: true },
    sourceRefs: { type: [Schema.Types.Mixed], default: [] },
    requiresHumanApproval: { type: Boolean, default: true },
    status: { type: String, required: true, index: true },
    proposedByUserId: { type: String, required: true },
    proposedByEmail: { type: String, required: true },
    approvedByUserId: String,
    approvedByEmail: String,
    decisionNote: String,
    executionResult: Schema.Types.Mixed,
    actualOutcomePaisa: Number,
    evaluatedAt: String,
    createdAt: { type: String, required: true },
    decidedAt: String,
    executedAt: String,
  },
  { versionKey: false },
);
aiDecisionSchema.index({organizationId:1,targetId:1,actionType:1,status:1});
aiDecisionSchema.index({ organizationId: 1, status: 1, createdAt: -1 });
export const AiDecisionModel = models.AiDecision || model("AiDecision", aiDecisionSchema);

// --- L0 Platform Identity Collections (strictly isolated from customer users) ---

export const PlatformUserMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    email: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    passwordHash: { type: String, default: "" },
    role: {
      type: String,
      enum: ["super_admin", "support", "billing", "engineer_readonly"],
      required: true,
    },
    status: {
      type: String,
      enum: ["ACTIVE", "INVITED", "DISABLED"],
      required: true,
      index: true,
    },
    mfaSecretEnc: { type: String },
    pendingMfaSecretEnc: { type: String },
    pendingMfaExpiresAt: { type: String },
    mfaEnabled: { type: Boolean, default: false },
    lastTotpStep: { type: Number },
    backupCodesHashed: { type: [String], default: [] },
    tokenVersion: { type: Number, default: 1 },
    createdBy: { type: String, required: true },
    createdAt: { type: String, required: true },
    lastLoginAt: { type: String },
    failedAttempts: { type: Number, default: 0 },
    lockedUntil: { type: String },
    migrationTag: { type: String },
  },
  { versionKey: false, collection: "platform_users" },
);
export const PlatformUserModel =
  models.PlatformUser || model("PlatformUser", PlatformUserMongoSchema);

export const PlatformInviteMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    tokenHash: { type: String, required: true, unique: true },
    email: { type: String, required: true, index: true },
    role: {
      type: String,
      enum: ["super_admin", "support", "billing", "engineer_readonly"],
      required: true,
    },
    expiresAt: { type: String, required: true },
    usedAt: { type: String },
    revokedAt: { type: String },
    createdBy: { type: String, required: true },
    createdAt: { type: String, required: true },
    migrationTag: { type: String },
  },
  { versionKey: false, collection: "platform_invites" },
);
export const PlatformInviteModel =
  models.PlatformInvite || model("PlatformInvite", PlatformInviteMongoSchema);

export const PlatformSessionMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    userId: { type: String, required: true, index: true },
    createdAt: { type: String, required: true },
    lastSeenAt: { type: String, required: true },
    absoluteExpiresAt: { type: String, required: true },
    ip: { type: String, required: true },
    userAgent: { type: String, required: true },
    revokedAt: { type: String },
  },
  { versionKey: false, collection: "platform_sessions" },
);
PlatformSessionMongoSchema.index({ userId: 1, revokedAt: 1 });
export const PlatformSessionModel =
  models.PlatformSession || model("PlatformSession", PlatformSessionMongoSchema);

export const PlatformMfaChallengeMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    tokenHash: { type: String, required: true, unique: true },
    userId: { type: String, required: true, index: true },
    kind: { type: String, enum: ["verify", "enroll"], required: true },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 5 },
    expiresAt: { type: String, required: true },
    usedAt: { type: String },
    createdAt: { type: String, required: true },
  },
  { versionKey: false, collection: "platform_mfa_challenges" },
);
export const BillingSequenceMongoSchema = new Schema(
  {
    id: { type: String, required: true, unique: true },
    seq: { type: Number, required: true, default: 0 },
    updatedAt: { type: String, required: true },
  },
  { versionKey: false, collection: "billing_sequences" },
);
export const BillingSequenceModel =
  models.BillingSequence || model("BillingSequence", BillingSequenceMongoSchema);

export const PlatformMfaChallengeModel =
  models.PlatformMfaChallenge ||
  model("PlatformMfaChallenge", PlatformMfaChallengeMongoSchema);
