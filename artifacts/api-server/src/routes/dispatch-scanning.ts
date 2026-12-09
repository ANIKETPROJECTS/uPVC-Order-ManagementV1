import { randomUUID } from "node:crypto";
import {
  CloseDispatchLotParams,
  CloseDispatchLotResponse,
  GetDispatchSettingsResponse,
  ListDispatchLotsResponse,
  ScanDispatchPieceBody,
  ScanDispatchPieceResponse,
  UpdateDispatchLotNumberBody,
  UpdateDispatchLotNumberParams,
  UpdateDispatchLotNumberResponse,
  UpdateDispatchSettingsBody,
  UpdateDispatchSettingsResponse,
} from "@workspace/api-zod";
import { Router, type Request } from "express";
import {
  getCounters,
  getDispatchIdleSettings,
  getDispatchLotNumberAudits,
  getDispatchScanEvents,
  getMongoDb,
  getOrderWindows,
  getOrders,
  getPublicUser,
  getTruckDispatchLots,
  getUsers,
  type DispatchIdleSettingsDocument,
  type DispatchScanEventDocument,
  type OrderWindowDocument,
  type OrderWindowPieceDocument,
  type TruckDispatchLotDocument,
} from "../lib/mongo";
import { createWindowPieces, pieceDisplayId } from "../lib/order-qr-printing";
import { formatProjectPieceId, matchesProjectPieceId } from "../lib/order-identifiers";
import { logger } from "../lib/logger";
import { requireDispatchPermission } from "./dispatch";

const router = Router();
const DEFAULT_IDLE_MINUTES = 60;
const MAX_RECENT_LOTS = 100;
const MAX_RECENT_SCANS = 100;
const PIECE_QR_PATTERN = /^FRAMEWISE_PIECE:([^:]+):([^:]+):([^:]+)$/;

type Actor = { id: string; name: string; masterAdmin: boolean };
type ScannedPiece = {
  id: string;
  orderRecordId: string;
  orderId: string;
  clientName: string;
  windowId: string;
  windowNo: string;
  pieceId: string;
  displayId: string;
  pieceKind: OrderWindowPieceDocument["kind"];
  pieceNo: number;
  lotId: string | null;
  lotNumber: string | null;
  scannedAt: string;
  scannedBy: string;
};

async function getActor(req: Request): Promise<Actor | null> {
  const db = await getMongoDb();
  const userId = req.session?.userId;
  const user = userId ? await getUsers(db).findOne({ _id: userId, status: "active" }) : null;
  if (!user) return null;
  const publicUser = await getPublicUser(user, db);
  return { id: publicUser.id, name: publicUser.name, masterAdmin: publicUser.roleId === "master-admin" };
}

async function getSettings(): Promise<DispatchIdleSettingsDocument> {
  const db = await getMongoDb();
  return (await getDispatchIdleSettings(db).findOne({ _id: "dispatchScannerSettings" })) ?? {
    _id: "dispatchScannerSettings",
    idleMinutes: DEFAULT_IDLE_MINUTES,
    updatedBy: null,
    updatedAt: null,
  };
}

function settingsResponse(settings: DispatchIdleSettingsDocument) {
  return {
    idleMinutes: settings.idleMinutes,
    updatedAt: settings.updatedAt?.toISOString() ?? null,
    updatedBy: settings.updatedBy,
  };
}

function normalizeLotNumber(value: string): { number: string; key: string } {
  const number = value.trim().replace(/\s+/g, " ");
  return { number, key: number.toLocaleUpperCase("en-US") };
}

async function nextLotNumber(db: Awaited<ReturnType<typeof getMongoDb>>): Promise<{ sequence: number; number: string; key: string }> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const now = new Date();
    const counter = await getCounters(db).findOneAndUpdate(
      { _id: "truck-dispatch-lot-number" },
      { $inc: { value: 1 }, $set: { updatedAt: now } },
      { upsert: true, returnDocument: "after" },
    );
    const sequence = counter?.value;
    if (!sequence) throw new Error("Could not allocate a dispatch lot number.");
    const number = `Lot ${String(sequence).padStart(2, "0")}`;
    const key = normalizeLotNumber(number).key;
    if (!(await getTruckDispatchLots(db).findOne({ lotNumberKey: key }))) return { sequence, number, key };
  }
  throw new Error("Could not find an unused dispatch lot number.");
}

