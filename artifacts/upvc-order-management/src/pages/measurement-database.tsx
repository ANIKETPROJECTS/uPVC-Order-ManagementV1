import { Fragment, type FormEvent, useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  ClipboardList,
  Eye,
  FilePlus2,
  FileSpreadsheet,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  getListMeasurementRecordsQueryKey,
  getListOrdersQueryKey,
  getListQuotationRateSubmissionsQueryKey,
  useCreateMeasurementRecord,
  useDeleteMeasurementRecord,
  useListMeasurementRecords,
  useListOrders,
  useUpdateMeasurementRecord,
  uploadMeasurementVersion,
} from '@workspace/api-client-react';
import type { MeasurementRecord, Order, User } from '@workspace/api-client-react';
import { AppShell } from '@/components/app-shell';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useToast } from '@/hooks/use-toast';
import { measurementSheetIdLabel, QuotationRequestLookup } from '@/components/link-record-lookups';
import {
  MeasurementReferenceManager,
  useMeasurementReferenceOptions,
} from '@/components/measurement-version-metadata';
import { useLocation } from 'wouter';

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
type MeasurementEdit = {
  clientName: string;
  location: string;
  orderRecordId: string;
  linkQuotation: boolean;
  linkQuotationSubmissionId: string | null;
  quotationLabel: string;
};
type MeasurementType = 'quotation' | 'final';
type MeasurementSheetDraft = { id: number; file: File; name: string; measurementType: MeasurementType | null };
let nextMeasurementSheetDraftId = 0;
const measurementSheetDraft = (file: File, name = ''): MeasurementSheetDraft => ({
  id: ++nextMeasurementSheetDraftId,
  file,
  name,
  measurementType: null,
});
const acceptedExtensions = ['pdf', 'xlsx', 'csv'];
const lastUpdatedLabel = (value: string) => new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: true,
  timeZone: 'Asia/Kolkata',
}).format(new Date(value));
const sizeLabel = (size: number) => size < 1024 * 1024 ? `${Math.max(1, Math.round(size / 1024))} KB` : `${(size / 1024 / 1024).toFixed(2)} MiB`;
const extensionOf = (filename: string) => filename.split('.').pop()?.toLowerCase() || '';
type MeasurementSort = 'recent' | 'oldest' | 'client';
type MeasurementFileFilter = 'all' | 'none' | 'pdf' | 'xlsx' | 'csv';
type MeasurementOrderFilter = 'all' | 'assigned' | 'unassigned';
type MeasurementQuotationFilter = 'all' | 'linked' | 'unlinked';

function RecordState({ state, onRetry }: { state: 'loading' | 'error' | 'empty'; onRetry?: () => void }) {
  if (state === 'loading') return <div className="space-y-3 p-5" data-testid="state-measurements-loading"><div className="h-20 animate-pulse rounded-xl bg-muted" /><div className="h-20 animate-pulse bg-muted/70 rounded-xl" /><div className="h-20 animate-pulse rounded-xl bg-muted/50" /></div>;
  if (state === 'error') return <div className="grid min-h-64 place-items-center p-8 text-center" data-testid="state-measurements-error"><div><AlertCircle size={23} className="mx-auto text-destructive" /><p className="mt-3 font-display text-sm font-bold">Measurement register unavailable</p><p className="mt-1 text-xs text-muted-foreground">The retained sheet records could not be loaded.</p><Button size="sm" variant="outline" className="mt-4" onClick={onRetry} data-testid="button-retry-measurements"><RefreshCw size={13} /> Retry</Button></div></div>;
  return <div className="grid min-h-64 place-items-center p-8 text-center" data-testid="state-measurements-empty"><div><div className="mx-auto grid h-11 w-11 place-items-center rounded-xl bg-secondary text-primary"><FileSpreadsheet size={20} /></div><p className="mt-3 font-display text-sm font-bold">No measurement sheets filed</p><p className="mt-1 max-w-xs text-xs leading-5 text-muted-foreground">Create a client record, then add each sheet version. Older versions remain available for traceability.</p></div></div>;
}

