import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { GridFSBucket, MongoClient, type ClientSession, type Collection, type Db } from "mongodb";
import { logger } from "./logger";
import {
  formatLotId,
  formatOrderId,
  formatProjectOrderId,
  formatQuotationOrderId,
  formatRetailOrderId,
  normalizeLocationCode,
  orderDailyCounterId,
  orderDateKey,
} from "./order-identifiers";

const mongoUri = process.env.MONGODB_URI;

if (!mongoUri) {
  throw new Error("MONGODB_URI must be set before the API server can start.");
}

if (!process.env.SESSION_SECRET) {
  throw new Error("SESSION_SECRET must be set before the API server can start.");
}

const parsedUri = new URL(mongoUri);
const databaseName =
  decodeURIComponent(parsedUri.pathname.replace(/^\/+/, "")) ||
  "upvc_order_management";
const mongoClient = new MongoClient(mongoUri);
let clientPromise: Promise<MongoClient> | undefined;
let transactionsSupportedPromise: Promise<boolean> | undefined;

export type PermissionLevel = "none" | "view" | "edit";
export type PermissionMap = Record<string, PermissionLevel>;
export type UserStatus = "active" | "inactive";
export type ClientType = "Project" | "Retail";

export const MODULES = [
  { id: "user-access", label: "Multi-User Access & Roles" },
  { id: "order-hub", label: "Client & Order ID Hub" },
  { id: "quotation-builder", label: "Quotations & Rates" },
  { id: "rate-approval", label: "Rate Request History" },
  { id: "confirmation", label: "Confirmation / Purchase Order" },
  { id: "measurements", label: "Measurement Database" },
  { id: "qr-assembly", label: "QR Code & Assembly Tracking" },
  { id: "order.qr.print", label: "QR Sticker Printing" },
  { id: "order.qr.reprint", label: "QR Sticker Reprinting" },
  { id: "window-readiness", label: "Window-wise Readiness" },
  { id: "glass-procurement", label: "Glass Procurement & Delivery" },
  { id: "payments", label: "Order Value & Payment Tracking" },
  { id: "balance-payment", label: "Balance Payment Register" },
  { id: "dispatch", label: "Dispatch QR & Gate Pass" },
  { id: "installation", label: "Installation Scheduling" },
] as const;

export type ModuleId = (typeof MODULES)[number]["id"];

export interface RoleDocument {
  _id: string;
  name: string;
  nameLower: string;
  description: string | null;
  isSystem: boolean;
  permissions: PermissionMap;
  createdAt: Date;
  updatedAt: Date;
}