async function closeIdleLots(now = new Date()): Promise<void> {
  const db = await getMongoDb();
  const { idleMinutes } = await getSettings();
  const cutoff = new Date(now.getTime() - idleMinutes * 60_000);
  const staleLots = await getTruckDispatchLots(db).find({ status: "active", lastScanAt: { $lte: cutoff } }).toArray();
  for (const stale of staleLots) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const allocated = await nextLotNumber(db);
      try {
        const result = await getTruckDispatchLots(db).updateOne(
          { _id: stale._id, status: "active", lastScanAt: { $lte: cutoff } },
          {
            $set: {
              status: "closed",
              lotNumber: allocated.number,
              lotNumberKey: allocated.key,
              sequence: allocated.sequence,
              closedAt: now,
              closedBy: null,
              updatedAt: now,
            },
          },
        );
        if (result.modifiedCount) {
          logger.info({ lotId: stale._id, lotNumber: allocated.number }, "Closed an idle truck dispatch lot");
          break;
        }
        break;
      } catch (error) {
        if ((error as { code?: number }).code !== 11000) throw error;
      }
    }
  }
}

async function getOrCreateActiveLot(db: Awaited<ReturnType<typeof getMongoDb>>, actorId: string, now: Date): Promise<TruckDispatchLotDocument> {
  const lots = getTruckDispatchLots(db);
  const existing = await lots.findOne({ status: "active" });
  if (existing) return existing;
  const newLot: TruckDispatchLotDocument = {
    _id: randomUUID(),
    lotNumber: null,
    lotNumberKey: null,
    sequence: null,
    status: "active",
    startedAt: now,
    lastScanAt: now,
    closedAt: null,
    closedBy: null,
    createdBy: actorId,
    updatedBy: actorId,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await lots.insertOne(newLot);
    return newLot;
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
    const racedLot = await lots.findOne({ status: "active" });
    if (racedLot) return racedLot;
    throw error;
  }
}

function pieceFromEvent(event: DispatchScanEventDocument, lotNumber: string | null): ScannedPiece | null {
  if (
    !event.orderRecordId || !event.orderId || !event.clientName || !event.windowId || !event.windowNo
    || !event.pieceId || !event.displayId || !event.pieceKind || !event.pieceNo
  ) return null;
  return {
    id: event._id,
    orderRecordId: event.orderRecordId,
    orderId: event.orderId,
    clientName: event.clientName,
    windowId: event.windowId,
    windowNo: event.windowNo,
    pieceId: event.pieceId,
    displayId: event.displayId,
    pieceKind: event.pieceKind,
    pieceNo: event.pieceNo,
    lotId: event.lotId,
    lotNumber,
    scannedAt: event.scannedAt.toISOString(),
    scannedBy: event.scannedByName,
  };
}

async function lotResponse(lot: TruckDispatchLotDocument) {
  const db = await getMongoDb();
  const events = await getDispatchScanEvents(db)
    .find({ lotId: lot._id, result: "dispatched" })
    .sort({ scannedAt: 1 })
    .toArray();
  const pieces = events.map((event) => pieceFromEvent(event, lot.lotNumber)).filter((item): item is ScannedPiece => item !== null);
  return {
    id: lot._id,
    number: lot.lotNumber,
    status: lot.status,
    startedAt: lot.startedAt.toISOString(),
    lastScanAt: lot.lastScanAt?.toISOString() ?? null,
    closedAt: lot.closedAt?.toISOString() ?? null,
    pieceCount: pieces.length,
    orderCount: new Set(pieces.map((piece) => piece.orderRecordId)).size,
    pieces,
  };
}

