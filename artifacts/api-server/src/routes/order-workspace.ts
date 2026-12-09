import { randomUUID } from "node:crypto";
import { hasApplicableShutters, isWindowReadyForProduction } from "../lib/window-readiness";
import { readFile } from "node:fs/promises";
import { ObjectId, type Filter } from "mongodb";
import { Router as ExpressRouter, type RequestHandler } from "express";
import {
  ExportBalancePaymentHistoryQueryParams,
  ExportBalancePaymentHistoryResponse,
  AddPaymentFlagFollowUpBody, AddPaymentFlagFollowUpParams, AddPaymentFlagFollowUpResponse,
  ArchiveOrderDocumentParams, DeleteExtractedOrderWindowsParams, DeleteOrderWindowParams,
  BounceOrderPaymentBody, BounceOrderPaymentParams, BounceOrderPaymentResponse,
  CreateOrderDocumentCategoryBody, CreateOrderDocumentCategoryResponse,
  CreateOrderPaymentFlagBody, CreateOrderPaymentFlagParams, CreateOrderPaymentFlagResponse,
  CreateOrderWindowBody, CreateOrderWindowParams, CreateOrderWindowResponse, DownloadOrderDocumentParams,
  UpdateClientConfirmationDecisionBody, UpdateClientConfirmationDecisionParams, UpdateClientConfirmationDecisionResponse,
  DeleteOrderDocumentCategoryParams,
  DeleteGlassTrackingParams,
  GetBalancePaymentRegisterResponse,
  GetBalancePaymentTransactionsParams,
  GetBalancePaymentTransactionsResponse,
  GetGlassTrackingResponse,
  ImportGlassOrderWorkbookParams, ImportGlassOrderWorkbookResponse,
  ListConfirmationRecordLinkOptionsResponse,
  MarkAllOrderWindowsReadyParams, MarkAllOrderWindowsReadyResponse,
  GetPaymentOverviewResponse,
  GetPurchaseOrderRegisterResponse,
  ListOrderDocumentCategoriesResponse,
  ListOrderActivityParams, ListOrderActivityResponse, ListOrderDocumentsParams, ListOrderDocumentsResponse,
  ListOrderPaymentFlagsParams, ListOrderPaymentFlagsResponse, ListOrderPaymentsParams, ListOrderPaymentsResponse, ListOrderWindowsParams, ListOrderWindowsResponse,
  ListOrderRefundsParams, ListOrderRefundsResponse,
  ListPaymentFlagsResponse, RemovePaymentFlagParams, RemovePaymentFlagResponse,
  OpenPaymentReminderParams,
  RecordOrderPaymentBody, RecordOrderPaymentParams, RecordOrderPaymentResponse, UpdateOrderWindowBody,
  RecordOrderRefundBody, RecordOrderRefundParams, RecordOrderRefundResponse,
  ResolvePaymentFlagBody, ResolvePaymentFlagParams, ResolvePaymentFlagResponse,
  PreviewGlassOrderWorkbookParams, PreviewGlassOrderWorkbookResponse,
  ReplaceOrderDocumentParams, ReplaceOrderDocumentResponse,
  UpdateGlassTrackingQuantitiesBody, UpdateGlassTrackingQuantitiesParams, UpdateGlassTrackingQuantitiesResponse,
  UpdateGlassTrackingBody, UpdateGlassTrackingParams, UpdateGlassTrackingResponse,
  UpdateOrderDocumentCategoryBody, UpdateOrderDocumentCategoryParams, UpdateOrderDocumentCategoryResponse,
  UpdateOrderWindowParams, UpdateOrderWindowResponse, UpdatePaymentFlagBody, UpdatePaymentFlagParams, UpdatePaymentFlagResponse, VoidOrderPaymentBody, VoidOrderPaymentParams, VoidOrderPaymentResponse,
  UpdateConfirmationRecordLinkBody, UpdateConfirmationRecordLinkParams, UpdateConfirmationRecordLinkResponse,
  UpdateConfirmationRecordBody, UpdateConfirmationRecordParams, UpdateConfirmationRecordResponse,
  DeleteConfirmationRecordParams, DeleteConfirmationRecordResponse,
  DeleteConfirmationRecordVersionParams, DeleteConfirmationRecordVersionResponse,
  UploadOrderDocumentParams, UploadOrderDocumentResponse, UploadQuotationConfirmationDocumentParams,
  UploadQuotationConfirmationDocumentResponse,
} from "@workspace/api-zod";
import {
  getMongoDb, getOrderActivity, getOrderDocumentCategories, getOrderDocumentMetadata, getConfirmationRecords, getCounters, getQuotations, getMeasurementRecords, getMeasurementVersions, getOrderDocumentsBucket, getOrderPaymentFlags, getOrderPayments, getDispatchScanEvents,
  getOrderRefunds, getOrders, getOrderWindows, getGlassTrackingOrders, getGlassTrackingWorkbookImports, getQuotationRateSubmissions, getPublicUser, getUsers, type DocumentCategory, type MeasurementRecordDocument, type OrderDocument, type OrderWindowDocument, type OrderWindowPieceDocument,
  getQrPrintJobs, getQrStickerSettings, getQrStickerSettingsAudit, type QrPrintJobDocument, type QrPrintJobPieceDocument,
  type ConfirmationRecordDocument, type ConfirmationRecordRevision,
  type GlassTrackingItemDocument, type GlassTrackingOrderDocument, type OrderPaymentDocument,
  type OrderPaymentFlagDocument, type PaymentFlagActionDocument, type OrderRefundDocument,
} from "../lib/mongo";
import {
  normalizeDocumentCategoryName,
  orderDocumentCategoryResponse,
} from "../lib/order-document-categories";
import {
  removeProjectUpload,
  resolveProjectUploadPath,
  storeProjectUpload,
} from "../lib/project-upload-storage";
import { parseGlassOrderWorkbook, type GlassWorkbookColumnMapping, type ParsedGlassWorkbookSection } from "../lib/glass-order-workbook";
import { createWindowListTemplate, parseWindowListPdf, parseWindowListWorkbook } from "../lib/window-list-import";
import { formatProjectPieceId, matchesProjectPieceId } from "../lib/order-identifiers";
import { extractConfirmationInfo } from "../lib/confirmation-extraction";
import {
  createWindowPieces,
  DEFAULT_QR_STICKER_SETTINGS,
  isPiecePrinted,
  pieceDisplayId,
  pieceQrPayload,
  QR_STICKER_SETTINGS_ID,
  reconcileWindowPieceCounts,
  validateQrStickerSettings,
} from "../lib/order-qr-printing";

const router = ExpressRouter();
const MAX_FILE = 10 * 1024 * 1024;
const MAX_WINDOW_IMPORT_ROWS = 500;
const MAX_FILE_MESSAGE = "Document must be 10 MiB or smaller.";
const mimeByExt: Record<string, string[]> = { pdf: ["application/pdf"], png: ["image/png"], jpg: ["image/jpeg"], jpeg: ["image/jpeg"], webp: ["image/webp"], docx: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"], xlsx: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"], xlsm: ["application/vnd.ms-excel.sheet.macroEnabled.12"], xls: ["application/vnd.ms-excel"], csv: ["text/csv"] };
type UserContext = { id: string; name: string; permissions: Record<string, string>; masterAdmin: boolean };

async function context(req: Parameters<RequestHandler>[0], res: Parameters<RequestHandler>[1], module?: string, edit = false): Promise<UserContext | null> {
  const db = await getMongoDb();
  const id = req.session.userId;
  const user = id ? await getUsers(db).findOne({ _id: id, status: "active" }) : null;
  if (!user) { res.status(401).json({ error: "Sign in to continue." }); return null; }
  const pub = await getPublicUser(user, db);
  if (!["view", "edit"].includes(pub.permissions["order-hub"] ?? "none")) { res.status(403).json({ error: "Client and order access is required." }); return null; }
  if (module && !(pub.roleId === "master-admin" || pub.permissions[module] === "edit" || (!edit && pub.permissions[module] === "view"))) { res.status(403).json({ error: `${module} access is required.` }); return null; }
  return { id: user._id, name: user.name, permissions: pub.permissions, masterAdmin: pub.roleId === "master-admin" };
}

function confirmationRevisionHistory(record: ConfirmationRecordDocument): ConfirmationRecordRevision[] {
  const history = new Map<number, ConfirmationRecordRevision>(
    (record.versionHistory ?? []).map((revision) => [revision.versionNumber, { ...revision }]),
  );
  for (const [kind, versions] of [["pdf", record.pdfVersions], ["excel", record.excelVersions]] as const) {
    versions.forEach((file, index) => {
      const versionNumber = file.versionNumber ?? index + 1;
      const previous = history.get(versionNumber);
      history.set(versionNumber, {
        versionNumber,
        reason: previous?.reason || file.reason || "Existing version",
        createdAt: previous?.createdAt ?? file.uploadedAt,
        uploadedBy: previous?.uploadedBy || file.uploadedBy,
        ...(previous?.pdfFilename ? { pdfFilename: previous.pdfFilename } : {}),
        ...(previous?.excelFilename ? { excelFilename: previous.excelFilename } : {}),
        ...(kind === "pdf" ? { pdfFilename: file.filename } : { excelFilename: file.filename }),
        ...(previous?.deletedAt ? { deletedAt: previous.deletedAt } : {}),
        ...(previous?.deletedBy ? { deletedBy: previous.deletedBy } : {}),
      });
    });
  }
  return [...history.values()].sort((a, b) => a.versionNumber - b.versionNumber);
}

function confirmationRevisionIsDeleted(record: ConfirmationRecordDocument, versionNumber: number): boolean {
  return confirmationRevisionHistory(record).some((revision) => revision.versionNumber === versionNumber && Boolean(revision.deletedAt));
}

function latestConfirmationRevisionNumber(record: ConfirmationRecordDocument): number {
  return Math.max(0, ...confirmationRevisionHistory(record).map((revision) => revision.versionNumber));
}

function latestActiveConfirmationRevisionNumber(record: ConfirmationRecordDocument): number {
  return Math.max(0, ...confirmationRevisionHistory(record)
    .filter((revision) => !revision.deletedAt)
    .map((revision) => revision.versionNumber));
}

async function preserveConfirmationFilesInOrder(
  db: Awaited<ReturnType<typeof getMongoDb>>,
  record: ConfirmationRecordDocument,
  orderRecordId: string,
  actorId: string,
  onlyVersionNumber?: number,
): Promise<number> {
  const orderDocuments = getOrderDocumentMetadata(db);
  const latestActiveExcelVersion = Math.max(
    0,
    ...record.excelVersions
      .map((file, index) => file.versionNumber ?? index + 1)
      .filter((versionNumber) => !confirmationRevisionIsDeleted(record, versionNumber)),
  );
  let preserved = 0;
  for (const [kind, versions] of [["pdf", record.pdfVersions], ["excel", record.excelVersions]] as const) {
    for (const [index, file] of versions.entries()) {
      const versionNumber = file.versionNumber ?? index + 1;
      if (onlyVersionNumber !== undefined && versionNumber !== onlyVersionNumber) continue;
      const storagePath = resolveProjectUploadPath(file.storagePath);
      if (!storagePath) throw new Error(`The saved ${kind.toUpperCase()} for v${versionNumber} is unavailable.`);
      const existing = await orderDocuments.findOne({
        orderRecordId,
        confirmationRecordId: record._id,
        confirmationFileKind: kind,
        confirmationVersion: versionNumber,
        archivedAt: { $exists: false },
      } as any);
      let confirmationInfo = existing?.confirmationInfo ?? null;
      if (kind === "excel" && versionNumber === latestActiveExcelVersion) {
        const storedInfoMatchesVersion = record.excelConfirmationVersion === versionNumber
          || (record.excelConfirmationVersion == null && Boolean(record.excelConfirmationInfo));
        confirmationInfo = storedInfoMatchesVersion ? record.excelConfirmationInfo ?? null : null;
        if (!confirmationInfo) {
          confirmationInfo = await extractConfirmationInfo(await readFile(storagePath), file.filename);
          await getConfirmationRecords(db).updateOne(
            { _id: record._id },
            { $set: { excelConfirmationInfo: confirmationInfo, excelConfirmationVersion: versionNumber, updatedAt: new Date() } },
          );
        }
      }
      const values = {
        filename: file.filename,
        category: "confirmation",
        confirmationFileKind: kind,
        confirmationVersion: versionNumber,
        contentType: file.contentType,
        sizeBytes: file.sizeBytes,
        storagePath: file.storagePath,
        uploadedBy: existing?.uploadedBy || file.uploadedBy || actorId,
        uploadedAt: existing?.uploadedAt ?? file.uploadedAt,
        confirmationInfo,
      };
      if (existing) await orderDocuments.updateOne({ _id: existing._id }, { $set: values } as any);
      else await orderDocuments.insertOne({
        _id: randomUUID(),
        orderRecordId,
        quotationRequestId: null,
        confirmationRecordId: record._id,
        ...values,
        gridFsId: null,
      } as any);
      preserved += 1;
    }
  }
  return preserved;
}
function hasModuleEdit(actor: UserContext, module: string) {
  return actor.masterAdmin || actor.permissions[module] === "edit";
}
function requireModuleEdit(actor: UserContext, res: Parameters<RequestHandler>[1], module: string) {
  if (hasModuleEdit(actor, module)) return true;
  res.status(403).json({ error: `${module} editing access is required.` });
  return false;
}
async function orderExists(id: string, res: Parameters<RequestHandler>[1]) {
  const order = await getOrders(await getMongoDb()).findOne({ _id: id });
  if (!order) { res.status(404).json({ error: "Order not found." }); return null; }
  return order;
}
async function event(orderRecordId: string, actor: UserContext, action: string, summary: string) {
  await getOrderActivity(await getMongoDb()).insertOne({ _id: randomUUID(), orderRecordId, actorId: actor.id, actorName: actor.name, action, summary, createdAt: new Date() });
}
function windowPieces(w: OrderWindowDocument): OrderWindowPieceDocument[] {
  const pieces = w.pieces ? [...w.pieces] : createWindowPieces(w, true);
  return w.lotId ? pieces.map((piece) => ({
    ...piece,
    id: formatProjectPieceId(w.lotId!, w.windowNo, piece.kind, piece.pieceNo),
  })) : pieces;
}
const windowResponse = (w: OrderWindowDocument, order?: OrderDocument, pieceCountWarning: string | null = null) => ({
  id: w._id, orderRecordId: w.orderRecordId, windowNo: w.windowNo, widthMm: w.widthMm, heightMm: w.heightMm,
  windowType: w.windowType, location: w.location ?? null, glassType: w.glassType ?? null, meshType: w.meshType ?? null,
  source: w.source ?? "legacy",
  sourceFilename: w.sourceFilename ?? null, importedDetails: w.importedDetails ?? null,
  trackCount: w.trackCount ?? null,
  frameCount: w.frameCount ?? 1, glassShutterCount: w.glassShutterCount ?? null,
  glassShutterReadyCount: w.glassShutterReadyCount ?? null, meshShutterCount: w.meshShutterCount ?? null,
  meshShutterReadyCount: w.meshShutterReadyCount ?? null,
  pieces: windowPieces(w).map((piece) => ({
    ...piece,
    displayId: order ? pieceDisplayId(order, w, piece) : piece.id,
    dispatchStatus: piece.dispatchStatus ?? "pending",
    dispatchLotId: piece.dispatchLotId ?? null,
    dispatchedAt: piece.dispatchedAt?.toISOString() ?? null,
    dispatchedBy: piece.dispatchedBy ?? null,
    qrPrint: (() => {
      const { lastPrintJobId: _lastPrintJobId, ...state } = piece.qrPrint ?? {
        status: "printed" as const, printCount: 0, firstPrintedAt: null, lastPrintedAt: null, lastPrintedBy: null,
      };
      return state;
    })(),
  })),
  lotId: w.lotId ?? null, frameStatus: w.frameStatus, shutterStatus: w.shutterStatus,
  glassStatus: w.glassStatus, pendingReason: w.pendingReason, sqFt: w.sqFt,
  pieceCountWarning,
  createdAt: w.createdAt.toISOString(), updatedAt: w.updatedAt.toISOString(),
});
const paymentResponse = (p: any) => ({
  ...p,
  id: p._id,
  paidAt: p.paidAt.toISOString(),
  bouncedAt: p.bouncedAt?.toISOString().slice(0, 10) ?? null,
  bounceReason: p.bounceReason ?? null,
  bouncedBy: p.bouncedBy ?? null,
  createdAt: p.createdAt.toISOString(),
});
const refundResponse = (refund: OrderRefundDocument) => ({
  id: refund._id,
  orderRecordId: refund.orderRecordId,
  amount: refund.amount,
  refundDate: refund.refundDate.toISOString().slice(0, 10),
  notes: refund.notes,
  createdBy: refund.createdBy,
  createdAt: refund.createdAt.toISOString(),
});
const paymentProgress = (orderValue: number | null | undefined, receipts: number, refunds: number) => {
  const paid = receipts - refunds;
  return {
    orderValue: orderValue ?? null,
    paid,
    balance: orderValue == null ? null : orderValue - paid,
    percentage: orderValue == null || orderValue === 0 ? 0 : (paid / orderValue) * 100,
  };
};
async function getPaymentProgressMap(db: Awaited<ReturnType<typeof getMongoDb>>, ordersById: Map<string, OrderDocument>) {
  const ids = [...ordersById.keys()];
  if (ids.length === 0) return new Map();
  const [paymentTotals, refundTotals] = await Promise.all([
    getOrderPayments(db).aggregate<{ _id: string; total: number }>([
      { $match: { orderRecordId: { $in: ids }, status: "received" } },
      { $group: { _id: "$orderRecordId", total: { $sum: "$amount" } } },
    ]).toArray(),
    getOrderRefunds(db).aggregate<{ _id: string; total: number }>([
      { $match: { orderRecordId: { $in: ids } } },
      { $group: { _id: "$orderRecordId", total: { $sum: "$amount" } } },
    ]).toArray(),
  ]);
  const paidReceiptsByOrder = new Map(paymentTotals.map((row) => [row._id, Number(row.total) || 0]));
  const refundsByOrder = new Map(refundTotals.map((row) => [row._id, Number(row.total) || 0]));
  return new Map(ids.map((id) => [
    id,
    paymentProgress(ordersById.get(id)?.orderValue, paidReceiptsByOrder.get(id) ?? 0, refundsByOrder.get(id) ?? 0),
  ]));
}
const isSamplePaymentFlag = (flag: OrderPaymentFlagDocument) =>
  flag._id.startsWith("sample-payment-flag-") ||
  flag.flaggedById === "sample-data" ||
  flag.flaggedBy.trim().toLowerCase() === "sample data";
const safeFlagActorName = (actorId: string, actorName: string, isSample: boolean) =>
  isSample || actorId === "sample-data" || actorName.trim().toLowerCase() === "sample data"
    ? "System"
    : actorName.trim() || "System";
