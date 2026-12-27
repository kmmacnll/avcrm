import * as React from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import { PAYMENT_METHODS } from '../../../src/types/models';
import type { Customer, Invoice, Payment } from '../../../src/types/models';
import { ConfirmDelete } from '@/components/ConfirmDelete';
import { PageHeader } from '@/components/PageHeader';
import { Section } from '@/components/Section';
import { DataTable } from '@/components/DataTable';
import { StatusPill } from '@/components/StatusPill';
import { Disclosure } from '@/components/Disclosure';
import { InlineForm } from '@/components/InlineForm';
import { MarkPaidButton } from '@/components/MarkPaid';
import { DownloadButton } from '@/components/FileWidgets';
import { Field, FieldList, Loading, ErrorNotice } from '@/components/Misc';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { CreditCard, Mail } from 'lucide-react';
import { useAuth } from '@/auth/AuthContext';
import { useQuery } from '@/lib/useQuery';
import { useSubmit } from '@/lib/useSubmit';
import * as api from '@/lib/api';
import { date, money, stamp } from '@/lib/format';

interface InvoiceDetailModel extends Invoice {
  payments: Payment[];
}

export function InvoiceDetail(): JSX.Element {
  const { id = '' } = useParams();
  const { isCorporate, isBranch } = useAuth();
  const navigate = useNavigate();

  const { data, loading, error, reload } = useQuery(async () => {
    const invoice = await api.get<InvoiceDetailModel>(`/invoices/${id}`);
    const customer = await api.get<Customer>(`/customers/${invoice.customer_id}`);
    return { invoice, customer };
  }, [id]);

  const { run, pending, error: actionError } = useSubmit(reload);

  // Not on a reload: the email panel keeps its "Sent to" across it.
  if (loading && !data) return <Loading />;
  if (error) return <ErrorNotice message={error} />;
  if (!data) return <Loading />;

  const { invoice, customer } = data;
  const owing = Number(invoice.amount_due) - Number(invoice.amount_paid);
  const payable = ['sent', 'overdue', 'paid'].includes(invoice.status);

  return (
    <>
      <PageHeader
        title={`${money(invoice.amount_due)} — ${customer.first_name} ${customer.last_name}`}
        subtitle={`${date(invoice.billing_period_start)} to ${date(invoice.billing_period_end)}`}
        actions={
          <>
            <MarkPaidButton
              variant="default"
              invoice={invoice}
              customerName={`${customer.first_name} ${customer.last_name}`}
              onChanged={reload}
            />
            {isCorporate ? (
              <ConfirmDelete
                what="this invoice"
                consequences="Every payment recorded against it is deleted too. Nothing is refunded at Square — refund first if money was taken."
                onConfirm={() => api.del(`/invoices/${invoice.id}`)}
                onDeleted={() => navigate('/invoices')}
              />
            ) : null}
          </>
        }
      />

      <Section title="Invoice" className="mb-4">
        <FieldList>
          <Field label="Status">
            <StatusPill status={invoice.status} />
          </Field>
          <Field label="Due date">{date(invoice.due_date)}</Field>
          <Field label="Amount">{money(invoice.amount_due)}</Field>
          <Field label="Paid">{money(invoice.amount_paid)}</Field>
          <Field label="Owing">{money(owing)}</Field>
          <Field label="Sent">{stamp(invoice.sent_at)}</Field>
          <Field label="Contract">
            <Link className="text-primary hover:underline" to={`/contracts/${invoice.contract_id}`}>
              View the contract
            </Link>
          </Field>
        </FieldList>

        {actionError ? <ErrorNotice message={actionError} /> : null}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <DownloadButton path={`/invoices/${id}/pdf`} fileName={`invoice-${id.slice(0, 8)}.pdf`} label="Download the invoice" />
          {/* Voiding is corporate's: the API refuses a branch. */}
          {isCorporate && invoice.status !== 'void' && invoice.status !== 'paid' ? (
            <Button
              type="button"
              variant="destructive"
              disabled={pending}
              onClick={() => run(() => api.post(`/invoices/${id}/void`))}
            >
              Void
            </Button>
          ) : null}
        </div>
      </Section>

      {invoice.status !== 'void' ? (
        <EmailInvoice invoice={invoice} customer={customer} onSent={reload} />
      ) : null}

      {(isCorporate || isBranch) && (invoice.status === 'sent' || invoice.status === 'overdue') && owing > 0 ? (
        <ChargeCard invoice={invoice} onCharged={reload} />
      ) : null}

      {invoice.status === 'sent' || invoice.status === 'overdue' ? <PayLink invoiceId={id} /> : null}

      <Section title="Payments">
        <DataTable
          rowKey={(row) => row.id}
          rows={invoice.payments}
          emptyMessage="Nothing paid against this invoice yet."
          columns={[
            { header: 'Method', cell: (row) => row.method.replace(/_/g, ' ') },
            { header: 'Amount', numeric: true, cell: (row) => money(row.amount) },
            { header: 'Status', cell: (row) => <StatusPill status={row.status} /> },
            { header: 'Processed', cell: (row) => stamp(row.processed_at) },
            { header: 'Note', cell: (row) => row.failure_reason ?? '' },
            {
              header: '',
              cell: (row) =>
                isCorporate && row.status === 'succeeded' ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    disabled={pending}
                    onClick={() => run(() => api.post(`/payments/${row.id}/refund`))}
                  >
                    Refund
                  </Button>
                ) : null,
            },
          ]}
        />
        {/* Corporate books anything; a branch only what it took itself (below). Refunds stay corporate's. */}
        {payable && isCorporate ? (
          <Disclosure label="Record payment">
            <InlineForm
              submitLabel="Record it"
              specs={[
                { name: 'amount', label: 'Amount', type: 'number', step: '0.01', value: owing > 0 ? owing.toFixed(2) : '0.00' },
                {
                  name: 'method',
                  label: 'Method',
                  type: 'select',
                  options: PAYMENT_METHODS.map((m) => ({ value: m, label: m.replace(/_/g, ' ') })),
                },
                {
                  name: 'status',
                  label: 'Outcome',
                  type: 'select',
                  options: [
                    { value: 'succeeded', label: 'succeeded' },
                    { value: 'failed', label: 'failed' },
                    { value: 'pending', label: 'pending' },
                  ],
                },
                { name: 'failure_reason', label: 'Failure reason', placeholder: 'if it failed' },
                { name: 'provider_transaction_id', label: 'Processor reference' },
              ]}
              onSubmit={(values) =>
                api.post(`/invoices/${id}/payments`, {
                  amount: Number(values.amount),
                  method: values.method,
                  status: values.status,
                  failure_reason: values.failure_reason || null,
                  provider_transaction_id: values.provider_transaction_id || null,
                })
              }
              onDone={reload}
            />
          </Disclosure>
        ) : payable && isBranch ? (
          owing > 0 ? (
            // A branch books what it took itself, up to what is owing; the API holds it to that.
            <Disclosure label="Record a payment">
              <InlineForm
                submitLabel="Record payment"
                specs={[
                  { name: 'amount', label: 'Amount received', type: 'number', step: '0.01', value: owing.toFixed(2) },
                  {
                    name: 'method',
                    label: 'Paid by',
                    type: 'select',
                    options: [
                      { value: 'etransfer', label: 'e-Transfer' },
                      { value: 'cheque', label: 'Cheque' },
                      { value: 'cash', label: 'Cash' },
                    ],
                  },
                ]}
                onSubmit={(values) =>
                  api.post(`/invoices/${id}/payments`, {
                    amount: Number(values.amount),
                    method: values.method,
                    status: 'succeeded',
                  })
                }
                onDone={reload}
              />
            </Disclosure>
          ) : null
        ) : payable ? null : (
          <p className="mt-3 text-sm text-muted-foreground">A {invoice.status} invoice takes no payment.</p>
        )}
      </Section>
    </>
  );
}