export interface UserDocument {
  _id: string;
  name: string;
  username: string;
  usernameLower: string;
  email: string | null;
  phone: string | null;
  avatarUrl?: string | null;
  roleId: string;
  installationCapacity?: number;
  dashboardWidgetOrder?: string[];
  dashboardHiddenWidgets?: string[];
  status: UserStatus;
  lastLogin: Date | null;
  permissionOverrides: PermissionMap | null;
  passwordSalt: string;
  passwordHash: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface PublicUser {
  id: string;
  name: string;
  username: string;
  email: string | null;
  phone: string | null;
  avatarUrl: string | null;
  roleId: string;
  roleName: string;
  installationCapacity: number;
  status: UserStatus;
  lastLogin: string | null;
  permissions: PermissionMap;
  permissionOverrides: PermissionMap | null;
}

export interface ChatConversationDocument {
  _id: string;
  type: "direct";
  participantIds: string[];
  readAtByUser: Record<string, Date>;
  hiddenAtByUser?: Record<string, Date>;
  createdAt: Date;
  updatedAt: Date;
}

export interface ChatGroupDocument {
  _id: string;
  name: string;
  nameLower: string;
  description: string | null;
  memberIds: string[];
  readAtByUser: Record<string, Date>;
  hiddenAtByUser?: Record<string, Date>;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export interface ChatMessageDocument {
  _id: string;
  conversationId: string;
  senderId: string;
  body: string;
  createdAt: Date;
  editedAt?: Date | null;
  deletedAt?: Date | null;
}

export type OrderStatus =
  | "quotation_stage"
  | "confirmed"
  | "in_production"
  | "ready"
  | "dispatched"
  | "installed";

export type DispatchStatus = "pending_dispatch" | "dispatched" | "delivered";

export interface ClientDocument {
  _id: string;
  name: string;
  nameLower: string;
  phone: string;
  address: string;
  gstin: string | null;
  prefix: string;
  prefixUpper: string;
  type?: ClientType | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface OrderLocationDocument {
  _id: string;
  code: string;
  codeUpper: string;
  name: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface OrderLotDocument {
  _id: string;
  sequence: number;
  lotId: string;
  name?: string | null;
  createdBy: string;
  createdAt: Date;
}

export interface OrderDispatchDocument {
  _id: string;
  code: string;
  lotId: string | null;
  windowIds: string[];
  dispatchStatus: DispatchStatus;
  createdAt: Date;
  updatedAt: Date;
  updatedBy: string;
}

export interface OrderDocument {
  _id: string;
  orderId: string;
  legacyOrderId?: string | null;
  sequenceNo: number;
  clientId: string;
  clientType?: ClientType | null;
  clientName: string;
  clientPrefix: string;
  clientPhone: string | null;
  clientAddress: string | null;
  siteAddress?: string | null;
  siteLatitude?: number | null;
  siteLongitude?: number | null;
  clientGstin: string | null;
  locationCode: string;
  locationName: string;
  meshType?: string | null;
  quotationId?: string | null;
  quotationNo?: string | null;
  needsReview?: boolean;
  lots?: OrderLotDocument[];
  nextLotSequence?: number;
  dispatches?: OrderDispatchDocument[];
  dispatchPlanRevision?: number;
  clientConfirmationStatus?: "approved_by_client" | "rejected_by_client" | "revision_requested_by_client" | null;
  clientConfirmationNote?: string | null;
  clientConfirmationUpdatedAt?: Date | null;
  clientConfirmationUpdatedBy?: string | null;
  status: OrderStatus;
  isActive?: boolean;
  dispatchStatus?: DispatchStatus;
  notes: string | null;
  orderValue?: number | null;
  createdBy: string;
  createdAt: Date;
  updatedBy: string | null;
  updatedAt: Date;
}

export type WindowReadiness = "pending" | "in_progress" | "ready";
export type GlassStatus = "pending" | "partial" | "received";
export type OrderWindowPieceKind = "frame" | "glass_shutter" | "mesh_shutter";
export interface OrderWindowPieceDocument {
  id: string;
  kind: OrderWindowPieceKind;
  pieceNo: number;
  status: "pending" | "ready";
  dispatchStatus?: "pending" | "dispatched";
  dispatchLotId?: string | null;
  dispatchedAt?: Date | null;
  dispatchedBy?: string | null;
  qrPrint?: {
    status: "pending" | "printed";
    printCount: number;
    firstPrintedAt: Date | null;
    lastPrintedAt: Date | null;
    lastPrintedBy: string | null;
    lastPrintJobId?: string;
  };
}
export interface TruckDispatchLotDocument {
  _id: string;
  lotNumber: string | null;
  lotNumberKey: string | null;
  sequence: number | null;
  status: "active" | "closed";
  startedAt: Date;
  lastScanAt: Date;
  closedAt: Date | null;
  closedBy: string | null;
  createdBy: string;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
}
export interface DispatchScanEventDocument {
  _id: string;
  lotId: string | null;
  stationRole: "ready" | "dispatch";
  orderRecordId: string | null;
  orderId: string | null;
  clientName: string | null;
  windowId: string | null;
  windowNo: string | null;
  pieceId: string | null;
  displayId: string | null;
  pieceKind: OrderWindowPieceKind | null;
  pieceNo: number | null;
  result: "ready" | "dispatched" | "duplicate" | "blocked_not_ready" | "not_found";
  message: string | null;
  scannedAt: Date;
  scannedById: string;
  scannedBy: string;
  scannedByName: string;
}
export interface DispatchIdleSettingsDocument {
  _id: "dispatchScannerSettings";
  idleMinutes: number;
  updatedBy: string | null;
  updatedAt: Date | null;
}
export interface DispatchLotNumberAuditDocument {
  _id: string;
  lotId: string;
  previousNumber: string;
  nextNumber: string;
  actorId: string;
  actorName: string;
  changedAt: Date;
}
export interface OrderWindowDocument {
  _id: string; orderRecordId: string; windowNo: string; widthMm: number | null; heightMm: number | null;
  lotId?: string | null;
  windowType: string | null; location?: string | null; glassType?: string | null; meshType?: string | null;
  source?: "manual" | "window_list" | "confirmation";
  sourceFilename?: string | null;
  importedDetails?: { lockType: string; profile: string; mesh: string };
  trackCount?: number | null;
  frameCount?: number;
  glassShutterCount?: number | null; glassShutterReadyCount?: number | null;
  meshShutterCount?: number | null; meshShutterReadyCount?: number | null;
  pieces?: OrderWindowPieceDocument[];
  frameStatus: WindowReadiness; shutterStatus: WindowReadiness;
  glassStatus: GlassStatus; pendingReason: string | null; sqFt: number | null;
  createdBy: string; createdAt: Date; updatedBy: string; updatedAt: Date; archivedAt?: Date | null;
}
export interface QrStickerSettingsDocument {
  _id: "qrStickerSettings";
  widthMm: number;
  heightMm: number;
  orientation: "portrait" | "landscape";
  marginMm: number;
  qrSizeMm: number;
  fontSizeLine1Pt: number;
  fontSizeLine2Pt: number;
  nameMaxLines: number;
  updatedBy: string;
  updatedAt: Date;
}
export interface QrPrintJobPieceDocument {
  windowId: string;
  pieceId: string;
  storedPieceId: string;
  displayId: string;
  payload: string;
  clientName: string;
}
export interface QrPrintJobDocument {
  _id: string;
  orderRecordId: string;
  orderId: string;
  mode: "all" | "selected" | "pending" | "reprint";
  pieceIds: string[];
  pieces: QrPrintJobPieceDocument[];
  createdBy: string;
  createdByName: string;
  createdAt: Date;
  state: "requested" | "confirmed" | "cancelled" | "expired";
  confirmedAt: Date | null;
  confirmedPieceIds: string[];
  note: string | null;
}
export interface QrStickerSettingsAuditDocument {
  _id: string;
  actorId: string;
  actorName: string;
  createdAt: Date;
  settings: Omit<QrStickerSettingsDocument, "_id" | "updatedBy" | "updatedAt">;
}
export interface GlassTrackingItemDocument {
  id: string;
  villaNo: string | null;
  windowNo: string;
  glassType: string;
  widthMm: number;
  heightMm: number;
  ordered: number;
  received: number;
  broken: number;
}
export interface GlassTrackingOrderDocument {
  _id: string;
  orderRecordId: string;
  importId: string | null;
  workbookFilename: string | null;
  revision: number;
  items: GlassTrackingItemDocument[];
  uploadedBy: string;
  updatedBy: string;
  uploadedAt: Date | null;
  updatedAt: Date;
}
export interface GlassTrackingWorkbookImportDocument {
  _id: string;
  filename: string;
  storagePath: string;
  contentType: string;
  sizeBytes: number;
  uploadedBy: string;
  uploadedAt: Date;
  mappings: Array<{ clientLabel: string; orderRecordId: string }>;
  sections: Array<{
    clientLabel: string;
    items: Array<{
      id: string;
      villaNo: string | null;
      windowNo: string;
      glassType: string;
      widthMm: number;
      heightMm: number;
      ordered: number;
    }>;
  }>;
}
export type PaymentMethod = "cash" | "bank_transfer" | "upi" | "cheque" | "other";
export type PaymentStatus = "received" | "void" | "bounced";
export interface OrderPaymentDocument {
  _id: string; orderRecordId: string; amount: number; method: PaymentMethod;
  reference: string | null; notes: string | null; paidAt: Date; status: PaymentStatus;
  voidReason: string | null; createdBy: string; createdAt: Date; voidedBy?: string | null; voidedAt?: Date | null;
  bouncedAt?: Date | null; bounceReason?: string | null; bouncedBy?: string | null;
}
export interface OrderRefundDocument {
  _id: string; orderRecordId: string; amount: number; refundDate: Date;
  notes: string | null; createdBy: string; createdAt: Date;
}
export type PaymentFlagType = "bounced_payment" | "refusal_to_pay";
export type PaymentFlagStatus = "active" | "resolved" | "removed";
export type PaymentFlagActionType = "created" | "edited" | "follow_up_added" | "resolved" | "removed";
export interface PaymentFlagActionDocument {
  id: string;
  action: PaymentFlagActionType;
  actorId: string;
  actorName: string;
  occurredAt: Date;
  summary: string;
}
export interface OrderPaymentFlagDocument {
  _id: string;
  orderRecordId: string;
  orderId: string;
  clientName: string;
  locationName: string;
  flagType: PaymentFlagType;
  remarks: string;
  flaggedAmount: number;
  flaggedAt: Date;
  flaggedById: string;
  flaggedBy: string;
  bounceReason: string | null;
  bouncedAmount: number | null;
  bankCharges: number | null;
  followUpCount: number | null;
  lastFollowUpDate: Date | null;
  followUpNotes: string | null;
  status: PaymentFlagStatus;
  resolutionDate: Date | null;
  resolutionNotes: string | null;
  removedAt: Date | null;
  removedBy: string | null;
  actions: PaymentFlagActionDocument[];
  createdAt: Date;
  updatedAt: Date;
}
export type DocumentCategory = string;
export interface OrderDocumentCategoryDocument {
  _id: string;
  label: string;
  labelNormalized: string;
  requiredModule: string;
  createdAt: Date;
  updatedAt: Date;
}
export interface OrderDocumentMetadataDocument {
  _id: string; orderRecordId: string; quotationRequestId?: string | null; confirmationRecordId?: string | null; confirmationFileKind?: "pdf" | "excel" | null; confirmationVersion?: number | null; filename: string; category: DocumentCategory;
  contentType: string; sizeBytes: number; gridFsId: string | null; storagePath?: string | null; uploadedBy: string; uploadedAt: Date; archivedAt?: Date | null;
  confirmationInfo?: import("./confirmation-extraction").ConfirmationInfo | null;
}
export interface ConfirmationRecordFileVersion {
  versionNumber: number;
  reason: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  storagePath: string;
  uploadedBy: string;
  uploadedAt: Date;
}
export interface ConfirmationRecordRevision {
  versionNumber: number;
  reason: string;
  createdAt: Date;
  uploadedBy: string;
  pdfFilename?: string | null;
  excelFilename?: string | null;
  deletedAt?: Date | null;
  deletedBy?: string | null;
}
export interface ConfirmationRecordDocument {
  _id: string;
  confirmationId: string;
  clientName: string;
  location: string;
  quotationId: string | null;
  quotationRecordId?: string | null;
  measurementSheetId: string | null;
  measurementRecordId?: string | null;
  orderRecordId: string | null;
  linkedVersionNumber?: number | null;
  reviewedVersionNumber?: number | null;
  versionHistory?: ConfirmationRecordRevision[];
  clientDecisionStatus?: "approved_by_client" | "rejected_by_client" | "revision_requested_by_client" | null;
  clientDecisionNote?: string | null;
  clientDecisionUpdatedAt?: Date | null;
  clientDecisionUpdatedBy?: string | null;
  pdfVersions: ConfirmationRecordFileVersion[];
  excelVersions: ConfirmationRecordFileVersion[];
  excelConfirmationInfo: import("./confirmation-extraction").ConfirmationInfo | null;
  excelConfirmationVersion?: number | null;
  createdAt: Date;
  updatedAt: Date;
}
export interface OrderActivityDocument {
  _id: string; orderRecordId: string; actorId: string; actorName: string; action: string; summary: string; createdAt: Date;
}
export type InstallationStatus = "pending" | "issue" | "installed";
export interface InstallationAssignedMemberDocument {
  id: string;
  name: string;
}
export interface InstallationManualMemberDocument {
  id: string;
  name: string;
  phone: string;
}
export interface InstallationSubteamDocument {
  _id: string;
  name: string;
  nameLower: string;
  memberIds: string[];
}
export interface InstallationTeamDocument {
  _id: string;
  name: string;
  nameLower: string;
  phone?: string;
  memberIds: string[];
  manualMembers?: InstallationManualMemberDocument[];
  subteams: InstallationSubteamDocument[];
  createdBy: string;
  createdAt: Date;
  updatedBy: string;
  updatedAt: Date;
}
export interface InstallationDocument {
  _id: string;
  orderRecordId: string;
  installationStatus: InstallationStatus;
  installationDate: string | null;
  issueReason: string | null;
  teamId?: string | null;
  teamNameSnapshot?: string | null;
  subteamId?: string | null;
  subteamNameSnapshot?: string | null;
  scheduledDate?: string | null;
  assignedMembers?: InstallationAssignedMemberDocument[];
  shareToken?: string | null;
  actualSquareFootage?: number | null;
  drawingFilename?: string | null;
  drawingSizeBytes?: number | null;
  drawingStoragePath?: string | null;
  updatedBy: string;
  updatedAt: Date;
  createdAt: Date;
}
export interface OrderGrievanceDocument {
  _id: string;
  orderRecordId: string;
  orderId: string;
  description: string;
  reportedAt: string;
  status: "open";
  createdBy: string;
  createdByName: string;
  createdAt: Date;
}

export type WindowProfileDrawingType = "casement" | "sliding" | "mixed" | "louvre";
export interface WindowProfileDocument {
  _id: string;
  code: string;
  codeUpper: string;
  name: string;
  nameLower: string;
  profileSystem: string;
  glass: string;
  profileColor: string;
  meshType: string;
  specifications: string;
  accessories: string;
  remarks?: string;
  imageDataUrl?: string | null;
  drawingType: WindowProfileDrawingType;
  ratePerSqFt: number;
  weightKgPerSqFt: number;
  createdBy: string;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
  archivedAt?: Date | null;
}

export interface QuotationItemDocument {
  profileId: string;
  profileCode: string;
  profileName: string;
  profileSystem: string;
  glass: string;
  profileColor: string;
  meshType: string;
  specifications: string;
  accessories: string;
  remarks?: string;
  imageDataUrl?: string | null;
  drawingType: WindowProfileDrawingType;
  code: string;
  location: string;
  widthMm: number;
  heightMm: number;
  sqFtPerWindow: number;
  ratePerSqFt: number;
  catalogueRatePerSqFt?: number;
  rateOverridden?: boolean;
  unitPrice: number;
  quantity: number;
  value: number;
  weightKgPerWindow: number;
}

export interface QuotationTotalsDocument {
  componentCount: number;
  totalAreaSqFt: number;
  basicValue: number;
  transportationCost: number;
  loadingUnloadingCost: number;
  additionalCharge: number;
  subtotal: number;
  gstPercent: number;
  gstAmount: number;
  grandTotal: number;
  averagePricePerSqFt: number;
}

export type QuotationApprovalAction = "submitted" | "approved" | "rejected";

export interface QuotationApprovalHistoryEntry {
  action: QuotationApprovalAction;
  actorId: string;
  actorName: string;
  reason: string | null;
  createdAt: Date;
}

export interface QuotationDocument {
  _id: string;
  sequenceNo: number;
  quoteNo: string;
  uploadedDocument?: {
    filename: string;
    sizeBytes: number;
    storagePath: string;
    uploadedAt: Date;
  } | null;
  uploadedDocumentVersions?: Array<{
    versionNumber: number;
    filename: string;
    sizeBytes: number;
    storagePath: string;
    uploadedAt: Date;
    uploadedBy: string;
  }>;
  uploadedDocumentVersionSequence?: number;
  legacyQuoteNo?: string | null;
  clientId: string | null;
  customerName: string;
  customerPhone: string;
  customerAddress: string;
  customerGstin: string | null;
  projectName: string;
  quotationDate: string;
  items: QuotationItemDocument[];
  transportationCost: number;
  loadingUnloadingCost: number;
  additionalChargeDescription: string;
  additionalChargeRate: number;
  additionalChargeAreaSqFt: number;
  gstPercent: number;
  notes: string | null;
  totals: QuotationTotalsDocument;
  status: "draft" | "pending_approval" | "approved" | "rejected";
  outcomeStatus?: QuotationOutcomeStatus | null;
  lostReason?: QuotationLostReason | null;
  outcomeSource?: "manual" | "confirmation" | null;
  confirmationRecordIds?: string[];
  requiresRateApproval?: boolean;
  approvalApproverId?: string | null;
  approvalSubmittedAt?: Date | null;
  approvalLastReminderAt?: Date | null;
  approvalHistory?: QuotationApprovalHistoryEntry[];
  sampleOnly?: boolean;
  createdBy: string;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
  archivedAt?: Date | null;
}

export type AppNotificationType =
  | "approval_request"
  | "approval_decision"
  | "approval_reminder"
  | "rate_request"
  | "rate_request_urgent"
  | "rate_overdue"
  | "rate_assigned"
  | "test";

export interface AppNotificationDocument {
  _id: string;
  userId: string;
  type: AppNotificationType;
  title: string;
  message: string;
  url: string;
  quotationId: string | null;
  readAt: Date | null;
  createdAt: Date;
}

export interface PushSubscriptionDocument {
  _id: string;
  userId: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  createdAt: Date;
  updatedAt: Date;
}

export interface QuotationApprovalSettingsDocument {
  _id: "saved-quotation-approval";
  approverUserId: string | null;
  updatedBy: string;
  updatedAt: Date;
}

export type QuotationRateSubmissionStatus =
  | "awaiting_rate"
  | "query_raised"
  | "rated"
  | "sent_to_client"
  | "rejected"
  | "awaiting_pdf"
  | "pending_review"
  | "rate_assigned"
  | "approved";
export type QuotationOutcomeStatus = "negotiating" | "won" | "lost";
export type QuotationLostReason = "price" | "competitor" | "delayed" | "project_cancelled";
export interface QuotationRateQueryEntry {
  question: string;
  raisedBy: string;
  raisedByName: string;
  raisedAt: Date;
  response: string | null;
  respondedBy: string | null;
  respondedByName: string | null;
  respondedAt: Date | null;
}
export type RateRequestPriority = "normal" | "urgent";
export interface QuotationRateSubmissionRevisionDocument {
  revisionNumber: number;
  clientName: string;
  location: string | null;
  windowQty: number;
  totalSqFt: number;
  glassType: string;
  priority?: RateRequestPriority;
  ratePerSqFt?: number | null;
  rateNote?: string | null;
  rateAssignedByName?: string | null;
  rateAssignedAt?: Date | null;
  averageSqFtPerQty: number;
  previousStatus: QuotationRateSubmissionStatus;
  revisedBy: string;
  revisedByName: string;
  revisedAt: Date;
  pdfFilename: string | null;
  decidedBy: string | null;
  decidedByName: string | null;
  decisionComment: string | null;
}
export interface QuotationRateSubmissionDocument {
  _id: string;
  legacyId?: string | null;
  migrationMeasurementRecordId?: string | null;
  orderRecordId: string | null;
  orderId: string | null;
  measurementRecordId?: string | null;
  quotationId?: string | null;
  quotationRecordId?: string | null;
  clientName: string;
  clientNameLower: string;
  location: string | null;
  windowQty: number;
  totalSqFt: number;
  glassType: string;
  priority?: RateRequestPriority;
  averageSqFtPerQty: number;
  status: QuotationRateSubmissionStatus;
  pdfFilename: string | null;
  pdfSizeBytes: number | null;
  pdfGridFsId: string | null;
  pdfStoragePath?: string | null;
  submittedBy: string;
  submittedByName: string;
  approverIds: string[];
  workflowVersion?: 1 | 2 | 3;
  awaitingRateSince?: Date | null;
  queryRaisedAt?: Date | null;
  pausedWaitMilliseconds?: number;
  attentionLastReminderAt?: Date | null;
  queryHistory?: QuotationRateQueryEntry[];
  sentToClientAt?: Date | null;
  outcomeStatus?: QuotationOutcomeStatus | null;
  lostReason?: QuotationLostReason | null;
  outcomeSource?: "manual" | "confirmation" | null;
  confirmationRecordIds?: string[];
  ratePerSqFt?: number | null;
  rateNote?: string | null;
  rateAssignedBy?: string | null;
  rateAssignedByName?: string | null;
  rateAssignedAt?: Date | null;
  decisionComment: string | null;
  decidedBy: string | null;
  decidedByName: string | null;
  pdfNeedsRefresh?: boolean;
  revisionHistory?: QuotationRateSubmissionRevisionDocument[];
  createdAt: Date;
  updatedAt: Date;
}

export interface MeasurementRecordDocument {
  _id: string;
  sheetId?: string;
  legacyId?: string | null;
  clientName: string;
  clientNameLower: string;
  location: string | null;
  legacyLocation?: string | null;
  orderRecordId: string | null;
  versionCount?: number;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}
export interface MeasurementVersionDocument {
  _id: string;
  recordId: string;
  versionNumber: number;
  filename: string;
  name?: string | null;
  measurementType?: "quotation" | "final" | null;
  referenceType?: "user" | "custom" | "customer" | null;
  referenceId?: string | null;
  referenceName?: string | null;
  contentType: string;
  sizeBytes: number;
  gridFsId: string | null;
  storagePath?: string | null;
  uploadedBy: string;
  uploadedByName: string;
  uploadedAt: Date;
}
export interface MeasurementReferenceDocument {
  _id: string;
  name: string;
  nameLower: string;
  kind?: "custom" | "customer";
  createdBy: string;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface OrderMessageTemplateDocument {
  _id: OrderStatus;
  status: OrderStatus;
  label: string;
  template: string;
  updatedAt: Date;
}

interface CounterDocument {
  _id: string;
  value: number;
  updatedAt: Date;
}

export function getMongoClient(): Promise<MongoClient> {
  clientPromise ??= mongoClient.connect();
  return clientPromise;
}

/**
 * Run a multi-document operation transactionally when the MongoDB topology
 * supports transactions. Standalone MongoDB accepts sessions but rejects
 * transactions, so use the same session without starting a transaction there.
 */
export async function runWithMongoTransactionIfSupported<T>(
  operation: (session: ClientSession) => Promise<T>,
): Promise<T> {
  const client = await getMongoClient();
  const session = client.startSession();
  try {
    transactionsSupportedPromise ??= client.db("admin").command({ hello: 1 }).then((hello) =>
      typeof hello.setName === "string" ||
      hello.msg === "isdbgrid" ||
      hello.serviceId != null,
    );
    if (!await transactionsSupportedPromise) {
      return await operation(session);
    }
    return await session.withTransaction(() => operation(session)) as T;
  } finally {
    await session.endSession();
  }
}

export async function getMongoDb(): Promise<Db> {
  const client = await getMongoClient();
  return client.db(databaseName);
}

export function getMongoDatabaseName(): string {
  return databaseName;
}

export function getUsers(db: Db): Collection<UserDocument> {
  return db.collection<UserDocument>("users");
}

export function getRoles(db: Db): Collection<RoleDocument> {
  return db.collection<RoleDocument>("roles");
}

export function getChatConversations(db: Db): Collection<ChatConversationDocument> {
  return db.collection<ChatConversationDocument>("chat_conversations");
}

export function getChatGroups(db: Db): Collection<ChatGroupDocument> {
  return db.collection<ChatGroupDocument>("chat_groups");
}

export function getChatMessages(db: Db): Collection<ChatMessageDocument> {
  return db.collection<ChatMessageDocument>("chat_messages");
}

export function getClients(db: Db): Collection<ClientDocument> {
  return db.collection<ClientDocument>("clients");
}

export function getOrderLocations(db: Db): Collection<OrderLocationDocument> {
  return db.collection<OrderLocationDocument>("order_locations");
}

export function getOrders(db: Db): Collection<OrderDocument> {
  return db.collection<OrderDocument>("orders");
}

export function getOrderMessageTemplates(
  db: Db,
): Collection<OrderMessageTemplateDocument> {
  return db.collection<OrderMessageTemplateDocument>("order_message_templates");
}

export function getCounters(db: Db): Collection<CounterDocument> {
  return db.collection<CounterDocument>("counters");
}
export function getTruckDispatchLots(db: Db) { return db.collection<TruckDispatchLotDocument>("truck_dispatch_lots"); }
export function getDispatchScanEvents(db: Db) { return db.collection<DispatchScanEventDocument>("dispatch_scan_events"); }
export function getDispatchIdleSettings(db: Db) { return db.collection<DispatchIdleSettingsDocument>("dispatch_idle_settings"); }
export function getDispatchLotNumberAudits(db: Db) { return db.collection<DispatchLotNumberAuditDocument>("dispatch_lot_number_audits"); }
export function getOrderWindows(db: Db) { return db.collection<OrderWindowDocument>("order_windows"); }
export function getQrStickerSettings(db: Db) { return db.collection<QrStickerSettingsDocument>("app_settings"); }
export function getQrPrintJobs(db: Db) { return db.collection<QrPrintJobDocument>("qr_print_jobs"); }
export function getQrStickerSettingsAudit(db: Db) { return db.collection<QrStickerSettingsAuditDocument>("qr_sticker_settings_audit"); }
export function getGlassTrackingOrders(db: Db) { return db.collection<GlassTrackingOrderDocument>("glass_tracking_orders"); }
export function getGlassTrackingWorkbookImports(db: Db) { return db.collection<GlassTrackingWorkbookImportDocument>("glass_tracking_workbook_imports"); }
export function getOrderPayments(db: Db) { return db.collection<OrderPaymentDocument>("order_payments"); }
export function getOrderRefunds(db: Db) { return db.collection<OrderRefundDocument>("order_refunds"); }
export function getOrderPaymentFlags(db: Db) { return db.collection<OrderPaymentFlagDocument>("order_payment_flags"); }
export function getOrderDocumentCategories(db: Db) { return db.collection<OrderDocumentCategoryDocument>("order_document_categories"); }
export function getOrderDocumentMetadata(db: Db) { return db.collection<OrderDocumentMetadataDocument>("order_document_metadata"); }
export function getConfirmationRecords(db: Db) { return db.collection<ConfirmationRecordDocument>("confirmation_records"); }
export function getOrderActivity(db: Db) { return db.collection<OrderActivityDocument>("order_activity"); }
export function getInstallations(db: Db) { return db.collection<InstallationDocument>("installations"); }
export function getInstallationTeams(db: Db) { return db.collection<InstallationTeamDocument>("installation_teams"); }
export function getOrderGrievances(db: Db) { return db.collection<OrderGrievanceDocument>("order_grievances"); }
export function getWindowProfiles(db: Db) { return db.collection<WindowProfileDocument>("window_profiles"); }
export function getQuotations(db: Db) { return db.collection<QuotationDocument>("quotations"); }
export function getAppNotifications(db: Db) { return db.collection<AppNotificationDocument>("app_notifications"); }
export function getPushSubscriptions(db: Db) { return db.collection<PushSubscriptionDocument>("push_subscriptions"); }
export function getQuotationApprovalSettings(db: Db) { return db.collection<QuotationApprovalSettingsDocument>("quotation_approval_settings"); }
export function getOrderDocumentsBucket(db: Db): any { return new GridFSBucket(db, { bucketName: "order_documents" }); }
export function getQuotationRateSubmissions(db: Db) { return db.collection<QuotationRateSubmissionDocument>("quotation_rate_submissions"); }
export function getQuotationRatePdfsBucket(db: Db): any { return new GridFSBucket(db, { bucketName: "quotation_rate_pdfs" }); }
export function getMeasurementRecords(db: Db) { return db.collection<MeasurementRecordDocument>("measurement_records"); }
export function getMeasurementVersions(db: Db) { return db.collection<MeasurementVersionDocument>("measurement_versions"); }
export function getMeasurementReferences(db: Db) { return db.collection<MeasurementReferenceDocument>("measurement_references"); }
export function getMeasurementSheetsBucket(db: Db): any { return new GridFSBucket(db, { bucketName: "measurement_sheets" }); }

const measurementSheetSequenceId = "measurementSheetSequence";
const measurementSheetMigrationId = "measurementSheetIdFormatV1";
const measurementSheetFullYearMigrationId = "measurementSheetIdFormatV2";
const measurementSheetCompactMigrationId = "measurementSheetIdFormatV3";

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function formatMeasurementSheetId(sequence: number, createdAt: Date): string {
  const year = new Intl.DateTimeFormat("en-GB", {
    year: "2-digit",
    timeZone: "Asia/Kolkata",
  }).format(createdAt);
  return `MS-${year}-${String(sequence).padStart(4, "0")}`;
}

export async function allocateMeasurementSheetId(db: Db, createdAt: Date): Promise<string> {
  const counter = await getCounters(db).findOneAndUpdate(
    { _id: measurementSheetSequenceId },
    { $inc: { value: 1 }, $set: { updatedAt: new Date() } },
    { upsert: true, returnDocument: "after" },
  );
  if (!counter || !Number.isSafeInteger(counter.value) || counter.value < 1) {
    throw new Error("Could not allocate a unique measurement sheet number.");
  }
  return formatMeasurementSheetId(counter.value, createdAt);
}

interface MeasurementMigrationDocument {
  _id: string;
  state: "pending" | "running" | "complete";
  owner?: string;
  leaseUntil: Date;
  updatedAt: Date;
}

async function migrateMeasurementSheetIds(db: Db, now: Date): Promise<void> {
  const migrations = db.collection<MeasurementMigrationDocument>("system_migrations");
  const counters = getCounters(db);
  const records = getMeasurementRecords(db);
  if (await records.countDocuments({}) === 0) return;
  try {
    await migrations.updateOne(
      { _id: measurementSheetMigrationId },
      { $setOnInsert: { state: "pending", leaseUntil: new Date(0), updatedAt: now } },
      { upsert: true },
    );
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === 11000)) {
      throw error;
    }
  }

  const owner = randomUUID();
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const current = await migrations.findOne({ _id: measurementSheetMigrationId });
    if (current?.state === "complete") return;
    const leaseNow = new Date();
    const lease = await migrations.findOneAndUpdate(
      {
        _id: measurementSheetMigrationId,
        state: { $ne: "complete" },
        $or: [{ leaseUntil: { $lte: leaseNow } }, { owner }],
      },
      {
        $set: {
          state: "running",
          owner,
          leaseUntil: new Date(leaseNow.getTime() + 60_000),
          updatedAt: leaseNow,
        },
      },
      { returnDocument: "after" },
    );
    if (lease?.owner !== owner) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      continue;
    }