export default function MeasurementDatabasePage({ user }: { user: User }) {
  const [, navigate] = useLocation();
  const canEdit = user.roleId === 'master-admin' || user.permissions?.measurements === 'edit';
  const referencesQuery = useMeasurementReferenceOptions(canEdit);
  const references = referencesQuery.data ?? [];
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const recordsQuery = useListMeasurementRecords({ query: { queryKey: getListMeasurementRecordsQueryKey() } });
  const ordersQuery = useListOrders({}, { query: { queryKey: getListOrdersQueryKey({}) } });
  const create = useCreateMeasurementRecord();
  const update = useUpdateMeasurementRecord();
  const deleteRecord = useDeleteMeasurementRecord();
  const upload = useMutation({
    mutationFn: ({ recordId, file, name, measurementType }: { recordId: string; file: File; name: string; measurementType: MeasurementType | null }) =>
      uploadMeasurementVersion(recordId, encodeURIComponent(file.name), file, {
        headers: {
          ...(name.trim() ? { 'X-Measurement-Sheet-Name': encodeURIComponent(name.trim()) } : {}),
          ...(measurementType ? { 'X-Measurement-Type': measurementType } : {}),
        },
      }),
  });
  const [clientName, setClientName] = useState('');
  const [location, setLocation] = useState('');
  const [orderRecordId, setOrderRecordId] = useState('');
  const [initialFiles, setInitialFiles] = useState<MeasurementSheetDraft[]>([]);
  const [versionFiles, setVersionFiles] = useState<Record<string, MeasurementSheetDraft[]>>({});
  const [uploadingBatch, setUploadingBatch] = useState(false);
  const [edits, setEdits] = useState<Record<string, MeasurementEdit>>({});
  const [recordSearch, setRecordSearch] = useState('');
  const [fileFilter, setFileFilter] = useState<MeasurementFileFilter>('all');
  const [orderFilter, setOrderFilter] = useState<MeasurementOrderFilter>('all');
  const [quotationFilter, setQuotationFilter] = useState<MeasurementQuotationFilter>('all');
  const [sortBy, setSortBy] = useState<MeasurementSort>('recent');
  const [editingRecordId, setEditingRecordId] = useState<string | null>(null);
  const records = recordsQuery.data || [];
  const orders = ordersQuery.data || [];
  const invalidateRecords = () => void queryClient.invalidateQueries({ queryKey: getListMeasurementRecordsQueryKey() });
  const visibleRecords = useMemo(() => {
    const query = recordSearch.trim().toLocaleLowerCase();
    const filtered = records.filter((record) => {
      const searchable = [
        record.id,
        `MS-${record.id.toUpperCase()}`,
        record.sheetId,
        record.legacyId || '',
        measurementSheetIdLabel(record.id, record.sheetId),
        record.quotationRequestId || '',
        record.clientName,
        record.location || '',
        record.orderId || '',
        ...record.versions.flatMap((version) => [version.name || '', version.filename]),
      ].join(' ').toLocaleLowerCase();
      if (query && !searchable.includes(query)) return false;
      if (fileFilter === 'none' && record.versions.length > 0) return false;
      if (fileFilter !== 'all' && fileFilter !== 'none'
        && !record.versions.some((version) => extensionOf(version.filename) === fileFilter)) return false;
      if (orderFilter === 'assigned' && !record.orderRecordId) return false;
      if (orderFilter === 'unassigned' && record.orderRecordId) return false;
      if (quotationFilter === 'linked' && !record.quotationRequestId) return false;
      if (quotationFilter === 'unlinked' && record.quotationRequestId) return false;
      return true;
    });
    return filtered.sort((a, b) => {
      if (sortBy === 'client') return a.clientName.localeCompare(b.clientName);
      const difference = new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime();
      return sortBy === 'oldest' ? difference : -difference;
    });
  }, [fileFilter, orderFilter, quotationFilter, recordSearch, records, sortBy]);

  const validateFile = (file: File | undefined) => {
    if (!file) return false;
    if (!acceptedExtensions.includes(extensionOf(file.name))) {
      toast({ title: 'Unsupported measurement sheet', description: 'Choose a PDF, XLSX, or CSV file.', variant: 'destructive' });
      return false;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      toast({ title: 'File exceeds 10 MiB', description: 'Choose a smaller measurement sheet.', variant: 'destructive' });
      return false;
    }
    return true;
  };
  const addInitialFiles = (files: File[]) => {
    const additions = files.filter(validateFile).map((file) => measurementSheetDraft(file));
    if (additions.length) setInitialFiles((current) => [...current, ...additions]);
  };
  const addVersionFiles = (recordId: string, files: File[]) => {
    const additions = files.filter(validateFile).map((file) => measurementSheetDraft(file));
    if (additions.length) {
      setVersionFiles((current) => ({
        ...current,
        [recordId]: [...(current[recordId] || []), ...additions],
      }));
    }
  };
  const uploadSheets = async (recordId: string, drafts: MeasurementSheetDraft[], creatingRecord = false) => {
    if (drafts.length === 0) return [];
    setUploadingBatch(true);
    let uploaded = 0;
    const failed: MeasurementSheetDraft[] = [];
    try {
      for (const draft of drafts) {
        try {
          await upload.mutateAsync({ recordId, file: draft.file, name: draft.name.trim(), measurementType: draft.measurementType });
          uploaded += 1;
        } catch {
          failed.push(draft);
        }
      }
    } finally {
      setUploadingBatch(false);
    }
    invalidateRecords();
    if (failed.length) {
      toast({
        title: creatingRecord ? 'Record created; some sheets failed' : `${uploaded} of ${drafts.length} sheets uploaded`,
        description: `${failed.length} failed and remain in the upload queue so you can retry.`,
        variant: 'destructive',
      });
    } else {
      toast({
        title: creatingRecord ? 'Measurement record created' : 'Measurement sheets added',
        description: `${uploaded} ${uploaded === 1 ? 'sheet was' : 'sheets were'} added to the record history.`,
      });
    }
    return failed;
  };
  const createRecord = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!clientName.trim()) {
      toast({ title: 'Client name is required', variant: 'destructive' });
      return;
    }
    if (initialFiles.some((draft) => !validateFile(draft.file))) return;
    if (initialFiles.some((draft) => !draft.measurementType)) {
      toast({
        title: 'Choose a measurement type for each file',
        description: 'Select Final measurement or Quotation measurement before creating the record.',
        variant: 'destructive',
      });
      return;
    }
    const sheetsToUpload = initialFiles;
    create.mutate({ data: { clientName: clientName.trim(), location: location.trim() || null, orderRecordId: orderRecordId || null } }, {
      onSuccess: async (record) => {
        invalidateRecords();
        setClientName('');
        setLocation('');
        setOrderRecordId('');
        setInitialFiles([]);
        if (sheetsToUpload.length) {
          const failed = await uploadSheets(record.id, sheetsToUpload, true);
          if (failed.length) setVersionFiles((current) => ({ ...current, [record.id]: failed }));
        } else {
          toast({ title: 'Measurement record created', description: `${record.clientName} is ready for sheet versions.` });
        }
      },
      onError: () => toast({ title: 'Could not create measurement record', description: 'Check the details and try again.', variant: 'destructive' }),
    });
  };
  const currentEdit = (record: MeasurementRecord) => edits[record.id] || {
    clientName: record.clientName,
    location: record.location || '',
    orderRecordId: record.orderRecordId || '',
    linkQuotation: Boolean(record.quotationRequestId),
    linkQuotationSubmissionId: record.quotationRequestId,
    quotationLabel: record.quotationRequestId || '',
  };
  const saveRecord = (record: MeasurementRecord) => {
    const value = currentEdit(record);
    if (!value.clientName.trim()) {
      toast({ title: 'Client name is required', variant: 'destructive' });
      return;
    }
    if (value.linkQuotation && !value.linkQuotationSubmissionId) {
      toast({ title: 'Choose a quotation request', description: 'Search for and select the temporary quotation ID to link.', variant: 'destructive' });
      return;
    }
    update.mutate({
      recordId: record.id,
      data: {
        clientName: value.clientName.trim(),
        location: value.location.trim() || null,
        orderRecordId: value.orderRecordId || null,
        linkQuotationSubmissionId: value.linkQuotation ? value.linkQuotationSubmissionId || undefined : null,
      },
    }, {
      onSuccess: () => {
        invalidateRecords();
        void queryClient.invalidateQueries({ queryKey: getListQuotationRateSubmissionsQueryKey() });
        setEdits((current) => {
          const next = { ...current };
          delete next[record.id];
          return next;
        });
        setEditingRecordId(null);
        toast({ title: 'Measurement record updated', description: value.linkQuotation ? `Sheet ID linked directly to ${value.linkQuotationSubmissionId}.` : record.quotationRequestId ? 'Details saved and the quotation request unlinked.' : 'Client details and order assignment are saved.' });
      },
      onError: () => toast({ title: 'Could not update record', description: 'The record remains unchanged. Try again.', variant: 'destructive' }),
    });
  };
  const setEdit = (record: MeasurementRecord, key: keyof MeasurementEdit, value: string | boolean) => {
    setEdits((current) => {
      const next = { ...currentEdit(record), [key]: value } as MeasurementEdit;
      if (key === 'linkQuotation' && value === false) {
        next.linkQuotation = false;
        next.linkQuotationSubmissionId = null;
        next.quotationLabel = '';
      }
      if (key === 'orderRecordId' && typeof value === 'string' && value) {
        const selectedOrder = orders.find((order) => order.id === value);
        if (selectedOrder) {
          next.clientName = selectedOrder.clientName;
          next.location = selectedOrder.locationName;
        }
      }
      return { ...current, [record.id]: next };
    });
  };
  const closeEditor = (recordId: string) => {
    setEditingRecordId(null);
    setEdits((current) => {
      const next = { ...current };
      delete next[recordId];
      return next;
    });
  };
  const removeRecord = (record: MeasurementRecord) => {
    const sheetId = measurementSheetIdLabel(record.id, record.sheetId);
    const fileCount = record.versions.length;
    if (!window.confirm(`Delete measurement sheet ${sheetId} for ${record.clientName}? This permanently removes the record and all ${fileCount} retained file${fileCount === 1 ? '' : 's'}. Its quotation request will be unlinked.`)) return;
    deleteRecord.mutate({ recordId: record.id }, {
      onSuccess: () => {
        invalidateRecords();
        void queryClient.invalidateQueries({ queryKey: getListQuotationRateSubmissionsQueryKey() });
        setEditingRecordId((current) => current === record.id ? null : current);
        setEdits((current) => {
          const next = { ...current };
          delete next[record.id];
          return next;
        });
        setVersionFiles((current) => {
          const next = { ...current };
          delete next[record.id];
          return next;
        });
        toast({ title: 'Measurement record deleted', description: `${sheetId} and its retained files were removed.` });
      },
      onError: () => toast({ title: 'Could not delete measurement record', description: 'The record and its files remain unchanged. Try again.', variant: 'destructive' }),
    });
  };
  const orderOption = (order: Order) => `${order.orderId} · ${order.clientName} · ${order.locationName}`;
  const assignNewRecordOrder = (value: string) => {
    setOrderRecordId(value);
    const selectedOrder = orders.find((order) => order.id === value);
    if (selectedOrder) {
      setClientName(selectedOrder.clientName);
      setLocation(selectedOrder.locationName);
    }
  };
  const OrderSelect = ({ value, onChange, testId }: { value: string; onChange: (value: string) => void; testId: string }) => (
    <Select value={value || 'unassigned'} onValueChange={(selected) => onChange(selected === 'unassigned' ? '' : selected)}>
      <SelectTrigger data-testid={testId}><SelectValue placeholder="No order assigned" /></SelectTrigger>
      <SelectContent>
        <SelectItem value="unassigned">No order assigned</SelectItem>
        {orders.map((order) => <SelectItem key={order.id} value={order.id}>{orderOption(order)}</SelectItem>)}
      </SelectContent>
    </Select>
  );

  return (
    <AppShell user={user} title="Measurement sheets" eyebrow="Module 6 · retained register">
      <div className="space-y-6">
        <section className="quotation-hero animate-enter-up relative overflow-hidden rounded-2xl p-6 shadow-sm md:p-8" data-testid="measurements-hero">
          <div className="relative z-10 max-w-3xl">
            <p className="flex items-center gap-2 text-[10px] font-bold uppercase tracking-[0.18em] text-sidebar-primary"><span>Traceable fabrication records</span><span className="h-1 w-1 rounded-full bg-accent" /><span>PDF · XLSX · CSV</span></p>
            <h2 className="mt-3 max-w-2xl font-display text-3xl font-bold tracking-[-0.05em] md:text-4xl">Every measurement sheet, kept with its history.</h2>
            <p className="mt-3 max-w-2xl text-sm leading-6 text-white/70">Every record receives a permanent Measurement Sheet ID. Link it directly to an RA request ID, search or filter the register, and keep every uploaded version for traceability.</p>
            <div className="mt-5 flex flex-wrap gap-2"><span className="rounded-lg bg-white/10 px-3 py-2 text-xs"><strong className="font-display text-base">{records.length}</strong><span className="ml-2 text-white/65">measurement records</span></span><span className="rounded-lg bg-white/10 px-3 py-2 text-xs"><strong className="font-display text-base">{records.reduce((count, record) => count + record.versions.length, 0)}</strong><span className="ml-2 text-white/65">retained versions</span></span></div>
          </div>
          <div className="quotation-hero-mark" aria-hidden="true"><span /><span /><span /><span /></div>
        </section>

        {canEdit && <Card className="border-border/80" data-testid="card-new-measurement-record">
           <CardHeader className="border-b border-border/70 pb-4"><p className="text-[10px] font-bold uppercase tracking-[0.18em] text-primary">New client file</p><CardTitle className="mt-1 font-display text-lg">Create measurement record</CardTitle><p className="text-xs text-muted-foreground">Initial sheets are optional. Choose a type for each file; you can add more versions later.</p></CardHeader>
          <CardContent className="p-5">
            <form className="grid gap-4 lg:grid-cols-[1fr_1fr_1.2fr_1.3fr_auto]" onSubmit={createRecord} data-testid="form-new-measurement-record">
              <label className="space-y-1.5 text-xs font-semibold">Client name<Input value={clientName} onChange={(event) => setClientName(event.target.value)} maxLength={160} disabled={create.isPending || uploadingBatch} required placeholder="Client or company" data-testid="input-measurement-client-name" /></label>
              <label className="space-y-1.5 text-xs font-semibold">Location <span className="font-normal text-muted-foreground">optional</span><Input value={location} onChange={(event) => setLocation(event.target.value)} maxLength={160} disabled={create.isPending || uploadingBatch} placeholder="Site or city" data-testid="input-measurement-location" /></label>
              <label className="space-y-1.5 text-xs font-semibold">Order assignment <span className="font-normal text-muted-foreground">optional</span><OrderSelect value={orderRecordId} onChange={assignNewRecordOrder} testId="select-measurement-order" /></label>
              <label className="space-y-1.5 text-xs font-semibold">Initial sheets <span className="font-normal text-muted-foreground">PDF / XLSX / CSV · max 10 MiB each</span><Input type="file" multiple accept=".pdf,.xlsx,.csv,application/pdf,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" data-testid="input-measurement-initial-file" disabled={create.isPending || uploadingBatch} onChange={(event) => {
                addInitialFiles(Array.from(event.currentTarget.files || []));
                event.currentTarget.value = '';
              }} /></label>
              <div className="flex items-end"><Button type="submit" disabled={create.isPending || uploadingBatch || upload.isPending} className="w-full lg:w-auto" data-testid="button-create-measurement-record"><Plus size={15} /> {create.isPending ? 'Creating…' : uploadingBatch ? 'Uploading sheets…' : 'Create record'}</Button></div>
              {initialFiles.length > 0 && <div className="space-y-2 rounded-xl border border-border/70 bg-muted/20 p-3 lg:col-span-full" data-testid="list-initial-measurement-sheets">
                 <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-muted-foreground">Files to attach · choose a type for each file</p>
                 {initialFiles.map((draft) => <div key={draft.id} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(10rem,.7fr)_minmax(12rem,.8fr)_auto] sm:items-center" data-testid={`row-initial-measurement-sheet-${draft.id}`}>
                  <div className="min-w-0"><p className="truncate text-xs font-semibold">{draft.file.name}</p><p className="text-[10px] text-muted-foreground">{sizeLabel(draft.file.size)}</p></div>
                   <Select value={draft.measurementType || 'none'} onValueChange={(value) => setInitialFiles((current) => current.map((item) => item.id === draft.id ? { ...item, measurementType: value === 'none' ? null : value as MeasurementType } : item))} disabled={create.isPending || uploadingBatch}>
                     <SelectTrigger aria-label={`Measurement type for ${draft.file.name}`} data-testid={`select-initial-measurement-type-${draft.id}`}><SelectValue placeholder="Choose type" /></SelectTrigger>
                     <SelectContent>
                       <SelectItem value="none">Choose type</SelectItem>
                       <SelectItem value="final">Final measurement</SelectItem>
                       <SelectItem value="quotation">Quotation measurement</SelectItem>
                     </SelectContent>
                   </Select>
                  <Input value={draft.name} onChange={(event) => setInitialFiles((current) => current.map((item) => item.id === draft.id ? { ...item, name: event.target.value } : item))} maxLength={160} disabled={create.isPending || uploadingBatch} placeholder="Sheet name (optional)" aria-label={`Optional name for ${draft.file.name}`} data-testid={`input-initial-measurement-sheet-name-${draft.id}`} />
                  <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${draft.file.name}`} disabled={create.isPending || uploadingBatch} onClick={() => setInitialFiles((current) => current.filter((item) => item.id !== draft.id))} data-testid={`button-remove-initial-measurement-sheet-${draft.id}`}><X size={15} /></Button>
                </div>)}
              </div>}
            </form>
          </CardContent>
        </Card>}

        <Card className="overflow-hidden border-border/80" data-testid="card-measurement-register">
          <CardHeader className="border-b border-border/70">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div><p className="text-[10px] font-bold uppercase tracking-[0.18em] text-primary">Register</p><CardTitle className="mt-1 font-display text-lg">Client measurement sheets</CardTitle><p className="mt-1 text-xs text-muted-foreground">One record per list or grid card, with a permanent sheet ID, Quotations & Rates link, and retained versions.</p></div>
              <span className="inline-flex items-center gap-2 rounded-full border border-border bg-muted/40 px-3 py-1.5 text-[10px] font-semibold text-muted-foreground"><ClipboardList size={13} /> {records.length} records</span>
            </div>
            {canEdit && <div className="mt-3">
              <MeasurementReferenceManager canEdit references={references} loading={referencesQuery.isLoading} error={referencesQuery.isError} />
            </div>}
            {ordersQuery.isError && <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900" data-testid="state-measurement-orders-error"><span>Order list unavailable. Existing records remain visible; order choices may be incomplete.</span><Button size="sm" variant="outline" onClick={() => void ordersQuery.refetch()} data-testid="button-retry-measurement-orders"><RefreshCw size={13} /> Retry orders</Button></div>}
          </CardHeader>
          <CardContent className="p-0">
            {recordsQuery.isLoading ? <RecordState state="loading" />
              : recordsQuery.isError ? <RecordState state="error" onRetry={() => void recordsQuery.refetch()} />
                : records.length === 0 ? <RecordState state="empty" />
                  : <div>
                    <div className="grid gap-3 border-b border-border/70 bg-muted/10 p-4 xl:grid-cols-[minmax(230px,1fr)_150px_160px_160px_170px_auto]">
                      <label className="relative min-w-0">
                        <span className="sr-only">Search measurement records and files</span>
                        <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                        <Input value={recordSearch} onChange={(event) => setRecordSearch(event.target.value)} className="pl-9" placeholder="Sheet ID, legacy ID, client, location or file" data-testid="input-search-measurements" />
                      </label>
                      <Select value={fileFilter} onValueChange={(value) => setFileFilter(value as MeasurementFileFilter)}>
                        <SelectTrigger aria-label="Filter by sheet type" data-testid="select-measurement-file-filter"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="all">All sheet types</SelectItem>
                          <SelectItem value="pdf">PDF files</SelectItem>
                          <SelectItem value="xlsx">XLSX files</SelectItem>
                          <SelectItem value="csv">CSV files</SelectItem>
                          <SelectItem value="none">No sheets yet</SelectItem>
                        </SelectContent>
                      </Select>
                      <Select value={orderFilter} onValueChange={(value) => setOrderFilter(value as MeasurementOrderFilter)}>
                        <SelectTrigger aria-label="Filter by order assignment" data-testid="select-measurement-order-filter"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="all">All order links</SelectItem>
                          <SelectItem value="assigned">Order assigned</SelectItem>
                          <SelectItem value="unassigned">No order assigned</SelectItem>
                        </SelectContent>
                      </Select>
                      <Select value={quotationFilter} onValueChange={(value) => setQuotationFilter(value as MeasurementQuotationFilter)}>
                        <SelectTrigger aria-label="Filter by quotation request link" data-testid="select-measurement-quotation-filter"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="all">All quotation links</SelectItem>
                          <SelectItem value="linked">RA request linked</SelectItem>
                          <SelectItem value="unlinked">No RA request</SelectItem>
                        </SelectContent>
                      </Select>
                      <Select value={sortBy} onValueChange={(value) => setSortBy(value as MeasurementSort)}>
                        <SelectTrigger aria-label="Sort measurement records" data-testid="select-measurement-sort"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="recent">Last updated (newest)</SelectItem>
                          <SelectItem value="oldest">Last updated (oldest)</SelectItem>
                          <SelectItem value="client">Client A–Z</SelectItem>
                        </SelectContent>
                      </Select>
                      <div className="flex items-center justify-end text-[10px] text-muted-foreground">{visibleRecords.length} of {records.length} records</div>
                    </div>
                    {visibleRecords.length === 0 ? <div className="grid min-h-48 place-items-center p-8 text-center" data-testid="state-measurement-filter-empty">
                      <div><Search size={20} className="mx-auto text-muted-foreground" /><p className="mt-3 font-semibold">No matching measurement sheets</p><p className="mt-1 text-xs text-muted-foreground">Try another search or change the filters.</p></div>
                    </div> : <div className="overflow-x-auto" data-testid="table-measurement-records">
                      <table className="w-full min-w-[1050px] border-collapse text-left text-xs">
                        <thead className="sticky top-0 bg-muted/70 text-[10px] uppercase tracking-[.12em] text-muted-foreground">
                          <tr>
                            {['Measurement sheet ID', 'Client', 'Location', 'Assigned order', 'Rate request', 'Versions', 'Last updated', 'Actions'].map((label) => <th key={label} scope="col" className="border border-border px-3 py-3 font-semibold">{label}</th>)}
                          </tr>
                        </thead>
                        <tbody>
                          {visibleRecords.map((record) => {
                            const edit = currentEdit(record);
                            const pendingSheets = versionFiles[record.id] || [];
                            const isEditing = editingRecordId === record.id;
                            return <Fragment key={record.id}>
                              <tr className="odd:bg-background even:bg-muted/15 hover:bg-primary/[0.03]" data-testid={`row-measurement-record-${record.id}`}>
                                <td className="border border-border px-3 py-3"><code className="font-mono font-semibold text-primary" title={record.sheetId} data-testid={`text-measurement-sheet-id-${record.id}`}>{measurementSheetIdLabel(record.id, record.sheetId)}</code></td>
                                <td className="border border-border px-3 py-3 font-semibold">{record.clientName}</td>
                                <td className="border border-border px-3 py-3">{record.location || 'No location'}</td>
                                <td className="border border-border px-3 py-3">{record.orderId || 'No order assigned'}</td>
                                <td className="border border-border px-3 py-3">{record.quotationRequestId ? <code className="font-mono font-semibold" data-testid={`text-measurement-quotation-id-${record.id}`}>{record.quotationRequestId}</code> : <span className="text-muted-foreground">Not linked</span>}</td>
                                <td className="border border-border px-3 py-3 text-center">{record.versions.length}</td>
                                <td className="border border-border px-3 py-3 whitespace-nowrap">{lastUpdatedLabel(record.updatedAt)}</td>
                                <td className="border border-border px-3 py-2"><div className="flex items-center justify-end gap-1.5">
                                  <Button type="button" variant="outline" size="sm" onClick={() => navigate(`/measurements/${record.id}`)} data-testid={`button-view-measurement-record-${record.id}`}><Eye size={14} /> View</Button>
                                  {canEdit && <Button type="button" variant="outline" size="sm" onClick={() => setEditingRecordId(record.id)} data-testid={`button-edit-measurement-record-${record.id}`}><Pencil size={14} /> Edit</Button>}
                                  {canEdit && <Button type="button" variant="outline" size="sm" className="text-destructive hover:text-destructive" disabled={deleteRecord.isPending} onClick={() => removeRecord(record)} data-testid={`button-delete-measurement-record-${record.id}`}><Trash2 size={14} /> Delete</Button>}
                                </div></td>
                              </tr>
                              <Dialog open={isEditing} onOpenChange={(open) => { if (!open) closeEditor(record.id); }}>
                                <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-5xl" data-testid={`dialog-edit-measurement-record-${record.id}`}>
                                  <DialogHeader className="border-b border-border pb-4 pr-8 text-left">
                                    <p className="text-[10px] font-bold uppercase tracking-[.16em] text-primary">Measurement record</p>
                                    <DialogTitle>Edit {measurementSheetIdLabel(record.id, record.sheetId)}</DialogTitle>
                                    <DialogDescription>Update the client details and manage sheet uploads. Existing versions remain available in the record history.</DialogDescription>
                                  </DialogHeader>
                                  <div className="space-y-5 py-1">
                                    <div className="grid gap-4 md:grid-cols-2">
                                      <label className="space-y-1.5 text-xs font-semibold">Client name<Input value={edit.clientName} onChange={(event) => setEdit(record, 'clientName', event.target.value)} maxLength={160} data-testid={`input-measurement-client-${record.id}`} /></label>
                                      <label className="space-y-1.5 text-xs font-semibold">Location<Input value={edit.location} onChange={(event) => setEdit(record, 'location', event.target.value)} maxLength={160} placeholder="No location" data-testid={`input-measurement-location-${record.id}`} /></label>
                                      <label className="space-y-1.5 text-xs font-semibold md:col-span-2">Assigned order<OrderSelect value={edit.orderRecordId} onChange={(value) => setEdit(record, 'orderRecordId', value)} testId={`select-measurement-record-order-${record.id}`} /></label>
                                    </div>
                                    <section className="space-y-3 rounded-xl border border-border p-4" data-testid={`link-quotation-from-measurement-${record.id}`}>
                                      <label className="flex items-center gap-2 text-xs font-semibold">
                                        <input type="checkbox" checked={edit.linkQuotation} onChange={(event) => setEdit(record, 'linkQuotation', event.target.checked)} className="h-4 w-4 accent-primary" data-testid={`checkbox-link-quotation-${record.id}`} />
                                        Link directly to a rate request ID
                                      </label>
                                      {edit.linkQuotation && <QuotationRequestLookup selectedId={edit.linkQuotationSubmissionId} selectedLabel={edit.quotationLabel} currentMeasurementRecordId={record.id} onSelect={(item) => setEdits((current) => ({ ...current, [record.id]: { ...currentEdit(record), linkQuotation: true, linkQuotationSubmissionId: item.id, quotationLabel: `${item.id} · ${item.clientName}` } }))} />}
                                    </section>
                                    <section className="space-y-3 rounded-xl border border-border p-4">
                                      <div className="flex flex-wrap items-center justify-between gap-3">
                                        <div><h3 className="text-sm font-semibold">Sheet versions</h3><p className="text-xs text-muted-foreground">{record.versions.length} retained {record.versions.length === 1 ? 'version' : 'versions'} · previous files remain available.</p></div>
                                        {canEdit && <label className={`inline-flex cursor-pointer items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs font-semibold hover:bg-muted ${uploadingBatch ? 'pointer-events-none opacity-50' : ''}`} data-testid={`label-add-measurement-version-${record.id}`}><Upload size={14} /> Add sheets
                                          <input type="file" multiple className="sr-only" disabled={uploadingBatch} accept=".pdf,.xlsx,.csv,application/pdf,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" data-testid={`input-add-measurement-version-${record.id}`} onChange={(event) => { addVersionFiles(record.id, Array.from(event.currentTarget.files || [])); event.currentTarget.value = ''; }} />
                                        </label>}
                                      </div>
                                      {record.versions.length > 0 && <ul className="divide-y divide-border rounded-lg border border-border" aria-label={`Retained versions for ${record.clientName}`}>
                                        {record.versions.slice().sort((a, b) => b.versionNumber - a.versionNumber).map((version) => <li key={version.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs" data-testid={`row-measurement-version-${version.id}`}><span className="min-w-0"><span className="block truncate font-semibold">{version.name || version.filename}</span><span className="text-muted-foreground">Version {version.versionNumber} · {sizeLabel(version.sizeBytes)} · {lastUpdatedLabel(version.uploadedAt)}</span></span><Button type="button" size="sm" variant="outline" onClick={() => navigate(`/measurements/${record.id}`)} data-testid={`button-manage-measurement-version-${version.id}`}>Manage files</Button></li>)}
                                      </ul>}
                                      {pendingSheets.length > 0 && <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3" data-testid={`list-pending-measurement-sheets-${record.id}`}>
                                         <div className="space-y-2">{pendingSheets.map((draft) => <div key={draft.id} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(10rem,.7fr)_minmax(12rem,.8fr)_auto] sm:items-center" data-testid={`row-pending-measurement-sheet-${draft.id}`}>
                                          <div className="min-w-0"><p className="truncate text-xs font-semibold">{draft.file.name}</p><p className="text-[10px] text-muted-foreground">{sizeLabel(draft.file.size)}</p></div>
                                           <Select value={draft.measurementType || 'none'} onValueChange={(value) => setVersionFiles((current) => ({ ...current, [record.id]: (current[record.id] || []).map((item) => item.id === draft.id ? { ...item, measurementType: value === 'none' ? null : value as MeasurementType } : item) }))} disabled={uploadingBatch}>
                                             <SelectTrigger aria-label={`Measurement type for ${draft.file.name}`} data-testid={`select-pending-measurement-type-${draft.id}`}><SelectValue placeholder="Choose type" /></SelectTrigger>
                                             <SelectContent>
                                               <SelectItem value="none">Choose type</SelectItem>
                                               <SelectItem value="final">Final measurement</SelectItem>
                                               <SelectItem value="quotation">Quotation measurement</SelectItem>
                                             </SelectContent>
                                           </Select>
                                          <Input value={draft.name} onChange={(event) => setVersionFiles((current) => ({ ...current, [record.id]: (current[record.id] || []).map((item) => item.id === draft.id ? { ...item, name: event.target.value } : item) }))} maxLength={160} disabled={uploadingBatch} placeholder="Sheet name (optional)" aria-label={`Optional name for ${draft.file.name}`} data-testid={`input-measurement-sheet-name-${draft.id}`} />
                                          <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${draft.file.name}`} disabled={uploadingBatch} onClick={() => setVersionFiles((current) => ({ ...current, [record.id]: (current[record.id] || []).filter((item) => item.id !== draft.id) }))} data-testid={`button-remove-measurement-sheet-${draft.id}`}><X size={15} /></Button>
                                        </div>)}</div>
                                         <div className="flex flex-wrap items-center justify-between gap-2"><p className="text-[10px] text-muted-foreground">{pendingSheets.some((draft) => !draft.measurementType) ? 'Choose a type for each file before uploading.' : 'Each file is saved with its own measurement type.'}</p><Button type="button" size="sm" disabled={uploadingBatch || upload.isPending || pendingSheets.some((draft) => !draft.measurementType)} onClick={async () => { const failed = await uploadSheets(record.id, pendingSheets); setVersionFiles((current) => ({ ...current, [record.id]: failed })); }} data-testid={`button-upload-measurement-sheets-${record.id}`}><Upload size={14} /> {uploadingBatch ? 'Uploading…' : `Upload ${pendingSheets.length} ${pendingSheets.length === 1 ? 'sheet' : 'sheets'}`}</Button></div>
                                      </div>}
                                      {record.versions.length === 0 && pendingSheets.length === 0 && <p className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">No sheet uploaded yet. Add the first version when it is ready.</p>}
                                    </section>
                                  </div>
                                  <DialogFooter className="border-t border-border pt-4">
                                    <Button type="button" variant="outline" onClick={() => closeEditor(record.id)} data-testid={`button-cancel-measurement-record-${record.id}`}>Cancel</Button>
                                    <Button type="button" onClick={() => saveRecord(record)} disabled={update.isPending} data-testid={`button-save-measurement-record-${record.id}`}><Save size={14} /> {update.isPending ? 'Saving…' : 'Save changes'}</Button>
                                  </DialogFooter>
                                </DialogContent>
                              </Dialog>
                            </Fragment>;
                          })}
                        </tbody>
                      </table>
                    </div>}
                  </div>}
          </CardContent>
        </Card>
        <p className="flex items-center gap-2 text-[11px] leading-5 text-muted-foreground" data-testid="measurement-retention-note"><FilePlus2 size={14} className="shrink-0 text-primary" /> Uploads are appended as new versions; previous files remain available in this record.</p>
      </div>
    </AppShell>
  );
}