function scanEventResponse(event: DispatchScanEventDocument) {
  return {
    id: event._id,
    lotId: event.lotId,
    stationRole: event.stationRole,
    orderId: event.orderId,
    clientName: event.clientName,
    windowNo: event.windowNo,
    displayId: event.displayId,
    pieceKind: event.pieceKind,
    pieceNo: event.pieceNo,
    result: event.result,
    message: event.message,
    scannedAt: event.scannedAt.toISOString(),
    scannedBy: event.scannedByName,
  };
}

async function recordScan(
  db: Awaited<ReturnType<typeof getMongoDb>>,
  actor: Actor,
  data: Omit<DispatchScanEventDocument, "_id" | "scannedAt" | "scannedById" | "scannedBy" | "scannedByName">,
): Promise<DispatchScanEventDocument> {
  const event: DispatchScanEventDocument = {
    _id: randomUUID(),
    ...data,
    scannedAt: new Date(),
    scannedById: actor.id,
    scannedBy: actor.name,
    scannedByName: actor.name,
  };
  await getDispatchScanEvents(db).insertOne(event);
  return event;
}

function lookupPiece(window: OrderWindowDocument, pieceId: string) {
  const storedPieces = window.pieces ? [...window.pieces] : createWindowPieces(window, true);
  const displayPieces = window.lotId
    ? storedPieces.map((piece) => ({
        ...piece,
        id: formatProjectPieceId(window.lotId!, window.windowNo, piece.kind, piece.pieceNo),
      }))
    : storedPieces;
  const displayPiece = displayPieces.find((piece) => piece.id === pieceId
    || Boolean(window.lotId && matchesProjectPieceId(pieceId, window.lotId, window.windowNo, piece.kind, piece.pieceNo)));
  if (!displayPiece) return null;
  const storedPiece = storedPieces.find((piece) => piece.kind === displayPiece.kind && piece.pieceNo === displayPiece.pieceNo);
  return storedPiece ? { displayPiece, storedPiece, storedPieces } : null;
}

async function recordNotFoundScan(db: Awaited<ReturnType<typeof getMongoDb>>, actor: Actor, payload: string, message: string) {
  const match = payload.match(PIECE_QR_PATTERN);
  const [, orderId = null, windowId = null, pieceId = null] = match ?? [];
  await recordScan(db, actor, {
    lotId: null,
    stationRole: "dispatch",
    orderRecordId: null,
    orderId,
    clientName: null,
    windowId,
    windowNo: null,
    pieceId,
    displayId: pieceId,
    pieceKind: null,
    pieceNo: null,
    result: "not_found",
    message,
  });
}

router.get("/dispatch/lots", requireDispatchPermission("view"), async (_req, res, next): Promise<void> => {
  try {
    await closeIdleLots();
    const db = await getMongoDb();
    const lots = await getTruckDispatchLots(db).find({}).sort({ startedAt: -1 }).limit(MAX_RECENT_LOTS).toArray();
    const recentScans = await getDispatchScanEvents(db).find({}).sort({ scannedAt: -1 }).limit(MAX_RECENT_SCANS).toArray();
    res.json(ListDispatchLotsResponse.parse({
      lots: await Promise.all(lots.map(lotResponse)),
      recentScans: recentScans.map(scanEventResponse),
    }));
  } catch (error) {
    next(error);
  }
});

router.get("/dispatch/settings", requireDispatchPermission("view"), async (_req, res, next): Promise<void> => {
  try {
    res.json(GetDispatchSettingsResponse.parse(settingsResponse(await getSettings())));
  } catch (error) {
    next(error);
  }
});