const paymentFlagResponse = (flag: OrderPaymentFlagDocument, progress: ReturnType<typeof paymentProgress>) => {
  const isSample = isSamplePaymentFlag(flag);
  return ({
  id: flag._id,
  orderRecordId: flag.orderRecordId,
  orderId: flag.orderId,
  clientName: flag.clientName,
  locationName: flag.locationName,
  paymentProgress: progress,
  flagType: flag.flagType,
  remarks: isSample ? "" : flag.remarks,
  flaggedAmount: flag.flaggedAmount,
  flaggedAt: flag.flaggedAt.toISOString(),
  flaggedById: flag.flaggedById,
  flaggedBy: safeFlagActorName(flag.flaggedById, flag.flaggedBy, isSample),
  bounceReason: flag.bounceReason,
  bouncedAmount: flag.bouncedAmount,
  bankCharges: flag.bankCharges,
  followUpCount: flag.followUpCount,
  lastFollowUpDate: flag.lastFollowUpDate?.toISOString().slice(0, 10) ?? null,
  followUpNotes: isSample ? null : flag.followUpNotes,
  status: flag.status,
  resolutionDate: flag.resolutionDate?.toISOString().slice(0, 10) ?? null,
  resolutionNotes: isSample ? null : flag.resolutionNotes,
  removedAt: flag.removedAt?.toISOString() ?? null,
  removedBy: flag.removedBy,
  actions: flag.actions.map((action) => ({
    ...action,
    actorName: safeFlagActorName(action.actorId, action.actorName, isSample),
    occurredAt: (action.action === "created" ? flag.createdAt : action.occurredAt).toISOString(),
    summary: isSample || action.action === "created" ? "" : action.summary,
  })),
  createdAt: flag.createdAt.toISOString(),
  updatedAt: flag.updatedAt.toISOString(),
  });
};
const parseDateOnly = (value: string | Date): Date | null => {
  const dateText = value instanceof Date
    ? Number.isNaN(value.getTime()) ? "" : value.toISOString().slice(0, 10)
    : value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText)) return null;
  const parsed = new Date(`${dateText}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== dateText ? null : parsed;
};
const withIstCalendarDate = (value: string | Date, time: Date): Date | null => {
  const calendarDate = parseDateOnly(value);
  if (!calendarDate) return null;
  const timeParts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(time).map(({ type, value: part }) => [type, part]));
  const timestamp = Date.UTC(
    calendarDate.getUTCFullYear(),
    calendarDate.getUTCMonth(),
    calendarDate.getUTCDate(),
    Number(timeParts.hour),
    Number(timeParts.minute),
    Number(timeParts.second),
    time.getUTCMilliseconds(),
  ) - (5 * 60 + 30) * 60_000;
  return new Date(timestamp);
};
const docResponse = (d: any) => ({ id: d._id, orderRecordId: d.orderRecordId, quotationRequestId: d.quotationRequestId ?? null, filename: d.filename, category: d.category, contentType: d.contentType, sizeBytes: d.sizeBytes, uploadedBy: d.uploadedBy, uploadedAt: d.uploadedAt.toISOString(), confirmationInfo: d.confirmationInfo ?? null });
const activityResponse = (a: any) => ({ ...a, id: a._id, createdAt: a.createdAt.toISOString() });
const gridFsOptions = (contentType: string, orderRecordId: string, category: string) => ({ contentType, metadata: { orderRecordId, category } });
const toWhatsAppNumber = (value: string | null | undefined) => {
  const digits = (value ?? "").replace(/\D/g, "");
  const normalized = digits.length === 10 ? `91${digits}` : digits;
  return normalized.length >= 8 && normalized.length <= 15 ? normalized : null;
};
const formatReminderAmount = (value: number) => new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 }).format(value);
const workbookContentType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function validGlassWorkbookUpload(
  filename: string,
  rawContentType: string | string[] | undefined,
  body: Buffer,
): boolean {
  const declaredType = (Array.isArray(rawContentType) ? rawContentType[0] : rawContentType ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  return Boolean(
    body?.length
    && filename.toLowerCase().endsWith(".xlsx")
    && !/[\\/\0-\x1f]/.test(filename)
    && (declaredType === "application/octet-stream" || declaredType === workbookContentType),
  );
}

function glassTrackingOrderResponse(
  order: OrderDocument,
  tracking: GlassTrackingOrderDocument | null,
  invoice: { filename: string } | null,
) {
  const items = tracking?.items ?? [];
  const ordered = items.reduce((sum, item) => sum + item.ordered, 0);
  const received = items.reduce((sum, item) => sum + item.received, 0);
  const broken = items.reduce((sum, item) => sum + item.broken, 0);
  const status = !tracking
    ? "glass_input_pending"
    : received + broken === 0
      ? "pending"
      : received + broken < ordered
        ? "partial"
        : "received";
  const invoiceFilename = invoice?.filename ?? null;

  return {
    orderRecordId: order._id,
    orderId: order.orderId,
    clientName: order.clientName,
    locationName: order.locationName,
    invoiceNo: invoiceFilename ? invoiceFilename.replace(/\.[^.]+$/, "") : null,
    invoiceFilename,
    glassInputFilename: tracking?.workbookFilename ?? null,
    glassInputRevision: tracking?.revision ?? 0,
    glassInputUploadedAt: tracking?.uploadedAt?.toISOString() ?? null,
    ordered,
    received,
    broken,
    status,
    items,
    updatedAt: (tracking?.updatedAt ?? order.updatedAt).toISOString(),
  };
}

router.get("/glass-tracking", async (req, res): Promise<void> => {
  if (!(await context(req, res, "glass-procurement"))) return;
  const db = await getMongoDb();
  const [orders, trackingRows, invoiceRows] = await Promise.all([
    getOrders(db).find({}).toArray(),
    getGlassTrackingOrders(db).find({}).toArray(),
    getOrderDocumentMetadata(db)
      .find({ category: "invoice", archivedAt: { $exists: false } })
      .sort({ uploadedAt: -1 })
      .toArray(),
  ]);
  const trackingByOrderId = new Map(trackingRows.map((tracking) => [tracking.orderRecordId, tracking]));
  const invoiceByOrderId = new Map<string, (typeof invoiceRows)[number]>();
  for (const invoice of invoiceRows) {
    if (!invoiceByOrderId.has(invoice.orderRecordId)) invoiceByOrderId.set(invoice.orderRecordId, invoice);
  }
  const response = orders
    .map((order) => glassTrackingOrderResponse(
      order,
      trackingByOrderId.get(order._id) ?? null,
      invoiceByOrderId.get(order._id) ?? null,
    ))
    .sort((a, b) => a.orderId.localeCompare(b.orderId, undefined, { numeric: true, sensitivity: "base" }));
  res.json(GetGlassTrackingResponse.parse(response));
});

router.post("/glass-tracking/workbooks/:filename/preview", async (req, res, next): Promise<void> => {
  const p = PreviewGlassOrderWorkbookParams.safeParse(req.params);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  const actor = await context(req, res, "glass-procurement", true);
  if (!actor) return;
  expressRaw(req, res, next, async () => {
    const body = req.body as Buffer;
    if (!validGlassWorkbookUpload(p.data.filename, req.headers["content-type"], body)) {
      res.status(400).json({ error: "Choose an .xlsx workbook no larger than 10 MiB." });
      return;
    }
    try {
      const sections = await parseGlassOrderWorkbook(body);
      res.json(PreviewGlassOrderWorkbookResponse.parse({ filename: p.data.filename, sections }));
    } catch (error) {
      res.status(422).json({ error: error instanceof Error ? error.message : "The workbook could not be parsed." });
    }
  });
});

router.post("/glass-tracking/workbooks/:filename/import/:mappingToken", async (req, res, next): Promise<void> => {
  const p = ImportGlassOrderWorkbookParams.safeParse(req.params);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  const actor = await context(req, res, "glass-procurement", true);
  if (!actor) return;

  expressRaw(req, res, next, async () => {
    const body = req.body as Buffer;
    if (!validGlassWorkbookUpload(p.data.filename, req.headers["content-type"], body)) {
      res.status(400).json({ error: "Choose an .xlsx workbook no larger than 10 MiB." });
      return;
    }

    let sections: ParsedGlassWorkbookSection[];
    let orderRecordIds: string[];
    try {
      const decoded = Buffer.from(p.data.mappingToken, "base64url").toString("utf8");
      const parsedMapping: unknown = JSON.parse(decoded);
      const mappingObject = !Array.isArray(parsedMapping) && parsedMapping && typeof parsedMapping === "object"
        ? parsedMapping as { orderRecordIds?: unknown; columnMappings?: unknown }
        : null;
      const rawIds = mappingObject?.orderRecordIds ?? parsedMapping;
      if (!Array.isArray(rawIds) || !rawIds.every((id) => typeof id === "string" && id.length > 0)) {
        res.status(400).json({ error: "Choose an order for every client section before importing." });
        return;
      }
      orderRecordIds = rawIds as string[];
      const columnMappings = Array.isArray(mappingObject?.columnMappings)
        ? mappingObject.columnMappings as GlassWorkbookColumnMapping[]
        : [];
      sections = await parseGlassOrderWorkbook(body, columnMappings);
      if (orderRecordIds.length !== sections.length) {
        res.status(400).json({ error: "The workbook sections changed after preview. Preview the file again before importing." });
        return;
      }
    } catch (error) {
      res.status(422).json({ error: error instanceof Error ? error.message : "The workbook or order mapping could not be read." });
      return;
    }

    const db = await getMongoDb();
    const uniqueOrderIds = [...new Set(orderRecordIds)];
    const orders = await getOrders(db).find({ _id: { $in: uniqueOrderIds } }).toArray();
    const ordersById = new Map(orders.map((order) => [order._id, order]));
    if (ordersById.size !== uniqueOrderIds.length) {
      res.status(400).json({ error: "One or more mapped orders no longer exist. Refresh the register and try again." });
      return;
    }

    const sectionItemsByOrder = new Map<string, {
      clientLabels: string[];
      items: ParsedGlassWorkbookSection["items"];
    }>();
    sections.forEach((section, index) => {
      const orderRecordId = orderRecordIds[index];
      const target = sectionItemsByOrder.get(orderRecordId) ?? { clientLabels: [], items: [] };
      target.clientLabels.push(section.clientLabel);
      target.items.push(...section.items);
      sectionItemsByOrder.set(orderRecordId, target);
    });

    const previousRows = await getGlassTrackingOrders(db)
      .find({ orderRecordId: { $in: uniqueOrderIds } })
      .toArray();
    const previousByOrderId = new Map(previousRows.map((row) => [row.orderRecordId, row]));
    const now = new Date();
    const importId = randomUUID();
    const plannedRows: Array<{
      order: (typeof orders)[number];
      previous: GlassTrackingOrderDocument | null;
      next: GlassTrackingOrderDocument;
      clientLabels: string[];
    }> = [];

    for (const [orderRecordId, mapped] of sectionItemsByOrder) {
      const order = ordersById.get(orderRecordId)!;
      const previous = previousByOrderId.get(orderRecordId) ?? null;
      const previousItems = new Map((previous?.items ?? []).map((item) => [item.id, item]));
      const items: GlassTrackingItemDocument[] = mapped.items.map((item) => {
        const old = previousItems.get(item.id);
        return {
          id: item.id,
          villaNo: item.villaNo,
          windowNo: item.windowNo,
          glassType: item.glassType,
          widthMm: item.widthMm,
          heightMm: item.heightMm,
          ordered: item.ordered,
          received: old?.received ?? 0,
          broken: old?.broken ?? 0,
        };
      });
      const overOrderedItem = items.find((item) => item.received + item.broken > item.ordered);
      if (overOrderedItem) {
        res.status(409).json({
          error: `The revised quantity for ${order.orderId}, ${overOrderedItem.glassType} · window ${overOrderedItem.windowNo}, is below its recorded received and broken counts. Correct those counts before importing this revision.`,
        });
        return;
      }
      plannedRows.push({
        order,
        previous,
        clientLabels: mapped.clientLabels,
        next: {
          _id: orderRecordId,
          orderRecordId,
          importId,
          workbookFilename: p.data.filename,
          revision: (previous?.revision ?? 0) + 1,
          items,
          uploadedBy: actor.id,
          updatedBy: actor.id,
          uploadedAt: now,
          updatedAt: now,
        },
      });
    }

    let storagePath: string;
    try {
      storagePath = await storeProjectUpload("glass-order-workbooks", p.data.filename, body);
    } catch (error) {
      req.log.error({ err: error }, "Failed to store a glass-order workbook");
      res.status(500).json({ error: "The workbook could not be saved. Try again." });
      return;
    }

    const importDocument = {
      _id: importId,
      filename: p.data.filename,
      storagePath,
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      sizeBytes: body.length,
      uploadedBy: actor.id,
      uploadedAt: now,
      mappings: sections.map((section, index) => ({
        clientLabel: section.clientLabel,
        orderRecordId: orderRecordIds[index],
      })),
      sections,
    };

    try {
      await getGlassTrackingWorkbookImports(db).insertOne(importDocument);
      await getGlassTrackingOrders(db).bulkWrite(plannedRows.map(({ next }) => ({
        replaceOne: { filter: { _id: next._id }, replacement: next, upsert: true },
      })));
    } catch (error) {
      await getGlassTrackingWorkbookImports(db).deleteOne({ _id: importId }).catch(() => undefined);
      await Promise.all(plannedRows.map(({ order, previous }) =>
        previous
          ? getGlassTrackingOrders(db).replaceOne({ _id: order._id }, previous).catch(() => undefined)
          : getGlassTrackingOrders(db).deleteOne({ _id: order._id }).catch(() => undefined),
      ));
      await removeProjectUpload(storagePath).catch((cleanupError: unknown) =>
        req.log.error({ err: cleanupError, storagePath }, "Failed to clean up an unsuccessful glass workbook import"),
      );
      throw error;
    }

    await Promise.all(plannedRows.map(({ order, next, clientLabels }) =>
      event(order._id, actor, "glass.workbook.imported", `Imported ${p.data.filename} revision ${next.revision} for ${clientLabels.join(", ")}.`),
    ));
    const invoices = await getOrderDocumentMetadata(db)
      .find({ orderRecordId: { $in: uniqueOrderIds }, category: "invoice", archivedAt: { $exists: false } })
      .sort({ uploadedAt: -1 })
      .toArray();
    const invoiceByOrderId = new Map<string, (typeof invoices)[number]>();
    for (const invoice of invoices) {
      if (!invoiceByOrderId.has(invoice.orderRecordId)) invoiceByOrderId.set(invoice.orderRecordId, invoice);
    }
    const result = plannedRows
      .map(({ order, next }) => glassTrackingOrderResponse(order, next, invoiceByOrderId.get(order._id) ?? null))
      .sort((a, b) => a.orderId.localeCompare(b.orderId, undefined, { numeric: true, sensitivity: "base" }));
    res.json(ImportGlassOrderWorkbookResponse.parse(result));
  });
});

router.patch("/orders/:id/glass-tracking/quantities", async (req, res): Promise<void> => {
  const p = UpdateGlassTrackingQuantitiesParams.safeParse(req.params);
  const body = UpdateGlassTrackingQuantitiesBody.safeParse(req.body);
  if (!p.success) {
    res.status(400).json({ error: p.error.message });
    return;
  }
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const actor = await context(req, res, "glass-procurement", true);
  if (!actor) return;
  const order = await orderExists(p.data.id, res);
  if (!order) return;

  const collection = getGlassTrackingOrders(await getMongoDb());
  const tracking = await collection.findOne({ orderRecordId: p.data.id });
  if (!tracking) {
    res.status(409).json({ error: "Import a glass-order workbook before recording received or broken quantities." });
    return;
  }
  const updates = new Map(body.data.items.map((item) => [item.id, item]));
  if (updates.size !== body.data.items.length) {
    res.status(400).json({ error: "Each glass item can appear only once in a quantity update." });
    return;
  }
  const items = tracking.items.map((item) => {
    const update = updates.get(item.id);
    return update ? { ...item, received: update.received, broken: update.broken } : item;
  });
  if (body.data.items.some((item) => !tracking.items.some((current) => current.id === item.id))) {
    res.status(400).json({ error: "One or more glass items are no longer in this order. Refresh and try again." });
    return;
  }
  const exceedingItem = items.find((item) => item.received + item.broken > item.ordered);
  if (exceedingItem) {
    res.status(409).json({ error: `Received and broken pieces cannot exceed the ordered quantity for ${exceedingItem.glassType}, window ${exceedingItem.windowNo}.` });
    return;
  }

  const updatedAt = new Date();
  await collection.updateOne(
    { orderRecordId: p.data.id },
    { $set: { items, updatedBy: actor.id, updatedAt } },
  );
  await event(p.data.id, actor, "glass.quantities.updated", "Updated received and broken glass quantities.");
  const invoice = await getOrderDocumentMetadata(await getMongoDb()).findOne({
    orderRecordId: p.data.id,
    category: "invoice",
    archivedAt: { $exists: false },
  }, { sort: { uploadedAt: -1 } });
  res.json(UpdateGlassTrackingQuantitiesResponse.parse(
    glassTrackingOrderResponse(order, { ...tracking, items, updatedBy: actor.id, updatedAt }, invoice),
  ));
});

router.patch("/orders/:id/glass-tracking", async (req, res): Promise<void> => {
  const p = UpdateGlassTrackingParams.safeParse(req.params);
  const body = UpdateGlassTrackingBody.safeParse(req.body);
  if (!p.success) {
    res.status(400).json({ error: p.error.message });
    return;
  }
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const actor = await context(req, res, "glass-procurement", true);
  if (!actor) return;
  const order = await orderExists(p.data.id, res);
  if (!order) return;

  const db = await getMongoDb();
  const collection = getGlassTrackingOrders(db);
  const existing = await collection.findOne({ orderRecordId: order._id });
  const existingItemIds = new Set((existing?.items ?? []).map((item) => item.id));
  const submittedIds = body.data.items.flatMap((item) => item.id ? [item.id] : []);
  if (new Set(submittedIds).size !== submittedIds.length) {
    res.status(400).json({ error: "Each glass item can appear only once in an update." });
    return;
  }
  if (submittedIds.some((id) => !existingItemIds.has(id))) {
    res.status(400).json({ error: "One or more glass items no longer belong to this order. Refresh and try again." });
    return;
  }

  const items: GlassTrackingItemDocument[] = body.data.items.map((item) => ({
    id: item.id ?? randomUUID(),
    villaNo: item.villaNo?.trim() || null,
    windowNo: item.windowNo.trim(),
    glassType: item.glassType.trim(),
    widthMm: item.widthMm,
    heightMm: item.heightMm,
    ordered: item.ordered,
    received: item.received,
    broken: item.broken,
  }));
  const exceedingItem = items.find((item) => item.received + item.broken > item.ordered);
  if (exceedingItem) {
    res.status(409).json({
      error: `Received and broken pieces cannot exceed the ordered quantity for ${exceedingItem.glassType}, window ${exceedingItem.windowNo}.`,
    });
    return;
  }

  const now = new Date();
  const next: GlassTrackingOrderDocument = {
    _id: existing?._id ?? order._id,
    orderRecordId: order._id,
    importId: existing?.importId ?? null,
    workbookFilename: existing?.workbookFilename ?? null,
    revision: existing?.revision ?? 0,
    items,
    uploadedBy: existing?.uploadedBy ?? actor.id,
    updatedBy: actor.id,
    uploadedAt: existing?.uploadedAt ?? null,
    updatedAt: now,
  };
  await collection.replaceOne({ orderRecordId: order._id }, next, { upsert: true });
  await event(order._id, actor, "glass.details.updated", `Updated glass tracking details for ${order.orderId}.`);

  const invoice = await getOrderDocumentMetadata(db).findOne({
    orderRecordId: order._id,
    category: "invoice",
    archivedAt: { $exists: false },
  }, { sort: { uploadedAt: -1 } });
  res.json(UpdateGlassTrackingResponse.parse(glassTrackingOrderResponse(order, next, invoice)));
});

router.delete("/orders/:id/glass-tracking", async (req, res): Promise<void> => {
  const p = DeleteGlassTrackingParams.safeParse(req.params);
  if (!p.success) {
    res.status(400).json({ error: p.error.message });
    return;
  }
  const actor = await context(req, res, "glass-procurement", true);
  if (!actor) return;
  const order = await orderExists(p.data.id, res);
  if (!order) return;

  const collection = getGlassTrackingOrders(await getMongoDb());
  const result = await collection.deleteOne({ orderRecordId: order._id });
  if (result.deletedCount === 0) {
    res.status(404).json({ error: "No glass tracking record exists for this order." });
    return;
  }
  await event(order._id, actor, "glass.tracking.deleted", `Removed glass tracking details for ${order.orderId}; the order and workbook import history were retained.`);
  res.sendStatus(204);
});

router.get("/confirmation/purchase-orders", async (req, res): Promise<void> => {
  if (!(await context(req, res, "confirmation"))) return;

  const db = await getMongoDb();
  const [orders, documents] = await Promise.all([
    getOrders(db).find({}).sort({ updatedAt: -1, sequenceNo: -1 }).toArray(),
    getOrderDocumentMetadata(db)
      .find({
        category: { $in: ["purchase_order", "confirmation"] },
        archivedAt: { $exists: false },
      })
      .sort({ uploadedAt: -1 })
      .toArray(),
  ]);
  const linkedQuotationRequests = await getQuotationRateSubmissions(db)
    .find({ orderRecordId: { $in: orders.map((order) => order._id) } })
    .sort({ updatedAt: -1 })
    .toArray();
  const quotationRequestsByOrder = new Map<string, typeof linkedQuotationRequests>();
  for (const request of linkedQuotationRequests) {
    if (!request.orderRecordId) continue;
    const group = quotationRequestsByOrder.get(request.orderRecordId) ?? [];
    group.push(request);
    quotationRequestsByOrder.set(request.orderRecordId, group);
  }
  const documentsByOrder = new Map<
    string,
    { purchaseOrders: typeof documents; confirmations: typeof documents }
  >();

  for (const document of documents) {
    let group = documentsByOrder.get(document.orderRecordId);
    if (!group) {
      group = { purchaseOrders: [], confirmations: [] };
      documentsByOrder.set(document.orderRecordId, group);
    }
    if (document.category === "purchase_order") group.purchaseOrders.push(document);
    if (document.category === "confirmation") group.confirmations.push(document);
  }

  const register = orders.map((order) => {
    const group = documentsByOrder.get(order._id);
    return {
      orderRecordId: order._id,
      orderId: order.orderId,
      clientName: order.clientName,
      locationCode: order.locationCode,
      locationName: order.locationName,
      orderStatus: order.status,
      orderValue: order.orderValue ?? null,
      orderUpdatedAt: order.updatedAt.toISOString(),
      clientConfirmationStatus: order.clientConfirmationStatus ?? null,
      clientConfirmationNote: order.clientConfirmationNote ?? null,
      clientConfirmationUpdatedAt: order.clientConfirmationUpdatedAt?.toISOString() ?? null,
      clientConfirmationUpdatedBy: order.clientConfirmationUpdatedBy ?? null,
      quotationRequests: (quotationRequestsByOrder.get(order._id) ?? []).map((request) => ({
        id: request._id,
        clientName: request.clientName,
        location: request.location,
        status: request.status,
        pdfFilename: request.pdfFilename && (request.pdfStoragePath || request.pdfGridFsId) ? request.pdfFilename : null,
        pdfSizeBytes: request.pdfFilename && (request.pdfStoragePath || request.pdfGridFsId) ? request.pdfSizeBytes : null,
        updatedAt: request.updatedAt.toISOString(),
      })),
      purchaseOrderDocuments: (group?.purchaseOrders ?? []).map(docResponse),
      confirmationDocuments: (group?.confirmations ?? []).map(docResponse),
    };
  });

  res.json(GetPurchaseOrderRegisterResponse.parse(register));
});

router.get("/confirmation-records", async (req, res): Promise<void> => {
  if (!(await context(req, res, "confirmation"))) return;
  const db = await getMongoDb();
  const rows = await getConfirmationRecords(db).find({}).sort({ updatedAt: -1 }).toArray();
  const linkedOrderIds = rows.flatMap((record) => record.orderRecordId ? [record.orderRecordId] : []);
  const orders = linkedOrderIds.length
    ? await getOrders(db).find({ _id: { $in: linkedOrderIds } }, { projection: { _id: 1, orderId: 1 } }).toArray()
    : [];
  const orderIdByRecord = new Map(orders.map((order) => [order._id, order.orderId]));
  res.json(rows.map((record) => {
    return {
      ...record,
      pdfVersions: record.pdfVersions.map((version, index) => ({ ...version, versionNumber: version.versionNumber ?? index + 1, reason: version.reason ?? "Imported existing version" })),
      excelVersions: record.excelVersions.map((version, index) => ({ ...version, versionNumber: version.versionNumber ?? index + 1, reason: version.reason ?? "Imported existing version" })),
      versionHistory: confirmationRevisionHistory(record),
      linkedVersionNumber: record.linkedVersionNumber ?? null,
      excelConfirmationVersion: record.excelConfirmationVersion ?? null,
      quotationRecordId: record.quotationRecordId ?? null,
      measurementRecordId: record.measurementRecordId ?? null,
      orderId: record.orderRecordId ? orderIdByRecord.get(record.orderRecordId) ?? null : null,
      clientDecisionStatus: record.clientDecisionStatus ?? null,
      clientDecisionNote: record.clientDecisionNote ?? null,
      clientDecisionUpdatedAt: record.clientDecisionUpdatedAt?.toISOString() ?? null,
      clientDecisionUpdatedBy: record.clientDecisionUpdatedBy ?? null,
    };
  }));
});

router.get("/confirmation-records/link-options", async (req, res): Promise<void> => {
  if (!(await context(req, res, "confirmation", true))) return;
  const db = await getMongoDb();
  const [measurements, quotationDocuments, rateSubmissions] = await Promise.all([
    getMeasurementRecords(db)
      .find({}, { projection: { _id: 1, sheetId: 1, legacyId: 1, clientName: 1, location: 1, updatedAt: 1 } })
      .sort({ updatedAt: -1 })
      .toArray(),
    getQuotations(db)
      .find({ archivedAt: null }, { projection: { _id: 1, quoteNo: 1, customerName: 1, projectName: 1, uploadedDocument: 1, uploadedDocumentVersions: 1, updatedAt: 1 } })
      .sort({ updatedAt: -1 })
      .toArray(),
    getQuotationRateSubmissions(db)
      .find({ pdfFilename: { $type: "string" } }, { projection: { _id: 1, clientName: 1, location: 1, pdfFilename: 1, pdfStoragePath: 1, pdfGridFsId: 1, updatedAt: 1 } })
      .sort({ updatedAt: -1 })
      .toArray(),
  ]);
  const measurementIds = measurements.map((measurement) => measurement._id);
  const uploadedMeasurementVersions = measurementIds.length
    ? await getMeasurementVersions(db)
        .find({ recordId: { $in: measurementIds } }, { projection: { recordId: 1 } })
        .toArray()
    : [];
  const uploadedMeasurementIds = new Set(uploadedMeasurementVersions.map((version) => version.recordId));
  const linkOptions = {
    measurements: measurements
      .filter((measurement) => uploadedMeasurementIds.has(measurement._id))
      .map((measurement) => ({
        id: measurement._id,
        sheetId: measurement.sheetId ?? measurement.legacyId ?? measurement._id,
        clientName: measurement.clientName,
        location: measurement.location ?? null,
      })),
    quotations: [
      ...quotationDocuments
        .filter((quotation) => Boolean(
          quotation.uploadedDocument?.storagePath
          || quotation.uploadedDocumentVersions?.some((version) => version.storagePath),
        ))
        .map((quotation) => ({
          id: quotation._id,
          quotationId: quotation.quoteNo,
          clientName: quotation.customerName,
          projectName: quotation.projectName || null,
          kind: "quotation" as const,
        })),
      ...rateSubmissions
        .filter((submission) => Boolean(submission.pdfStoragePath || submission.pdfGridFsId))
        .map((submission) => ({
          id: submission._id,
          quotationId: submission._id,
          clientName: submission.clientName,
          projectName: submission.location ?? null,
          kind: "rate_request" as const,
        })),
    ],
  };
  res.json(ListConfirmationRecordLinkOptionsResponse.parse(linkOptions));
});

router.post("/confirmation-records", async (req, res): Promise<void> => {
  const actor = await context(req, res, "confirmation", true);
  if (!actor) return;
  const clientName = typeof req.body?.clientName === "string" ? req.body.clientName.trim() : "";
  const location = typeof req.body?.location === "string" ? req.body.location.trim() : "";
  if (!clientName || !location) {
    res.status(400).json({ error: "Client name and location are required." });
    return;
  }
  const db = await getMongoDb();
  const quotationInput = typeof req.body.quotationId === "string" ? req.body.quotationId.trim() : "";
  const measurementInput = typeof req.body.measurementSheetId === "string" ? req.body.measurementSheetId.trim() : "";
  const quotation = quotationInput
    ? await getQuotations(db).findOne({ $or: [{ quoteNo: quotationInput }, { legacyQuoteNo: quotationInput }] })
    : null;
  const rateSubmission = quotationInput && !quotation
    ? await getQuotationRateSubmissions(db).findOne({ $or: [{ _id: quotationInput }, { legacyId: quotationInput }] })
    : null;
  if (quotationInput && ((!quotation || quotation.archivedAt) && !rateSubmission)) {
    res.status(400).json({ error: "Quotation ID was not found." });
    return;
  }
  const measurement = measurementInput
    ? await getMeasurementRecords(db).findOne({ $or: [{ sheetId: measurementInput }, { legacyId: measurementInput }, { _id: measurementInput }] })
    : null;
  if (measurementInput && !measurement) {
    res.status(400).json({ error: "Measurement sheet ID was not found." });
    return;
  }
  const now = new Date();
  const year = new Intl.DateTimeFormat("en-GB", { year: "2-digit", timeZone: "Asia/Kolkata" }).format(now);
  const counter = await getCounters(db).findOneAndUpdate(
    { _id: `confirmation-year-sequence:${year}` },
    { $inc: { value: 1 }, $set: { updatedAt: now } },
    { upsert: true, returnDocument: "after" },
  );
  if (!counter) { res.status(503).json({ error: "Confirmation ID could not be allocated." }); return; }
  const record = {
    _id: randomUUID(),
    confirmationId: `CF-${year}-${String(counter.value).padStart(4, "0")}`,
    clientName,
    location,
    quotationId: quotation?.quoteNo ?? rateSubmission?._id ?? null,
    quotationRecordId: quotation?._id ?? rateSubmission?._id ?? null,
    measurementSheetId: measurement?.sheetId ?? measurement?.legacyId ?? measurement?._id ?? null,
    measurementRecordId: measurement?._id ?? null,
    orderRecordId: null,
    linkedVersionNumber: null,
    reviewedVersionNumber: null,
    versionHistory: [],
    clientDecisionStatus: null,
    clientDecisionNote: null,
    clientDecisionUpdatedAt: null,
    clientDecisionUpdatedBy: null,
    pdfVersions: [],
    excelVersions: [],
    excelConfirmationInfo: null,
    excelConfirmationVersion: null,
    createdAt: now,
    updatedAt: now,
  };
  await getConfirmationRecords(db).insertOne(record);
  if (quotation) {
    await getQuotations(db).updateOne({ _id: quotation._id }, {
      $set: { outcomeStatus: "won", lostReason: null, outcomeSource: "confirmation", updatedAt: now },
      $addToSet: { confirmationRecordIds: record._id },
    });
  }
  if (rateSubmission) {
    await getQuotationRateSubmissions(db).updateOne({ _id: rateSubmission._id }, {
      $set: { outcomeStatus: "won", lostReason: null, outcomeSource: "confirmation", updatedAt: now },
      $addToSet: { confirmationRecordIds: record._id },
    });
  }
  res.status(201).json({ ...record, orderId: null });
});

router.patch("/confirmation-records/:recordId", async (req, res): Promise<void> => {
  const params = UpdateConfirmationRecordParams.safeParse(req.params);
  const body = UpdateConfirmationRecordBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: !params.success ? params.error.message : body.success ? "Invalid confirmation record." : body.error.message });
    return;
  }
  const actor = await context(req, res, "confirmation", true);
  if (!actor) return;
  const db = await getMongoDb();
  const records = getConfirmationRecords(db);
  const record = await records.findOne({ _id: params.data.recordId });
  if (!record) {
    res.status(404).json({ error: "Confirmation record not found." });
    return;
  }

  const clientName = body.data.clientName.trim();
  const location = body.data.location.trim();
  if (!clientName || !location) {
    res.status(400).json({ error: "Client name and location are required." });
    return;
  }
  const status = body.data.clientDecisionStatus;
  const decisionNote = body.data.clientDecisionNote?.trim() ?? "";
  const needsDecisionNote = status === "rejected_by_client" || status === "revision_requested_by_client";
  if (needsDecisionNote && !decisionNote) {
    res.status(400).json({ error: "A reason is required when the client rejects or requests a revision." });
    return;
  }

  const measurement = body.data.measurementRecordId
    ? await getMeasurementRecords(db).findOne({ _id: body.data.measurementRecordId })
    : null;
  if (body.data.measurementRecordId && !measurement) {
    res.status(404).json({ error: "Measurement sheet not found." });
    return;
  }
  if (measurement && measurement._id !== record.measurementRecordId) {
    const uploadedVersion = await getMeasurementVersions(db).findOne({ recordId: measurement._id }, { projection: { _id: 1 } });
    if (!uploadedVersion) {
      res.status(400).json({ error: "Upload a measurement sheet before linking it." });
      return;
    }
  }

  let quotationId: string | null = null;
  let quotationRecordId: string | null = null;
  let quotationKind: "quotation" | "rate_request" | null = null;
  if (body.data.quotationRecordId) {
    const isUnchangedLink = body.data.quotationRecordId === record.quotationRecordId;
    const quotation = await getQuotations(db).findOne({
      _id: body.data.quotationRecordId,
      ...(isUnchangedLink ? {} : { archivedAt: null }),
    });
    if (quotation && (isUnchangedLink || (
      quotation.uploadedDocument?.storagePath
      || quotation.uploadedDocumentVersions?.some((version) => version.storagePath)
    ))) {
      quotationId = isUnchangedLink ? record.quotationId : quotation.quoteNo;
      quotationRecordId = quotation._id;
      quotationKind = "quotation";
    } else {
      const submission = await getQuotationRateSubmissions(db).findOne({ _id: body.data.quotationRecordId });
      if (!submission || (!isUnchangedLink && (!submission.pdfFilename || !(submission.pdfStoragePath || submission.pdfGridFsId)))) {
        res.status(404).json({ error: "Uploaded quotation not found." });
        return;
      }
      quotationId = isUnchangedLink ? record.quotationId : submission._id;
      quotationRecordId = submission._id;
      quotationKind = "rate_request";
    }
  }

  let targetOrder: { _id: string; orderId: string } | null = null;
  if (body.data.orderRecordId) {
    targetOrder = await getOrders(db).findOne(
      { _id: body.data.orderRecordId },
      { projection: { _id: 1, orderId: 1 } },
    );
    if (!targetOrder) {
      res.status(404).json({ error: "Order not found." });
      return;
    }
    if (targetOrder._id !== record.orderRecordId && latestActiveConfirmationRevisionNumber(record) === 0) {
      res.status(400).json({ error: "Upload an active confirmation file before linking this record to an order." });
      return;
    }
    if (targetOrder._id !== record.orderRecordId) {
      try {
        await preserveConfirmationFilesInOrder(db, record, targetOrder._id, actor.id);
      } catch (error) {
        res.status(409).json({ error: error instanceof Error ? error.message : "Confirmation files could not be retained in the target order." });
        return;
      }
    }
  }

  const previousQuotationRecordId = record.quotationRecordId ?? null;
  if (previousQuotationRecordId && previousQuotationRecordId !== quotationRecordId) {
    await getQuotations(db).updateOne(
      { _id: previousQuotationRecordId },
      { $pull: { confirmationRecordIds: record._id } },
    );
    await getQuotationRateSubmissions(db).updateOne(
      { _id: previousQuotationRecordId },
      { $pull: { confirmationRecordIds: record._id } },
    );
  }
  const now = new Date();
  const measurementSheetId = measurement
    ? measurement.sheetId ?? measurement.legacyId ?? measurement._id
    : null;
  const values = {
    clientName,
    location,
    quotationId,
    quotationRecordId,
    measurementSheetId,
    measurementRecordId: measurement?._id ?? null,
    orderRecordId: targetOrder?._id ?? null,
    linkedVersionNumber: targetOrder
      ? targetOrder._id === record.orderRecordId
        ? record.linkedVersionNumber ?? latestActiveConfirmationRevisionNumber(record)
        : latestActiveConfirmationRevisionNumber(record)
      : null,
    reviewedVersionNumber: targetOrder
      ? targetOrder._id === record.orderRecordId
        ? record.reviewedVersionNumber ?? record.linkedVersionNumber ?? latestActiveConfirmationRevisionNumber(record)
        : latestActiveConfirmationRevisionNumber(record)
      : null,
    clientDecisionStatus: status,
    clientDecisionNote: status && status !== "approved_by_client" ? decisionNote : null,
    clientDecisionUpdatedAt: status !== (record.clientDecisionStatus ?? null) || (status && decisionNote !== (record.clientDecisionNote ?? ""))
      ? now
      : record.clientDecisionUpdatedAt ?? null,
    clientDecisionUpdatedBy: status !== (record.clientDecisionStatus ?? null) || (status && decisionNote !== (record.clientDecisionNote ?? ""))
      ? actor.name
      : record.clientDecisionUpdatedBy ?? null,
    updatedAt: now,
  };
  await records.updateOne({ _id: record._id }, { $set: values });
  if (quotationRecordId && quotationKind === "quotation") {
    await getQuotations(db).updateOne(
      { _id: quotationRecordId },
      {
        $set: { outcomeStatus: "won", lostReason: null, outcomeSource: "confirmation", updatedAt: now },
        $addToSet: { confirmationRecordIds: record._id },
      },
    );
  } else if (quotationRecordId && quotationKind === "rate_request") {
    await getQuotationRateSubmissions(db).updateOne(
      { _id: quotationRecordId },
      {
        $set: { outcomeStatus: "won", lostReason: null, outcomeSource: "confirmation", updatedAt: now },
        $addToSet: { confirmationRecordIds: record._id },
      },
    );
  }
  const response = {
    ...record,
    ...values,
    orderId: targetOrder?.orderId ?? null,
    pdfVersions: record.pdfVersions.map((version, index) => ({ ...version, versionNumber: version.versionNumber ?? index + 1, reason: version.reason ?? "Imported existing version" })),
    excelVersions: record.excelVersions.map((version, index) => ({ ...version, versionNumber: version.versionNumber ?? index + 1, reason: version.reason ?? "Imported existing version" })),
    versionHistory: confirmationRevisionHistory(record),
    excelConfirmationInfo: record.excelConfirmationInfo ?? null,
    excelConfirmationVersion: record.excelConfirmationVersion ?? null,
  };
  res.json(UpdateConfirmationRecordResponse.parse(response));
});

router.delete("/confirmation-records/:recordId", async (req, res): Promise<void> => {
  const params = DeleteConfirmationRecordParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const actor = await context(req, res, "confirmation", true);
  if (!actor) return;
  const db = await getMongoDb();
  const records = getConfirmationRecords(db);
  const record = await records.findOne({ _id: params.data.recordId });
  if (!record) {
    res.status(404).json({ error: "Confirmation record not found." });
    return;
  }
  if (!record.orderRecordId) {
    res.status(409).json({ error: "Link this confirmation to an order before deleting it so its files can be retained in Order Documents." });
    return;
  }
  const order = await getOrders(db).findOne({ _id: record.orderRecordId }, { projection: { _id: 1, orderId: 1 } });
  if (!order) {
    res.status(409).json({ error: "The linked order is no longer available, so the confirmation cannot be safely deleted." });
    return;
  }
  let filesPreserved: number;
  try {
    filesPreserved = await preserveConfirmationFilesInOrder(db, record, order._id, actor.id);
  } catch (error) {
    res.status(409).json({ error: error instanceof Error ? error.message : "Confirmation files could not be retained in Order Documents." });
    return;
  }

  const quotationRecordId = record.quotationRecordId ?? null;
  if (quotationRecordId) {
    await getQuotations(db).updateOne(
      { _id: quotationRecordId },
      { $pull: { confirmationRecordIds: record._id } },
    );
    await getQuotationRateSubmissions(db).updateOne(
      { _id: quotationRecordId },
      { $pull: { confirmationRecordIds: record._id } },
    );
  }
  await records.deleteOne({ _id: record._id });
  res.json(DeleteConfirmationRecordResponse.parse({
    confirmationId: record.confirmationId,
    orderId: order.orderId,
    filesPreserved,
    deletedAt: new Date(),
  }));
});

router.patch("/confirmation-records/:recordId/links", async (req, res): Promise<void> => {
  const params = UpdateConfirmationRecordLinkParams.safeParse(req.params);
  const body = UpdateConfirmationRecordLinkBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: !params.success ? params.error.message : body.success ? "Invalid link." : body.error.message });
    return;
  }
  const actor = await context(req, res, "confirmation", true);
  if (!actor) return;
  const db = await getMongoDb();
  const records = getConfirmationRecords(db);
  const record = await records.findOne({ _id: params.data.recordId });
  if (!record) {
    res.status(404).json({ error: "Confirmation record not found." });
    return;
  }

  const now = new Date();
  if (body.data.type === "measurement") {
    let measurement: MeasurementRecordDocument | null = null;
    if (body.data.linkedRecordId) {
      measurement = await getMeasurementRecords(db).findOne({ _id: body.data.linkedRecordId });
      if (!measurement) {
        res.status(404).json({ error: "Measurement sheet not found." });
        return;
      }
      const uploadedVersion = await getMeasurementVersions(db).findOne({ recordId: measurement._id }, { projection: { _id: 1 } });
      if (!uploadedVersion) {
        res.status(400).json({ error: "Upload a measurement sheet before linking it." });
        return;
      }
    }
    const values = {
      quotationId: record.quotationId ?? null,
      quotationRecordId: record.quotationRecordId ?? null,
      measurementSheetId: measurement ? measurement.sheetId ?? measurement.legacyId ?? measurement._id : null,
      measurementRecordId: measurement?._id ?? null,
    };
    await records.updateOne({ _id: record._id }, { $set: { ...values, updatedAt: now } });
    res.json(UpdateConfirmationRecordLinkResponse.parse(values));
    return;
  }

  let quotationId: string | null = null;
  let quotationRecordId: string | null = null;
  let quotationKind: "quotation" | "rate_request" | null = null;
  if (body.data.linkedRecordId) {
    const quotation = await getQuotations(db).findOne({ _id: body.data.linkedRecordId, archivedAt: null });
    if (quotation && (
      quotation.uploadedDocument?.storagePath
      || quotation.uploadedDocumentVersions?.some((version) => version.storagePath)
    )) {
      quotationId = quotation.quoteNo;
      quotationRecordId = quotation._id;
      quotationKind = "quotation";
    } else {
      const submission = await getQuotationRateSubmissions(db).findOne({ _id: body.data.linkedRecordId });
      if (!submission || !submission.pdfFilename || !(submission.pdfStoragePath || submission.pdfGridFsId)) {
        res.status(404).json({ error: "Uploaded quotation not found." });
        return;
      }
      quotationId = submission._id;
      quotationRecordId = submission._id;
      quotationKind = "rate_request";
    }
  }

  const previousQuotationRecordId = record.quotationRecordId ?? null;
  if (previousQuotationRecordId && previousQuotationRecordId !== quotationRecordId) {
    await getQuotations(db).updateOne(
      { _id: previousQuotationRecordId },
      { $pull: { confirmationRecordIds: record._id } },
    );
    await getQuotationRateSubmissions(db).updateOne(
      { _id: previousQuotationRecordId },
      { $pull: { confirmationRecordIds: record._id } },
    );
  }
  const values = {
    quotationId,
    quotationRecordId,
    measurementSheetId: record.measurementSheetId ?? null,
    measurementRecordId: record.measurementRecordId ?? null,
  };
  await records.updateOne({ _id: record._id }, { $set: { ...values, updatedAt: now } });
  if (quotationRecordId && quotationKind === "quotation") {
    await getQuotations(db).updateOne(
      { _id: quotationRecordId },
      {
        $set: { outcomeStatus: "won", lostReason: null, outcomeSource: "confirmation", updatedAt: now },
        $addToSet: { confirmationRecordIds: record._id },
      },
    );
  } else if (quotationRecordId && quotationKind === "rate_request") {
    await getQuotationRateSubmissions(db).updateOne(
      { _id: quotationRecordId },
      {
        $set: { outcomeStatus: "won", lostReason: null, outcomeSource: "confirmation", updatedAt: now },
        $addToSet: { confirmationRecordIds: record._id },
      },
    );
  }
  res.json(UpdateConfirmationRecordLinkResponse.parse(values));
});

router.patch("/confirmation-records/:recordId/client-decision", async (req, res): Promise<void> => {
  const actor = await context(req, res, "confirmation", true);
  if (!actor) return;
  type ConfirmationDecisionStatus = "approved_by_client" | "rejected_by_client" | "revision_requested_by_client";
  const status = req.body?.status as ConfirmationDecisionStatus;
  const allowed: readonly ConfirmationDecisionStatus[] = ["approved_by_client", "rejected_by_client", "revision_requested_by_client"];
  if (typeof req.body?.status !== "string" || !allowed.includes(status)) {
    res.status(400).json({ error: "Choose a valid client decision." });
    return;
  }
  const note = typeof req.body?.note === "string" ? req.body.note.trim() : "";
  if (status !== "approved_by_client" && !note) {
    res.status(400).json({ error: "A reason is required when the client rejects or requests a revision." });
    return;
  }
  if (note.length > 2000) {
    res.status(400).json({ error: "The decision note must be 2000 characters or fewer." });
    return;
  }
  const db = await getMongoDb();
  const records = getConfirmationRecords(db);
  const record = await records.findOne({ _id: String(req.params.recordId) });
  if (!record) {
    res.status(404).json({ error: "Confirmation record not found." });
    return;
  }
  const updatedAt = new Date();
  const decisionNote = status === "approved_by_client" ? null : note;
  await records.updateOne({ _id: record._id }, { $set: {
    clientDecisionStatus: status,
    clientDecisionNote: decisionNote,
    clientDecisionUpdatedAt: updatedAt,
    clientDecisionUpdatedBy: actor.name,
    updatedAt,
  } });
  if (record.orderRecordId) {
    await event(record.orderRecordId, actor, "client.confirmation.decision", `${status.replaceAll("_", " ")} on ${record.confirmationId}${decisionNote ? `: ${decisionNote}` : ""}`);
  }
  res.json({ status, note: decisionNote, updatedAt: updatedAt.toISOString(), updatedBy: actor.name });
});

router.post("/confirmation-records/:recordId/files/:kind/:filename", async (req, res, next): Promise<void> => {
  const actor = await context(req, res, "confirmation", true);
  if (!actor) return;
  const { recordId, kind, filename } = req.params;
  if (kind !== "pdf" && kind !== "excel") { res.status(400).json({ error: "Choose PDF or Excel." }); return; }
  const extension = filename.toLowerCase().split(".").pop();
  if ((kind === "pdf" && extension !== "pdf") || (kind === "excel" && !["xlsx", "xls"].includes(extension ?? ""))) {
    res.status(400).json({ error: kind === "pdf" ? "Upload a PDF file." : "Upload an Excel workbook." });
    return;
  }
  const db = await getMongoDb();
  const record = await getConfirmationRecords(db).findOne({ _id: recordId });
  if (!record) { res.status(404).json({ error: "Confirmation record not found." }); return; }
  const requestedVersion = Number(req.headers["x-confirmation-version"] ?? 1);
  const reason = String(req.headers["x-confirmation-version-reason"] ?? (requestedVersion === 1 ? "Initial version" : "")).trim();
  if (!Number.isInteger(requestedVersion) || requestedVersion < 1 || (requestedVersion > 1 && !reason)) {
    res.status(400).json({ error: "A valid version number and reason are required." });
    return;
  }
  expressRaw(req, res, next, async () => {
    const body = req.body as Buffer;
    if (!body?.length || body.length > 10 * 1024 * 1024) { res.status(400).json({ error: "File must be under 10 MiB." }); return; }
    const fields: "pdfVersions" | "excelVersions" = kind === "pdf" ? "pdfVersions" : "excelVersions";
    const pdfVersions = record.pdfVersions.map((item, index) => ({ ...item, versionNumber: item.versionNumber ?? index + 1, reason: item.reason ?? "Existing version" }));
    const excelVersions = record.excelVersions.map((item, index) => ({ ...item, versionNumber: item.versionNumber ?? index + 1, reason: item.reason ?? "Existing version" }));
    const latestVersion = latestConfirmationRevisionNumber(record);
    if (requestedVersion > latestVersion + 1 || requestedVersion < latestVersion) {
      res.status(409).json({ error: `Upload the next shared version, v${latestVersion + 1}.` });
      return;
    }
    const history = confirmationRevisionHistory(record);
    const existingRevision = history.find((item) => item.versionNumber === requestedVersion);
    if (existingRevision?.deletedAt) {
      res.status(409).json({ error: "This revision was removed. Upload a new revision instead." });
      return;
    }
    if (existingRevision && existingRevision.reason !== reason) {
      res.status(409).json({ error: "Both files in a version must use the same reason." });
      return;
    }
    const currentFileVersions = kind === "pdf" ? pdfVersions : excelVersions;
    if (currentFileVersions.some((item) => item.versionNumber === requestedVersion)) {
      res.status(409).json({ error: `A ${kind.toUpperCase()} file is already saved for v${requestedVersion}.` });
      return;
    }
    const storagePath = await storeProjectUpload("order-documents", filename, body);
    const version = { versionNumber: requestedVersion, reason, filename, contentType: kind === "pdf" ? "application/pdf" : extension === "xls" ? "application/vnd.ms-excel" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", sizeBytes: body.length, storagePath, uploadedBy: actor.id, uploadedAt: new Date() };
    const info = kind === "excel" ? await extractConfirmationInfo(body, filename) : null;
    const revision = existingRevision
      ? { ...existingRevision, ...(kind === "pdf" ? { pdfFilename: filename } : { excelFilename: filename }) }
      : { versionNumber: requestedVersion, reason, createdAt: version.uploadedAt, uploadedBy: actor.id, ...(kind === "pdf" ? { pdfFilename: filename } : { excelFilename: filename }) };
    await getConfirmationRecords(db).updateOne({ _id: recordId }, { $set: {
      [fields]: [...currentFileVersions, version],
      versionHistory: [...history.filter((item) => item.versionNumber !== requestedVersion), revision].sort((a, b) => a.versionNumber - b.versionNumber),
      ...(record.orderRecordId ? { linkedVersionNumber: record.linkedVersionNumber ?? latestVersion } : {}),
      ...(info ? { excelConfirmationInfo: info, excelConfirmationVersion: requestedVersion } : {}),
      updatedAt: new Date(),
    } as any });
    res.status(201).json({ version, confirmationInfo: info });
  });
});

router.get("/confirmation-records/:recordId/file-versions/:kind/:version", async (req, res): Promise<void> => {
  if (!(await context(req, res, "confirmation"))) return;
  const kind = req.params.kind === "pdf" ? "pdfVersions" : req.params.kind === "excel" ? "excelVersions" : null;
  const versionNumber = Number(req.params.version);
  if (!kind || !Number.isInteger(versionNumber) || versionNumber < 1) { res.status(400).json({ error: "Invalid file version." }); return; }
  const record = await getConfirmationRecords(await getMongoDb()).findOne({ _id: req.params.recordId });
  const version = record?.[kind].find((file, index) => (file.versionNumber ?? index + 1) === versionNumber);
  const filePath = version ? resolveProjectUploadPath(version.storagePath) : null;
  if (!version || !filePath) { res.status(404).json({ error: "Confirmation file not found." }); return; }
  res.download(filePath, version.filename);
});

router.delete("/confirmation-records/:recordId/versions/:version", async (req, res): Promise<void> => {
  const params = DeleteConfirmationRecordVersionParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const actor = await context(req, res, "confirmation", true);
  if (!actor) return;
  const db = await getMongoDb();
  const records = getConfirmationRecords(db);
  const record = await records.findOne({ _id: params.data.recordId });
  if (!record) {
    res.status(404).json({ error: "Confirmation record not found." });
    return;
  }
  const versionNumber = params.data.version;
  const history = confirmationRevisionHistory(record);
  const revision = history.find((item) => item.versionNumber === versionNumber);
  if (!revision) {
    res.status(404).json({ error: "Confirmation version not found." });
    return;
  }
  if (revision.deletedAt) {
    res.status(409).json({ error: "This version has already been removed." });
    return;
  }
  if (record.orderRecordId) {
    const order = await getOrders(db).findOne({ _id: record.orderRecordId }, { projection: { _id: 1 } });
    if (!order) {
      res.status(409).json({ error: "The linked order is unavailable, so its document copy cannot be verified." });
      return;
    }
    try {
      await preserveConfirmationFilesInOrder(db, record, order._id, actor.id, versionNumber);
    } catch (error) {
      res.status(409).json({ error: error instanceof Error ? error.message : "The version could not be retained in Order Documents." });
      return;
    }
  }
  const deletedAt = new Date();
  const updatedHistory = history.map((item) => item.versionNumber === versionNumber
    ? { ...item, deletedAt, deletedBy: actor.id }
    : item);
  const latestExcelVersion = Math.max(0, ...record.excelVersions.map((file, index) => file.versionNumber ?? index + 1));
  const storedInfoVersion = record.excelConfirmationVersion ?? (record.excelConfirmationInfo ? latestExcelVersion : null);
  await records.updateOne({ _id: record._id }, { $set: {
    versionHistory: updatedHistory,
    ...(storedInfoVersion === versionNumber ? { excelConfirmationInfo: null, excelConfirmationVersion: null } : {}),
    updatedAt: deletedAt,
  } });
  res.json(DeleteConfirmationRecordVersionResponse.parse({
    recordId: record._id,
    versionNumber,
    deletedAt,
    deletedBy: actor.name,
    orderDocumentCopyPreserved: Boolean(record.orderRecordId),
  }));
});

router.get("/orders/:id/confirmation-version-status", async (req, res): Promise<void> => {
  const actor = await context(req, res, "confirmation");
  if (!actor || !(await orderExists(String(req.params.id), res))) return;
  const records = await getConfirmationRecords(await getMongoDb()).find({ orderRecordId: String(req.params.id) }).toArray();
  res.json(records.map((record) => {
    const latestVersionNumber = latestActiveConfirmationRevisionNumber(record);
    const linkedVersionNumber = record.linkedVersionNumber ?? latestVersionNumber;
    return {
      recordId: record._id,
      confirmationId: record.confirmationId,
      linkedVersionNumber,
      latestVersionNumber,
      newerAvailable: latestVersionNumber > linkedVersionNumber && latestVersionNumber > (record.reviewedVersionNumber ?? linkedVersionNumber),
    };
  }));
});

router.post("/orders/:id/confirmation-records/:recordId/keep-current", async (req, res): Promise<void> => {
  const actor = await context(req, res, "confirmation", true);
  if (!actor || !(await orderExists(String(req.params.id), res))) return;
  const records = getConfirmationRecords(await getMongoDb());
  const record = await records.findOne({ _id: String(req.params.recordId), orderRecordId: String(req.params.id) });
  if (!record) { res.status(404).json({ error: "Linked confirmation record not found." }); return; }
  const latestVersionNumber = latestActiveConfirmationRevisionNumber(record);
  if (!latestVersionNumber) { res.status(409).json({ error: "This confirmation has no active file version." }); return; }
  await records.updateOne({ _id: record._id }, { $set: { reviewedVersionNumber: latestVersionNumber, updatedAt: new Date() } });
  res.json({ confirmationId: record.confirmationId, orderRecordId: String(req.params.id), filesAttached: 0, linkedVersionNumber: record.linkedVersionNumber ?? latestVersionNumber });
});

router.post("/orders/:id/confirmation-records/:recordId/attach", async (req, res): Promise<void> => {
  const actor = await context(req, res, "confirmation", true);
  if (!actor || !(await orderExists(String(req.params.id), res))) return;
  const db = await getMongoDb();
  const records = getConfirmationRecords(db);
  const record = await records.findOne({ _id: String(req.params.recordId) });
  if (!record) { res.status(404).json({ error: "Confirmation record not found." }); return; }
  if (record.orderRecordId && record.orderRecordId !== String(req.params.id)) { res.status(409).json({ error: "This confirmation is already attached to another order." }); return; }
  const orderRecordId = String(req.params.id);
  const latestVersionNumber = latestActiveConfirmationRevisionNumber(record);
  if (!latestVersionNumber) { res.status(400).json({ error: "Upload an active confirmation file before linking it to an order." }); return; }
  const orderDocuments = getOrderDocumentMetadata(db);
  const now = new Date();
  const latestFile = <T extends { versionNumber?: number }>(versions: T[]) =>
    versions.reduce<{ file: T; versionNumber: number } | null>((latest, file, index) => {
      const versionNumber = file.versionNumber ?? index + 1;
      if (confirmationRevisionIsDeleted(record, versionNumber)) return latest;
      return !latest || versionNumber >= latest.versionNumber ? { file, versionNumber } : latest;
    }, null)?.file ?? null;
  const latestPdf = latestFile(record.pdfVersions);
  const latestExcel = latestFile(record.excelVersions);
  const latestExcelVersionNumber = latestExcel
    ? latestExcel.versionNumber ?? record.excelVersions.findIndex((file) => file === latestExcel) + 1
    : null;
  const excelInfoMatchesLatest = latestExcelVersionNumber !== null
    && (record.excelConfirmationVersion === latestExcelVersionNumber
      || (record.excelConfirmationVersion == null && Boolean(record.excelConfirmationInfo)));
  let excelConfirmationInfo = excelInfoMatchesLatest ? record.excelConfirmationInfo ?? null : null;
  if (latestExcel && !excelConfirmationInfo) {
    const excelPath = resolveProjectUploadPath(latestExcel.storagePath);
    if (!excelPath) {
      res.status(409).json({ error: "The linked confirmation workbook is unavailable. Re-upload its Excel file, then link it to the order again." });
      return;
    }
    try {
      excelConfirmationInfo = await extractConfirmationInfo(await readFile(excelPath), latestExcel.filename);
      await records.updateOne({ _id: record._id }, { $set: { excelConfirmationInfo, excelConfirmationVersion: latestExcelVersionNumber, updatedAt: now } });
    } catch (error) {
      req.log.warn({ err: error, recordId: record._id }, "Could not extract the linked confirmation workbook");
      res.status(409).json({ error: "The linked confirmation workbook could not be read. Re-upload its Excel file, then link it to the order again." });
      return;
    }
  }
  const files = [
    ...(latestPdf ? [{ file: latestPdf, kind: "pdf" as const }] : []),
    ...(latestExcel ? [{ file: latestExcel, kind: "excel" as const }] : []),
  ];
  for (const { file, kind } of files) {
    const confirmationInfo = kind === "excel" ? excelConfirmationInfo : null;
    const existing = await orderDocuments.findOne({ orderRecordId, confirmationRecordId: record._id, confirmationFileKind: kind, confirmationVersion: file.versionNumber ?? latestVersionNumber, archivedAt: { $exists: false } } as any);
    const values = {
      filename: file.filename, category: "confirmation", confirmationFileKind: kind, confirmationVersion: file.versionNumber ?? latestVersionNumber,
      contentType: file.contentType, sizeBytes: file.sizeBytes, storagePath: file.storagePath, uploadedBy: actor.id, uploadedAt: now, confirmationInfo,
    };
    if (existing) await orderDocuments.updateOne({ _id: existing._id }, { $set: values } as any);
    else await orderDocuments.insertOne({
      _id: randomUUID(), orderRecordId, quotationRequestId: null, confirmationRecordId: record._id, ...values, gridFsId: null,
    } as any);
  }
  await records.updateOne({ _id: record._id }, { $set: { orderRecordId, linkedVersionNumber: latestVersionNumber, reviewedVersionNumber: latestVersionNumber, updatedAt: now } });
  await event(orderRecordId, actor, "confirmation.attached", `${record.confirmationId} linked at v${latestVersionNumber}.`);
  res.json({ confirmationId: record.confirmationId, orderRecordId, filesAttached: files.length, linkedVersionNumber: latestVersionNumber });
});

router.patch("/confirmation/purchase-orders/:orderRecordId/client-decision", async (req, res): Promise<void> => {
  const params = UpdateClientConfirmationDecisionParams.safeParse(req.params);
  const body = UpdateClientConfirmationDecisionBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: "Invalid client decision." });
    return;
  }
  const actor = await context(req, res, "confirmation", true);
  if (!actor) return;

  const status = body.data.status;
  const note = body.data.note?.trim() ?? "";
  if (status !== "approved_by_client" && !note) {
    res.status(400).json({ error: "A reason is required when the client rejects or requests a revision." });
    return;
  }

  const db = await getMongoDb();
  const order = await getOrders(db).findOne({ _id: params.data.orderRecordId });
  if (!order) {
    res.status(404).json({ error: "Order not found." });
    return;
  }
  const updatedAt = new Date();
  const decisionNote = status === "approved_by_client" ? null : note;
  await getOrders(db).updateOne({ _id: order._id }, {
    $set: {
      clientConfirmationStatus: status,
      clientConfirmationNote: decisionNote,
      clientConfirmationUpdatedAt: updatedAt,
      clientConfirmationUpdatedBy: actor.name,
      updatedAt,
      updatedBy: actor.id,
    },
  });
  const label = status === "approved_by_client" ? "Approved By Client"
    : status === "rejected_by_client" ? "Rejected By Client"
      : "Revision Requested By Client";
  await event(order._id, actor, "client.confirmation.decision", `${label}${decisionNote ? `: ${decisionNote}` : ""}`);
  res.json(UpdateClientConfirmationDecisionResponse.parse({
    status,
    note: decisionNote,
    updatedAt: updatedAt.toISOString(),
    updatedBy: actor.name,
  }));
});

router.get("/orders/:id/windows", async (req, res): Promise<void> => {
  const p = ListOrderWindowsParams.safeParse(req.params); if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  const actor = await context(req, res);
  const order = actor ? await orderExists(p.data.id, res) : null;
  if (!actor || !order) return;
  const rows = await getOrderWindows(await getMongoDb()).find({ orderRecordId: p.data.id, archivedAt: null }).sort({ windowNo: 1 }).toArray();
  res.json(ListOrderWindowsResponse.parse(rows.map((row) => windowResponse(row, order))));
});

router.get("/orders/:id/qr-print-summary", async (req, res): Promise<void> => {
  const actor = await context(req, res);
  const order = actor ? await orderExists(String(req.params.id), res) : null;
  if (!actor || !order) return;
  const db = await getMongoDb();
  await expireQrPrintJobs(order._id);
  const windows = await getOrderWindows(db).find({ orderRecordId: order._id, archivedAt: null }).toArray();
  const pieces = windows.flatMap(windowPieces);
  const printedPieces = pieces.filter(isPiecePrinted).length;
  const visiblePieceIds = new Set(pieces.map((piece) => piece.id));
  const activeJobs = await getQrPrintJobs(db).find({ orderRecordId: order._id, state: "requested" }).toArray();
  const inProgressPieces = activeJobs.flatMap((job) => job.pieces
    .filter((piece) => visiblePieceIds.has(piece.pieceId))
    .map(({ pieceId, displayId }) => ({ pieceId, displayId, createdByName: job.createdByName })));
  const inProgressIds = new Set(inProgressPieces.map((piece) => piece.pieceId));
  const pendingPieces = pieces.filter((piece) => !isPiecePrinted(piece) && !inProgressIds.has(piece.id)).length;
  res.json({ totalPieces: pieces.length, printedPieces, pendingPieces, inProgressPieces });
});

const qrPrintSettingsResponse = (settings: Awaited<ReturnType<ReturnType<typeof getQrStickerSettings>["findOne"]>>) => ({
  ...(settings ?? DEFAULT_QR_STICKER_SETTINGS),
  defaultsUnconfirmed: !settings,
});
const printJobResponse = (job: QrPrintJobDocument) => ({
  id: job._id, orderId: job.orderId, mode: job.mode, pieceIds: job.pieceIds,
  pieces: job.pieces.map(({ windowId, pieceId, displayId, payload, clientName }) => ({ windowId, pieceId, displayId, payload, clientName })),
  createdBy: job.createdBy, createdByName: job.createdByName, createdAt: job.createdAt.toISOString(),
  state: job.state, confirmedAt: job.confirmedAt?.toISOString() ?? null,
  confirmedPieceIds: job.confirmedPieceIds, note: job.note,
});
const expireQrPrintJobs = async (orderRecordId: string, now = new Date()) =>
  getQrPrintJobs(await getMongoDb()).updateMany(
    { orderRecordId, state: "requested", createdAt: { $lte: new Date(now.getTime() - 15 * 60_000) } },
    { $set: { state: "expired" } },
  );

router.post("/orders/:id/qr-print-jobs", async (req, res): Promise<void> => {
  const actor = await context(req, res);
  const order = actor ? await orderExists(String(req.params.id), res) : null;
  if (!actor || !order) return;
  const body = req.body as { mode?: unknown; pieceIds?: unknown };
  if (!["all", "selected", "pending"].includes(String(body?.mode))) {
    res.status(400).json({ error: "Choose all, selected, or pending mode." }); return;
  }
  if (body.mode === "selected" && (!Array.isArray(body.pieceIds) || body.pieceIds.length === 0 ||
    body.pieceIds.some((id) => typeof id !== "string" || id.length > 200))) {
    res.status(400).json({ error: "Select at least one valid piece." }); return;
  }
  const db = await getMongoDb();
  const now = new Date();
  await expireQrPrintJobs(order._id, now);
  const allWindows = body.mode === "selected"
    ? await getOrderWindows(db).find({ orderRecordId: order._id }).toArray()
    : await getOrderWindows(db).find({ orderRecordId: order._id, archivedAt: null }).toArray();

  // Keep legacy materialization in memory until authorization and selection are validated.
  for (const window of allWindows) if (!window.pieces) window.pieces = createWindowPieces(window, true);
  const activeJobs = await getQrPrintJobs(db).find({ orderRecordId: order._id, state: "requested" }).toArray();
  const heldByPiece = new Map(activeJobs.flatMap((job) => job.pieces.map((piece) => [
    piece.pieceId,
    { name: job.createdByName, jobId: job._id },
  ] as const)));
  const candidates = allWindows.flatMap((window) => windowPieces(window).map((piece) => ({
    window,
    piece,
    storedPieceId: (window.pieces ?? []).find((item) => item.kind === piece.kind && item.pieceNo === piece.pieceNo)!.id,
  })));
  let selected = body.mode === "selected"
    ? candidates.filter(({ piece }) => (body.pieceIds as string[]).includes(piece.id))
    : candidates;
  if (body.mode === "selected" && selected.length !== new Set(body.pieceIds as string[]).size) {
    res.status(400).json({ error: "One or more selected pieces do not belong to this order." }); return;
  }
  const archivedSelected = body.mode === "selected" && selected.some(({ window }) => Boolean(window.archivedAt));
  if (archivedSelected && !hasModuleEdit(actor, "order.qr.reprint")) {
    res.status(403).json({ error: "Reprint access is required for archived windows." }); return;
  }
  if (body.mode === "pending") selected = selected.filter(({ piece }) => !isPiecePrinted(piece) && !heldByPiece.has(piece.id));
  const hasPrinted = selected.some(({ piece }) => isPiecePrinted(piece));
  const requiresReprint = archivedSelected || hasPrinted;
  if (requiresReprint && !hasModuleEdit(actor, "order.qr.reprint")) {
    res.status(403).json({ error: "QR sticker reprint access is required for already printed pieces." }); return;
  }
  if (!requiresReprint && !hasModuleEdit(actor, "order.qr.print")) {
    res.status(403).json({ error: "QR sticker printing access is required." }); return;
  }
  const touchedWindowIds = new Set(body.mode === "selected"
    ? selected.map(({ window }) => window._id)
    : allWindows.map((window) => window._id));
  for (const window of allWindows) {
    if (!touchedWindowIds.has(window._id) || await getOrderWindows(db).findOne({ _id: window._id, pieces: { $exists: true } })) continue;
    await getOrderWindows(db).updateOne({ _id: window._id, pieces: { $exists: false } }, { $set: { pieces: window.pieces } });
  }
  if (!selected.length) {
    const currentSettings = await getQrStickerSettings(db).findOne({ _id: QR_STICKER_SETTINGS_ID });
    res.json({
      job: null,
      pieces: [],
      stickerSettings: qrPrintSettingsResponse(currentSettings),
      inProgressPieces: [...heldByPiece.entries()].map(([pieceId, info]) => ({
        pieceId,
        displayId: candidates.find(({ piece }) => piece.id === pieceId)?.piece.id ?? pieceId,
        createdByName: info.name,
      })),
    });
    return;
  }
  const settings = await getQrStickerSettings(db).findOne({ _id: QR_STICKER_SETTINGS_ID });
  const pieces: QrPrintJobPieceDocument[] = selected.map(({ window, piece, storedPieceId }) => ({
    windowId: window._id,
    pieceId: piece.id,
    storedPieceId,
    displayId: pieceDisplayId(order, window, piece),
    payload: pieceQrPayload(order.orderId, window._id, piece.id),
    clientName: order.clientName,
  }));
  const job: QrPrintJobDocument = {
    _id: randomUUID(), orderRecordId: order._id, orderId: order.orderId,
    mode: requiresReprint ? "reprint" : body.mode as QrPrintJobDocument["mode"],
    pieceIds: pieces.map((piece) => piece.pieceId), pieces, createdBy: actor.id,
    createdByName: actor.name, createdAt: now, state: "requested", confirmedAt: null,
    confirmedPieceIds: [], note: null,
  };
  try {
    await getQrPrintJobs(db).insertOne(job);
  } catch (error) {
    if ((error as any)?.code === 11000) {
      res.status(409).json({ error: "One or more pieces are already in an open print job. Refresh the pending list and try again." }); return;
    }
    throw error;
  }
  res.status(201).json({
    job: printJobResponse(job),
    pieces,
    stickerSettings: qrPrintSettingsResponse(settings),
    inProgressPieces: [...heldByPiece.entries()].map(([pieceId, info]) => ({ pieceId, displayId: candidates.find(({ piece }) => piece.id === pieceId)?.piece.id ?? pieceId, createdByName: info.name })),
  });
});

router.post("/qr-print-jobs/:jobId/confirm", async (req, res): Promise<void> => {
  const actor = await context(req, res);
  if (!actor) return;
  const job = await getQrPrintJobs(await getMongoDb()).findOne({ _id: String(req.params.jobId) });
  if (!job) { res.status(404).json({ error: "QR print job not found." }); return; }
  if (job.createdBy !== actor.id && !actor.masterAdmin && !hasModuleEdit(actor, "order.qr.reprint")) {
    res.status(403).json({ error: "Only the job creator or an administrator can confirm this print job." }); return;
  }
  const db = await getMongoDb();
  if (job.state === "confirmed") { res.json(printJobResponse(job)); return; }
  if (job.state !== "requested" || Date.now() - job.createdAt.getTime() >= 15 * 60_000) {
    await getQrPrintJobs(db).updateOne({ _id: job._id, state: "requested" }, { $set: { state: "expired" } });
    res.status(409).json({ error: "This print job has expired or is no longer open." }); return;
  }
  const requestedIds = (req.body as { printedPieceIds?: unknown })?.printedPieceIds;
  const printedIds = requestedIds === undefined ? job.pieceIds : Array.isArray(requestedIds) ? requestedIds : null;
  if (!printedIds || printedIds.some((id) => typeof id !== "string" || !job.pieceIds.includes(id))) {
    res.status(400).json({ error: "Printed piece IDs must belong to this print job." }); return;
  }
  const windows = await getOrderWindows(db).find({ _id: { $in: job.pieces.map((piece) => piece.windowId) }, orderRecordId: job.orderRecordId }).toArray();
  const windowById = new Map(windows.map((window) => [window._id, window]));
  const confirmedAt = new Date();
  for (const item of job.pieces.filter((piece) => printedIds.includes(piece.pieceId))) {
    const window = windowById.get(item.windowId);
    if (!window) continue;
    const pieces = window.pieces ?? createWindowPieces(window, true);
    const stored = pieces.find((piece) => piece.id === item.storedPieceId);
    if (!stored) continue;
    if (stored.qrPrint?.lastPrintJobId !== job._id) {
      const qrPrint = stored.qrPrint ?? { status: "printed" as const, printCount: 0, firstPrintedAt: null, lastPrintedAt: null, lastPrintedBy: null };
      stored.qrPrint = {
        status: "printed",
        printCount: qrPrint.printCount + 1,
        firstPrintedAt: qrPrint.firstPrintedAt ?? confirmedAt,
        lastPrintedAt: confirmedAt,
        lastPrintedBy: actor.id,
        lastPrintJobId: job._id,
      } as OrderWindowPieceDocument["qrPrint"];
    }
    await getOrderWindows(db).updateOne({ _id: window._id }, { $set: { pieces } });
  }
  await getQrPrintJobs(db).updateOne({ _id: job._id, state: "requested" }, { $set: { state: "confirmed", confirmedAt, confirmedPieceIds: printedIds } });
  const updated = await getQrPrintJobs(db).findOne({ _id: job._id });
  await event(job.orderRecordId, actor, "qr.stickers.confirmed", `Confirmed ${printedIds.length} QR sticker(s) from ${job.mode} job.`);
  res.json(printJobResponse(updated!));
});

router.post("/qr-print-jobs/:jobId/cancel", async (req, res): Promise<void> => {
  const actor = await context(req, res);
  if (!actor) return;
  const db = await getMongoDb();
  const job = await getQrPrintJobs(db).findOne({ _id: String(req.params.jobId), state: "requested" });
  if (!job) { res.status(404).json({ error: "Open QR print job not found." }); return; }
  if (job.createdBy !== actor.id && !actor.masterAdmin) {
    res.status(403).json({ error: "Only the job creator or a Master Admin can cancel this print job." }); return;
  }
  await getQrPrintJobs(db).updateOne({ _id: job._id, state: "requested" }, { $set: { state: "cancelled" } });
  await event(job.orderRecordId, actor, "qr.stickers.cancelled", `Cancelled QR sticker job with ${job.pieceIds.length} piece(s).`);
  res.json({ id: job._id, state: "cancelled" });
});

router.post("/orders/:id/qr-pieces/mark-pending", async (req, res): Promise<void> => {
  const actor = await context(req, res);
  const order = actor ? await orderExists(String(req.params.id), res) : null;
  if (!actor || !order) return;
  if (!actor.masterAdmin) { res.status(403).json({ error: "Master Admin access is required." }); return; }
  const ids = (req.body as { pieceIds?: unknown })?.pieceIds;
  if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== "string")) {
    res.status(400).json({ error: "Select one or more pieces." }); return;
  }
  const db = await getMongoDb();
  const windows = await getOrderWindows(db).find({ orderRecordId: order._id, archivedAt: null }).toArray();
  const selectableIds = new Set(windows.flatMap((window) => windowPieces(window).map((piece) => piece.id)));
  if ((ids as string[]).some((id) => !selectableIds.has(id))) {
    res.status(400).json({ error: "One or more selected pieces do not belong to an active window in this order." }); return;
  }
  let updatedCount = 0;
  for (const window of windows) {
    const pieces = window.pieces ?? createWindowPieces(window, true);
    let windowChanged = false;
    for (const piece of windowPieces({ ...window, pieces })) {
      if ((ids as string[]).includes(piece.id)) {
        const stored = pieces.find((candidate) => candidate.kind === piece.kind && candidate.pieceNo === piece.pieceNo)!;
        stored.qrPrint = { status: "pending", printCount: stored.qrPrint?.printCount ?? 0, firstPrintedAt: stored.qrPrint?.firstPrintedAt ?? null, lastPrintedAt: stored.qrPrint?.lastPrintedAt ?? null, lastPrintedBy: stored.qrPrint?.lastPrintedBy ?? null };
        updatedCount++;
        windowChanged = true;
      }
    }
    if (windowChanged) await getOrderWindows(db).updateOne({ _id: window._id }, { $set: { pieces } });
  }
  await event(order._id, actor, "qr.stickers.mark_pending", `Marked ${updatedCount} piece(s) pending for QR sticker printing.`);
  res.json({ updatedCount });
});

router.get("/settings/qr-stickers", async (req, res): Promise<void> => {
  const actor = await context(req, res);
  if (!actor) return;
  const settings = await getQrStickerSettings(await getMongoDb()).findOne({ _id: QR_STICKER_SETTINGS_ID });
  res.json(qrPrintSettingsResponse(settings));
});
router.put("/settings/qr-stickers", async (req, res): Promise<void> => {
  const actor = await context(req, res);
  if (!actor) return;
  if (!actor.masterAdmin) { res.status(403).json({ error: "Master Admin access is required." }); return; }
  const settings = validateQrStickerSettings(req.body);
  if (!settings) { res.status(400).json({ error: "Sticker settings are invalid or outside the supported ranges." }); return; }
  const now = new Date();
  const db = await getMongoDb();
  await getQrStickerSettings(db).updateOne(
    { _id: QR_STICKER_SETTINGS_ID },
    { $set: { ...settings, updatedBy: actor.id, updatedAt: now } },
    { upsert: true },
  );
  await getQrStickerSettingsAudit(db).insertOne({
    _id: randomUUID(), actorId: actor.id, actorName: actor.name, createdAt: now, settings,
  });
  res.json({ ...settings, defaultsUnconfirmed: false, updatedBy: actor.id, updatedAt: now.toISOString() });
});
router.get("/orders/:id/windows/import-template", async (req, res): Promise<void> => {
  const actor = await context(req, res, "measurements");
  if (!actor || !(await orderExists(String(req.params.id), res))) return;
  const bytes = createWindowListTemplate();
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="window-list-template.xlsx"');
  res.send(bytes);
});
router.post("/orders/:id/windows/import-preview/:filename", async (req, res, next): Promise<void> => {
  const actor = await context(req, res, "measurements");
  if (!actor || !(await orderExists(String(req.params.id), res))) return;
  const filename = String(req.params.filename || "");
  if (!/\.(xlsx|xlsm|xls|csv|pdf)$/i.test(filename)) {
    res.status(400).json({ error: "Choose an Excel workbook or PDF." });
    return;
  }
  expressRaw(req, res, next, async () => {
    const body = req.body as Buffer;
    if (!body?.length) { res.status(400).json({ error: "The selected file is empty." }); return; }
    if (body.length > 10 * 1024 * 1024) { res.status(413).json({ error: "Choose a file no larger than 10 MiB." }); return; }
    try {
      const sheet = typeof req.query.sheet === "string" ? req.query.sheet : undefined;
      const sheets = /\.pdf$/i.test(filename) ? [await parseWindowListPdf(body, filename)] : parseWindowListWorkbook(body, sheet);
      res.json({ filename, sheets });
    } catch (error) {
      res.status(422).json({ error: error instanceof Error ? error.message : "The workbook could not be parsed." });
    }
  });
});
router.post("/orders/:id/windows/import", async (req, res): Promise<void> => {
  const id = String(req.params.id);
  const actor = await context(req, res, "measurements", true);
  if (!actor) return;
  const order = await getOrders(await getMongoDb()).findOne({ _id: id });
  if (!order) { res.status(404).json({ error: "Order not found." }); return; }
  if (!Array.isArray(req.body?.rows) || req.body.rows.length < 1 || req.body.rows.length > MAX_WINDOW_IMPORT_ROWS) {
    res.status(400).json({ error: `Import between 1 and ${MAX_WINDOW_IMPORT_ROWS} window rows at a time.` }); return;
  }
      const parsed = req.body.rows.map((row: unknown) => CreateOrderWindowBody.safeParse(row));
  const invalid = parsed.find((result: any) => !result.success);
  if (invalid) { res.status(400).json({ error: invalid.error.message }); return; }
  const inputs = parsed.map((result: any) => result.data);
  if (inputs.some((row: any) => row.lotId && !(order.lots ?? []).some((lot: any) => lot.lotId === row.lotId))) {
    res.status(400).json({ error: "A selected lot does not belong to this order." }); return;
  }
  if (order.clientType !== "Project" && inputs.some((row: any) => row.lotId)) {
    res.status(400).json({ error: "Retail order windows cannot be assigned to project lots." }); return;
  }
  if (!hasModuleEdit(actor, "window-readiness") && inputs.some((row: any) => row.frameStatus !== "pending" || row.shutterStatus !== "pending" || row.pendingReason)) {
    res.status(403).json({ error: "window-readiness editing access is required to set readiness fields." }); return;
  }
  if (!hasModuleEdit(actor, "glass-procurement") && inputs.some((row: any) => row.glassStatus !== "pending")) {
    res.status(403).json({ error: "glass-procurement editing access is required to set glass status." }); return;
  }
  const db = await getMongoDb();
  const numbers = inputs.map((row: any) => String(row.windowNo).trim().toLocaleLowerCase());
  if (new Set(numbers).size !== numbers.length || await getOrderWindows(db).countDocuments({ orderRecordId: id, archivedAt: null, windowNo: { $in: inputs.map((row: any) => row.windowNo) } })) {
    res.status(409).json({ error: "Window numbers must be unique in this order." }); return;
  }
  const now = new Date();
  const windows: OrderWindowDocument[] = inputs.map((input: any, index: number) => {
    const frameCount = input.frameCount ?? 1;
    const sourceRow = req.body.rows[index] as Record<string, unknown>;
    return {
      _id: randomUUID(), orderRecordId: id, ...input, frameCount,
      pieces: [
        ...Array.from({ length: frameCount }, (_, i) => ({ id: randomUUID(), kind: "frame" as const, pieceNo: i + 1, status: "pending" as const, qrPrint: { status: "pending" as const, printCount: 0, firstPrintedAt: null, lastPrintedAt: null, lastPrintedBy: null } })),
        ...Array.from({ length: input.glassShutterCount ?? 0 }, (_, i) => ({ id: randomUUID(), kind: "glass_shutter" as const, pieceNo: i + 1, status: "pending" as const, qrPrint: { status: "pending" as const, printCount: 0, firstPrintedAt: null, lastPrintedAt: null, lastPrintedBy: null } })),
        ...Array.from({ length: input.meshShutterCount ?? 0 }, (_, i) => ({ id: randomUUID(), kind: "mesh_shutter" as const, pieceNo: i + 1, status: "pending" as const, qrPrint: { status: "pending" as const, printCount: 0, firstPrintedAt: null, lastPrintedAt: null, lastPrintedBy: null } })),
      ],
      location: input.location ?? null, glassType: input.glassType ?? null, meshType: order.meshType ?? null,
      glassShutterCount: input.glassShutterCount ?? null, glassShutterReadyCount: input.glassShutterReadyCount ?? 0,
      meshShutterCount: input.meshShutterCount ?? null, meshShutterReadyCount: input.meshShutterReadyCount ?? 0,
      frameStatus: hasModuleEdit(actor, "window-readiness") ? input.frameStatus : "pending",
      shutterStatus: !hasApplicableShutters(input)
        ? "ready"
        : hasModuleEdit(actor, "window-readiness") ? input.shutterStatus : "pending",
      glassStatus: hasModuleEdit(actor, "glass-procurement") ? input.glassStatus : "pending",
      pendingReason: hasModuleEdit(actor, "window-readiness") ? input.pendingReason ?? null : null,
      sqFt: Math.round((input.widthMm * input.heightMm / 92903.04) * 1000) / 1000,
      importedDetails: {
        lockType: typeof sourceRow.lockType === "string" ? sourceRow.lockType : "",
        profile: typeof sourceRow.profile === "string" ? sourceRow.profile : "",
        mesh: typeof sourceRow.mesh === "string" ? sourceRow.mesh : "",
      },
      source: req.body.source === "confirmation" ? "confirmation" : "window_list",
      sourceFilename: typeof req.body.filename === "string" ? req.body.filename.slice(0, 255) : null,
      createdBy: actor.id, createdAt: now, updatedBy: actor.id, updatedAt: now,
    } as OrderWindowDocument;
  });
  try {
    await getOrderWindows(db).insertMany(windows, { ordered: true });
    await event(id, actor, "window.list.imported", `Imported ${windows.length} window rows from ${String(req.body.filename || "file")} (${String(req.body.source || "Excel")}).`);
  } catch (error) {
    await getOrderWindows(db).deleteMany({ orderRecordId: id, _id: { $in: windows.map((window) => window._id) } }).catch((rollbackError: unknown) => req.log.error({ err: rollbackError, orderId: id }, "Window import rollback failed"));
    throw error;
  }
  res.status(201).json({ created: windows.length, windows: windows.map((window) => windowResponse(window, order)) });
});
router.post("/orders/:id/windows", async (req, res): Promise<void> => {
  const p = CreateOrderWindowParams.safeParse(req.params), b = CreateOrderWindowBody.safeParse(req.body); if (!p.success) { res.status(400).json({ error: p.error.message }); return; } if (!b.success) { res.status(400).json({ error: b.error.message }); return; }
  if ((b.data.glassShutterCount != null && b.data.glassShutterReadyCount != null && b.data.glassShutterReadyCount > b.data.glassShutterCount) || (b.data.meshShutterCount != null && b.data.meshShutterReadyCount != null && b.data.meshShutterReadyCount > b.data.meshShutterCount)) { res.status(400).json({ error: "Ready shutter counts cannot exceed total shutter counts." }); return; }
  const actor = await context(req, res, "measurements", true); if (!actor) return;
  const order = await getOrders(await getMongoDb()).findOne({ _id: p.data.id }); if (!order) { res.status(404).json({ error: "Order not found." }); return; }
  if (b.data.lotId && !(order.lots ?? []).some((lot) => lot.lotId === b.data.lotId)) { res.status(400).json({ error: "Choose a lot that belongs to this order." }); return; }
  if (order.clientType !== "Project" && b.data.lotId) { res.status(400).json({ error: "Retail order windows cannot be assigned to project lots." }); return; }
  if (!hasModuleEdit(actor, "window-readiness") && (b.data.frameStatus !== "pending" || b.data.shutterStatus !== "pending" || b.data.pendingReason)) { res.status(403).json({ error: "window-readiness editing access is required to set readiness fields." }); return; }
  if (!hasModuleEdit(actor, "glass-procurement") && b.data.glassStatus !== "pending") { res.status(403).json({ error: "glass-procurement editing access is required to set glass status." }); return; }
     const now = new Date(); const frameCount = b.data.frameCount ?? 1; const w: OrderWindowDocument = { _id: randomUUID(), orderRecordId: p.data.id, ...b.data, frameCount, pieces: [
       ...Array.from({ length: frameCount }, (_, i) => ({ id: randomUUID(), kind: "frame" as const, pieceNo: i + 1, status: "pending" as const, qrPrint: { status: "pending" as const, printCount: 0, firstPrintedAt: null, lastPrintedAt: null, lastPrintedBy: null } })),
       ...Array.from({ length: b.data.glassShutterCount ?? 0 }, (_, i) => ({ id: randomUUID(), kind: "glass_shutter" as const, pieceNo: i + 1, status: "pending" as const, qrPrint: { status: "pending" as const, printCount: 0, firstPrintedAt: null, lastPrintedAt: null, lastPrintedBy: null } })),
       ...Array.from({ length: b.data.meshShutterCount ?? 0 }, (_, i) => ({ id: randomUUID(), kind: "mesh_shutter" as const, pieceNo: i + 1, status: "pending" as const, qrPrint: { status: "pending" as const, printCount: 0, firstPrintedAt: null, lastPrintedAt: null, lastPrintedBy: null } })),
      ], location: b.data.location ?? null, glassType: b.data.glassType ?? null, meshType: order.meshType ?? null, glassShutterCount: b.data.glassShutterCount ?? null, glassShutterReadyCount: b.data.glassShutterReadyCount ?? 0, meshShutterCount: b.data.meshShutterCount ?? null, meshShutterReadyCount: b.data.meshShutterReadyCount ?? 0, frameStatus: hasModuleEdit(actor, "window-readiness") ? b.data.frameStatus : "pending", shutterStatus: !hasApplicableShutters(b.data) ? "ready" : hasModuleEdit(actor, "window-readiness") ? b.data.shutterStatus : "pending", glassStatus: hasModuleEdit(actor, "glass-procurement") ? b.data.glassStatus : "pending", pendingReason: hasModuleEdit(actor, "window-readiness") ? b.data.pendingReason ?? null : null, sqFt: Math.round((b.data.widthMm * b.data.heightMm / 92903.04) * 1000) / 1000, source: "manual", sourceFilename: null, createdBy: actor.id, createdAt: now, updatedBy: actor.id, updatedAt: now };
  try { await getOrderWindows(await getMongoDb()).insertOne(w); } catch (e) { if ((e as any)?.code === 11000) { res.status(409).json({ error: "Window number already exists for this order." }); return; } throw e; }
   await event(p.data.id, actor, "window.created", `Added window ${w.windowNo}.`); res.status(201).json(CreateOrderWindowResponse.parse(windowResponse(w, order)));
});
router.post("/orders/:id/windows/mark-all-ready", async (req, res): Promise<void> => {
  const params = MarkAllOrderWindowsReadyParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const actor = await context(req, res);
  if (!actor) return;
  const order = await orderExists(params.data.id, res);
  if (!order) return;
  if (!requireModuleEdit(actor, res, "window-readiness")) return;
  if (!requireModuleEdit(actor, res, "glass-procurement")) return;

  const db = await getMongoDb();
  const windows = await getOrderWindows(db).find({ orderRecordId: params.data.id, archivedAt: null }).toArray();
  const operations: Array<{
    updateOne: {
      filter: { _id: string; orderRecordId: string; archivedAt: null };
      update: { $set: Partial<OrderWindowDocument> };
    };
  }> = [];
  let updatedPieces = 0;
  for (const window of windows) {
    const pieces = window.pieces?.map((piece) => {
      if (piece.status !== "ready") updatedPieces += 1;
      return { ...piece, status: "ready" as const };
    });
    const needsUpdate = window.frameStatus !== "ready"
      || window.shutterStatus !== "ready"
      || window.glassStatus !== "received"
      || window.pendingReason !== null
      || Boolean(window.pieces?.some((piece) => piece.status !== "ready"))
      || (window.glassShutterCount != null && window.glassShutterReadyCount !== window.glassShutterCount)
      || (window.meshShutterCount != null && window.meshShutterReadyCount !== window.meshShutterCount);
    if (!needsUpdate) continue;

    const changes: Partial<OrderWindowDocument> = {
      frameStatus: "ready",
      shutterStatus: "ready",
      glassStatus: "received",
      pendingReason: null,
      updatedAt: new Date(),
      updatedBy: actor.id,
    };
    if (pieces) changes.pieces = pieces;
    if (window.glassShutterCount != null) changes.glassShutterReadyCount = window.glassShutterCount;
    if (window.meshShutterCount != null) changes.meshShutterReadyCount = window.meshShutterCount;
    operations.push({
      updateOne: {
        filter: { _id: window._id, orderRecordId: params.data.id, archivedAt: null },
        update: { $set: changes },
      },
    });
  }

  if (operations.length) {
    await getOrderWindows(db).bulkWrite(operations);
    await event(params.data.id, actor, "windows.bulk.ready", `Marked ${operations.length} window(s) ready, including ${updatedPieces} frame and shutter piece(s).`);
  }
  res.json(MarkAllOrderWindowsReadyResponse.parse({ updatedWindows: operations.length, updatedPieces }));
});
router.patch("/orders/:id/windows/:windowId", async (req, res): Promise<void> => {
  const p = UpdateOrderWindowParams.safeParse(req.params), b = UpdateOrderWindowBody.safeParse(req.body); if (!p.success) { res.status(400).json({ error: p.error.message }); return; } if (!b.success) { res.status(400).json({ error: b.error.message }); return; }
  const actor = await context(req, res); if (!actor) return;
  const db = await getMongoDb(); const old = await getOrderWindows(db).findOne({ _id: p.data.windowId, orderRecordId: p.data.id, archivedAt: null });
  if (!old) {
    if (b.data.pieceId && b.data.pieceStatus && b.data.scannerRole === "ready") {
      const order = await getOrders(db).findOne({ _id: p.data.id });
      const scannedAt = new Date();
      await getDispatchScanEvents(db).insertOne({
        _id: randomUUID(), lotId: null, stationRole: "ready", orderRecordId: p.data.id,
        orderId: order?.orderId ?? null, clientName: order?.clientName ?? null,
        windowId: p.data.windowId, windowNo: null, pieceId: b.data.pieceId,
        displayId: b.data.pieceId, pieceKind: null, pieceNo: null,
        result: "not_found", message: "Window not found.", scannedAt,
        scannedById: actor.id, scannedBy: actor.name, scannedByName: actor.name,
      });
    }
    res.status(404).json({ error: "Window not found." });
    return;
  }
  if (b.data.pieceId && b.data.pieceStatus) {
    if (b.data.scannerRole !== "ready") { res.status(403).json({ error: "This device is not configured as the Ready scanner." }); return; }
    const pieces = windowPieces(old);
    const piece = pieces.find((item) => item.id === b.data.pieceId
      || Boolean(old.lotId && matchesProjectPieceId(
        b.data.pieceId!,
        old.lotId,
        old.windowNo,
        item.kind,
        item.pieceNo,
      )));
    if (!piece) {
      const order = await getOrders(db).findOne({ _id: p.data.id });
      const scannedAt = new Date();
      await getDispatchScanEvents(db).insertOne({
        _id: randomUUID(), lotId: null, stationRole: "ready", orderRecordId: p.data.id,
        orderId: order?.orderId ?? null, clientName: order?.clientName ?? null,
        windowId: old._id, windowNo: old.windowNo, pieceId: b.data.pieceId,
        displayId: b.data.pieceId, pieceKind: null, pieceNo: null,
        result: "not_found", message: "Piece QR does not belong to this window.", scannedAt,
        scannedById: actor.id, scannedBy: actor.name, scannedByName: actor.name,
      });
      res.status(404).json({ error: "Piece QR does not belong to this window." });
      return;
    }
    if (!(piece.kind === "glass_shutter" ? requireModuleEdit(actor, res, "glass-procurement") : requireModuleEdit(actor, res, "window-readiness"))) return;
    const wasReady = piece.status === "ready";
    piece.status = b.data.pieceStatus;
    piece.dispatchStatus ??= "pending";
    const frames = pieces.filter((item) => item.kind === "frame");
    const glass = pieces.filter((item) => item.kind === "glass_shutter");
    const mesh = pieces.filter((item) => item.kind === "mesh_shutter");
    const frameStatus: OrderWindowDocument["frameStatus"] = frames.length > 0 && frames.every((item) => item.status === "ready") ? "ready" : frames.some((item) => item.status === "ready") ? "in_progress" : "pending";
    const shutterPieces = [...glass, ...mesh];
    const shutterStatus: OrderWindowDocument["shutterStatus"] = shutterPieces.length === 0
      ? "ready"
      : shutterPieces.every((item) => item.status === "ready") ? "ready" : shutterPieces.some((item) => item.status === "ready") ? "in_progress" : "pending";
    const glassStatus: OrderWindowDocument["glassStatus"] = glass.length > 0 && glass.every((item) => item.status === "ready") ? "received" : glass.some((item) => item.status === "ready") ? "partial" : "pending";
    const scannedAt = new Date();
    const updates = { pieces, frameStatus, shutterStatus, glassStatus, glassShutterReadyCount: glass.filter((item) => item.status === "ready").length, meshShutterReadyCount: mesh.filter((item) => item.status === "ready").length, updatedAt: scannedAt, updatedBy: actor.id };
    await getOrderWindows(db).updateOne({ _id: old._id }, { $set: updates });
    const updated = await getOrderWindows(db).findOne({ _id: old._id });
    const order = await getOrders(db).findOne({ _id: p.data.id });
    await getDispatchScanEvents(db).insertOne({
      _id: randomUUID(),
      lotId: piece.dispatchLotId ?? null,
      stationRole: "ready",
      orderRecordId: p.data.id,
      orderId: order?.orderId ?? null,
      clientName: order?.clientName ?? null,
      windowId: old._id,
      windowNo: old.windowNo,
      pieceId: piece.id,
      displayId: pieceDisplayId(order ?? { orderId: p.data.id, clientType: null }, old, piece),
      pieceKind: piece.kind,
      pieceNo: piece.pieceNo,
      result: wasReady ? "duplicate" : "ready",
      message: wasReady ? "This piece was already Ready." : "Piece marked Ready.",
      scannedAt,
      scannedById: actor.id,
      scannedBy: actor.name,
      scannedByName: actor.name,
    });
    await event(p.data.id, actor, "window.piece.ready", `Marked ${piece.kind.replaceAll("_", " ")} ${piece.pieceNo} ready for ${old.windowNo}.`);
    res.json(UpdateOrderWindowResponse.parse(windowResponse(updated!, order ?? undefined)));
    return;
  }
  const proposedWindow = { ...old, ...b.data };
  if ((proposedWindow.glassShutterCount != null && proposedWindow.glassShutterReadyCount != null && proposedWindow.glassShutterReadyCount > proposedWindow.glassShutterCount) || (proposedWindow.meshShutterCount != null && proposedWindow.meshShutterReadyCount != null && proposedWindow.meshShutterReadyCount > proposedWindow.meshShutterCount)) { res.status(400).json({ error: "Ready shutter counts cannot exceed total shutter counts." }); return; }
   const keys = Object.keys(b.data); const measurement = keys.some(k => ["windowNo", "widthMm", "heightMm", "windowType", "location", "glassType", "meshType", "trackCount"].includes(k)); const readiness = keys.some(k => ["frameCount", "frameStatus", "shutterStatus", "pendingReason", "glassShutterCount", "glassShutterReadyCount", "meshShutterCount", "meshShutterReadyCount"].includes(k)); const glass = keys.includes("glassStatus");
  const order = await getOrders(db).findOne({ _id: p.data.id });
  if (keys.includes("lotId")) {
    if (!order || (b.data.lotId && !(order.lots ?? []).some((lot) => lot.lotId === b.data.lotId))) { res.status(400).json({ error: "Choose a lot that belongs to this order." }); return; }
    if (order.clientType !== "Project" && b.data.lotId) { res.status(400).json({ error: "Retail order windows cannot be assigned to project lots." }); return; }
    if ((order.dispatches ?? []).some((dispatch) => dispatch.windowIds.includes(old._id))) { res.status(409).json({ error: "A window included in a dispatch cannot be reassigned to another lot." }); return; }
    if (!requireModuleEdit(actor, res, "order-hub")) return;
  }
  if (keys.length === 0) { res.status(400).json({ error: "At least one window field must be provided." }); return; }
  if (measurement && !requireModuleEdit(actor, res, "measurements")) return;
  if (readiness && !requireModuleEdit(actor, res, "window-readiness")) return;
  if (glass && !requireModuleEdit(actor, res, "glass-procurement")) return;
  const changedKeys = keys.filter(k => (old as any)[k] !== (b.data as any)[k]);
  if (changedKeys.length === 0) { res.json(UpdateOrderWindowResponse.parse(windowResponse(old, order ?? undefined))); return; }
  const changes = Object.fromEntries(changedKeys.map(k => [k, (b.data as any)[k]]));
  const next = { ...old, ...changes };
  const sqFt = next.widthMm !== null && next.heightMm !== null ? Math.round((next.widthMm * next.heightMm / 92903.04) * 1000) / 1000 : null;
  const updates: any = { ...changes, sqFt, updatedAt: new Date(), updatedBy: actor.id };
   if (!hasApplicableShutters(next)) updates.shutterStatus = "ready";
  let pieceCountWarning: string | null = null;
  if (["frameCount", "glassShutterCount", "meshShutterCount"].some((key) => keys.includes(key))) {
    const reconciled = reconcileWindowPieceCounts(old, {
      frameCount: keys.includes("frameCount") ? next.frameCount : undefined,
      glassShutterCount: keys.includes("glassShutterCount") ? next.glassShutterCount : undefined,
      meshShutterCount: keys.includes("meshShutterCount") ? next.meshShutterCount : undefined,
    });
    if (reconciled.error) { res.status(409).json({ error: reconciled.error }); return; }
    updates.pieces = reconciled.pieces;
    if (!hasApplicableShutters({ ...next, pieces: reconciled.pieces })) {
      updates.shutterStatus = "ready";
    }
    if (reconciled.printedRemoved) pieceCountWarning = `${reconciled.printedRemoved} removed piece(s) already had QR stickers; the physical labels still exist.`;
  }
  try { await getOrderWindows(db).updateOne({ _id: old._id }, { $set: updates }); } catch (e) { if ((e as any)?.code === 11000) { res.status(409).json({ error: "Window number already exists for this order." }); return; } throw e; }
   const updated = await getOrderWindows(db).findOne({ _id: old._id });
   await event(p.data.id, actor, "window.updated", `Updated window ${old.windowNo}.${pieceCountWarning ? ` ${pieceCountWarning}` : ""}`);
   res.json(UpdateOrderWindowResponse.parse(windowResponse(updated!, order ?? undefined, pieceCountWarning)));
});
router.delete("/orders/:id/windows/extracted", async (req, res): Promise<void> => {
  const p = DeleteExtractedOrderWindowsParams.safeParse(req.params);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  const actor = await context(req, res, "measurements", true);
  const order = actor ? await orderExists(p.data.id, res) : null;
  if (!actor || !order) return;

  const db = await getMongoDb();
  const windows = await getOrderWindows(db).find({
    orderRecordId: p.data.id,
    archivedAt: null,
    source: { $in: ["window_list", "confirmation"] },
  }).toArray();
  if (!windows.length) { res.json({ deleted: 0 }); return; }

  const windowIds = new Set(windows.map((window) => window._id));
  const dispatched = (order.dispatches ?? []).some((dispatch) =>
    dispatch.windowIds.some((windowId) => windowIds.has(windowId)),
  );
  if (dispatched) {
    res.status(409).json({ error: "Some extracted windows are assigned to a dispatch. Remove them from the dispatch before deleting." });
    return;
  }

  const pieceIds = [...new Set(windows.flatMap((window) => windowPieces(window).map((piece) => piece.id)))];
  const activePrintJob = pieceIds.length > 0 && await getQrPrintJobs(db).findOne({
    orderRecordId: p.data.id,
    state: "requested",
    pieceIds: { $in: pieceIds },
  });
  if (activePrintJob) {
    res.status(409).json({ error: "Some extracted windows have an active QR print job. Wait for it to finish or cancel it before deleting." });
    return;
  }

  const result = await getOrderWindows(db).deleteMany({
    _id: { $in: [...windowIds] },
    orderRecordId: p.data.id,
    archivedAt: null,
    source: { $in: ["window_list", "confirmation"] },
  });
  const deleted = result.deletedCount;
  if (deleted) await event(p.data.id, actor, "window.extracted.deleted", `Deleted ${deleted} extracted window${deleted === 1 ? "" : "s"}.`);
  res.json({ deleted });
});
router.delete("/orders/:id/windows/:windowId", async (req, res): Promise<void> => {
  const p = DeleteOrderWindowParams.safeParse(req.params);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  const actor = await context(req, res, "measurements", true);
  const order = actor ? await orderExists(p.data.id, res) : null;
  if (!actor || !order) return;

  const db = await getMongoDb();
  const window = await getOrderWindows(db).findOne({
    _id: p.data.windowId,
    orderRecordId: p.data.id,
    archivedAt: null,
  });
  if (!window) { res.status(404).json({ error: "Window not found." }); return; }
  if ((order.dispatches ?? []).some((dispatch) => dispatch.windowIds.includes(window._id))) {
    res.status(409).json({ error: "This window is assigned to a dispatch. Remove it from the dispatch before deleting." });
    return;
  }
  const pieceIds = windowPieces(window).map((piece) => piece.id);
  const activePrintJob = pieceIds.length > 0 && await getQrPrintJobs(db).findOne({
    orderRecordId: p.data.id,
    state: "requested",
    pieceIds: { $in: pieceIds },
  });
  if (activePrintJob) {
    res.status(409).json({ error: "This window has an active QR print job. Wait for it to finish or cancel it before deleting." });
    return;
  }
  await getOrderWindows(db).deleteOne({ _id: window._id, orderRecordId: p.data.id, archivedAt: null });
  await event(p.data.id, actor, "window.deleted", `Deleted window ${window.windowNo}.`);
  res.status(204).send();
});

router.get("/orders/:id/payments", async (req, res): Promise<void> => {
  const p = ListOrderPaymentsParams.safeParse(req.params);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  const actor = await context(req, res, "payments");
  if (!actor || !(await orderExists(p.data.id, res))) return;
  const rows = await getOrderPayments(await getMongoDb()).find({ orderRecordId: p.data.id }).sort({ createdAt: -1 }).toArray();
  res.json(ListOrderPaymentsResponse.parse(rows.map(paymentResponse)));
});
router.post("/orders/:id/payments", async (req, res): Promise<void> => {
  const p = RecordOrderPaymentParams.safeParse(req.params);
  const b = RecordOrderPaymentBody.safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  if (!b.success) { res.status(400).json({ error: b.error.message }); return; }
  const actor = await context(req, res, "payments", true);
  const order = actor ? await orderExists(p.data.id, res) : null;
  if (!actor || !order) return;
  const db = await getMongoDb();
  const progress = (await getPaymentProgressMap(db, new Map([[order._id, order]]))).get(order._id)!;
  if (order.orderValue != null && progress.paid + b.data.amount > order.orderValue) {
    res.status(400).json({ error: "Payment exceeds the remaining order balance." });
    return;
  }
  const paidAt = new Date(b.data.paidAt);
  if (Number.isNaN(paidAt.getTime())) { res.status(400).json({ error: "Invalid payment date." }); return; }
  const payment = {
    _id: randomUUID(), orderRecordId: p.data.id, amount: b.data.amount, method: b.data.method,
    reference: b.data.reference ?? null, notes: b.data.notes ?? null, paidAt, status: "received" as const,
    voidReason: null, bouncedAt: null, bounceReason: null, bouncedBy: null, createdBy: actor.id, createdAt: new Date(),
  };
  await getOrderPayments(db).insertOne(payment);
  await event(p.data.id, actor, "payment.recorded", `Recorded payment of ${payment.amount}.`);
  res.status(201).json(RecordOrderPaymentResponse.parse(paymentResponse(payment)));
});
router.patch("/orders/:id/payments/:paymentId", async (req, res): Promise<void> => {
  const p = VoidOrderPaymentParams.safeParse(req.params);
  const b = VoidOrderPaymentBody.safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  if (!b.success) { res.status(400).json({ error: b.error.message }); return; }
  const actor = await context(req, res, "payments", true);
  const order = actor ? await orderExists(p.data.id, res) : null;
  if (!actor || !order) return;
  const db = await getMongoDb();
  const old = await getOrderPayments(db).findOne({ _id: p.data.paymentId, orderRecordId: p.data.id });
  if (!old) { res.status(404).json({ error: "Payment not found." }); return; }
  if (old.status !== "received") { res.status(400).json({ error: "Only a received payment can be voided." }); return; }
  const progress = (await getPaymentProgressMap(db, new Map([[order._id, order]]))).get(order._id)!;
  if (progress.paid - old.amount < 0) { res.status(409).json({ error: "This receipt cannot be voided because recorded refunds would exceed the remaining received receipts." }); return; }
  const update = await getOrderPayments(db).updateOne(
    { _id: old._id, status: "received" },
    { $set: { status: "void", voidReason: b.data.voidReason, voidedBy: actor.id, voidedAt: new Date() } },
  );
  if (update.modifiedCount === 0) { res.status(409).json({ error: "This payment has already changed status." }); return; }
  const updated = await getOrderPayments(db).findOne({ _id: old._id });
  await event(p.data.id, actor, "payment.voided", `Voided payment of ${old.amount}.`);
  res.json(VoidOrderPaymentResponse.parse(paymentResponse(updated)));
});
router.post("/orders/:id/payments/:paymentId/bounce", async (req, res): Promise<void> => {
  const p = BounceOrderPaymentParams.safeParse(req.params);
  const b = BounceOrderPaymentBody.safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  if (!b.success) { res.status(400).json({ error: b.error.message }); return; }
  const actor = await context(req, res, "payments", true);
  const order = actor ? await orderExists(p.data.id, res) : null;
  if (!actor || !order) return;
  const bouncedAt = parseDateOnly(b.data.bouncedAt);
  if (!bouncedAt) { res.status(400).json({ error: "Enter a valid bounce date." }); return; }
  const db = await getMongoDb();
  const old = await getOrderPayments(db).findOne({ _id: p.data.paymentId, orderRecordId: p.data.id });
  if (!old) { res.status(404).json({ error: "Payment not found." }); return; }
  if (old.status !== "received") { res.status(400).json({ error: "Only a received payment can be marked bounced." }); return; }
  const progress = (await getPaymentProgressMap(db, new Map([[order._id, order]]))).get(order._id)!;
  if (progress.paid - old.amount < 0) { res.status(409).json({ error: "This receipt cannot be bounced because recorded refunds would exceed the remaining received receipts." }); return; }
  const update = await getOrderPayments(db).updateOne(
    { _id: old._id, status: "received" },
    { $set: { status: "bounced", bouncedAt, bounceReason: b.data.bounceReason.trim(), bouncedBy: actor.id } },
  );
  if (update.modifiedCount === 0) { res.status(409).json({ error: "This payment has already changed status." }); return; }
  const updated = await getOrderPayments(db).findOne({ _id: old._id });
  await event(p.data.id, actor, "payment.bounced", `Marked payment of ${old.amount} as bounced: ${b.data.bounceReason.trim()}.`);
  res.json(BounceOrderPaymentResponse.parse(paymentResponse(updated)));
});
router.get("/orders/:id/refunds", async (req, res): Promise<void> => {
  const p = ListOrderRefundsParams.safeParse(req.params);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  const actor = await context(req, res, "payments");
  if (!actor || !(await orderExists(p.data.id, res))) return;
  const rows = await getOrderRefunds(await getMongoDb()).find({ orderRecordId: p.data.id }).sort({ refundDate: -1, createdAt: -1 }).toArray();
  res.json(ListOrderRefundsResponse.parse(rows.map(refundResponse)));
});
router.post("/orders/:id/refunds", async (req, res): Promise<void> => {
  const p = RecordOrderRefundParams.safeParse(req.params);
  const b = RecordOrderRefundBody.safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  if (!b.success) { res.status(400).json({ error: b.error.message }); return; }
  const actor = await context(req, res, "payments", true);
  const order = actor ? await orderExists(p.data.id, res) : null;
  if (!actor || !order) return;
  const refundDate = parseDateOnly(b.data.refundDate);
  if (!refundDate) { res.status(400).json({ error: "Enter a valid refund date." }); return; }
  const db = await getMongoDb();
  const progress = (await getPaymentProgressMap(db, new Map([[order._id, order]]))).get(order._id)!;
  if (b.data.amount > Math.max(0, progress.paid)) {
    res.status(400).json({ error: "Refund exceeds the amount currently paid on this order." });
    return;
  }
  const refund: OrderRefundDocument = {
    _id: randomUUID(), orderRecordId: order._id, amount: b.data.amount, refundDate,
    notes: b.data.notes?.trim() || null, createdBy: actor.id, createdAt: new Date(),
  };
  await getOrderRefunds(db).insertOne(refund);
  await event(order._id, actor, "payment.refunded", `Recorded a refund of ${refund.amount}.`);
  res.status(201).json(RecordOrderRefundResponse.parse(refundResponse(refund)));
});

router.get("/payments/flags", async (req, res): Promise<void> => {
  if (!(await context(req, res, "payments"))) return;
  const db = await getMongoDb();
  const flags = await getOrderPaymentFlags(db).find({}).sort({ createdAt: -1, _id: 1 }).toArray();
  const orderIds = [...new Set(flags.map((flag) => flag.orderRecordId))];
  const orders = await getOrders(db).find({ _id: { $in: orderIds } }).toArray();
  const progressByOrder = await getPaymentProgressMap(db, new Map(orders.map((order) => [order._id, order])));
  res.json(ListPaymentFlagsResponse.parse(flags.map((flag) =>
    paymentFlagResponse(flag, progressByOrder.get(flag.orderRecordId) ?? paymentProgress(null, 0, 0)),
  )));
});

router.get("/orders/:id/payment-flags", async (req, res): Promise<void> => {
  const p = ListOrderPaymentFlagsParams.safeParse(req.params);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  if (!(await context(req, res, "payments"))) return;
  const order = await orderExists(p.data.id, res);
  if (!order) return;
  const db = await getMongoDb();
  const flags = await getOrderPaymentFlags(db)
    .find({ orderRecordId: p.data.id })
    .sort({ createdAt: -1, _id: 1 })
    .toArray();
  const progress = (await getPaymentProgressMap(db, new Map([[order._id, order]]))).get(order._id)!;
  res.json(ListOrderPaymentFlagsResponse.parse(flags.map((flag) => paymentFlagResponse(flag, progress))));
});

router.post("/orders/:id/payment-flags", async (req, res): Promise<void> => {
  const p = CreateOrderPaymentFlagParams.safeParse(req.params);
  const b = CreateOrderPaymentFlagBody.safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  if (!b.success) { res.status(400).json({ error: b.error.message }); return; }
  const actor = await context(req, res, "payments", true);
  const order = actor ? await orderExists(p.data.id, res) : null;
  if (!actor || !order) return;
  if (!b.data.remarks.trim()) { res.status(400).json({ error: "Add remarks describing the payment issue." }); return; }
  const now = new Date();
  const flaggedAt = withIstCalendarDate(b.data.flaggedAt, now);
  if (!flaggedAt) { res.status(400).json({ error: "Enter a valid flag date." }); return; }
  const db = await getMongoDb();

  let flaggedAmount: number;
  let bounceReason: string | null = null;
  let bouncedAmount: number | null = null;
  let bankCharges: number | null = null;
  let followUpCount: number | null = null;
  let lastFollowUpDate: Date | null = null;
  let followUpNotes: string | null = null;
  if (b.data.flagType === "bounced_payment") {
    if (!b.data.bounceReason?.trim() || b.data.bouncedAmount == null || b.data.bouncedAmount <= 0) {
      res.status(400).json({ error: "A bounce reason and bounced amount are required." });
      return;
    }
    if (b.data.bankCharges != null && b.data.bankCharges < 0) {
      res.status(400).json({ error: "Bank charges cannot be negative." });
      return;
    }
    bounceReason = b.data.bounceReason.trim();
    bouncedAmount = b.data.bouncedAmount;
    bankCharges = b.data.bankCharges ?? null;
    flaggedAmount = bouncedAmount;
  } else {
    if (b.data.followUpCount == null || b.data.followUpCount < 1 || !b.data.followUpNotes?.trim()) {
      res.status(400).json({ error: "Follow-up count, last follow-up date, and notes are required." });
      return;
    }
    lastFollowUpDate = b.data.lastFollowUpDate ? parseDateOnly(b.data.lastFollowUpDate) : null;
    if (!lastFollowUpDate) { res.status(400).json({ error: "Enter a valid last follow-up date." }); return; }
    if (order.orderValue == null) {
      res.status(409).json({ error: "Set the order value before flagging a refusal to pay." });
      return;
    }
    const progress = (await getPaymentProgressMap(db, new Map([[order._id, order]]))).get(order._id)!;
    flaggedAmount = Math.max(0, progress.balance ?? 0);
    if (flaggedAmount <= 0) {
      res.status(409).json({ error: "This order has no pending amount to flag." });
      return;
    }
    followUpCount = b.data.followUpCount;
    followUpNotes = b.data.followUpNotes.trim();
  }

  const id = randomUUID();
  const historyEntry: PaymentFlagActionDocument = {
    id: randomUUID(),
    action: "created",
    actorId: actor.id,
    actorName: actor.name,
    occurredAt: now,
    summary: "",
  };
  const flag: OrderPaymentFlagDocument = {
    _id: id,
    orderRecordId: order._id,
    orderId: order.orderId,
    clientName: order.clientName,
    locationName: order.locationName,
    flagType: b.data.flagType,
    remarks: b.data.remarks.trim(),
    flaggedAmount,
    flaggedAt,
    flaggedById: actor.id,
    flaggedBy: actor.name,
    bounceReason,
    bouncedAmount,
    bankCharges,
    followUpCount,
    lastFollowUpDate,
    followUpNotes,
    status: "active",
    resolutionDate: null,
    resolutionNotes: null,
    removedAt: null,
    removedBy: null,
    actions: [historyEntry],
    createdAt: now,
    updatedAt: now,
  };
  await getOrderPaymentFlags(db).insertOne(flag);
  await event(
    order._id,
    actor,
    "payment.flag_created",
    `${b.data.flagType === "bounced_payment" ? "Bounced payment" : "Refusal to pay"} flag created.`,
  );
  const progress = (await getPaymentProgressMap(db, new Map([[order._id, order]]))).get(order._id)!;
  res.status(201).json(CreateOrderPaymentFlagResponse.parse(paymentFlagResponse(flag, progress)));
});

router.patch("/payment-flags/:id/resolve", async (req, res): Promise<void> => {
  const p = ResolvePaymentFlagParams.safeParse(req.params);
  const b = ResolvePaymentFlagBody.safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  if (!b.success) { res.status(400).json({ error: b.error.message }); return; }
  const actor = await context(req, res, "payments", true);
  if (!actor) return;
  if (!b.data.resolutionNotes.trim()) { res.status(400).json({ error: "Add notes describing how the issue was resolved." }); return; }
  const resolutionDate = parseDateOnly(b.data.resolutionDate);
  if (!resolutionDate) { res.status(400).json({ error: "Enter a valid resolution date." }); return; }
  const db = await getMongoDb();
  const flags = getOrderPaymentFlags(db);
  const old = await flags.findOne({ _id: p.data.id });
  if (!old) { res.status(404).json({ error: "Payment flag not found." }); return; }
  if (old.status !== "active") { res.status(409).json({ error: "Only active payment flags can be resolved." }); return; }
  const now = new Date();
  const action: PaymentFlagActionDocument = {
    id: randomUUID(),
    action: "resolved",
    actorId: actor.id,
    actorName: actor.name,
    occurredAt: now,
    summary: b.data.resolutionNotes.trim(),
  };
  const result = await flags.updateOne({ _id: old._id, status: "active" }, {
    $set: { status: "resolved", resolutionDate, resolutionNotes: b.data.resolutionNotes.trim(), updatedAt: now },
    $push: { actions: action },
  });
  if (result.modifiedCount === 0) { res.status(409).json({ error: "Payment flag changed before it could be resolved. Refresh and try again." }); return; }
  const updated = await flags.findOne({ _id: old._id });
  await event(old.orderRecordId, actor, "payment.flag_resolved", `Resolved payment flag for ${old.orderId}. ${action.summary}`);
  const order = await getOrders(db).findOne({ _id: old.orderRecordId });
  const progress = order
    ? (await getPaymentProgressMap(db, new Map([[order._id, order]]))).get(order._id)!
    : paymentProgress(null, 0, 0);
  res.json(ResolvePaymentFlagResponse.parse(paymentFlagResponse(updated!, progress)));
});

router.patch("/payment-flags/:id", async (req, res): Promise<void> => {
  const p = UpdatePaymentFlagParams.safeParse(req.params);
  const b = UpdatePaymentFlagBody.safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  if (!b.success) { res.status(400).json({ error: b.error.message }); return; }
  const actor = await context(req, res, "payments", true);
  if (!actor) return;
  const db = await getMongoDb();
  const flags = getOrderPaymentFlags(db);
  const old = await flags.findOne({ _id: p.data.id });
  if (!old) { res.status(404).json({ error: "Payment flag not found." }); return; }
  if (old.status === "removed") { res.status(409).json({ error: "Removed payment flags cannot be edited." }); return; }
  const remarks = b.data.remarks.trim();
  if (!remarks) { res.status(400).json({ error: "Add remarks describing the payment issue." }); return; }

  const now = new Date();
  const set: Record<string, unknown> = { remarks, updatedAt: now };
  let summary: string;
  if (old.flagType === "bounced_payment") {
    const bounceReason = b.data.bounceReason?.trim();
    if (!bounceReason || b.data.bouncedAmount == null || b.data.bouncedAmount <= 0) {
      res.status(400).json({ error: "A bounce reason and bounced amount are required." });
      return;
    }
    if (b.data.bankCharges != null && b.data.bankCharges < 0) {
      res.status(400).json({ error: "Bank charges cannot be negative." });
      return;
    }
    set.bounceReason = bounceReason;
    set.bouncedAmount = b.data.bouncedAmount;
    set.bankCharges = b.data.bankCharges ?? null;
    set.flaggedAmount = b.data.bouncedAmount;
    summary = "Edited remarks and bounced payment details.";
  } else {
    const lastFollowUpDate = b.data.lastFollowUpDate ? parseDateOnly(b.data.lastFollowUpDate) : null;
    const followUpNotes = b.data.followUpNotes?.trim();
    if (b.data.followUpCount == null || b.data.followUpCount < 1 || !lastFollowUpDate || !followUpNotes) {
      res.status(400).json({ error: "Follow-up count, last follow-up date, and notes are required." });
      return;
    }
    set.followUpCount = b.data.followUpCount;
    set.lastFollowUpDate = lastFollowUpDate;
    set.followUpNotes = followUpNotes;
    summary = "Edited remarks and refusal-to-pay follow-up details.";
  }
  const action: PaymentFlagActionDocument = {
    id: randomUUID(),
    action: "edited",
    actorId: actor.id,
    actorName: actor.name,
    occurredAt: now,
    summary,
  };
  const result = await flags.updateOne({ _id: old._id, status: old.status, updatedAt: old.updatedAt }, {
    $set: set,
    $push: { actions: action },
  });
  if (result.modifiedCount === 0) { res.status(409).json({ error: "Payment flag changed before it could be edited. Refresh and try again." }); return; }
  const updated = await flags.findOne({ _id: old._id });
  await event(old.orderRecordId, actor, "payment.flag_edited", `${summary} ${old.orderId}.`);
  const order = await getOrders(db).findOne({ _id: old.orderRecordId });
  const progress = order
    ? (await getPaymentProgressMap(db, new Map([[order._id, order]]))).get(order._id)!
    : paymentProgress(null, 0, 0);
  res.json(UpdatePaymentFlagResponse.parse(paymentFlagResponse(updated!, progress)));
});

router.post("/payment-flags/:id/follow-ups", async (req, res): Promise<void> => {
  const p = AddPaymentFlagFollowUpParams.safeParse(req.params);
  const b = AddPaymentFlagFollowUpBody.safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  if (!b.success) { res.status(400).json({ error: b.error.message }); return; }
  const actor = await context(req, res, "payments", true);
  if (!actor) return;
  const followUpDate = parseDateOnly(b.data.followUpDate);
  const notes = b.data.notes.trim();
  if (!followUpDate || !notes) { res.status(400).json({ error: "Enter a valid follow-up date and notes." }); return; }
  const db = await getMongoDb();
  const flags = getOrderPaymentFlags(db);
  const old = await flags.findOne({ _id: p.data.id });
  if (!old) { res.status(404).json({ error: "Payment flag not found." }); return; }
  if (old.flagType !== "refusal_to_pay" || old.status !== "active") {
    res.status(409).json({ error: "Follow-ups can only be added to active refusal-to-pay flags." });
    return;
  }
  const followUpCount = Math.max(0, old.followUpCount ?? 0) + 1;
  const dateText = followUpDate.toISOString().slice(0, 10);
  const followUpNotes = [old.followUpNotes?.trim(), `${dateText} — ${notes}`].filter(Boolean).join("\n");
  const now = new Date();
  const action: PaymentFlagActionDocument = {
    id: randomUUID(),
    action: "follow_up_added",
    actorId: actor.id,
    actorName: actor.name,
    occurredAt: now,
    summary: `Follow-up ${followUpCount} on ${dateText}: ${notes}`,
  };
  const result = await flags.updateOne({ _id: old._id, status: "active", updatedAt: old.updatedAt }, {
    $set: { followUpCount, lastFollowUpDate: followUpDate, followUpNotes, updatedAt: now },
    $push: { actions: action },
  });
  if (result.modifiedCount === 0) { res.status(409).json({ error: "Payment flag changed before the follow-up was saved. Refresh and try again." }); return; }
  const updated = await flags.findOne({ _id: old._id });
  await event(old.orderRecordId, actor, "payment.flag_follow_up_added", action.summary);
  const order = await getOrders(db).findOne({ _id: old.orderRecordId });
  const progress = order
    ? (await getPaymentProgressMap(db, new Map([[order._id, order]]))).get(order._id)!
    : paymentProgress(null, 0, 0);
  res.json(AddPaymentFlagFollowUpResponse.parse(paymentFlagResponse(updated!, progress)));
});

router.delete("/payment-flags/:id", async (req, res): Promise<void> => {
  const p = RemovePaymentFlagParams.safeParse(req.params);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  const actor = await context(req, res, "payments", true);
  if (!actor) return;
  const db = await getMongoDb();
  const flags = getOrderPaymentFlags(db);
  const old = await flags.findOne({ _id: p.data.id });
  if (!old) { res.status(404).json({ error: "Payment flag not found." }); return; }
  if (old.status === "removed") { res.status(409).json({ error: "Payment flag is already removed." }); return; }
  const now = new Date();
  const action: PaymentFlagActionDocument = {
    id: randomUUID(),
    action: "removed",
    actorId: actor.id,
    actorName: actor.name,
    occurredAt: now,
    summary: "Removed from active payment tracking; audit history retained.",
  };
  const result = await flags.updateOne({ _id: old._id, status: { $ne: "removed" } }, {
    $set: { status: "removed", removedAt: now, removedBy: actor.name, updatedAt: now },
    $push: { actions: action },
  });
  if (result.modifiedCount === 0) { res.status(409).json({ error: "Payment flag changed before it could be removed. Refresh and try again." }); return; }
  const updated = await flags.findOne({ _id: old._id });
  await event(old.orderRecordId, actor, "payment.flag_removed", `Removed payment flag for ${old.orderId}.`);
  const order = await getOrders(db).findOne({ _id: old.orderRecordId });
  const progress = order
    ? (await getPaymentProgressMap(db, new Map([[order._id, order]]))).get(order._id)!
    : paymentProgress(null, 0, 0);
  res.json(RemovePaymentFlagResponse.parse(paymentFlagResponse(updated!, progress)));
});

router.get("/payments/balance-register", async (req, res): Promise<void> => {
  const actor = await context(req, res, "balance-payment");
  if (!actor) return;
  const db = await getMongoDb();
  const orders = await getOrders(db).find({})
    .sort({ createdAt: -1, sequenceNo: -1 })
    .toArray();
  const ordersById = new Map(orders.map((order) => [order._id, order]));
  const progressByOrder = await getPaymentProgressMap(db, ordersById);
  res.json(GetBalancePaymentRegisterResponse.parse(orders.map((order) => {
    const progress = progressByOrder.get(order._id) ?? paymentProgress(order.orderValue, 0, 0);
    return {
      orderRecordId: order._id,
      orderId: order.orderId,
      clientName: order.clientName,
      locationName: order.locationName,
      orderStatus: order.status,
      orderValue: progress.orderValue,
      netPaid: progress.paid,
      balance: progress.balance,
      percentage: progress.percentage,
      createdAt: order.createdAt.toISOString(),
    };
  })));
});

router.get("/payments/balance-register/export", async (req, res): Promise<void> => {
  const parsed = ExportBalancePaymentHistoryQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Enter valid dates using YYYY-MM-DD." });
    return;
  }
  const { orderDateFrom, orderDateTo, transactionDateFrom, transactionDateTo } = parsed.data;
  if ((orderDateFrom && orderDateTo && orderDateFrom > orderDateTo) ||
      (transactionDateFrom && transactionDateTo && transactionDateFrom > transactionDateTo)) {
    res.status(400).json({ error: "Each date range must end on or after its start date." });
    return;
  }
  const orderFrom = orderDateFrom ? parseDateOnly(orderDateFrom) : null;
  const orderTo = orderDateTo ? parseDateOnly(orderDateTo) : null;
  const transactionFrom = transactionDateFrom ? parseDateOnly(transactionDateFrom) : null;
  const transactionTo = transactionDateTo ? parseDateOnly(transactionDateTo) : null;
  if ((orderDateFrom && !orderFrom) || (orderDateTo && !orderTo) ||
      (transactionDateFrom && !transactionFrom) || (transactionDateTo && !transactionTo)) {
    res.status(400).json({ error: "Enter valid calendar dates." });
    return;
  }
  const actor = await context(req, res, "balance-payment");
  if (!actor) return;

  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const dayMs = 24 * 60 * 60 * 1000;
  const orderCreatedAt: { $gte?: Date; $lt?: Date } = {};
  if (orderFrom) orderCreatedAt.$gte = new Date(orderFrom.getTime() - istOffsetMs);
  if (orderTo) orderCreatedAt.$lt = new Date(orderTo.getTime() + dayMs - istOffsetMs);
  const hasOrderRange = Boolean(orderFrom || orderTo);
  const orderQuery: Filter<OrderDocument> = hasOrderRange ? { createdAt: orderCreatedAt } : {};
  const db = await getMongoDb();
  const orders = await getOrders(db).find(orderQuery).toArray();
  if (!orders.length) {
    res.json(ExportBalancePaymentHistoryResponse.parse([]));
    return;
  }
  const orderById = new Map(orders.map((order) => [order._id, order]));
  const orderIds = [...orderById.keys()];
  const receiptPaidAt: { $gte?: Date; $lt?: Date } = {};
  const refundDate: { $gte?: Date; $lt?: Date } = {};
  if (transactionFrom) {
    receiptPaidAt.$gte = new Date(transactionFrom.getTime() - istOffsetMs);
    refundDate.$gte = transactionFrom;
  }
  if (transactionTo) {
    receiptPaidAt.$lt = new Date(transactionTo.getTime() + dayMs - istOffsetMs);
    refundDate.$lt = new Date(transactionTo.getTime() + dayMs);
  }
  const hasTransactionRange = Boolean(transactionFrom || transactionTo);
  const paymentQuery: Filter<OrderPaymentDocument> = {
    orderRecordId: { $in: orderIds },
    ...(hasTransactionRange ? { paidAt: receiptPaidAt } : {}),
  };
  const refundQuery: Filter<OrderRefundDocument> = {
    orderRecordId: { $in: orderIds },
    ...(hasTransactionRange ? { refundDate } : {}),
  };
  const [receipts, refunds] = await Promise.all([
    getOrderPayments(db).find(paymentQuery).toArray(),
    getOrderRefunds(db).find(refundQuery).toArray(),
  ]);
  const rows = [
    ...receipts.map((payment) => {
      const order = orderById.get(payment.orderRecordId)!;
      return {
        id: payment._id,
        type: "receipt" as const,
        orderId: order.orderId,
        clientName: order.clientName,
        locationName: order.locationName,
        orderCreatedAt: order.createdAt.toISOString(),
        transactionDate: payment.paidAt.toISOString(),
        amount: payment.amount,
        method: payment.method,
        status: payment.status,
        reference: payment.reference,
        notes: payment.status === "void"
          ? payment.voidReason
          : payment.status === "bounced"
            ? payment.bounceReason
            : payment.notes,
        recordedBy: payment.createdBy,
      };
    }),
    ...refunds.map((refund) => {
      const order = orderById.get(refund.orderRecordId)!;
      return {
        id: refund._id,
        type: "refund" as const,
        orderId: order.orderId,
        clientName: order.clientName,
        locationName: order.locationName,
        orderCreatedAt: order.createdAt.toISOString(),
        transactionDate: refund.refundDate.toISOString().slice(0, 10),
        amount: refund.amount,
        method: null,
        status: "refunded" as const,
        reference: null,
        notes: refund.notes,
        recordedBy: refund.createdBy,
      };
    }),
  ].sort((a, b) => new Date(b.transactionDate).getTime() - new Date(a.transactionDate).getTime());
  res.json(ExportBalancePaymentHistoryResponse.parse(rows));
});

router.get("/payments/balance-register/:orderRecordId/transactions", async (req, res): Promise<void> => {
  const params = GetBalancePaymentTransactionsParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const actor = await context(req, res, "balance-payment");
  if (!actor) return;
  const db = await getMongoDb();
  const order = await getOrders(db).findOne({ _id: params.data.orderRecordId });
  if (!order) {
    res.status(404).json({ error: "Order not found." });
    return;
  }
  const [receipts, refunds] = await Promise.all([
    getOrderPayments(db).find({ orderRecordId: order._id }).sort({ paidAt: -1, createdAt: -1 }).toArray(),
    getOrderRefunds(db).find({ orderRecordId: order._id }).sort({ refundDate: -1, createdAt: -1 }).toArray(),
  ]);
  res.json(GetBalancePaymentTransactionsResponse.parse({
    orderRecordId: order._id,
    receipts: receipts.map(paymentResponse),
    refunds: refunds.map(refundResponse),
  }));
});

router.get("/payments/overview", async (req, res): Promise<void> => {
  const actor = await context(req, res, "payments");
  if (!actor) return;
  const db = await getMongoDb();
  const [orders, recentPayments] = await Promise.all([
    getOrders(db).find({}).toArray(),
    getOrderPayments(db).find({ status: "received" }).sort({ createdAt: -1, _id: -1 }).limit(12).toArray(),
  ]);
  const orderById = new Map(orders.map((order) => [order._id, order]));
  const progressByOrder = await getPaymentProgressMap(db, orderById);
  const totalCollected = [...progressByOrder.values()].reduce((sum, progress) => sum + progress.paid, 0);
  const totalOutstanding = orders.reduce((sum, order) => {
    const balance = progressByOrder.get(order._id)?.balance;
    return sum + Math.max(0, balance ?? 0);
  }, 0);
  const outstandingOrders = orders.filter((order) => order.orderValue != null
    && (progressByOrder.get(order._id)?.balance ?? 0) > 0);
  const activeWindows = await getOrderWindows(db).find({
    orderRecordId: { $in: outstandingOrders.map((order) => order._id) },
    archivedAt: null,
  }).toArray();
  const windowsByOrder = new Map<string, OrderWindowDocument[]>();
  for (const window of activeWindows) {
    const rows = windowsByOrder.get(window.orderRecordId) ?? [];
    rows.push(window);
    windowsByOrder.set(window.orderRecordId, rows);
  }
  const reminderOrders = outstandingOrders.map((order) => {
    const windows = windowsByOrder.get(order._id) ?? [];
    const progress = progressByOrder.get(order._id)!;
    const balance = progress.balance!;
    const productionReady = windows.length > 0 && windows.every(isWindowReadyForProduction);
    return {
      orderRecordId: order._id,
      orderId: order.orderId,
      orderCreatedAt: order.createdAt.toISOString(),
      orderStatus: order.status,
      clientName: order.clientName,
      locationName: order.locationName,
      orderValue: order.orderValue!,
      totalCollected: progress.paid,
      balance,
      percentage: progress.percentage,
      windowCount: windows.length,
      productionReady,
      canOpenWhatsApp: productionReady && Boolean(toWhatsAppNumber(order.clientPhone)),
    };
  }).sort((a, b) => b.balance - a.balance);

  const recentOrderIds = new Set(recentPayments.map((payment) => payment.orderRecordId));
  const recorderIds = [...new Set(recentPayments.map((payment) => payment.createdBy))];
  const recorders = await getUsers(db).find({ _id: { $in: recorderIds } }).project({ _id: 1, name: 1 }).toArray();
  const recorderNames = new Map(recorders.map((recorder) => [recorder._id, recorder.name]));
  const recentUpdates = recentPayments.flatMap((payment) => {
    const order = orderById.get(payment.orderRecordId);
    if (!order || !recentOrderIds.has(payment.orderRecordId)) return [];
    return [{
      id: payment._id,
      orderRecordId: payment.orderRecordId,
      orderId: order.orderId,
      clientName: order.clientName,
      locationName: order.locationName,
      amount: payment.amount,
      method: payment.method,
      paidAt: payment.paidAt.toISOString(),
      recordedBy: recorderNames.get(payment.createdBy) ?? "Former user",
      createdAt: payment.createdAt.toISOString(),
    }];
  });
  const reminderAvailable = reminderOrders.some((order) => order.canOpenWhatsApp);
  const reminderUnavailableReason = reminderOrders.length > 0 && !reminderAvailable
    ? [
      reminderOrders.some((order) => !order.productionReady)
        ? "Add at least one active window, then make every frame and shutter ready and receive all glass."
        : null,
      reminderOrders.some((order) => order.productionReady && !order.canOpenWhatsApp)
        ? "A valid client WhatsApp number is required to open a reminder draft."
        : null,
    ].filter((reason): reason is string => reason !== null).join(" ")
    : null;
  res.json(GetPaymentOverviewResponse.parse({
    totalCollected,
    totalOutstanding,
    ordersWithBalance: outstandingOrders.length,
    reminderOrders,
    recentPayments: recentUpdates,
    reminderAvailable,
    reminderUnavailableReason,
  }));
});

router.post("/orders/:id/payment-reminder", async (req, res): Promise<void> => {
  const p = OpenPaymentReminderParams.safeParse(req.params);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  const actor = await context(req, res, "payments", true);
  const order = actor ? await orderExists(p.data.id, res) : null;
  if (!actor || !order) return;
  const db = await getMongoDb();
  const windows = await getOrderWindows(db).find({
    orderRecordId: order._id,
    archivedAt: { $exists: false },
  }).toArray();
  if (windows.length === 0 || windows.some((window) => !isWindowReadyForProduction(window))) {
    res.status(409).json({ error: "Every active window must have a ready frame, ready shutter, and received glass before opening a reminder." });
    return;
  }
  if (order.orderValue == null) {
    res.status(409).json({ error: "Set the order value before opening a balance reminder." });
    return;
  }
  const progress = (await getPaymentProgressMap(db, new Map([[order._id, order]]))).get(order._id)!;
  const balance = progress.balance!;
  if (balance <= 0) {
    res.status(409).json({ error: "This order no longer has an outstanding balance." });
    return;
  }
  const phoneNumber = toWhatsAppNumber(order.clientPhone);
  if (!phoneNumber) {
    res.status(409).json({ error: "Add a valid WhatsApp number to this order before opening a reminder." });
    return;
  }
  const message = `Hello ${order.clientName}, the outstanding balance of ₹${formatReminderAmount(balance)} is due for your uPVC order ${order.orderId} at ${order.locationName}. All windows are ready. Please contact us to arrange payment. Thank you.`;
  const whatsappUrl = new URL(`https://wa.me/${phoneNumber}`);
  whatsappUrl.searchParams.set("text", message);
  await event(
    order._id,
    actor,
    "payment.reminder_prepared",
    `Prepared a manual WhatsApp balance reminder for ${order.clientName} on order ${order.orderId}. The message opens as a draft; sending is manual and delivery is not confirmed.`,
  );
  res.redirect(303, whatsappUrl.toString());
});