    try {
      const counter = await counters.findOne({ _id: measurementSheetSequenceId });
      const startingSequence = counter?.value ?? 0;
      const existingRecords = await records.find({}).toArray();
      existingRecords.sort((left, right) => {
        const leftDate = isValidDate(left.createdAt) ? left.createdAt : isValidDate(left.updatedAt) ? left.updatedAt : now;
        const rightDate = isValidDate(right.createdAt) ? right.createdAt : isValidDate(right.updatedAt) ? right.updatedAt : now;
        return leftDate.getTime() - rightDate.getTime() || left._id.localeCompare(right._id);
      });
      const updates = existingRecords.map((record, index) => {
        const createdAt = isValidDate(record.createdAt)
          ? record.createdAt
          : isValidDate(record.updatedAt)
            ? record.updatedAt
            : now;
        const updatedAt = isValidDate(record.updatedAt) ? record.updatedAt : createdAt;
        const legacyLocation = record.legacyLocation ?? record.location ?? null;
        return {
          updateOne: {
            filter: { _id: record._id },
            update: {
              $set: {
                sheetId: formatMeasurementSheetId(startingSequence + index + 1, createdAt),
                legacyId: record.legacyId || `MS-${record._id.toUpperCase()}`,
                location: null,
                ...(!isValidDate(record.createdAt) ? { createdAt } : {}),
                ...(legacyLocation ? { legacyLocation } : {}),
                updatedAt,
              },
            },
          },
        };
      });

      for (let offset = 0; offset < updates.length; offset += 500) {
        await records.bulkWrite(updates.slice(offset, offset + 500));
        const heartbeat = new Date();
        await migrations.updateOne(
          { _id: measurementSheetMigrationId, owner },
          { $set: { leaseUntil: new Date(heartbeat.getTime() + 60_000), updatedAt: heartbeat } },
        );
      }

      const finalSequence = startingSequence + existingRecords.length;
      await counters.updateOne(
        { _id: measurementSheetSequenceId },
        { $max: { value: finalSequence }, $set: { updatedAt: now } },
        { upsert: true },
      );
      await migrations.updateOne(
        { _id: measurementSheetMigrationId, owner },
        { $set: { state: "complete", leaseUntil: new Date(0), updatedAt: new Date() }, $unset: { owner: "" } },
      );
      if (existingRecords.length > 0) {
        logger.info(
          { migratedMeasurementRecords: existingRecords.length, lastSequence: finalSequence },
          "Migrated measurement sheet IDs to the IST sequence format",
        );
      }
      return;
    } catch (error) {
      await migrations.updateOne(
        { _id: measurementSheetMigrationId, owner },
        { $set: { state: "pending", leaseUntil: new Date(0), updatedAt: new Date() }, $unset: { owner: "" } },
      );
      throw error;
    }
  }
  throw new Error("Timed out waiting for the measurement ID migration to finish.");
}

async function migrateMeasurementSheetIdsToFullYear(db: Db, now: Date): Promise<void> {
  const migrations = db.collection<MeasurementMigrationDocument>("system_migrations");
  const records = getMeasurementRecords(db);
  if (await records.countDocuments({}) === 0) return;
  try {
    await migrations.updateOne(
      { _id: measurementSheetFullYearMigrationId },
      { $setOnInsert: { state: "pending", leaseUntil: new Date(0), updatedAt: now } },
      { upsert: true },
    );
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === 11000)) {
      throw error;
    }
  }

  const owner = randomUUID();
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const current = await migrations.findOne({ _id: measurementSheetFullYearMigrationId });
    if (current?.state === "complete") return;
    const leaseNow = new Date();
    const lease = await migrations.findOneAndUpdate(
      {
        _id: measurementSheetFullYearMigrationId,
        state: { $ne: "complete" },
        $or: [{ leaseUntil: { $lte: leaseNow } }, { owner }],
      },
      {
        $set: {
          state: "running",
          owner,
          leaseUntil: new Date(leaseNow.getTime() + 60_000),
          updatedAt: leaseNow,
        },
      },
      { returnDocument: "after" },
    );
    if (lease?.owner !== owner) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      continue;
    }

    try {
      const existingRecords = await records.find({ sheetId: /^MS-\d+-\d{6}$/ }).toArray();
      const updates = existingRecords.map((record) => {
        const match = /^MS-(\d+)-\d{6}$/.exec(record.sheetId || "");
        if (!match) return null;
        const sequence = Number(match[1]);
        if (!Number.isSafeInteger(sequence) || sequence < 1) {
          throw new Error(`Invalid measurement sheet sequence for record ${record._id}.`);
        }
        const createdAt = isValidDate(record.createdAt)
          ? record.createdAt
          : isValidDate(record.updatedAt)
            ? record.updatedAt
            : now;
        return {
          updateOne: {
            filter: {
              _id: record._id,
              ...(record.sheetId !== undefined ? { sheetId: record.sheetId } : { sheetId: { $exists: false } }),
            },
            update: { $set: { sheetId: formatMeasurementSheetId(sequence, createdAt) } },
          },
        };
      }).filter((update): update is NonNullable<typeof update> => update !== null);

      for (let offset = 0; offset < updates.length; offset += 500) {
        await records.bulkWrite(updates.slice(offset, offset + 500));
        const heartbeat = new Date();
        await migrations.updateOne(
          { _id: measurementSheetFullYearMigrationId, owner },
          { $set: { leaseUntil: new Date(heartbeat.getTime() + 60_000), updatedAt: heartbeat } },
        );
      }

      await migrations.updateOne(
        { _id: measurementSheetFullYearMigrationId, owner },
        { $set: { state: "complete", leaseUntil: new Date(0), updatedAt: new Date() }, $unset: { owner: "" } },
      );
      if (updates.length > 0) {
        logger.info(
          { migratedMeasurementRecords: updates.length },
          "Migrated measurement sheet IDs to the four-digit year format",
        );
      }
      return;
    } catch (error) {
      await migrations.updateOne(
        { _id: measurementSheetFullYearMigrationId, owner },
        { $set: { state: "pending", leaseUntil: new Date(0), updatedAt: new Date() }, $unset: { owner: "" } },
      );
      throw error;
    }
  }
  throw new Error("Timed out waiting for the full-year measurement ID migration to finish.");
}

