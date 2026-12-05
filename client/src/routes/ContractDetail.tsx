import { Link, useParams, useNavigate } from 'react-router-dom';
import * as React from 'react';
import { CreditCard, FileText } from 'lucide-react';
import type {
  CardSetup,
  ChecklistRequirement,
  Contract,
  ContractChecklistItem,
  Customer,
  Invoice,
  Property,
  WorkOrder,
} from '../../../src/types/models';
import { CARD_PAYMENT_TYPES, PAYMENT_TYPE_LABELS, type PaymentType } from '../../../src/types/serviceAgreement';
import { ConfirmDelete } from '@/components/ConfirmDelete';
import { PageHeader } from '@/components/PageHeader';
import { Section } from '@/components/Section';
import { DataTable } from '@/components/DataTable';
import { StatusPill } from '@/components/StatusPill';
import { FileImage } from '@/components/FileWidgets';
import { Field, FieldList, Loading, ErrorNotice } from '@/components/Misc';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/auth/AuthContext';
import { openFile } from '@/lib/upload';
import { useQuery } from '@/lib/useQuery';
import { useSubmit } from '@/lib/useSubmit';
import * as api from '@/lib/api';
import { date, money, stamp } from '@/lib/format';

interface ContractDetailModel extends Contract {
  checklist: ContractChecklistItem[];
  payment_type: PaymentType | null;
}

const EMPTY_PAGE = { data: [] as Invoice[], meta: { page: 1, page_size: 0, total: 0, total_pages: 0 } };