router.get("/order-document-categories", async (req, res): Promise<void> => {
  const actor = await context(req, res, "order-hub");
  if (!actor) return;
  const db = await getMongoDb();
  const categories = await getOrderDocumentCategories(db).find({}).sort({ label: 1 }).toArray();
  res.json(ListOrderDocumentCategoriesResponse.parse(categories.map(orderDocumentCategoryResponse)));
});

router.post("/order-document-categories", async (req, res): Promise<void> => {
  const actor = await context(req, res, "order-hub", true);
  if (!actor) return;
  const body = CreateOrderDocumentCategoryBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
  const label = normalizeDocumentCategoryName(body.data.name);
  if (!label) { res.status(400).json({ error: "Category name cannot be blank." }); return; }
  const db = await getMongoDb();
  const categories = getOrderDocumentCategories(db);
  const labelNormalized = label.toLocaleLowerCase();
  if (await categories.findOne({ labelNormalized })) {
    res.status(409).json({ error: "A document category with that name already exists." });
    return;
  }
  const now = new Date();
  const category = {
    _id: randomUUID(),
    label,
    labelNormalized,
    requiredModule: "order-hub",
    createdAt: now,
    updatedAt: now,
  };
  await categories.insertOne(category);
  res.status(201).json(CreateOrderDocumentCategoryResponse.parse(orderDocumentCategoryResponse(category)));
});