async function migrateMeasurementSheetIdsToCompactFormat(db: Db, now: Date): Promise<void> {
  const migrations = db.collection<MeasurementMigrationDocument>("system_migrations");
  const records = getMeasurementRecords(db);
  if (await records.countDocuments({}) === 0) return;
  try {
    await migrations.updateOne(
      { _id: measurementSheetCompactMigrationId },
      { $setOnInsert: { state: "pending", leaseUntil: new Date(0), updatedAt: now } },
      { upsert: true },
    );
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === 11000)) throw error;
  }

  const owner = randomUUID();
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const current = await migrations.findOne({ _id: measurementSheetCompactMigrationId });
    if (current?.state === "complete") return;
    const leaseNow = new Date();
    const lease = await migrations.findOneAndUpdate(
      {
        _id: measurementSheetCompactMigrationId,
        state: { $ne: "complete" },
        $or: [{ leaseUntil: { $lte: leaseNow } }, { owner }],
      },
      { $set: { state: "running", owner, leaseUntil: new Date(leaseNow.getTime() + 60_000), updatedAt: leaseNow } },
      { returnDocument: "after" },
    );
    if (lease?.owner !== owner) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      continue;
    }

    try {
      const existingRecords = await records.find({}).toArray();
      existingRecords.sort((left, right) => {
        const leftDate = isValidDate(left.createdAt) ? left.createdAt : now;
        const rightDate = isValidDate(right.createdAt) ? right.createdAt : now;
        return leftDate.getTime() - rightDate.getTime() || left._id.localeCompare(right._id);
      });
      const counter = await getCounters(db).findOne({ _id: measurementSheetSequenceId });
      const sequenceFromId = (id: string | undefined) => {
        if (!id) return null;
        const match = /^MS-(?:(\d{2})-(\d{4,})|(\d+)-\d{6,8})$/i.exec(id);
        const sequence = match ? Number(match[2] ?? match[3]) : NaN;
        return Number.isSafeInteger(sequence) && sequence > 0 ? sequence : null;
      };
      const parsedSequences = existingRecords.map((record) => sequenceFromId(record.sheetId));
      let highWater = Math.max(counter?.value ?? 0, ...parsedSequences.filter((value): value is number => value !== null));
      const usedSequences = new Set<number>();
      const oldToNew = new Map<string, string>();
      const updates = existingRecords.map((record, index) => {
        const createdAt = isValidDate(record.createdAt)
          ? record.createdAt
          : isValidDate(record.updatedAt)
            ? record.updatedAt
            : now;
        let sequence = parsedSequences[index];
        if (sequence === null || usedSequences.has(sequence)) sequence = ++highWater;
        usedSequences.add(sequence);
        const sheetId = formatMeasurementSheetId(sequence, createdAt);
        if (record.sheetId) oldToNew.set(record.sheetId, sheetId);
        if (record.legacyId) oldToNew.set(record.legacyId, sheetId);
        return {
          updateOne: {
            filter: {
              _id: record._id,
              ...(record.sheetId !== undefined ? { sheetId: record.sheetId } : { sheetId: { $exists: false } }),
            },
            update: {
              $set: {
                sheetId,
                legacyId: record.sheetId && !/^MS-\d{2}-\d{4,}$/i.test(record.sheetId)
                  ? record.sheetId
                  : record.legacyId || `MS-${record._id.toUpperCase()}`,
                ...(!isValidDate(record.createdAt) ? { createdAt } : {}),
              },
            },
          },
        };
      });

      for (let offset = 0; offset < updates.length; offset += 500) {
        await records.bulkWrite(updates.slice(offset, offset + 500));
        const heartbeat = new Date();
        await migrations.updateOne(
          { _id: measurementSheetCompactMigrationId, owner },
          { $set: { leaseUntil: new Date(heartbeat.getTime() + 60_000), updatedAt: heartbeat } },
        );
      }
      await getCounters(db).updateOne(
        { _id: measurementSheetSequenceId },
        { $max: { value: highWater }, $set: { updatedAt: new Date() } },
        { upsert: true },
      );

      if (oldToNew.size) {
        const confirmationRecords = db.collection<{ _id: string; measurementSheetId?: string | null }>("confirmation_records");
        const linked = await confirmationRecords.find({ measurementSheetId: { $in: [...oldToNew.keys()] } }).toArray();
        if (linked.length) {
          await confirmationRecords.bulkWrite(linked.map((record) => ({
            updateOne: {
              filter: { _id: record._id, measurementSheetId: record.measurementSheetId },
              update: { $set: { measurementSheetId: oldToNew.get(record.measurementSheetId!) } },
            },
          })));
        }
      }

      await migrations.updateOne(
        { _id: measurementSheetCompactMigrationId, owner },
        { $set: { state: "complete", leaseUntil: new Date(0), updatedAt: new Date() }, $unset: { owner: "" } },
      );
      logger.info({ migratedMeasurementRecords: existingRecords.length, lastSequence: highWater }, "Migrated measurement sheet IDs to the compact year-sequence format");
      return;
    } catch (error) {
      await migrations.updateOne(
        { _id: measurementSheetCompactMigrationId, owner },
        { $set: { state: "pending", leaseUntil: new Date(0), updatedAt: new Date() }, $unset: { owner: "" } },
      );
      throw error;
    }
  }
  throw new Error("Timed out waiting for the compact measurement ID migration to finish.");
}

