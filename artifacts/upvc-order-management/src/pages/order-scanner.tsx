import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { BrowserQRCodeReader } from '@zxing/browser';
import type { IScannerControls } from '@zxing/browser';
import { Camera, CameraOff, CircleAlert, CircleCheck, ScanLine } from 'lucide-react';
import { useLocation } from 'wouter';
import type { User } from '@workspace/api-client-react';
import {
  getListDispatchLotsQueryKey,
  getListDispatchOrdersQueryKey,
  getListOrderWindowsQueryKey,
  useScanDispatchPiece,
  useUpdateOrderWindow,
} from '@workspace/api-client-react';
import { AppShell } from '@/components/app-shell';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { getDispatchRecordIdFromQr, getInstallationRecordIdFromQr, getOrderRecordIdFromQr } from '@/lib/order-qr';
import { Badge } from '@/components/ui/badge';

type ScannerError = {
  kind: 'camera' | 'qr' | 'status';
  message: string;
};
type ScannerRole = 'ready' | 'dispatch';
const SCANNER_ROLE_STORAGE_KEY = 'framewise-piece-scanner-role';

function readSavedScannerRole(): ScannerRole | null {
  try {
    const role = window.localStorage.getItem(SCANNER_ROLE_STORAGE_KEY);
    return role === 'ready' || role === 'dispatch' ? role : null;
  } catch {
    return null;
  }
}