export function ContractDetail(): JSX.Element {
  const { id = '' } = useParams();
  const { isCorporate, isBranch } = useAuth();
  // A branch sees and charges its own customers' bills, as on its Invoices screen.
  const seesBilling = isCorporate || isBranch;
  const navigate = useNavigate();

  const { data, loading, error, reload } = useQuery(async () => {
    const contract = await api.get<ContractDetailModel>(`/contracts/${id}`);
    const [property, customer, requirements, visits, cards, invoices] = await Promise.all([
      api.get<Property>(`/properties/${contract.property_id}`),
      api.get<Customer>(`/customers/${contract.customer_id}`),
      api.get<ChecklistRequirement[]>('/checklist-requirements'),
      api.list<WorkOrder>('/work-orders', { contract_id: id, page_size: 50 }),
      api.list<CardSetup>('/card-setups', { contract_id: id, page_size: 20 }),
      seesBilling ? api.list<Invoice>('/invoices', { contract_id: id, page_size: 50 }) : Promise.resolve(EMPTY_PAGE),
    ]);
    return { contract, property, customer, requirements, visits, cards, invoices };
  }, [id, seesBilling]);

  const { run, pending, error: actionError } = useSubmit(reload);

  if (loading) return <Loading />;
  if (error) return <ErrorNotice message={error} />;
  if (!data) return <Loading />;

  const { contract, property, customer, requirements, visits, cards, invoices } = data;
  const requirementOf = (code: string): ChecklistRequirement | undefined =>
    requirements.find((r) => r.code === code);
  const isActive = contract.status === 'active';

  return (
    <>
      <PageHeader
        title={property.address_line1}
        subtitle={`${customer.first_name} ${customer.last_name} — signed ${stamp(contract.signed_at)}`}
        actions={
          isCorporate ? (
            <ConfirmDelete
              what="this contract"
              consequences="Its invoices, payments, card on file and visits are deleted with it. The customer and their quote stay, so the quote can be signed again."
              onConfirm={() => api.del(`/contracts/${contract.id}`)}
              onDeleted={() => navigate(`/customers/${customer.id}`)}
            />
          ) : undefined
        }
      />

      <Section title="Contract" className="mb-4">
        <FieldList>
          <Field label="Status">
            <StatusPill status={contract.status} />
          </Field>
          <Field label="Terms version">{contract.terms_version}</Field>
          <Field label="Payment method">
            {contract.payment_method_last4
              ? `${contract.payment_method_brand ?? 'card'} ••••${contract.payment_method_last4}`
              : 'none on file'}
          </Field>
          <Field label="Signed from">{contract.signed_ip ?? '—'}</Field>
          <Field label="Signed at">
            {contract.signed_lat && contract.signed_lng
              ? `${contract.signed_lat}, ${contract.signed_lng}`
              : 'no coordinates'}
          </Field>
          <Field label="Quote">
            <Link className="text-primary hover:underline" to={`/quotes/${contract.quote_id}`}>
              View the quote
            </Link>
          </Field>
        </FieldList>

        <div className="mt-4">
          <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Signature
          </p>
          {contract.signature_image_url ? (
            <FileImage
              fileKey={contract.signature_image_url}
              alt="The signature captured at the door"
              className="block w-full max-w-[340px] rounded-md border border-border bg-white p-1.5"
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              Signed on paper{contract.signer_name ? ` by ${contract.signer_name}` : ''} — the scan is the agreement below.
            </p>
          )}
          {contract.pdf_url ? (
            <Button
              type="button"
              variant="secondary"
              className="mt-3"
              onClick={() => void openFile(contract.pdf_url!, 'signed-agreement.pdf')}
            >
              <FileText className="size-4" /> Signed agreement (PDF)
            </Button>
          ) : null}
        </div>

        {actionError ? <ErrorNotice message={actionError} /> : null}
        {isActive ? (
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              type="button"
              disabled={pending}
              onClick={() => run(() => api.patch(`/contracts/${id}/status`, { status: 'completed' }))}
            >
              Mark completed
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={pending}
              onClick={() => run(() => api.patch(`/contracts/${id}/status`, { status: 'cancelled' }))}
            >
              Cancel contract
            </Button>
          </div>
        ) : (
          <p className="mt-3 text-sm text-muted-foreground">A {contract.status} contract is final.</p>
        )}
      </Section>

      <CardSection
        id={id}
        contract={contract}
        setups={cards.data}
        isActive={isActive}
        run={run}
        pending={pending}
        showsInvoices={seesBilling}
      />

      <Section title="Signature checklist" className="mb-4">
        <DataTable
          rowKey={(row) => row.item_code}
          rows={contract.checklist}
          emptyMessage="No checklist on this contract."
          columns={[
            { header: 'Item', cell: (row) => requirementOf(row.item_code)?.label ?? row.item_code },
            {
              header: 'Required',
              cell: (row) => (requirementOf(row.item_code)?.is_required ? 'Required' : 'Optional'),
            },
            { header: 'Ticked', cell: (row) => (row.checked ? 'Yes' : 'No') },
            { header: 'When', cell: (row) => stamp(row.checked_at) },
            {
              header: '',
              cell: (row) =>
                isActive && !row.checked && !requirementOf(row.item_code)?.is_required ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={pending}
                    onClick={() =>
                      run(() =>
                        api.patch(`/contracts/${id}/checklist/${row.item_code}`, { checked: true }),
                      )
                    }
                  >
                    Tick
                  </Button>
                ) : null,
            },
          ]}
        />
      </Section>

      <Section title="Visits" className="mb-4">
        <DataTable
          rowKey={(row) => row.id}
          rows={visits.data}
          emptyMessage="No visits booked against this contract."
          columns={[
            {
              header: 'Scheduled',
              cell: (row) => (
                <Link className="text-primary hover:underline" to={`/work-orders/${row.id}`}>
                  {stamp(row.scheduled_for)}
                </Link>
              ),
            },
            { header: 'Service', cell: (row) => row.service_type.replace(/_/g, ' ') },
            { header: 'Status', cell: (row) => <StatusPill status={row.status} /> },
          ]}
        />
      </Section>

      {seesBilling ? (
        <Section title="Invoices">
          <DataTable
            rowKey={(row) => row.id}
            rows={invoices.data}
            emptyMessage={
              isCorporate
                ? 'Nothing billed against this contract yet.'
                : 'Nothing billed against this contract yet, so there is nothing to charge. The office raises invoices.'
            }
            columns={[
              {
                header: 'Period',
                cell: (row) => (
                  <Link className="text-primary hover:underline" to={`/invoices/${row.id}`}>
                    {date(row.billing_period_start)} – {date(row.billing_period_end)}
                  </Link>
                ),
              },
              { header: 'Due', numeric: true, cell: (row) => money(row.amount_due) },
              { header: 'Paid', numeric: true, cell: (row) => money(row.amount_paid) },
              { header: 'Status', cell: (row) => <StatusPill status={row.status} /> },
              {
                header: '',
                cell: (row) =>
                  (row.status === 'sent' || row.status === 'overdue') &&
                  Number(row.amount_due) > Number(row.amount_paid) ? (
                    <ChargeInvoiceButton invoice={row} hasCard={!!contract.payment_method_last4} onDone={reload} />
                  ) : null,
              },
            ]}
          />
        </Section>
      ) : null}
    </>
  );
}

