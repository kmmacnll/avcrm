import * as React from 'react';
import { Link } from 'react-router-dom';
import { Copy, CreditCard, ExternalLink, RefreshCw } from 'lucide-react';
import { useAuth } from '@/auth/AuthContext';
import { ErrorNotice, Loading } from '@/components/Misc';
import { StatusPill } from '@/components/StatusPill';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import * as api from '@/lib/api';
import { date, money, stamp } from '@/lib/format';
import { useSubmit } from '@/lib/useSubmit';

// ── What Square charged ───────────────────────────────────────────────────

interface SquareActivityRow {
  square_payment_id: string;
  created_at: string | null;
  amount: string;
  refunded: string;
  currency: string;
  status: string;
  card: { brand: string | null; last4: string | null } | null;
  source: string | null;
  note: string | null;
  receipt_url: string | null;
  matched_by: 'booked' | 'square_customer' | 'invoice_reference' | 'email';
  booked: { payment_id: string; invoice_id: string; status: string } | null;
}

interface OpenInvoice {
  id: string;
  billing_period_start: string;
  billing_period_end: string;
  amount_due: string;
  outstanding: string;
  status: string;
}

interface SquareActivity {
  connected: boolean;
  days: number;
  since: string;
  truncated: boolean;
  payments: SquareActivityRow[];
  open_invoices: OpenInvoice[];
  warnings: string[];
}

const PERIODS = [
  { days: 30, label: 'Last 30 days' },
  { days: 90, label: 'Last 3 months' },
  { days: 180, label: 'Last 6 months' },
  { days: 365, label: 'Last year' },
] as const;

const invoiceLabel = (i: OpenInvoice): string =>
  `#${i.id.slice(0, 8).toUpperCase()} · ${date(i.billing_period_start)} – ${date(i.billing_period_end)} · ${money(i.outstanding)} owing`;

/**
 * "Did this customer get charged?" without the Square login. Asks Square for
 * what it charged this customer — through the CRM or straight from the Square
 * Dashboard, Point of Sale or a Square invoice — and marks each one booked in
 * the CRM or not. Corporate can book a missing one onto an invoice from here.
 *
 * It asks Square only when someone presses the button, so opening a customer
 * stays quick and Square is not asked about every customer anyone looks at.
 */