async function migrateOrderIds(db: Db, now: Date): Promise<void> {
  const counters = getCounters(db);
  const migrationMarkerId = "orderIdFormatV1";
  const marker = await counters.findOne({ _id: migrationMarkerId });
  if (marker?.value === 1) return;

  const orders = await getOrders(db)
    .find({})
    .sort({ createdAt: 1, sequenceNo: 1, _id: 1 })
    .toArray();
  if (orders.length === 0) return;
  const nextByCounter = new Map<string, number>();
  const planned = orders.map((order) => {
    const dateKey = orderDateKey(order.createdAt);
    const locationCode = normalizeLocationCode(order.locationCode);
    const counterId = orderDailyCounterId(dateKey, locationCode);
    const dailySequenceNo = (nextByCounter.get(counterId) ?? 0) + 1;
    nextByCounter.set(counterId, dailySequenceNo);

    return {
      order,
      counterId,
      orderId: formatOrderId(dateKey, locationCode, dailySequenceNo),
    };
  });
  const changed = planned.filter(({ order, orderId }) => order.orderId !== orderId);

  if (changed.length > 0) {
    const migrationToken = randomUUID();
    await getOrders(db).bulkWrite(
      changed.map(({ order }, index) => ({
        updateOne: {
          filter: { _id: order._id },
          update: {
            $set: { orderId: `__order_id_migration_${migrationToken}_${index}` },
          },
        },
      })),
    );
    await getOrders(db).bulkWrite(
      changed.map(({ order, orderId }) => ({
        updateOne: {
          filter: { _id: order._id },
          update: { $set: { orderId } },
        },
      })),
    );
  }

  for (const [counterId, value] of nextByCounter) {
    await counters.updateOne(
      { _id: counterId },
      { $max: { value }, $set: { updatedAt: now } },
      { upsert: true },
    );
  }

  await counters.updateOne(
    { _id: migrationMarkerId },
    { $set: { value: 1, updatedAt: now } },
    { upsert: true },
  );

  if (changed.length > 0) {
    logger.info(
      { migratedOrders: changed.length, dateLocationGroups: nextByCounter.size },
      "Migrated order IDs to date/location sequence format",
    );
  }
}

function quotationYearCode(date: Date): string {
  const year = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "2-digit",
  }).format(date);
  return year;
}

function quotationYearSequenceCounterId(year: string): string {
  return `quotation-year-sequence:${year}`;
}

async function migrateQuotationDocumentIds(db: Db, now: Date): Promise<void> {
  const counters = getCounters(db);
  const migrationMarkerId = "quotationDocumentIdFormatV1";
  const marker = await counters.findOne({ _id: migrationMarkerId });
  if (marker?.value === 1) return;

  const quotations = await getQuotations(db)
    .find({})
    .sort({ createdAt: 1, sequenceNo: 1, _id: 1 })
    .toArray();
  const sequenceByYear = new Map<string, number>();
  const plans = quotations.map((quotation) => {
    const year = quotationYearCode(quotation.createdAt);
    const sequence = (sequenceByYear.get(year) ?? 0) + 1;
    sequenceByYear.set(year, sequence);
    return {
      quotation,
      quoteNo: `QT-${year}-${String(sequence).padStart(4, "0")}`,
    };
  });

  // Move through unique temporary values first so the unique quoteNo index
  // cannot reject a target ID that is currently held by another legacy row.
  if (plans.length) {
    await getQuotations(db).bulkWrite(plans.map(({ quotation }) => ({
      updateOne: {
        filter: { _id: quotation._id },
        update: {
          $set: {
            quoteNo: `__QT_MIGRATING__${quotation._id}`,
            legacyQuoteNo: quotation.legacyQuoteNo ?? quotation.quoteNo,
          },
        },
      },
    })));

    await getQuotations(db).bulkWrite(plans.map(({ quotation, quoteNo }) => ({
      updateOne: {
        filter: { _id: quotation._id },
        update: { $set: { quoteNo } },
      },
    })));

    await getOrders(db).bulkWrite(plans.map(({ quotation, quoteNo }) => ({
      updateMany: {
        filter: { quotationId: quotation._id },
        update: { $set: { quotationNo: quoteNo } },
      },
    })));
  }

  for (const [year, value] of sequenceByYear) {
    await counters.updateOne(
      { _id: quotationYearSequenceCounterId(year) },
      { $max: { value }, $set: { updatedAt: now } },
      { upsert: true },
    );
  }
  await counters.updateOne(
    { _id: migrationMarkerId },
    { $set: { value: 1, updatedAt: now } },
    { upsert: true },
  );
  logger.info({ migratedQuotations: plans.length }, "Migrated quotation IDs to year/sequence format");
}

async function migrateQuotationRateRequestIds(db: Db, now: Date): Promise<void> {
  const counters = getCounters(db);
  const migrationMarkerId = "quotationRateRequestIdFormatV1";
  const marker = await counters.findOne({ _id: migrationMarkerId });
  if (marker?.value === 1) return;

  const submissions = getQuotationRateSubmissions(db);
  const legacyRequests = await submissions
    .find({ _id: /^QTR-/ })
    .sort({ createdAt: 1, _id: 1 })
    .toArray();
  for (const item of legacyRequests) {
    let migrated = await submissions.findOne({ legacyId: item._id });
    if (!migrated) {
      if (item.measurementRecordId) {
        await submissions.updateOne(
          { _id: item._id },
          {
            $set: { migrationMeasurementRecordId: item.measurementRecordId },
            $unset: { measurementRecordId: "" },
          },
        );
      }
      const year = quotationYearCode(item.createdAt);
      const counter = await counters.findOneAndUpdate(
        { _id: quotationYearSequenceCounterId(year) },
        { $inc: { value: 1 }, $set: { updatedAt: now } },
        { returnDocument: "after", upsert: true },
      );
      if (!counter || !Number.isSafeInteger(counter.value) || counter.value < 1) {
        throw new Error("The quotation rate-request ID sequence could not be allocated.");
      }
      const nextId = `QT-${year}-${String(counter.value).padStart(4, "0")}`;
      const {
        migrationMeasurementRecordId,
        ...originalFields
      } = item;
      const replacement = {
        ...originalFields,
        _id: nextId,
        legacyId: item.legacyId ?? item._id,
        measurementRecordId: item.measurementRecordId ?? migrationMeasurementRecordId ?? null,
      };
      await submissions.insertOne(replacement);
      migrated = replacement;
    }

    await Promise.all([
      getMeasurementRecords(db).updateMany(
        { quotationRequestId: item._id },
        { $set: { quotationRequestId: migrated._id } },
      ),
      getOrderDocumentMetadata(db).updateMany(
        { quotationRequestId: item._id },
        { $set: { quotationRequestId: migrated._id } },
      ),
    ]);
    await submissions.deleteOne({ _id: item._id });
  }

  await counters.updateOne(
    { _id: migrationMarkerId },
    { $set: { value: 1, updatedAt: now } },
    { upsert: true },
  );
  logger.info({ migratedRateRequests: legacyRequests.length }, "Migrated quotation rate-request IDs");
}