/**
 * The card on file, and the way to get one.
 *
 * There is deliberately nowhere here to type a card number. The rep presses
 * a button, the customer gets a link, and the card is typed into the
 * processor's page — so no card number and no CVV is ever read out at a
 * doorstep, and none of it passes through this screen.
 */
function CardSection({
  id,
  contract,
  setups,
  isActive,
  run,
  pending,
  showsInvoices,
}: {
  id: string;
  contract: ContractDetailModel;
  setups: CardSetup[];
  isActive: boolean;
  run: (action: () => Promise<unknown>) => void;
  pending: boolean;
  showsInvoices: boolean;
}): JSX.Element {
  const open = setups.find((s) => s.status === 'sent');
  const autopayLapsed =
    contract.autopay_expires_on !== null && contract.autopay_expires_on < new Date().toISOString().slice(0, 10);

  return (
    <Section title="Card on file" className="mb-4">
      {contract.payment_method_last4 ? (
        <FieldList>
          <Field label="Saved card">
            {contract.payment_method_brand ?? 'card'} ••••{contract.payment_method_last4}
          </Field>
          <Field label="Billing">
            {autopayLapsed
              ? `Autopay ended ${date(contract.autopay_expires_on)} — ask for the card again to renew it.`
              : showsInvoices
                ? 'Charged automatically each night when an invoice is sent. To charge it now, press Charge card on an unpaid invoice under Invoices below.'
                : 'Charged automatically when an invoice is sent.'}
          </Field>
          {contract.autopay_signed_at ? (
            <>
              <Field label="Autopay signed">
                {contract.autopay_signer_name}, {stamp(contract.autopay_signed_at)}
              </Field>
              <Field label="Autopay until">{date(contract.autopay_expires_on)}</Field>
            </>
          ) : null}
        </FieldList>
      ) : (
        <p className="text-sm text-muted-foreground">
          No card yet. Sending a request emails or texts the customer a link where they sign the
          autopay agreement and type their card into the processor's own form — nobody here has to
          ask for a number or a CVV.
        </p>
      )}

      {contract.payment_method_last4 &&
      !autopayLapsed &&
      contract.payment_type &&
      !(CARD_PAYMENT_TYPES as readonly string[]).includes(contract.payment_type) ? (
        <p className="mt-3 max-w-[70ch] rounded-lg bg-accent/40 px-3 py-2 text-xs text-secondary-foreground">
          The agreement says {PAYMENT_TYPE_LABELS[contract.payment_type]}, but the customer has since saved this card and
          signed autopay, so their invoices are charged to the card.
        </p>
      ) : null}

      {contract.autopay_signed_at && contract.autopay_signature_url ? (
        <div className="mt-4">
          <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Autopay agreement
          </p>
          <p className="mb-2 max-w-[70ch] text-xs text-muted-foreground">{contract.autopay_terms}</p>
          <FileImage
            fileKey={contract.autopay_signature_url}
            alt="The customer's autopay signature"
            className="block w-full max-w-[340px] rounded-md border border-border bg-white p-1.5"
          />
        </div>
      ) : null}

      {/* With a card on file this is how a customer changes it: the new card
          replaces the old one once they finish, and the old one stays until then. */}
      {isActive ? (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant={contract.payment_method_last4 && !autopayLapsed ? 'secondary' : 'default'}
            disabled={pending}
            onClick={() => run(() => api.post('/card-setups', { contract_id: id }))}
          >
            {open
              ? 'Send the link again'
              : !contract.payment_method_last4
                ? 'Ask the customer for a card'
                : autopayLapsed
                  ? 'Ask for the card again'
                  : 'Send a link for a new card'}
          </Button>
          {contract.payment_method_last4 && !autopayLapsed && !open ? (
            <span className="text-xs text-muted-foreground">
              For a customer whose card changed: they sign and add the new one themselves, and it replaces this one.
            </span>
          ) : null}
        </div>
      ) : null}

      {setups.length > 0 ? (
        <div className="mt-3">
          <DataTable
            rowKey={(row) => row.id}
            rows={setups}
            columns={[
              { header: 'Requested', cell: (row) => stamp(row.created_at) },
              // The link's state, not a payment's: "Completed" read as "paid".
              { header: 'Card link', cell: (row) => <Badge variant={SETUP_TONE[row.status] ?? 'neutral'}>{SETUP_LABEL[row.status] ?? row.status}</Badge> },
              {
                header: 'Card',
                cell: (row) =>
                  row.payment_method_last4
                    ? `${row.payment_method_brand ?? 'card'} ••••${row.payment_method_last4}`
                    : '—',
              },
              {
                header: 'Link',
                cell: (row) =>
                  row.status === 'sent' ? (
                    <a
                      className="text-primary hover:underline"
                      href={row.url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Open on this device
                    </a>
                  ) : null,
              },
              {
                header: '',
                cell: (row) =>
                  row.status === 'sent' ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={pending}
                      onClick={() => run(() => api.post(`/card-setups/${row.id}/refresh`))}
                    >
                      Check
                    </Button>
                  ) : null,
              },
            ]}
          />
        </div>
      ) : null}
    </Section>
  );
}