export default function OrderScannerPage({ user }: { user: User }) {
  const [, setLocation] = useLocation();
  const queryClient = useQueryClient();
  const videoRef = useRef<HTMLVideoElement>(null);
  const controlsRef = useRef<IScannerControls | null>(null);
  const handledResultRef = useRef(false);
  const lastInvalidQrRef = useRef('');
  const shouldContinueScanningRef = useRef(false);
  const resumeTimerRef = useRef<number | null>(null);
  const orderPermission = user.permissions?.['order-hub'];
  const readinessPermission = user.permissions?.['window-readiness'];
  const glassPermission = user.permissions?.['glass-procurement'];
  const dispatchPermission = user.permissions?.dispatch;
  const installationPermission = user.permissions?.installation;
  const updateWindow = useUpdateOrderWindow();
  const dispatchScan = useScanDispatchPiece();
  const canViewOrders = user.roleId === 'master-admin'
    || orderPermission === 'view' || orderPermission === 'edit'
    || readinessPermission === 'view' || readinessPermission === 'edit'
    || glassPermission === 'view' || glassPermission === 'edit';
  const canViewDispatch = user.roleId === 'master-admin' || dispatchPermission === 'view' || dispatchPermission === 'edit';
  const canEditDispatch = user.roleId === 'master-admin' || dispatchPermission === 'edit';
  const canViewInstallation = user.roleId === 'master-admin' || installationPermission === 'view' || installationPermission === 'edit';
  const canEditInstallation = user.roleId === 'master-admin' || installationPermission === 'edit';
  const canView = canViewOrders || canViewDispatch || canViewInstallation;
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<ScannerError | null>(null);
  const [scannerRole, setScannerRole] = useState<ScannerRole | null>(readSavedScannerRole);
  const [showRoleChooser, setShowRoleChooser] = useState(() => !readSavedScannerRole());
  const needsHttps =
    !window.isSecureContext &&
    !['localhost', '127.0.0.1'].includes(window.location.hostname);

  useEffect(() => () => {
    if (resumeTimerRef.current != null) window.clearTimeout(resumeTimerRef.current);
    controlsRef.current?.stop();
  }, []);

  const stopScanner = () => {
    shouldContinueScanningRef.current = false;
    if (resumeTimerRef.current != null) window.clearTimeout(resumeTimerRef.current);
    controlsRef.current?.stop();
    controlsRef.current = null;
    setScanning(false);
  };

  const pauseScannerForResult = (activeControls: IScannerControls) => {
    activeControls.stop();
    controlsRef.current = null;
    setScanning(false);
  };

  const resumeAfterPieceScan = () => {
    if (resumeTimerRef.current != null) window.clearTimeout(resumeTimerRef.current);
    resumeTimerRef.current = window.setTimeout(() => {
      if (shouldContinueScanningRef.current) void startScanner(true);
    }, 800);
  };

  const chooseScannerRole = (role: ScannerRole) => {
    stopScanner();
    try {
      window.localStorage.setItem(SCANNER_ROLE_STORAGE_KEY, role);
    } catch {
      setError({ kind: 'camera', message: 'This browser could not save the scanner role. Check device storage settings and try again.' });
      return;
    }
    setScannerRole(role);
    setShowRoleChooser(false);
    setError(null);
  };

  const startScanner = async (preserveMessage = false) => {
    if (!canView) return;
    if (!scannerRole) {
      setShowRoleChooser(true);
      setError({ kind: 'qr', message: 'Choose this device’s scanner role before starting the camera.' });
      return;
    }
    if (scannerRole === 'dispatch' && !canEditDispatch) {
      setError({ kind: 'qr', message: 'Dispatch edit access is required to use the Dispatch scanner.' });
      return;
    }
    if (!preserveMessage) setError(null);
    handledResultRef.current = false;
    lastInvalidQrRef.current = '';
    shouldContinueScanningRef.current = true;

    if (needsHttps) {
      shouldContinueScanningRef.current = false;
      setError({
        kind: 'camera',
        message:
          'Camera access requires HTTPS on remote devices. Open the app over HTTPS, or use your phone camera to scan the downloaded QR.',
      });
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || !videoRef.current) {
      shouldContinueScanningRef.current = false;
      setError({
        kind: 'camera',
        message:
          'This browser does not support camera scanning. Try a current mobile or desktop browser.',
      });
      return;
    }

    setScanning(true);
    try {
      const reader = new BrowserQRCodeReader();
      const controls = await reader.decodeFromVideoDevice(undefined, videoRef.current, (result, _decodeError, activeControls) => {
        if (!result || handledResultRef.current) return;
        const pieceQr = /^FRAMEWISE_PIECE:([^:]+):([^:]+):([^:]+)$/.exec(result.getText());
        if (pieceQr) {
          const [, orderId, windowId, pieceId] = pieceQr;
          if (scannerRole === 'dispatch') {
            if (!canEditDispatch) {
              setError({ kind: 'qr', message: 'Dispatch edit access is required to mark a piece dispatched.' });
              return;
            }
            handledResultRef.current = true;
            pauseScannerForResult(activeControls);
            dispatchScan.mutate(
              { data: { qrPayload: result.getText(), scannerRole: 'dispatch' } },
              {
                onSuccess: (scan) => {
                  void queryClient.invalidateQueries({ queryKey: getListDispatchOrdersQueryKey() });
                  void queryClient.invalidateQueries({ queryKey: getListDispatchLotsQueryKey() });
                  void queryClient.invalidateQueries({ queryKey: getListOrderWindowsQueryKey(scan.piece.orderRecordId) });
                  setError({ kind: 'status', message: scan.message });
                },
                onError: (scanError) => {
                  setError({ kind: 'qr', message: scanError instanceof Error ? scanError.message : 'Dispatch scan was blocked. Confirm the piece is Ready and try again.' });
                },
                onSettled: resumeAfterPieceScan,
              },
            );
            return;
          }
          if (!canViewOrders) {
            setError({ kind: 'qr', message: 'Order access is required to update a window component.' });
            return;
          }
          handledResultRef.current = true;
          pauseScannerForResult(activeControls);
          const data = { pieceId, pieceStatus: 'ready' as const, scannerRole: 'ready' as const };
          updateWindow.mutate(
            { id: orderId, windowId, data },
            {
              onSuccess: (updated) => {
                void queryClient.invalidateQueries({ queryKey: getListOrderWindowsQueryKey(updated.orderRecordId) });
                void queryClient.invalidateQueries({ queryKey: getListDispatchOrdersQueryKey() });
                void queryClient.invalidateQueries({ queryKey: getListDispatchLotsQueryKey() });
                setError({ kind: 'status', message: updated.pieces.find((piece) => piece.id === pieceId)?.status === 'ready' ? 'Piece marked Ready.' : 'Piece scan recorded.' });
              },
              onError: (updateError) => {
                setError({ kind: 'qr', message: updateError instanceof Error ? updateError.message : 'Could not update this component. Check that your role can edit its status.' });
              },
              onSettled: resumeAfterPieceScan,
            },
          );
          return;
        }

        const dispatchRecordId = getDispatchRecordIdFromQr(result.getText());
        if (dispatchRecordId) {
          if (scannerRole !== 'dispatch') {
            setError({ kind: 'qr', message: 'Dispatch order QR codes can only be opened from a device assigned to the Dispatch scanner role.' });
            return;
          }
          if (!canViewDispatch) {
            setError({
              kind: 'qr',
              message: 'Dispatch view access is required to open this dispatch QR.',
            });
            return;
          }
          handledResultRef.current = true;
          pauseScannerForResult(activeControls);
          setError(null);
          setLocation(`/dispatch?scanOrderId=${encodeURIComponent(dispatchRecordId)}`);
          return;
        }

        const installationRecordId = getInstallationRecordIdFromQr(result.getText());
        if (installationRecordId) {
          if (!canEditInstallation) {
            setError({
              kind: 'qr',
              message: 'Installation edit access is required to update installation status.',
            });
            return;
          }
          handledResultRef.current = true;
          pauseScannerForResult(activeControls);
          setError(null);
          setLocation(`/installation?order=${encodeURIComponent(installationRecordId)}&updateStatus=1`);
          return;
        }

        const recordId = getOrderRecordIdFromQr(result.getText());
        if (!recordId) {
          if (lastInvalidQrRef.current !== result.getText()) {
            lastInvalidQrRef.current = result.getText();
            setError({
              kind: 'qr',
              message:
                'This is not a supported order, factory piece, dispatch, or installation status QR. The camera is still on; scan a supported code to continue.',
            });
          }
          return;
        }
        if (!canViewOrders) {
          setError({
            kind: 'qr',
            message: 'Order view access is required to open this order QR.',
          });
          return;
        }

        handledResultRef.current = true;
        pauseScannerForResult(activeControls);
        setError(null);
        setLocation(`/order-status/${encodeURIComponent(recordId)}`);
      });
      if (handledResultRef.current) controls.stop();
      else controlsRef.current = controls;
    } catch {
      shouldContinueScanningRef.current = false;
      setScanning(false);
      setError({
        kind: 'camera',
        message:
          'The camera could not start. Check browser camera permission and try again.',
      });
    }
  };

  if (!canView) {
    return (
      <AppShell user={user} title="QR scanner" eyebrow="Order access">
        <Alert variant="destructive" className="mx-auto mt-12 max-w-lg">
          <CircleAlert size={18} />
          <AlertTitle>Order, dispatch, or installation access required</AlertTitle>
          <AlertDescription>Your role does not have permission to scan these codes.</AlertDescription>
        </Alert>
      </AppShell>
    );
  }

  return (
      <AppShell user={user} title="QR scanner" eyebrow="Two-scanner Dispatch process">
      <div className="mx-auto w-full max-w-2xl space-y-5">
        <Card className="border-border/80">
          <CardHeader>
            <div className="flex items-start justify-between gap-4">
              <div>
              <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-primary">Production and truck loading</p>
              <CardTitle className="mt-1">Scan one window piece at a time</CardTitle>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">
                  Set this device as the Ready scanner or Dispatch scanner once. It will keep scanning after each piece until you stop the camera.
                </p>
              </div>
              <ScanLine size={22} className="shrink-0 text-primary" aria-hidden="true" />
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <section className="rounded-xl border border-border/80 bg-muted/20 p-3" data-testid="section-scanner-role">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="text-[9px] font-bold uppercase tracking-[0.15em] text-muted-foreground">This device’s scanner role</p>
                  {scannerRole && !showRoleChooser
                    ? <div className="mt-1 flex items-center gap-2"><Badge variant="secondary" data-testid="status-scanner-role">{scannerRole === 'ready' ? 'Ready scanner' : 'Dispatch scanner'}</Badge><span className="text-[10px] text-muted-foreground">Saved on this device</span></div>
                    : <p className="mt-1 text-xs text-muted-foreground">Choose a role before starting the camera.</p>}
                </div>
                {scannerRole && !showRoleChooser && <Button type="button" size="sm" variant="outline" disabled={scanning} onClick={() => setShowRoleChooser(true)} data-testid="button-change-scanner-role">Change role</Button>}
                {scannerRole && showRoleChooser && <Button type="button" size="sm" variant="ghost" onClick={() => setShowRoleChooser(false)} data-testid="button-cancel-scanner-role-change">Cancel</Button>}
              </div>
              {showRoleChooser && <div className="mt-3 grid gap-2 sm:grid-cols-2">
                <Button type="button" variant={scannerRole === 'ready' ? 'default' : 'outline'} disabled={!canViewOrders} onClick={() => chooseScannerRole('ready')} data-testid="button-select-ready-scanner">
                  Ready scanner · mark piece Ready
                </Button>
                <Button type="button" variant={scannerRole === 'dispatch' ? 'default' : 'outline'} disabled={!canEditDispatch} onClick={() => chooseScannerRole('dispatch')} data-testid="button-select-dispatch-scanner">
                  Dispatch scanner · mark piece Dispatched
                </Button>
              </div>}
            </section>
            <div className="overflow-hidden rounded-xl border border-border bg-black">
              <video
                ref={videoRef}
                className="aspect-video w-full object-cover"
                muted
                playsInline
                aria-label="QR scanner camera preview"
                data-testid="video-order-qr-scanner"
              />
            </div>
            {error && (
              <Alert
                variant={error.kind === 'qr' ? 'destructive' : 'default'}
                className={error.kind === 'status' ? 'border-emerald-600/40 bg-emerald-50 dark:bg-emerald-950/30' : undefined}
                data-testid="status-scanner-result"
              >
                {error.kind === 'status'
                  ? <CircleCheck size={18} className="text-emerald-700 dark:text-emerald-300" />
                  : <CircleAlert size={18} />}
                <AlertTitle>
                  {error.kind === 'status' ? 'Scan successful' : error.kind === 'qr' ? 'Scan blocked or QR not recognized' : 'Scanner unavailable'}
                </AlertTitle>
                <AlertDescription>{error.message}</AlertDescription>
              </Alert>
            )}
            <div className="flex flex-wrap gap-2">
              {scanning ? (
                <Button type="button" variant="outline" onClick={stopScanner} data-testid="button-stop-order-scanner">
                  <CameraOff size={14} />
                  Stop camera
                </Button>
              ) : (
                <Button type="button" disabled={!scannerRole} onClick={() => void startScanner()} data-testid="button-start-order-scanner">
                  <Camera size={14} />
                  Start camera
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
        {needsHttps && (
          <Alert>
            <CircleAlert size={18} />
            <AlertTitle>Camera access requires HTTPS</AlertTitle>
            <AlertDescription>
              Browsers block camera access on remote HTTP pages. Open this app over HTTPS
              or scan the downloaded QR with your phone camera.
            </AlertDescription>
          </Alert>
        )}
      </div>
    </AppShell>
  );
}