/**
 * Sends the customer this invoice's email again: the bill, the past-due
 * reminder if it is late, or the receipt once it is paid. For a previous
 * customer whose address has changed, it can go somewhere else.
 */
function EmailInvoice({
  invoice,
  customer,
  onSent,
}: {
  invoice: Invoice;
  customer: Customer;
  onSent: () => void;
}): JSX.Element {
  const [to, setTo] = React.useState('');
  const [sentTo, setSentTo] = React.useState<string | null>(null);
  const { run, pending, error } = useSubmit(onSent);
  const what =
    invoice.status === 'paid' ? 'receipt' : invoice.status === 'overdue' ? 'past-due reminder' : 'invoice';
  const action = invoice.status === 'draft' ? 'Send invoice' : `Email ${what}`;

  const send = (): void =>
    run(async () => {
      const sent = await api.post<{ sent_to: string }>(`/invoices/${invoice.id}/email`, { to: to.trim() || null });
      setSentTo(sent.sent_to);
      setTo('');
    });

  return (
    <Section title="Email the customer" className="mb-4">
      <p className="text-sm text-muted-foreground">
        Sends the {what} with a link to view {invoice.status === 'paid' ? 'it' : 'and pay it'} online
        {customer.email ? (
          <>
            {' '}
            to <strong>{customer.email}</strong>
          </>
        ) : null}
        . To send it somewhere else, such as a previous customer’s new address, enter it below.
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <div className="flex min-w-[240px] flex-1 flex-col gap-1.5">
          <Label htmlFor="invoice-email-to">Different email (optional)</Label>
          <Input
            id="invoice-email-to"
            type="email"
            value={to}
            placeholder={customer.email ?? 'name@example.com'}
            onChange={(e) => setTo(e.target.value)}
          />
        </div>
        <Button type="button" disabled={pending} onClick={send}>
          <Mail className="size-4" /> {pending ? 'Sending…' : action}
        </Button>
      </div>
      {sentTo ? <p className="mt-2 text-sm text-foreground">Sent to {sentTo}.</p> : null}
      {error ? <ErrorNotice message={error} /> : null}
    </Section>
  );
}