router.patch("/order-document-categories/:categoryId", async (req, res): Promise<void> => {
  const p = UpdateOrderDocumentCategoryParams.safeParse(req.params);
  const body = UpdateOrderDocumentCategoryBody.safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
  const actor = await context(req, res, "order-hub", true);
  if (!actor) return;
  const label = normalizeDocumentCategoryName(body.data.name);
  if (!label) { res.status(400).json({ error: "Category name cannot be blank." }); return; }
  const db = await getMongoDb();
  const categories = getOrderDocumentCategories(db);
  const current = await categories.findOne({ _id: p.data.categoryId });
  if (!current) { res.status(404).json({ error: "Document category not found." }); return; }
  const labelNormalized = label.toLocaleLowerCase();
  if (await categories.findOne({ _id: { $ne: current._id }, labelNormalized })) {
    res.status(409).json({ error: "A document category with that name already exists." });
    return;
  }
  await categories.updateOne(
    { _id: current._id },
    { $set: { label, labelNormalized, updatedAt: new Date() } },
  );
  const updated = await categories.findOne({ _id: current._id });
  if (!updated) { res.status(404).json({ error: "Document category not found." }); return; }
  res.json(UpdateOrderDocumentCategoryResponse.parse(orderDocumentCategoryResponse(updated)));
});

