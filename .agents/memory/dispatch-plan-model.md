---
name: Dispatch plan model
description: Persistent choices for lot-wise dispatch records and the legacy order-level status.
---

Project lots are order-scoped planning data and must exist before a project dispatch plan can select them. Planned window rows may be created with a window number and lot assignment before dimensions are known; fill measurements later on the same row. Entries sharing a D-number belong to the same per-order dispatch batch; each project lot in that batch keeps its own selected window IDs and independent status. Derive the displayed tracking ID from the stable order ID, normalized project-lot sequence, and batch D-number; do not replace the order's canonical ID.

Truck-loading lots are a separate global shipment concept: one can contain scanned pieces from multiple orders. Keep one active loading lot, close it manually when loading is complete or automatically after the configured idle period, and assign a unique lot number when it closes. The Master Admin controls the idle timeout; staff can rename a closed lot, with the old number, new number, user, and time audited.

Use one stored window record per opening. Generate internal piece QR labels that identify the order, window, and component. Each scanner device keeps its selected fixed role: the Ready scanner marks only the scanned component Ready; the Dispatch scanner dispatches only that Ready component. Log each piece scan with its station and staff member. A window is Dispatched only when all its pieces are dispatched; show partial progress as a piece count. Do not duplicate window records in dispatch or other views.

Keep `dispatchStatus` on the order as a compatibility summary for existing delivery and installation flows: it is delivered only when every dispatch is delivered; dispatched when at least one dispatch has progressed beyond pending; otherwise pending. Order-level QR status changes intentionally apply the selected status to every embedded dispatch.

**Why:** Project planning lots and shipment loading lots have different scopes: planning lots are tied to one order, while a loading lot may span orders. Piece scans must not rewrite legacy order-level dispatch or installation status. MongoDB is standalone in this project, so keep the existing order-summary compatibility behavior without introducing transaction requirements.

**How to apply:** Keep project-lot assignment and D-batch validation order-scoped. Store global loading lots separately, enforce unique close-time numbers, and keep scan/audit history. Derive window completion from its pieces, retain legacy order-level status and installation behavior, and preserve stable order IDs and stale-plan revision checks.