/**
 * The link the customer was emailed, for when they would rather have it by
 * text or read out over the phone. Fetched on demand: asking makes the token
 * if the invoice has never had one.
 */
function PayLink({ invoiceId }: { invoiceId: string }): JSX.Element {
  const [link, setLink] = React.useState<{ url: string; takes_payments: boolean } | null>(null);
  const [note, setNote] = React.useState('');
  const [pending, setPending] = React.useState(false);

  const fetchLink = (): void => {
    setPending(true);
    api
      .get<{ url: string; takes_payments: boolean }>(`/invoices/${invoiceId}/pay-link`)
      .then(setLink)
      .catch((err: unknown) => setNote(err instanceof api.ApiError ? err.full : String(err)))
      .finally(() => setPending(false));
  };

  const copy = (): void => {
    if (!link) return;
    navigator.clipboard.writeText(link.url).then(
      () => setNote('Copied.'),
      () => setNote('Could not copy — select the link and copy it by hand.'),
    );
  };

  return (
    <Section title="Customer payment link" className="mb-4">
      {link ? (
        <>
          <p className="mb-2 break-all font-mono text-xs">{link.url}</p>
          {link.takes_payments ? null : (
            <p className="mb-2 text-xs text-muted-foreground">
              No card processor is switched on, so the customer can view this invoice but not pay it
              online. Connect Square under Settings.
            </p>
          )}
          <Button type="button" size="sm" variant="secondary" onClick={copy}>
            Copy link
          </Button>
        </>
      ) : (
        <>
          <p className="mb-2 text-xs text-muted-foreground">
            The same link that goes out in the invoice email. The customer can pay from it without
            an account.
          </p>
          <Button type="button" size="sm" variant="secondary" disabled={pending} onClick={fetchLink}>
            Show the link
          </Button>
        </>
      )}
      {note ? <p className="mt-2 text-xs text-muted-foreground" aria-live="polite">{note}</p> : null}
    </Section>
  );
}

interface ChargeReadiness {
  can_charge: boolean;
  reason: string | null;
  card: { brand: string | null; last4: string } | null;
  outstanding: string;
  autopay_expires_on: string | null;
}

/**
 * The card the customer saved, and charging it now: what the nightly billing
 * run would do, on demand. When it cannot be charged this says why — no card,
 * autopay ended, a card saved elsewhere — which is usually the answer to "why
 * wasn't this customer charged?". Takes two clicks, because it moves money.
 */
function ChargeCard({ invoice, onCharged }: { invoice: Invoice; onCharged: () => void }): JSX.Element {
  // Keyed on what has been paid, so it asks again after a charge or a payment.
  const status = useQuery(
    () => api.get<ChargeReadiness>(`/invoices/${invoice.id}/charge-status`),
    [invoice.id, invoice.amount_paid],
  );
  const [confirming, setConfirming] = React.useState(false);
  const { run, pending, error } = useSubmit(() => {
    setConfirming(false);
    onCharged();
  });

  const ready = status.data;
  const card = ready?.card ? `${ready.card.brand ?? 'card'} ••${ready.card.last4}` : null;

  return (
    <Section title="Card on file" className="mb-4">
      {status.error ? <ErrorNotice message={status.error} /> : null}
      {!ready ? (
        status.loading ? <Loading /> : null
      ) : ready.can_charge ? (
        <div className="flex flex-col gap-3 text-sm">
          <p className="text-muted-foreground">
            {card} can be charged {money(ready.outstanding)} now
            {ready.autopay_expires_on ? ` (autopay signed until ${date(ready.autopay_expires_on)})` : ''}. The
            nightly billing run does this on its own; this is for when it should happen right away.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {confirming ? (
              <>
                <Button
                  type="button"
                  disabled={pending}
                  onClick={() => run(() => api.post(`/invoices/${invoice.id}/charge`))}
                >
                  <CreditCard className="size-4" /> {pending ? 'Charging…' : `Yes, charge ${money(ready.outstanding)}`}
                </Button>
                <Button type="button" variant="secondary" disabled={pending} onClick={() => setConfirming(false)}>
                  Cancel
                </Button>
              </>
            ) : (
              <Button type="button" onClick={() => setConfirming(true)}>
                <CreditCard className="size-4" /> Charge {card} {money(ready.outstanding)}
              </Button>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            A declined card shows under Payments, and the customer is emailed about it.
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5 text-sm">
          <p>
            <strong>Not charged automatically:</strong> {ready.reason}
          </p>
          <p className="text-xs text-muted-foreground">
            {card ? `Card on file: ${card}. ` : ''}A new card is asked for from the{' '}
            <Link className="text-primary hover:underline" to={`/contracts/${invoice.contract_id}`}>
              contract
            </Link>{' '}
            or the customer’s page; or send them the pay link below to pay this one bill.
          </p>
        </div>
      )}
      {error ? <ErrorNotice message={error} /> : null}
    </Section>
  );
}