router.post("/dispatch/lots/:id/close", requireDispatchPermission("edit"), async (req, res, next): Promise<void> => {
  try {
    const params = CloseDispatchLotParams.safeParse(req.params);
    if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
    const actor = await getActor(req);
    if (!actor) { res.status(401).json({ error: "Sign in to continue." }); return; }
    const db = await getMongoDb();
    const lots = getTruckDispatchLots(db);
    const lot = await lots.findOne({ _id: params.data.id, status: "active" });
    if (!lot) { res.status(404).json({ error: "Active dispatch lot not found." }); return; }
    const closedAt = new Date();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const allocated = await nextLotNumber(db);
      try {
        const result = await lots.updateOne(
          { _id: lot._id, status: "active" },
          {
            $set: {
              status: "closed",
              lotNumber: allocated.number,
              lotNumberKey: allocated.key,
              sequence: allocated.sequence,
              closedAt,
              closedBy: actor.id,
              updatedAt: closedAt,
              updatedBy: actor.id,
            },
          },
        );
        if (!result.modifiedCount) { res.status(409).json({ error: "This dispatch lot was already closed." }); return; }
        await getDispatchLotNumberAudits(db).insertOne({
          _id: randomUUID(),
          lotId: lot._id,
          previousNumber: "",
          nextNumber: allocated.number,
          actorId: actor.id,
          actorName: actor.name,
          changedAt: closedAt,
        });
        const closed = await lots.findOne({ _id: lot._id });
        if (!closed) { res.status(404).json({ error: "Closed dispatch lot could not be loaded." }); return; }
        res.json(CloseDispatchLotResponse.parse(await lotResponse(closed)));
        return;
      } catch (error) {
        if ((error as { code?: number }).code !== 11000) throw error;
      }
    }
    res.status(409).json({ error: "Could not assign a unique lot number. Try again." });
  } catch (error) {
    next(error);
  }
});

router.put("/dispatch/settings", requireDispatchPermission("edit"), async (req, res, next): Promise<void> => {
  try {
    const body = UpdateDispatchSettingsBody.safeParse(req.body);
    if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
    const actor = await getActor(req);
    if (!actor?.masterAdmin) { res.status(403).json({ error: "Only the Master Admin can change the Dispatch idle timeout." }); return; }
    const now = new Date();
    const db = await getMongoDb();
    const settings: DispatchIdleSettingsDocument = {
      _id: "dispatchScannerSettings",
      idleMinutes: body.data.idleMinutes,
      updatedBy: actor.id,
      updatedAt: now,
    };
    await getDispatchIdleSettings(db).updateOne(
      { _id: settings._id },
      { $set: { idleMinutes: settings.idleMinutes, updatedBy: settings.updatedBy, updatedAt: settings.updatedAt } },
      { upsert: true },
    );
    await closeIdleLots(now);
    res.json(UpdateDispatchSettingsResponse.parse(settingsResponse(settings)));
  } catch (error) {
    next(error);
  }
});

router.patch("/dispatch/lots/:id/number", requireDispatchPermission("edit"), async (req, res, next): Promise<void> => {
  try {
    const params = UpdateDispatchLotNumberParams.safeParse(req.params);
    const body = UpdateDispatchLotNumberBody.safeParse(req.body);
    if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
    if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
    const actor = await getActor(req);
    if (!actor) { res.status(401).json({ error: "Sign in to continue." }); return; }
    const db = await getMongoDb();
    const lots = getTruckDispatchLots(db);
    const lot = await lots.findOne({ _id: params.data.id, status: "closed" });
    if (!lot) { res.status(404).json({ error: "Only a closed dispatch lot can be renumbered." }); return; }
    const normalized = normalizeLotNumber(body.data.number);
    if (!normalized.number || normalized.number.length > 40) { res.status(400).json({ error: "Enter a lot number up to 40 characters." }); return; }
    const changedAt = new Date();
    try {
      const result = await lots.updateOne(
        { _id: lot._id, status: "closed" },
        {
          $set: {
            lotNumber: normalized.number,
            lotNumberKey: normalized.key,
            updatedAt: changedAt,
            updatedBy: actor.id,
          },
        },
      );
      if (!result.modifiedCount) {
        const current = await lots.findOne({ _id: lot._id, status: "closed" });
        if (current?.lotNumberKey === normalized.key) {
          res.json(UpdateDispatchLotNumberResponse.parse(await lotResponse(current)));
          return;
        }
        res.status(404).json({ error: "The closed dispatch lot could not be updated." });
        return;
      }
    } catch (error) {
      if ((error as { code?: number }).code === 11000) {
        res.status(409).json({ error: "That lot number is already in use." });
        return;
      }
      throw error;
    }
    await getDispatchLotNumberAudits(db).insertOne({
      _id: randomUUID(),
      lotId: lot._id,
      previousNumber: lot.lotNumber ?? "",
      nextNumber: normalized.number,
      actorId: actor.id,
      actorName: actor.name,
      changedAt,
    });
    const updated = await lots.findOne({ _id: lot._id });
    if (!updated) { res.status(404).json({ error: "Dispatch lot was not found after update." }); return; }
    res.json(UpdateDispatchLotNumberResponse.parse(await lotResponse(updated)));
  } catch (error) {
    next(error);
  }
});