async function migrateQuotationRateRequestIdsToRr(db: Db, now: Date): Promise<void> {
  const counters = getCounters(db);
  const markerId = "quotationRateRequestIdFormatV2";
  const marker = await counters.findOne({ _id: markerId });
  if (marker?.value === 1) return;

  const submissions = getQuotationRateSubmissions(db);
  let all = await submissions.find({}).sort({ createdAt: 1, _id: 1 }).toArray();
  for (const item of all.filter((entry) => entry._id.startsWith("__RR_MIGRATING__"))) {
    const oldId = item.legacyId ?? item._id.slice("__RR_MIGRATING__".length);
    const match = /^(?:QT|RR)-(\d{2})-(\d{4,})$/i.exec(oldId);
    const finished = await submissions.findOne({ _id: /^RR-/i, legacyId: oldId });
    if (finished) {
      await submissions.deleteOne({ _id: item._id });
      continue;
    }
    if (await submissions.findOne({ _id: oldId })) {
      await submissions.deleteOne({ _id: oldId });
    }
  }
  all = await submissions.find({}).sort({ createdAt: 1, _id: 1 }).toArray();
  const reservedIds = new Set(
    all.filter((item) => /^RR-\d{2}-\d{4,}$/i.test(item._id)).map((item) => item._id.toUpperCase()),
  );
  const sequenceByYear = new Map<string, number>();
  for (const item of all) {
    const sourceId = item._id.startsWith("__RR_MIGRATING__")
      ? item.legacyId ?? item._id.slice("__RR_MIGRATING__".length)
      : item._id;
    const match = /^(?:QT|RR)-(\d{2})-(\d{4,})$/i.exec(sourceId);
    if (match) {
      const year = match[1];
      sequenceByYear.set(year, Math.max(sequenceByYear.get(year) ?? 0, Number(match[2])));
    }
  }
  for (const [year, value] of sequenceByYear) {
    await counters.updateOne(
      { _id: quotationYearSequenceCounterId(year) },
      { $max: { value }, $set: { updatedAt: now } },
      { upsert: true },
    );
  }

  const plans: Array<{ item: QuotationRateSubmissionDocument; oldId: string; newId: string; tempId: string }> = [];
  for (const item of all) {
    if (/^RR-\d{2}-\d{4,}$/i.test(item._id)) continue;
    const oldId = item._id.startsWith("__RR_MIGRATING__")
      ? item.legacyId ?? item._id.slice("__RR_MIGRATING__".length)
      : item._id;
    const match = /^(?:QT|RR)-(\d{2})-(\d{4,})$/i.exec(oldId);
    const year = match?.[1] ?? quotationYearCode(item.createdAt);
    let nextId = match ? `RR-${year}-${match[2]}` : "";
    if (!nextId || reservedIds.has(nextId.toUpperCase())) {
      const counter = await counters.findOneAndUpdate(
        { _id: quotationYearSequenceCounterId(year) },
        { $inc: { value: 1 }, $set: { updatedAt: now } },
        { returnDocument: "after", upsert: true },
      );
      if (!counter || !Number.isSafeInteger(counter.value) || counter.value < 1) {
        throw new Error("The rate-request RR ID sequence could not be allocated.");
      }
      nextId = `RR-${year}-${String(counter.value).padStart(4, "0")}`;
      while (reservedIds.has(nextId.toUpperCase())) {
        const nextCounter = await counters.findOneAndUpdate(
          { _id: quotationYearSequenceCounterId(year) },
          { $inc: { value: 1 }, $set: { updatedAt: now } },
          { returnDocument: "after" },
        );
        if (!nextCounter) throw new Error("The rate-request RR ID sequence could not be allocated.");
        nextId = `RR-${year}-${String(nextCounter.value).padStart(4, "0")}`;
      }
    }
    reservedIds.add(nextId.toUpperCase());
    plans.push({ item, oldId, newId: nextId, tempId: `__RR_MIGRATING__${randomUUID()}` });
  }

  for (const { item, oldId, newId, tempId } of plans) {
    let currentId = item._id;
    let migratedFields = item;
    if (!item._id.startsWith("__RR_MIGRATING__")) {
      const {
        _id: _ignoredId,
        measurementRecordId,
        ...cloneFields
      } = item;
      migratedFields = {
        ...cloneFields,
        _id: tempId,
        legacyId: item.legacyId ?? oldId,
        migrationMeasurementRecordId: measurementRecordId ?? item.migrationMeasurementRecordId ?? null,
      };
      await submissions.insertOne(migratedFields);
      await submissions.deleteOne({ _id: item._id });
      currentId = tempId;
    }
    for (const referenceId of new Set([oldId, item.legacyId].filter((id): id is string => Boolean(id)))) {
      await Promise.all([
        getMeasurementRecords(db).updateMany(
          { quotationRequestId: referenceId },
          { $set: { quotationRequestId: newId } },
        ),
        getOrderDocumentMetadata(db).updateMany(
          { quotationRequestId: referenceId },
          { $set: { quotationRequestId: newId } },
        ),
      ]);
      const notifications = await getAppNotifications(db).find({
        quotationId: referenceId,
        type: { $in: ["rate_request", "rate_request_urgent", "rate_overdue", "rate_assigned"] },
      }).toArray();
      for (const notification of notifications) {
        await getAppNotifications(db).updateOne(
          { _id: notification._id },
          {
            $set: {
              quotationId: newId,
              url: notification.url.replace(referenceId, newId),
            },
          },
        );
      }
    }
    const {
      _id: _oldId,
      migrationMeasurementRecordId,
      measurementRecordId,
      ...fields
    } = migratedFields;
    await submissions.insertOne({
      ...fields,
      _id: newId,
      legacyId: item.legacyId ?? oldId,
      measurementRecordId: measurementRecordId ?? migrationMeasurementRecordId ?? null,
    });
    await submissions.deleteOne({ _id: currentId });
  }
  await counters.updateOne({ _id: markerId }, { $set: { value: 1, updatedAt: now } }, { upsert: true });
  logger.info({ migratedRateRequests: plans.length }, "Changed rate-request IDs to RR format");
}

async function migrateQuotationOrderIds(db: Db, now: Date): Promise<void> {
  const counters = getCounters(db);
  const migrationMarkerId = "quotationOrderIdFormatV1";
  const marker = await counters.findOne({ _id: migrationMarkerId });
  if (marker?.value === 1) return;

  const [orders, clients, quotations] = await Promise.all([
    getOrders(db).find({}).sort({ createdAt: 1, sequenceNo: 1, _id: 1 }).toArray(),
    getClients(db).find({}).toArray(),
    getQuotations(db).find({}).toArray(),
  ]);
  if (orders.length === 0) return;
  const clientById = new Map(clients.map((client) => [client._id, client]));
  const quotationById = new Map(quotations.map((quotation) => [quotation._id, quotation]));

  const plans = orders.map((order) => {
    const legacyOrderId = order.legacyOrderId ?? order.orderId;
    const client = clientById.get(order.clientId);
    const candidateType = order.clientType ?? client?.type ?? null;
    const clientType: ClientType | null =
      candidateType === "Project" || candidateType === "Retail" ? candidateType : null;
    const quotationId = order.quotationId ?? null;
    const quotation = quotationId ? quotationById.get(quotationId) : undefined;
    const quotationMatchesClient = quotation?.clientId === order.clientId;
    const targetOrderId =
      quotation && clientType && quotationMatchesClient
        ? formatQuotationOrderId(clientType, quotation.quoteNo)
        : null;

    return {
      order,
      legacyOrderId,
      clientType,
      quotationId,
      quotationNo: quotation?.quoteNo ?? order.quotationNo ?? null,
      targetOrderId,
      eligible: Boolean(targetOrderId),
    };
  });

  const countByTargetId = new Map<string, number>();
  const countByQuotationId = new Map<string, number>();
  for (const plan of plans) {
    if (!plan.eligible || !plan.targetOrderId) continue;
    countByTargetId.set(plan.targetOrderId, (countByTargetId.get(plan.targetOrderId) ?? 0) + 1);
    if (plan.quotationId) {
      countByQuotationId.set(plan.quotationId, (countByQuotationId.get(plan.quotationId) ?? 0) + 1);
    }
  }
  for (const plan of plans) {
    if (!plan.eligible || !plan.targetOrderId) continue;
    if (
      (countByTargetId.get(plan.targetOrderId) ?? 0) > 1 ||
      (plan.quotationId && (countByQuotationId.get(plan.quotationId) ?? 0) > 1)
    ) {
      plan.eligible = false;
    }
  }

  let removedCollision = true;
  while (removedCollision) {
    removedCollision = false;
    const occupiedByReviewOrders = new Set(
      plans.filter((plan) => !plan.eligible).map((plan) => plan.order.orderId),
    );
    for (const plan of plans) {
      if (plan.eligible && plan.targetOrderId && occupiedByReviewOrders.has(plan.targetOrderId)) {
        plan.eligible = false;
        removedCollision = true;
      }
    }
  }

  const lotTargets = plans.map((plan) => {
    const parentId = plan.eligible && plan.targetOrderId ? plan.targetOrderId : plan.legacyOrderId;
    const lots = [...(plan.order.lots ?? [])].map((lot) => ({
      ...lot,
      lotId: formatLotId(parentId, lot.sequence),
    }));
    if (plan.clientType === "Project" && lots.length === 0) {
      lots.push({
        _id: randomUUID(),
        sequence: 1,
        lotId: formatLotId(parentId, 1),
        createdBy: "system",
        createdAt: plan.order.createdAt,
      });
    }
    const highestLotSequence = lots.reduce((highest, lot) => Math.max(highest, lot.sequence), 0);
    return {
      lots,
      nextLotSequence: Math.max(plan.order.nextLotSequence ?? 1, highestLotSequence + 1),
    };
  });

  const converting = plans.filter(
    (plan) => plan.eligible && plan.targetOrderId && plan.order.orderId !== plan.targetOrderId,
  );
  if (converting.length > 0) {
    const migrationToken = randomUUID();
    await getOrders(db).bulkWrite(
      converting.map((plan, index) => ({
        updateOne: {
          filter: { _id: plan.order._id },
          update: { $set: { orderId: `__quotation_order_id_${migrationToken}_${index}` } },
        },
      })),
    );
  }

  if (plans.length > 0) {
    await getOrders(db).bulkWrite(
      plans.map((plan, index) => ({
        updateOne: {
          filter: { _id: plan.order._id },
          update: {
            $set: {
              orderId: plan.eligible && plan.targetOrderId ? plan.targetOrderId : plan.legacyOrderId,
              legacyOrderId: plan.legacyOrderId,
              clientType: plan.clientType,
              quotationId: plan.quotationId,
              quotationNo: plan.quotationNo,
              needsReview: !plan.eligible,
              lots: lotTargets[index].lots,
              nextLotSequence: lotTargets[index].nextLotSequence,
            },
          },
        },
      })),
    );
  }

  await counters.updateOne(
    { _id: migrationMarkerId },
    { $set: { value: 1, updatedAt: now } },
    { upsert: true },
  );
  await counters.updateOne(
    { _id: "orderIdFormatV1" },
    { $set: { value: 1, updatedAt: now } },
    { upsert: true },
  );

  const convertedCount = plans.filter((plan) => plan.eligible).length;
  logger.info(
    { convertedOrders: convertedCount, needsReviewOrders: plans.length - convertedCount },
    "Migrated orders to quotation-based IDs",
  );
}