export function SquarePaymentsCard({ customerId }: { customerId: string }): JSX.Element {
  // A branch books its own customers' charges as corporate does.
  const { isCorporate, isBranch } = useAuth();
  const [days, setDays] = React.useState(180);
  const [activity, setActivity] = React.useState<SquareActivity | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const check = React.useCallback(
    (period = days) => {
      setLoading(true);
      setError(null);
      api
        .get<SquareActivity>(`/customers/${customerId}/square-payments`, { days: period })
        .then(setActivity)
        .catch((err: unknown) => setError(err instanceof api.ApiError ? err.full : String(err)))
        .finally(() => setLoading(false));
    },
    [customerId, days],
  );

  const notBooked = activity?.payments.filter((p) => !p.booked && p.status === 'completed') ?? [];
  const period = PERIODS.find((p) => p.days === days)?.label.toLowerCase() ?? `last ${days} days`;

  return (
    <Card id="square-payments" className="min-w-0 scroll-mt-4">
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div>
          <CardTitle className="inline-flex items-center gap-1.5">
            <CreditCard className="size-3.5" /> Square Payments
          </CardTitle>
          <p className="mt-1 text-xs text-muted-foreground">
            {activity?.connected
              ? `${activity.payments.length} charge${activity.payments.length === 1 ? '' : 's'} in the ${period}` +
                (notBooked.length ? ` · ${notBooked.length} not in the CRM` : '')
              : 'What Square charged this customer, including charges made in Square itself.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={String(days)}
            onValueChange={(v) => {
              setDays(Number(v));
              if (activity) check(Number(v));
            }}
          >
            <SelectTrigger className="h-8 w-[150px]" aria-label="How far back to look">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PERIODS.map((p) => (
                <SelectItem key={p.days} value={String(p.days)}>
                  {p.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button type="button" size="sm" variant="secondary" disabled={loading} onClick={() => check()}>
            <RefreshCw className="size-3.5" /> {activity ? 'Check again' : 'Check Square'}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {error ? <ErrorNotice message={error} /> : null}
        {loading ? <Loading /> : null}

        {!loading && activity && !activity.connected ? (
          <p className="text-sm text-muted-foreground">
            Square isn’t connected to the CRM, so there is nothing to check. It is connected under Settings → Card
            payments.
          </p>
        ) : null}

        {!loading && activity?.connected ? (
          <>
            {activity.warnings.map((w) => (
              <p key={w} className="rounded-lg bg-accent/40 px-3 py-2 text-xs text-secondary-foreground">
                {w}
              </p>
            ))}
            {activity.truncated ? (
              <p className="rounded-lg bg-accent/40 px-3 py-2 text-xs text-secondary-foreground">
                Square had more payments than one check reads, so the oldest part of this period may be missing. Pick a
                shorter period to be sure.
              </p>
            ) : null}

            {activity.payments.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Square has no charges for this customer in the {period} — not through the CRM, and not from the Square
                Dashboard, Point of Sale or a Square invoice under their name, email or phone.
              </p>
            ) : (
              <ul className="flex flex-col divide-y divide-border">
                {activity.payments.map((p) => (
                  <SquarePaymentRow
                    key={p.square_payment_id}
                    payment={p}
                    customerId={customerId}
                    openInvoices={activity.open_invoices}
                    canBook={isCorporate || isBranch}
                    onBooked={() => check()}
                  />
                ))}
              </ul>
            )}

            {notBooked.length ? (
              <p className="text-xs text-muted-foreground">
                A charge marked “Not in the CRM” was taken in Square but hasn’t been put against an invoice here yet.
                Booking it uses Square’s amount and date.
              </p>
            ) : null}
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}

function SquarePaymentRow({
  payment: p,
  customerId,
  openInvoices,
  canBook,
  onBooked,
}: {
  payment: SquareActivityRow;
  customerId: string;
  openInvoices: OpenInvoice[];
  canBook: boolean;
  onBooked: () => void;
}): JSX.Element {
  const { isCorporate, isBranch } = useAuth();
  const [invoiceId, setInvoiceId] = React.useState(openInvoices[0]?.id ?? '');
  const { run, pending, error } = useSubmit(onBooked);
  const refunded = Number(p.refunded) > 0;

  return (
    <li className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <div className="min-w-0">
          <p className="font-semibold tabular-nums">
            {money(p.amount)}
            {p.currency !== 'CAD' ? <span className="ml-1 text-xs font-normal">{p.currency}</span> : null}
            {refunded ? (
              <span className="ml-2 text-xs font-normal text-muted-foreground">{money(p.refunded)} refunded</span>
            ) : null}
          </p>
          <p className="text-xs text-muted-foreground">
            {p.created_at ? stamp(p.created_at) : 'no date'}
            {p.card ? ` · ${p.card.brand ?? 'card'} ••${p.card.last4 ?? '????'}` : ''}
            {p.source ? ` · ${p.source}` : ''}
          </p>
          {p.note ? <p className="text-xs text-muted-foreground">“{p.note}”</p> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill status={p.status} />
          {p.booked ? (
            isCorporate || isBranch ? (
              <Link className="text-xs text-primary hover:underline" to={`/invoices/${p.booked.invoice_id}`}>
                In the CRM · invoice #{p.booked.invoice_id.slice(0, 8).toUpperCase()}
              </Link>
            ) : (
              <Badge variant="good">In the CRM</Badge>
            )
          ) : p.status === 'completed' ? (
            <Badge variant="warning">Not in the CRM</Badge>
          ) : null}
          {p.receipt_url ? (
            <a
              className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
              href={p.receipt_url}
              target="_blank"
              rel="noopener noreferrer"
            >
              Receipt <ExternalLink className="size-3" />
            </a>
          ) : null}
        </div>
      </div>

      {canBook && !p.booked && p.status === 'completed' ? (
        openInvoices.length ? (
          <div className="flex flex-wrap items-center gap-2">
            <Select value={invoiceId} onValueChange={setInvoiceId}>
              <SelectTrigger className="h-8 max-w-md" aria-label="Invoice to book this charge against">
                <SelectValue placeholder="Choose an invoice" />
              </SelectTrigger>
              <SelectContent>
                {openInvoices.map((i) => (
                  <SelectItem key={i.id} value={i.id}>
                    {invoiceLabel(i)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              size="sm"
              disabled={pending || !invoiceId}
              onClick={() =>
                run(() =>
                  api.post(`/customers/${customerId}/square-payments/${encodeURIComponent(p.square_payment_id)}/book`, {
                    invoice_id: invoiceId,
                  }),
                )
              }
            >
              Book {money((Number(p.amount) - Number(p.refunded)).toFixed(2))} to this invoice
            </Button>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            No open invoice to put it against. Raise one under Invoice History, then check again.
          </p>
        )
      ) : null}
      {error ? <ErrorNotice message={error} /> : null}
    </li>
  );
}

// ── A new card ────────────────────────────────────────────────────────────

interface CardRequestResult {
  url: string;
  sent_to: string | null;
  channel: 'email' | 'sms' | null;
}

/**
 * Sends the customer the card link: they sign the autopay agreement and type
 * the card into Square's own form, on their own phone. With a card already on
 * file the new one replaces it once they finish — the old one keeps being
 * charged until then. Nobody here reads out a card number.
 */
export function UpdateCardButton({
  contractId,
  customerName,
  currentCard,
  size = 'sm',
  variant = 'secondary',
}: {
  contractId: string;
  customerName: string;
  /** e.g. "visa ••4242", or null with no card on file. */
  currentCard: string | null;
  size?: 'sm' | 'default';
  variant?: 'secondary' | 'default';
}): JSX.Element {
  const [open, setOpen] = React.useState(false);
  const [sent, setSent] = React.useState<CardRequestResult | null>(null);
  const [copied, setCopied] = React.useState(false);
  const { run, pending, error, clearError } = useSubmit();
  const label = currentCard ? 'Update card' : 'Add a card';

  return (
    <>
      <Button
        type="button"
        size={size}
        variant={variant}
        onClick={() => {
          setSent(null);
          setCopied(false);
          clearError();
          setOpen(true);
        }}
      >
        <CreditCard className="size-3.5" /> {label}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{currentCard ? `New card for ${customerName}` : `Card for ${customerName}`}</DialogTitle>
            <DialogDescription>
              {customerName} gets a link. They sign the autopay agreement and type the card into Square’s own form on
              their phone or computer, so nobody here needs the card number.
              {currentCard
                ? ` The new card replaces ${currentCard} as soon as they finish. Until then ${currentCard} stays on file.`
                : ''}
            </DialogDescription>
          </DialogHeader>

          {sent ? (
            <div className="flex flex-col gap-3 text-sm">
              <p>
                {sent.sent_to
                  ? `Sent by ${sent.channel === 'sms' ? 'text' : 'email'} to ${sent.sent_to}.`
                  : 'Nothing was sent automatically.'}{' '}
                You can also copy the link and text it yourself, or hand them your phone.
              </p>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="card-link">Card link</Label>
                <div className="flex gap-2">
                  <Input id="card-link" readOnly value={sent.url} onFocus={(e) => e.currentTarget.select()} />
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      void navigator.clipboard?.writeText(sent.url).then(() => setCopied(true));
                    }}
                  >
                    <Copy className="size-3.5" /> {copied ? 'Copied' : 'Copy'}
                  </Button>
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                The link works for a week. The contract screen shows when they have finished.
              </p>
              <div className="flex justify-end">
                <Button type="button" onClick={() => setOpen(false)}>
                  Done
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {error ? <ErrorNotice message={error} /> : null}
              <div className="flex justify-end gap-2">
                <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
                  Cancel
                </Button>
                <Button
                  type="button"
                  disabled={pending}
                  onClick={() =>
                    run(async () => {
                      setSent(await api.post<CardRequestResult>('/card-setups', { contract_id: contractId }));
                    })
                  }
                >
                  Send the card link
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