router.post("/dispatch/scans", requireDispatchPermission("edit"), async (req, res, next): Promise<void> => {
  try {
    const body = ScanDispatchPieceBody.safeParse(req.body);
    if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
    if (body.data.scannerRole !== "dispatch") { res.status(403).json({ error: "This device is not configured as the Dispatch scanner." }); return; }
    const actor = await getActor(req);
    if (!actor) { res.status(401).json({ error: "Sign in to continue." }); return; }
    const db = await getMongoDb();
    const match = body.data.qrPayload.match(PIECE_QR_PATTERN);
    if (!match) {
      await recordNotFoundScan(db, actor, body.data.qrPayload, "QR code is not a window-piece label.");
      res.status(400).json({ error: "Scan a window-piece QR label." });
      return;
    }

    const [, qrOrderId, windowId, pieceId] = match;
    const order = await getOrders(db).findOne({ $or: [{ _id: qrOrderId }, { orderId: qrOrderId }] });
    if (!order) {
      await recordNotFoundScan(db, actor, body.data.qrPayload, "Order in QR code was not found.");
      res.status(404).json({ error: "The order for this piece QR was not found." });
      return;
    }
    const window = await getOrderWindows(db).findOne({ _id: windowId, orderRecordId: order._id, archivedAt: null });
    if (!window) {
      await recordScan(db, actor, {
        lotId: null, stationRole: "dispatch", orderRecordId: order._id, orderId: order.orderId,
        clientName: order.clientName, windowId, windowNo: null, pieceId, displayId: pieceId,
        pieceKind: null, pieceNo: null, result: "not_found", message: "Window in QR code was not found.",
      });
      res.status(404).json({ error: "The window for this piece QR was not found." });
      return;
    }
    const found = lookupPiece(window, pieceId);
    if (!found) {
      await recordScan(db, actor, {
        lotId: null, stationRole: "dispatch", orderRecordId: order._id, orderId: order.orderId,
        clientName: order.clientName, windowId, windowNo: window.windowNo, pieceId, displayId: pieceId,
        pieceKind: null, pieceNo: null, result: "not_found", message: "Piece does not belong to this window.",
      });
      res.status(404).json({ error: "This piece does not belong to the window in its QR code." });
      return;
    }

    const { displayPiece, storedPiece } = found;
    const displayId = pieceDisplayId(order, window, displayPiece);
    const baseEvent = {
      stationRole: "dispatch" as const,
      orderRecordId: order._id,
      orderId: order.orderId,
      clientName: order.clientName,
      windowId: window._id,
      windowNo: window.windowNo,
      pieceId: displayPiece.id,
      displayId,
      pieceKind: displayPiece.kind,
      pieceNo: displayPiece.pieceNo,
    };

    if ((storedPiece.dispatchStatus ?? "pending") === "dispatched") {
      const priorLot = storedPiece.dispatchLotId
        ? await getTruckDispatchLots(db).findOne({ _id: storedPiece.dispatchLotId })
        : null;
      const event = await recordScan(db, actor, {
        ...baseEvent,
        lotId: storedPiece.dispatchLotId ?? null,
        result: "duplicate",
        message: "This piece was already dispatched; no duplicate entry was added.",
      });
      const responsePiece = pieceFromEvent(event, priorLot?.lotNumber ?? null);
      const responseLot = priorLot ? await lotResponse(priorLot) : null;
      res.json(ScanDispatchPieceResponse.parse({
        result: "duplicate",
        message: event.message,
        lot: responseLot,
        piece: responsePiece,
      }));
      return;
    }

    if (storedPiece.status !== "ready") {
      const message = "This piece is not Ready. Scan it at the Ready scanner first.";
      await recordScan(db, actor, { ...baseEvent, lotId: null, result: "blocked_not_ready", message });
      res.status(409).json({ error: message });
      return;
    }

    await closeIdleLots();
    const scannedAt = new Date();
    let lot = await getOrCreateActiveLot(db, actor.id, scannedAt);
    const touched = await getTruckDispatchLots(db).updateOne(
      { _id: lot._id, status: "active" },
      { $set: { lastScanAt: scannedAt, updatedAt: scannedAt, updatedBy: actor.id } },
    );
    if (!touched.matchedCount) {
      await closeIdleLots(scannedAt);
      lot = await getOrCreateActiveLot(db, actor.id, scannedAt);
      const retriedTouch = await getTruckDispatchLots(db).updateOne(
        { _id: lot._id, status: "active" },
        { $set: { lastScanAt: scannedAt, updatedAt: scannedAt, updatedBy: actor.id } },
      );
      if (!retriedTouch.matchedCount) throw new Error("Could not keep the active dispatch lot open for this scan.");
    }

    const update = await getOrderWindows(db).updateOne(
      {
        _id: window._id,
        orderRecordId: order._id,
        pieces: {
          $elemMatch: {
            id: storedPiece.id,
            status: "ready",
            dispatchStatus: { $ne: "dispatched" },
          },
        },
      },
      {
        $set: {
          "pieces.$.dispatchStatus": "dispatched",
          "pieces.$.dispatchLotId": lot._id,
          "pieces.$.dispatchedAt": scannedAt,
          "pieces.$.dispatchedBy": actor.name,
          updatedAt: scannedAt,
          updatedBy: actor.id,
        },
      },
    );
    if (!update.modifiedCount) {
      const refreshedWindow = await getOrderWindows(db).findOne({ _id: window._id, orderRecordId: order._id });
      const refreshed = refreshedWindow ? lookupPiece(refreshedWindow, pieceId)?.storedPiece : null;
      if (refreshed?.dispatchStatus === "dispatched") {
        const priorLot = refreshed.dispatchLotId ? await getTruckDispatchLots(db).findOne({ _id: refreshed.dispatchLotId }) : null;
        const event = await recordScan(db, actor, {
          ...baseEvent,
          lotId: refreshed.dispatchLotId ?? null,
          result: "duplicate",
          message: "This piece was already dispatched; no duplicate entry was added.",
        });
        res.json(ScanDispatchPieceResponse.parse({
          result: "duplicate",
          message: event.message,
          lot: priorLot ? await lotResponse(priorLot) : null,
          piece: pieceFromEvent(event, priorLot?.lotNumber ?? null),
        }));
        return;
      }
      const message = refreshed?.status === "ready"
        ? "Another scan changed this piece. Scan it again to confirm Dispatch."
        : "This piece is not Ready. Scan it at the Ready scanner first.";
      await recordScan(db, actor, {
        ...baseEvent,
        lotId: null,
        result: refreshed?.status === "ready" ? "not_found" : "blocked_not_ready",
        message,
      });
      res.status(409).json({ error: message });
      return;
    }

    const event = await recordScan(db, actor, {
      ...baseEvent,
      lotId: lot._id,
      result: "dispatched",
      message: "Piece marked Dispatched.",
    });
    const responsePiece = pieceFromEvent(event, lot.lotNumber);
    const responseLot = await lotResponse(lot);
    res.json(ScanDispatchPieceResponse.parse({
      result: "dispatched",
      message: event.message,
      lot: responseLot,
      piece: responsePiece,
    }));
  } catch (error) {
    next(error);
  }
});

const idleLotCloser = setInterval(() => {
  void closeIdleLots().catch((error) => logger.error({ err: error }, "Could not close idle truck dispatch lots"));
}, 15_000);
idleLotCloser.unref();

export default router;