router.delete("/order-document-categories/:categoryId", async (req, res): Promise<void> => {
  const p = DeleteOrderDocumentCategoryParams.safeParse(req.params);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  const actor = await context(req, res, "order-hub", true);
  if (!actor) return;
  const db = await getMongoDb();
  const categories = getOrderDocumentCategories(db);
  const category = await categories.findOne({ _id: p.data.categoryId });
  if (!category) { res.status(404).json({ error: "Document category not found." }); return; }
  if (category._id === "confirmation") { res.status(409).json({ error: "The confirmation category is required for window and confirmation imports." }); return; }
  if (await getOrderDocumentMetadata(db).countDocuments({ category: category._id })) {
    res.status(409).json({ error: "This category is assigned to documents and cannot be deleted." });
    return;
  }
  await categories.deleteOne({ _id: category._id });
  res.status(204).send();
});

router.get("/orders/:id/documents", async (req, res): Promise<void> => { const p = ListOrderDocumentsParams.safeParse(req.params); if (!p.success) { res.status(400).json({ error: p.error.message }); return; } const actor = await context(req, res); if (!actor || !(await orderExists(p.data.id, res))) return; const rows = await getOrderDocumentMetadata(await getMongoDb()).find({ orderRecordId: p.data.id, archivedAt: { $exists: false } }).sort({ uploadedAt: -1 }).toArray(); res.json(ListOrderDocumentsResponse.parse(rows.map(docResponse))); });
router.post("/orders/:id/documents/:category/:filename", async (req, res, next): Promise<void> => {
  const p = UploadOrderDocumentParams.safeParse(req.params);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  const db = await getMongoDb();
  const category = await getOrderDocumentCategories(db).findOne({ _id: p.data.category });
  if (!category) { res.status(400).json({ error: "Choose an active document category." }); return; }
  const actor = await context(req, res);
  if (!actor) return;
  if (!hasModuleEdit(actor, category.requiredModule)
    && !(p.data.category === "confirmation" && hasModuleEdit(actor, "measurements"))) {
    res.status(403).json({ error: `${category.requiredModule} editing access is required.` });
    return;
  }
  if (!(await orderExists(p.data.id, res))) return;
  expressRaw(req, res, next, async () => {
    const body = req.body as Buffer;
    const declaredType = String(req.headers["content-type"] ?? "").split(";")[0];
    const ext = p.data.filename.toLowerCase().split(".").pop() ?? "";
    const type = mimeByExt[ext]?.[0];
    if (!body?.length || !type || (declaredType !== "application/octet-stream" && declaredType !== type)) {
      res.status(400).json({ error: "Unsupported document. Allowed files are PDF, PNG, JPEG, WebP, DOCX and XLSX up to 10 MiB." });
      return;
    }
    const storagePath = await storeProjectUpload("order-documents", p.data.filename, body);
    const confirmationInfo = p.data.category === "confirmation" && /\.(xlsx|xlsm|xls|csv)$/i.test(p.data.filename) ? await extractConfirmationInfo(body, p.data.filename) : null;
    const meta = { _id: randomUUID(), orderRecordId: p.data.id, quotationRequestId: null, filename: p.data.filename, category: p.data.category as DocumentCategory, contentType: type, sizeBytes: body.length, gridFsId: null, storagePath, uploadedBy: actor.id, uploadedAt: new Date(), confirmationInfo };
    try {
      await getOrderDocumentMetadata(db).insertOne(meta);
    } catch (error) {
      await removeProjectUpload(storagePath).catch((cleanupError: unknown) => req.log.error({ err: cleanupError }, "Failed to clean up an orphaned project upload"));
      throw error;
    }
    await event(p.data.id, actor, "document.uploaded", `Uploaded ${meta.filename}.`);
    res.status(201).json(UploadOrderDocumentResponse.parse(docResponse(meta)));
  });
});
router.post("/orders/:id/quotation-requests/:quotationRequestId/confirmation-documents/:filename", async (req, res, next): Promise<void> => {
  const p = UploadQuotationConfirmationDocumentParams.safeParse(req.params);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  const db = await getMongoDb();
  const category = await getOrderDocumentCategories(db).findOne({ _id: "confirmation" });
  if (!category) {
    res.status(409).json({ error: "The confirmation document category is unavailable." });
    return;
  }
  const actor = await context(req, res, category.requiredModule, true);
  if (!actor || !(await orderExists(p.data.id, res))) return;
  const quotationRequest = await getQuotationRateSubmissions(db).findOne({
    _id: p.data.quotationRequestId,
    orderRecordId: p.data.id,
  });
  if (!quotationRequest) {
    res.status(404).json({ error: "The quotation request is not linked to this order." });
    return;
  }
  expressRaw(req, res, next, async () => {
    const body = req.body as Buffer;
    const declaredType = String(req.headers["content-type"] ?? "").split(";")[0];
    const ext = p.data.filename.toLowerCase().split(".").pop() ?? "";
    const type = mimeByExt[ext]?.[0];
    if (!body?.length || !type || (declaredType !== "application/octet-stream" && declaredType !== type)) {
      res.status(400).json({ error: "Unsupported document. Allowed files are PDF, PNG, JPEG, WebP, DOCX and XLSX up to 10 MiB." });
      return;
    }
    const storagePath = await storeProjectUpload("order-documents", p.data.filename, body);
    const confirmationInfo = /\.(xlsx|xlsm|xls|csv)$/i.test(p.data.filename) ? await extractConfirmationInfo(body, p.data.filename) : null;
    const meta = {
      _id: randomUUID(),
      orderRecordId: p.data.id,
      quotationRequestId: p.data.quotationRequestId,
      filename: p.data.filename,
      category: "confirmation",
      contentType: type,
      sizeBytes: body.length,
      gridFsId: null,
      storagePath,
      uploadedBy: actor.id,
      uploadedAt: new Date(),
      confirmationInfo,
    };
    try {
      await getOrderDocumentMetadata(db).insertOne(meta);
    } catch (error) {
      await removeProjectUpload(storagePath).catch((cleanupError: unknown) => req.log.error({ err: cleanupError }, "Failed to clean up an orphaned project upload"));
      throw error;
    }
    await event(p.data.id, actor, "document.uploaded", `Uploaded ${meta.filename} for quotation request ${meta.quotationRequestId}.`);
    res.status(201).json(UploadQuotationConfirmationDocumentResponse.parse(docResponse(meta)));
  });
});
router.delete("/orders/:id/documents/:documentId", async (req, res): Promise<void> => {
  const p = ArchiveOrderDocumentParams.safeParse(req.params);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  const actor = await context(req, res);
  if (!actor) return;
  const db = await getMongoDb();
  const meta = await getOrderDocumentMetadata(db).findOne({ _id: p.data.documentId, orderRecordId: p.data.id, archivedAt: { $exists: false } });
  if (!meta) { res.status(404).json({ error: "Document not found." }); return; }
  const category = await getOrderDocumentCategories(db).findOne({ _id: meta.category });
  if (!category) { res.status(409).json({ error: "The document category is no longer available." }); return; }
  if (!hasModuleEdit(actor, category.requiredModule)
    && !(meta.category === "confirmation" && hasModuleEdit(actor, "measurements"))) {
    res.status(403).json({ error: `${category.requiredModule} editing access is required.` });
    return;
  }
  if (meta.gridFsId && ObjectId.isValid(meta.gridFsId)) {
    const bucket = getOrderDocumentsBucket(db);
    const gridId = new ObjectId(meta.gridFsId);
    if (await bucket.find({ _id: gridId }).next()) await bucket.delete(gridId);
  }
  if (meta.storagePath) await removeProjectUpload(meta.storagePath);
  await getOrderDocumentMetadata(db).updateOne({ _id: meta._id }, { $set: { archivedAt: new Date(), removedBy: actor.id } });
  await event(p.data.id, actor, "document.removed", `Removed ${meta.filename}.`);
  res.status(204).send();
});
router.get("/orders/:id/documents/:documentId/content", async (req, res, next): Promise<void> => {
  const p = DownloadOrderDocumentParams.safeParse(req.params);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  const actor = await context(req, res);
  if (!actor) return;
  const db = await getMongoDb();
  const meta = await getOrderDocumentMetadata(db).findOne({ _id: p.data.documentId, orderRecordId: p.data.id, archivedAt: { $exists: false } });
  if (!meta) { res.status(404).json({ error: "Document not found." }); return; }
  const safeFilename = meta.filename.replace(/[\x00-\x1f\x7f"]/g, "_") || "order-document";
  res.setHeader("Content-Type", meta.contentType);
  res.setHeader("Content-Disposition", `${req.query.inline === "1" ? "inline" : "attachment"}; filename="${safeFilename}"`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (meta.storagePath) {
    const filePath = resolveProjectUploadPath(meta.storagePath);
    if (!filePath) { res.status(404).json({ error: "Document content not found." }); return; }
    res.sendFile(filePath, { dotfiles: "deny" }, (error) => {
      if (error && !res.headersSent) res.status(404).json({ error: "Document content not found." });
      else if (error) req.log.error({ err: error, storagePath: meta.storagePath }, "Failed to serve an order document upload");
    });
    return;
  }
  if (!meta.gridFsId || !ObjectId.isValid(meta.gridFsId)) { res.status(404).json({ error: "Document not found." }); return; }
  const gridId = new ObjectId(meta.gridFsId);
  const file = await getOrderDocumentsBucket(db).find({ _id: gridId }).next();
  if (!file) { res.status(404).json({ error: "Document content not found." }); return; }
  const stream = getOrderDocumentsBucket(db).openDownloadStream(gridId);
  stream.on("error", next);
  stream.pipe(res);
});
async function orderDocumentBytes(meta: any, db: Awaited<ReturnType<typeof getMongoDb>>): Promise<Buffer> {
  if (meta.storagePath) {
    const filePath = resolveProjectUploadPath(meta.storagePath);
    if (!filePath) throw new Error("Document content not found.");
    return readFile(filePath);
  }
  if (!meta.gridFsId || !ObjectId.isValid(meta.gridFsId)) throw new Error("Document content not found.");
  const stream = getOrderDocumentsBucket(db).openDownloadStream(new ObjectId(meta.gridFsId));
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}
router.post("/orders/:id/documents/:documentId/re-extract-preview", async (req, res): Promise<void> => {
  const actor = await context(req, res);
  if (!actor) return;
  const db = await getMongoDb();
  const meta = await getOrderDocumentMetadata(db).findOne({ _id: String(req.params.documentId), orderRecordId: String(req.params.id), archivedAt: { $exists: false } });
  if (!meta) { res.status(404).json({ error: "Document not found." }); return; }
  if (meta.category !== "confirmation") { res.status(400).json({ error: "Only confirmation documents can be re-extracted." }); return; }
  if (!/\.(xlsx|xlsm|xls|csv)$/i.test(meta.filename)) { res.status(400).json({ error: "Only an Excel workbook can be used for confirmation extraction." }); return; }
  const category = await getOrderDocumentCategories(db).findOne({ _id: meta.category });
  if (!category || !requireModuleEdit(actor, res, category.requiredModule)) return;
  try {
    const confirmationInfo = await extractConfirmationInfo(await orderDocumentBytes(meta, db), meta.filename);
    res.json({ confirmationInfo });
  } catch (error) {
    res.status(422).json({ error: error instanceof Error ? error.message : "The stored file could not be re-extracted." });
  }
});
router.post("/orders/:id/documents/:documentId/re-extract", async (req, res): Promise<void> => {
  const actor = await context(req, res);
  if (!actor) return;
  const expectedExtractedAt = req.body?.expectedExtractedAt;
  if (typeof expectedExtractedAt !== "string" || !expectedExtractedAt) { res.status(400).json({ error: "Refresh the extraction preview and try again." }); return; }
  const db = await getMongoDb();
  const documents = getOrderDocumentMetadata(db);
  const meta = await documents.findOne({ _id: String(req.params.documentId), orderRecordId: String(req.params.id), archivedAt: { $exists: false } });
  if (!meta) { res.status(404).json({ error: "Document not found." }); return; }
  if (meta.category !== "confirmation") { res.status(400).json({ error: "Only confirmation documents can be re-extracted." }); return; }
  if (!/\.(xlsx|xlsm|xls|csv)$/i.test(meta.filename)) { res.status(400).json({ error: "Only an Excel workbook can be used for confirmation extraction." }); return; }
  const category = await getOrderDocumentCategories(db).findOne({ _id: meta.category });
  if (!category || !requireModuleEdit(actor, res, category.requiredModule)) return;
  if (meta.confirmationInfo?.extractedAt !== expectedExtractedAt) { res.status(409).json({ error: "The saved extraction changed. Refresh and review the new preview." }); return; }
  try {
    const confirmationInfo = await extractConfirmationInfo(await orderDocumentBytes(meta, db), meta.filename);
    const updated = await documents.updateOne(
      { _id: meta._id, orderRecordId: meta.orderRecordId, archivedAt: { $exists: false }, "confirmationInfo.extractedAt": expectedExtractedAt },
      { $set: { confirmationInfo } },
    );
    if (updated.modifiedCount !== 1) { res.status(409).json({ error: "The document changed while extraction was running. Refresh and review again." }); return; }
    const saved = await documents.findOne({ _id: meta._id });
    if (!saved) { res.status(404).json({ error: "Document not found after extraction." }); return; }
    res.json(docResponse(saved));
  } catch (error) {
    res.status(422).json({ error: error instanceof Error ? error.message : "The stored file could not be re-extracted." });
  }
});
router.put("/orders/:id/documents/:documentId/content/:filename", async (req, res, next): Promise<void> => {
  const p = ReplaceOrderDocumentParams.safeParse(req.params);
  if (!p.success) { res.status(400).json({ error: p.error.message }); return; }
  const actor = await context(req, res);
  if (!actor) return;
  const db = await getMongoDb();
  const documents = getOrderDocumentMetadata(db);
  const meta = await documents.findOne({
    _id: p.data.documentId,
    orderRecordId: p.data.id,
    archivedAt: { $exists: false },
  });
  if (!meta) { res.status(404).json({ error: "Document not found." }); return; }
  const category = await getOrderDocumentCategories(db).findOne({ _id: meta.category });
  if (!category) { res.status(409).json({ error: "The document category is no longer available." }); return; }
  if (!requireModuleEdit(actor, res, category.requiredModule)) return;

  expressRaw(req, res, next, async () => {
    const body = req.body as Buffer;
    const declaredType = String(req.headers["content-type"] ?? "").split(";")[0];
    const ext = p.data.filename.toLowerCase().split(".").pop() ?? "";
    const type = mimeByExt[ext]?.[0];
    if (!body?.length || !type || (declaredType !== "application/octet-stream" && declaredType !== type)) {
      res.status(400).json({ error: "Unsupported document. Allowed files are PDF, PNG, JPEG, WebP, DOCX and XLSX up to 10 MiB." });
      return;
    }

    const storagePath = await storeProjectUpload("order-documents", p.data.filename, body);
    const uploadedAt = new Date();
    const confirmationInfo = meta.category === "confirmation" && /\.(xlsx|xlsm|xls|csv)$/i.test(p.data.filename) ? await extractConfirmationInfo(body, p.data.filename) : null;
    let replaced;
    try {
      replaced = await documents.updateOne(
        {
          _id: meta._id,
          orderRecordId: p.data.id,
          archivedAt: { $exists: false },
          filename: meta.filename,
          uploadedAt: meta.uploadedAt,
          storagePath: meta.storagePath ?? null,
          gridFsId: meta.gridFsId ?? null,
        },
        {
          $set: {
            filename: p.data.filename,
            contentType: type,
            sizeBytes: body.length,
            storagePath,
            gridFsId: null,
            uploadedBy: actor.id,
            uploadedAt,
            ...(meta.category === "confirmation" ? { confirmationInfo } : {}),
          },
        },
      );
    } catch (error) {
      await removeProjectUpload(storagePath).catch((cleanupError: unknown) => req.log.error({ err: cleanupError }, "Failed to clean up an orphaned replacement upload"));
      throw error;
    }

    if (replaced.modifiedCount !== 1) {
      await removeProjectUpload(storagePath).catch((cleanupError: unknown) => req.log.error({ err: cleanupError }, "Failed to clean up an unused replacement upload"));
      res.status(409).json({ error: "This document changed while the replacement was uploading. Refresh and try again." });
      return;
    }

    const updated = await documents.findOne({ _id: meta._id });
    if (!updated) { res.status(404).json({ error: "Replaced document could not be loaded." }); return; }
    if (meta.storagePath) {
      await removeProjectUpload(meta.storagePath).catch((error: unknown) => req.log.warn({ err: error, storagePath: meta.storagePath }, "Failed to remove replaced order document bytes"));
    }
    if (meta.gridFsId && ObjectId.isValid(meta.gridFsId)) {
      const bucket = getOrderDocumentsBucket(db);
      const gridId = new ObjectId(meta.gridFsId);
      try {
        if (await bucket.find({ _id: gridId }).next()) await bucket.delete(gridId);
      } catch (error) {
        req.log.warn({ err: error, gridFsId: meta.gridFsId }, "Failed to remove replaced legacy order document bytes");
      }
    }
    await event(p.data.id, actor, "document.replaced", `Replaced ${meta.filename} with ${updated.filename}.`);
    res.json(ReplaceOrderDocumentResponse.parse(docResponse(updated)));
  });
});
router.get("/orders/:id/activity", async (req, res): Promise<void> => { const p = ListOrderActivityParams.safeParse(req.params); if (!p.success) { res.status(400).json({ error: p.error.message }); return; } const actor = await context(req, res); if (!actor || !(await orderExists(p.data.id, res))) return; const rows = await getOrderActivity(await getMongoDb()).find({ orderRecordId: p.data.id }).sort({ createdAt: -1 }).toArray(); res.json(ListOrderActivityResponse.parse(rows.map(activityResponse))); });

function expressRaw(req: any, res: any, next: (error?: unknown) => void, done: () => Promise<void>) {
  const run = () => { void Promise.resolve().then(done).catch(next); };
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > MAX_FILE) { res.status(413).json({ error: MAX_FILE_MESSAGE }); return; }
    run();
    return;
  }
  const contentLength = Number(req.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > MAX_FILE) {
    res.status(413).json({ error: MAX_FILE_MESSAGE });
    req.resume();
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  req.on("data", (chunk: Buffer) => {
    if (tooLarge) return;
    if (size + chunk.length > MAX_FILE) {
      tooLarge = true;
      chunks.length = 0;
      if (!res.headersSent) res.status(413).json({ error: MAX_FILE_MESSAGE });
      return;
    }
    size += chunk.length;
    chunks.push(chunk);
  });
  req.on("end", () => {
    if (tooLarge) return;
    req.body = Buffer.concat(chunks, size);
    run();
  });
  req.on("aborted", () => next(new Error("Document upload was interrupted.")));
  req.on("error", (error: unknown) => next(error));
}
export default router;