const SETUP_LABEL: Record<string, string> = {
  completed: 'Card saved',
  sent: 'Waiting for customer',
  expired: 'Link expired',
};
const SETUP_TONE: Record<string, 'good' | 'warning' | 'neutral'> = {
  completed: 'good',
  sent: 'warning',
  expired: 'neutral',
};

/**
 * Charges the card on file for one unpaid invoice, from the contract — where
 * the card is — rather than making someone find the invoice first. Two clicks,
 * because it moves money; a refusal says why (no card, autopay ended...).
 */
function ChargeInvoiceButton({
  invoice,
  hasCard,
  onDone,
}: {
  invoice: Invoice;
  hasCard: boolean;
  onDone: () => void;
}): JSX.Element {
  const [confirming, setConfirming] = React.useState(false);
  const { run, pending, error } = useSubmit(() => {
    setConfirming(false);
    onDone();
  });
  const owing = (Number(invoice.amount_due) - Number(invoice.amount_paid)).toFixed(2);

  if (!hasCard) {
    return (
      <Link className="text-xs text-primary hover:underline" to={`/invoices/${invoice.id}`}>
        No card — open to send the pay link
      </Link>
    );
  }
  return (
    <div className="flex flex-col items-end gap-1">
      {confirming ? (
        <div className="flex gap-1.5">
          <Button type="button" size="sm" disabled={pending} onClick={() => run(() => api.post(`/invoices/${invoice.id}/charge`))}>
            {pending ? 'Charging…' : `Yes, charge ${money(owing)}`}
          </Button>
          <Button type="button" size="sm" variant="secondary" disabled={pending} onClick={() => setConfirming(false)}>
            Cancel
          </Button>
        </div>
      ) : (
        <Button type="button" size="sm" onClick={() => setConfirming(true)}>
          <CreditCard className="size-3.5" /> Charge card
        </Button>
      )}
      {error ? <span className="max-w-[280px] text-right text-xs text-serious">{error}</span> : null}
    </div>
  );
}