export function emptyPermissionMap(): PermissionMap {
  return Object.fromEntries(MODULES.map(({ id }) => [id, "none"]));
}

export function allEditPermissions(): PermissionMap {
  return Object.fromEntries(MODULES.map(({ id }) => [id, "edit"]));
}

export function makePermissionMap(
  permissions: Partial<Record<ModuleId, PermissionLevel>>,
): PermissionMap {
  return { ...emptyPermissionMap(), ...permissions };
}

export function hashPassword(password: string, salt = randomBytes(16).toString("hex")) {
  return {
    salt,
    hash: scryptSync(password, salt, 64).toString("hex"),
  };
}

export function verifyPassword(
  password: string,
  salt: string,
  expectedHash: string,
): boolean {
  const actual = scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHash, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export async function getPublicUser(
  user: UserDocument,
  db: Db,
): Promise<PublicUser> {
  const roles = getRoles(db);
  const role = await roles.findOne({ _id: user.roleId });
  const basePermissions =
    user.roleId === "master-admin"
      ? allEditPermissions()
      : { ...emptyPermissionMap(), ...(role?.permissions ?? {}) };
  const permissions = { ...basePermissions, ...(user.permissionOverrides ?? {}) };

  return {
    id: user._id,
    name: user.name,
    username: user.username,
    email: user.email,
    phone: user.phone,
    avatarUrl: user.avatarUrl ?? null,
    roleId: user.roleId,
    roleName: role?.name ?? "Unassigned",
    installationCapacity: user.installationCapacity ?? 5,
    status: user.status,
    lastLogin: user.lastLogin?.toISOString() ?? null,
    permissions,
    permissionOverrides: user.permissionOverrides,
  };
}

async function migrateProjectIdentifiers(db: Db, now: Date): Promise<void> {
  const counters = getCounters(db);
  const migrationId = "projectIdentifierFormatV1";
  if ((await counters.findOne({ _id: migrationId }))?.value === 1) return;

  const projects = await getOrders(db)
    .find({ clientType: "Project" })
    .sort({ createdAt: 1, sequenceNo: 1, _id: 1 })
    .toArray();
  if (projects.length === 0) {
    await counters.updateOne({ _id: migrationId }, { $set: { value: 1, updatedAt: now } }, { upsert: true });
    return;
  }

  const projectIds = new Set(projects.map((order) => order._id));
  const plans = projects.map((order) => {
    const orderId = formatProjectOrderId(order.createdAt, order.sequenceNo);
    const legacyOrderId = order.orderId === orderId || order.orderId.startsWith("__project_id_migration_")
      ? order.legacyOrderId ?? null
      : order.legacyOrderId ?? order.orderId;
    const lots = (order.lots ?? []).map((lot) => ({ ...lot, lotId: formatLotId(orderId, lot.sequence) }));
    const lotIdMap = new Map<string, string>();
    (order.lots ?? []).forEach((lot, index) => {
      lotIdMap.set(lot.lotId, lots[index].lotId);
      lotIdMap.set(formatLotId(legacyOrderId ?? order.orderId, lot.sequence), lots[index].lotId);
    });
    return {
      order,
      orderId,
      legacyOrderId,
      lots,
      lotIdMap,
      dispatches: (order.dispatches ?? []).map((dispatch) => ({
        ...dispatch,
        lotId: dispatch.lotId ? lotIdMap.get(dispatch.lotId) ?? dispatch.lotId : null,
      })),
    };
  });
  const targetIds = plans.map((plan) => plan.orderId);
  if (new Set(targetIds).size !== targetIds.length) {
    throw new Error("Project IDs cannot be migrated because the year/sequence format produces duplicates.");
  }
  const occupiedTargets = await getOrders(db)
    .find({ orderId: { $in: targetIds } }, { projection: { _id: 1, orderId: 1 } })
    .toArray();
  if (occupiedTargets.some((order) => !projectIds.has(order._id))) {
    throw new Error("Project IDs cannot be migrated because a target ID is already used by a non-project order.");
  }

  const migrationToken = randomUUID();
  await getOrders(db).bulkWrite(plans.map((plan, index) => ({
    updateOne: {
      filter: { _id: plan.order._id },
      update: {
        $set: {
          orderId: `__project_id_migration_${migrationToken}_${index}`,
          legacyOrderId: plan.legacyOrderId,
        },
      },
    },
  })));

  for (const plan of plans) {
    const lotUpdates = [...plan.lotIdMap].filter(([oldLotId, newLotId]) => oldLotId !== newLotId);
    await Promise.all([
      ...lotUpdates.map(([oldLotId, newLotId]) =>
        getOrderWindows(db).updateMany(
          { orderRecordId: plan.order._id, lotId: oldLotId },
          { $set: { lotId: newLotId } },
        ),
      ),
      getOrderPaymentFlags(db).updateMany(
        { orderRecordId: plan.order._id },
        { $set: { orderId: plan.orderId } },
      ),
      getOrderGrievances(db).updateMany(
        { orderRecordId: plan.order._id },
        { $set: { orderId: plan.orderId } },
      ),
      getQuotationRateSubmissions(db).updateMany(
        { orderRecordId: plan.order._id },
        { $set: { orderId: plan.orderId } },
      ),
    ]);
  }

  await getOrders(db).bulkWrite(plans.map((plan) => ({
    updateOne: {
      filter: { _id: plan.order._id },
      update: { $set: { orderId: plan.orderId, lots: plan.lots, dispatches: plan.dispatches } },
    },
  })));

  await counters.updateOne({ _id: migrationId }, { $set: { value: 1, updatedAt: now } }, { upsert: true });
  logger.info({ migratedProjectOrders: plans.length }, "Migrated project, lot, and related IDs to the year/sequence format");
}

async function migrateRetailIdentifiers(db: Db, now: Date): Promise<void> {
  const counters = getCounters(db);
  const migrationId = "retailIdentifierFormatV1";
  if ((await counters.findOne({ _id: migrationId }))?.value === 1) return;

  const retailOrders = await getOrders(db)
    .find({ clientType: "Retail" })
    .sort({ createdAt: 1, sequenceNo: 1, _id: 1 })
    .toArray();
  if (retailOrders.length === 0) {
    await counters.updateOne({ _id: migrationId }, { $set: { value: 1, updatedAt: now } }, { upsert: true });
    return;
  }

  const retailIds = new Set(retailOrders.map((order) => order._id));
  const plans = retailOrders.map((order) => {
    const orderId = formatRetailOrderId(order.createdAt, order.sequenceNo);
    const legacyOrderId = order.orderId === orderId || order.orderId.startsWith("__retail_id_migration_")
      ? order.legacyOrderId ?? null
      : order.orderId;
    return { order, orderId, legacyOrderId };
  });
  const targetIds = plans.map((plan) => plan.orderId);
  if (new Set(targetIds).size !== targetIds.length) {
    throw new Error("Retail IDs cannot be migrated because the year/sequence format produces duplicates.");
  }
  const occupiedTargets = await getOrders(db)
    .find({ orderId: { $in: targetIds } }, { projection: { _id: 1 } })
    .toArray();
  if (occupiedTargets.some((order) => !retailIds.has(order._id))) {
    throw new Error("Retail IDs cannot be migrated because a target ID is already used by another order.");
  }

  const migrationToken = randomUUID();
  await getOrders(db).bulkWrite(plans.map((plan, index) => ({
    updateOne: {
      filter: { _id: plan.order._id },
      update: {
        $set: {
          orderId: `__retail_id_migration_${migrationToken}_${index}`,
          legacyOrderId: plan.legacyOrderId,
        },
      },
    },
  })));
  for (const plan of plans) {
    await Promise.all([
      getOrderPaymentFlags(db).updateMany({ orderRecordId: plan.order._id }, { $set: { orderId: plan.orderId } }),
      getOrderGrievances(db).updateMany({ orderRecordId: plan.order._id }, { $set: { orderId: plan.orderId } }),
      getQuotationRateSubmissions(db).updateMany({ orderRecordId: plan.order._id }, { $set: { orderId: plan.orderId } }),
    ]);
  }
  await getOrders(db).bulkWrite(plans.map((plan) => ({
    updateOne: {
      filter: { _id: plan.order._id },
      update: { $set: { orderId: plan.orderId } },
    },
  })));

  await counters.updateOne({ _id: migrationId }, { $set: { value: 1, updatedAt: now } }, { upsert: true });
  logger.info({ migratedRetailOrders: plans.length }, "Migrated retail IDs to the year/sequence format");
}

export async function initializeMongo(): Promise<void> {
  const db = await getMongoDb();
  const users = getUsers(db);
  const roles = getRoles(db);
  const chatConversations = getChatConversations(db);
  const chatGroups = getChatGroups(db);
  const chatMessages = getChatMessages(db);
  const clients = getClients(db);
  const locations = getOrderLocations(db);
  const orders = getOrders(db);
  const orderWindows = getOrderWindows(db);
  const qrPrintJobs = getQrPrintJobs(db);
  const qrStickerSettingsAudit = getQrStickerSettingsAudit(db);
  const truckDispatchLots = getTruckDispatchLots(db);
  const dispatchScanEvents = getDispatchScanEvents(db);
  const dispatchIdleSettings = getDispatchIdleSettings(db);
  const dispatchLotNumberAudits = getDispatchLotNumberAudits(db);
  const glassTrackingOrders = getGlassTrackingOrders(db);
  const glassTrackingWorkbookImports = getGlassTrackingWorkbookImports(db);
  const orderPayments = getOrderPayments(db);
  const paymentFlags = getOrderPaymentFlags(db);
  const orderDocumentMetadata = getOrderDocumentMetadata(db);
  const orderActivity = getOrderActivity(db);
  const windowProfiles = getWindowProfiles(db);
  const quotations = getQuotations(db);
  const appNotifications = getAppNotifications(db);
  const pushSubscriptions = getPushSubscriptions(db);
  const quotationRateSubmissions = getQuotationRateSubmissions(db);
  const measurementRecords = getMeasurementRecords(db);
  const measurementReferences = getMeasurementReferences(db);

  const measurementReferencesExists = await db
    .listCollections({ name: "measurement_references" }, { nameOnly: true })
    .hasNext();
  if (measurementReferencesExists) {
    await measurementReferences.updateMany(
      { kind: { $exists: false } },
      { $set: { kind: "custom" } },
    );
    const measurementReferenceIndexes = await measurementReferences.indexes();
    if (measurementReferenceIndexes.some((index) => index.name === "measurement_reference_name_unique")) {
      await measurementReferences.dropIndex("measurement_reference_name_unique");
    }
  }

  await Promise.all([
    users.createIndex({ usernameLower: 1 }, { unique: true, name: "username_unique" }),
    roles.createIndex({ nameLower: 1 }, { unique: true, name: "role_name_unique" }),
    chatConversations.createIndex(
      { participantIds: 1, updatedAt: -1 },
      { name: "chat_conversations_by_member" },
    ),
    chatGroups.createIndex(
      { memberIds: 1, updatedAt: -1 },
      { name: "chat_groups_by_member" },
    ),
    chatGroups.createIndex(
      { nameLower: 1 },
      {
        unique: true,
        name: "chat_group_name_unique",
        partialFilterExpression: { deletedAt: null },
      },
    ),
    chatMessages.createIndex(
      { conversationId: 1, createdAt: 1 },
      { name: "chat_messages_by_conversation" },
    ),
    clients.createIndex({ prefixUpper: 1 }, { unique: true, name: "client_prefix_unique" }),
    clients.createIndex({ nameLower: 1 }, { name: "clients_by_name" }),
    locations.createIndex({ codeUpper: 1 }, { unique: true, name: "location_code_unique" }),
    orders.createIndex({ orderId: 1 }, { unique: true, name: "order_id_unique" }),
    orders.createIndex({ legacyOrderId: 1 }, { name: "orders_by_legacy_id" }),
    orders.createIndex({ quotationId: 1 }, { name: "orders_by_quotation" }),
    orders.createIndex({ "lots.lotId": 1 }, { name: "orders_by_lot_id" }),
    orders.createIndex({ sequenceNo: 1 }, { unique: true, name: "order_sequence_unique" }),
    orders.createIndex({ clientId: 1, createdAt: -1 }, { name: "orders_by_client_date" }),
    orders.createIndex({ status: 1, createdAt: -1 }, { name: "orders_by_status_date" }),
    orders.createIndex({ locationCode: 1, createdAt: -1 }, { name: "orders_by_location_date" }),
    orders.createIndex({ createdAt: -1 }, { name: "orders_by_created_date" }),
    orderWindows.createIndex({ orderRecordId: 1, windowNo: 1 }, { unique: true, partialFilterExpression: { archivedAt: null }, name: "active_window_no_unique" }),
    orderWindows.createIndex({ orderRecordId: 1, updatedAt: -1 }, { name: "windows_by_order" }),
    qrPrintJobs.createIndex({ orderRecordId: 1, createdAt: -1 }, { name: "qr_print_jobs_by_order" }),
    qrPrintJobs.createIndex(
      { pieceIds: 1 },
      { unique: true, partialFilterExpression: { state: "requested" }, name: "qr_print_job_active_piece_unique" },
    ),
    qrStickerSettingsAudit.createIndex({ createdAt: -1 }, { name: "qr_sticker_settings_audit_by_date" }),
    truckDispatchLots.createIndex({ status: 1 }, { unique: true, partialFilterExpression: { status: "active" }, name: "one_active_truck_dispatch_lot" }),
    truckDispatchLots.createIndex({ lotNumberKey: 1 }, { unique: true, partialFilterExpression: { lotNumberKey: { $type: "string" } }, name: "truck_dispatch_lot_number_unique" }),
    truckDispatchLots.createIndex({ lastScanAt: -1 }, { name: "truck_dispatch_lots_by_recent_scan" }),
    dispatchScanEvents.createIndex({ scannedAt: -1 }, { name: "dispatch_scan_events_by_date" }),
    dispatchScanEvents.createIndex({ orderRecordId: 1, scannedAt: -1 }, { name: "dispatch_scan_events_by_order_date" }),
    dispatchScanEvents.createIndex({ lotId: 1, scannedAt: -1 }, { name: "dispatch_scan_events_by_lot_date" }),
    dispatchLotNumberAudits.createIndex({ lotId: 1, changedAt: -1 }, { name: "dispatch_lot_number_audit_by_lot" }),
    glassTrackingOrders.createIndex({ orderRecordId: 1 }, { unique: true, name: "glass_tracking_order_unique" }),
    glassTrackingWorkbookImports.createIndex({ uploadedAt: -1 }, { name: "glass_tracking_imports_by_date" }),
    orderPayments.createIndex({ orderRecordId: 1, createdAt: -1 }, { name: "payments_by_order" }),
    paymentFlags.createIndex({ orderRecordId: 1, flaggedAt: -1 }, { name: "payment_flags_by_order_date" }),
    paymentFlags.createIndex({ status: 1, flaggedAt: -1 }, { name: "payment_flags_by_status_date" }),
    paymentFlags.createIndex({ createdAt: -1, _id: 1 }, { name: "payment_flags_by_created_date" }),
    paymentFlags.createIndex({ orderRecordId: 1, createdAt: -1, _id: 1 }, { name: "payment_flags_by_order_created_date" }),
    orderDocumentMetadata.createIndex({ orderRecordId: 1, uploadedAt: -1 }, { name: "documents_by_order" }),
    getConfirmationRecords(db).createIndex({ confirmationId: 1 }, { unique: true, name: "confirmation_record_id_unique" }),
    getConfirmationRecords(db).createIndex({ orderRecordId: 1, updatedAt: -1 }, { name: "confirmation_records_by_order" }),
    orderActivity.createIndex({ orderRecordId: 1, createdAt: -1 }, { name: "activity_by_order" }),
    windowProfiles.createIndex(
      { codeUpper: 1 },
      {
        unique: true,
        name: "active_window_profile_code_unique",
        partialFilterExpression: { archivedAt: null },
      },
    ),
    windowProfiles.createIndex({ nameLower: 1 }, { name: "window_profiles_by_name" }),
    quotations.createIndex({ quoteNo: 1 }, { unique: true, name: "quotation_number_unique" }),
    quotations.createIndex({ updatedAt: -1 }, { name: "quotations_by_updated_at" }),
    quotations.createIndex({ clientId: 1, updatedAt: -1 }, { name: "quotations_by_client" }),
    quotations.createIndex({ status: 1, approvalApproverId: 1, approvalSubmittedAt: -1 }, { name: "quotation_approval_queue" }),
    getInstallations(db).createIndex(
      { scheduledDate: 1, installationStatus: 1 },
      { name: "installations_by_scheduled_date" },
    ),
    getInstallations(db).createIndex(
      { shareToken: 1 },
      {
        unique: true,
        name: "installation_share_token_unique",
        partialFilterExpression: { shareToken: { $type: "string" } },
      },
    ),
    appNotifications.createIndex({ userId: 1, createdAt: -1 }, { name: "notifications_by_user_date" }),
    appNotifications.createIndex({ userId: 1, readAt: 1 }, { name: "notifications_by_user_read_state" }),
    pushSubscriptions.createIndex({ userId: 1, updatedAt: -1 }, { name: "push_subscriptions_by_user" }),
    measurementReferences.createIndex(
      { kind: 1, nameLower: 1 },
      { unique: true, name: "measurement_reference_kind_name_unique" },
    ),
    measurementRecords.createIndex(
      { sheetId: 1 },
      {
        unique: true,
        name: "measurement_sheet_id_unique",
        partialFilterExpression: { sheetId: { $type: "string" } },
      },
    ),
    measurementRecords.createIndex({ updatedAt: -1 }, { name: "measurement_records_by_updated_at" }),
    getMeasurementVersions(db).createIndex(
      { uploadedAt: -1 },
      { name: "measurement_versions_by_upload_date" },
    ),
    quotationRateSubmissions.createIndex(
      { measurementRecordId: 1 },
      {
        unique: true,
        name: "rate_request_measurement_sheet_unique",
        partialFilterExpression: { measurementRecordId: { $type: "string" } },
      },
    ),
    quotationRateSubmissions.createIndex(
      { status: 1, createdAt: -1 },
      { name: "rate_requests_by_status_date" },
    ),
  ]);

  const now = new Date();

  await getOrderDocumentCategories(db).updateOne(
    { _id: "confirmation" },
    {
      $setOnInsert: {
        label: "Confirmation / Purchase Order",
        labelNormalized: "confirmation / purchase order",
        requiredModule: "order-hub",
        createdAt: now,
        updatedAt: now,
      },
    },
    { upsert: true },
  );

  const profileRates = new Map(
    (await windowProfiles.find({}).toArray()).map((profile) => [
      profile._id,
      profile.ratePerSqFt,
    ]),
  );
  const savedQuotations = await quotations.find({ archivedAt: null }).toArray();
  for (const quotation of savedQuotations) {
    let changed = quotation.requiresRateApproval === undefined;
    const items = quotation.items.map((item) => {
      if (
        item.catalogueRatePerSqFt !== undefined &&
        item.rateOverridden !== undefined
      ) {
        return item;
      }
      changed = true;
      const catalogueRatePerSqFt =
        item.catalogueRatePerSqFt ??
        profileRates.get(item.profileId) ??
        item.ratePerSqFt;
      return {
        ...item,
        catalogueRatePerSqFt,
        rateOverridden:
          Math.abs(item.ratePerSqFt - catalogueRatePerSqFt) > 0.005,
      };
    });
    if (changed) {
      await quotations.updateOne(
        { _id: quotation._id },
        {
          $set: {
            items,
            requiresRateApproval: items.some((item) => item.rateOverridden),
            approvalHistory: quotation.approvalHistory ?? [],
          },
        },
      );
    }
  }
  if (process.env.NODE_ENV === "production") {
    if ((await users.countDocuments()) === 0) {
      throw new Error(
        "No Master Admin exists. Provision the first Master Admin before starting production.",
      );
    }
  }

  await migrateQuotationDocumentIds(db, now);
  await migrateQuotationRateRequestIds(db, now);
  await migrateQuotationRateRequestIdsToRr(db, now);
  await migrateQuotationOrderIds(db, now);
  await migrateOrderIds(db, now);
  await migrateProjectIdentifiers(db, now);
  await migrateRetailIdentifiers(db, now);
  await migrateMeasurementSheetIds(db, now);
  await migrateMeasurementSheetIdsToFullYear(db, now);
  await migrateMeasurementSheetIdsToCompactFormat(db, now);

  logger.info({ database: db.databaseName }, "Connected to MongoDB");
}