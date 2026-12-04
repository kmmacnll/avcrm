import type { Knex } from 'knex';
import { config } from '../config';
import { db as defaultDb } from '../db/client';
import type { BranchScope } from '../types/auth';
import type { Customer, PaymentMethod } from '../types/models';
import { badRequest, conflict, notFound } from '../utils/errors';
import { logger } from '../utils/logger';
import type { AuditActor } from './audit';
import { getCustomer } from './customers';
import { fromMinorUnits, squareGateway } from './gateway';
import type { InvoiceWithPayments } from './invoices';
import { recordPayment } from './payments';
import type { SquareGateway, SquarePaymentRecord } from './squareGateway';

/**
 * What Square itself says this customer was charged, beside what the CRM has
 * booked.
 *
 * The webhook only reconciles payments the CRM started. A charge keyed into
 * the Square Dashboard, taken on Square Point of Sale or paid through a Square
 * invoice never had a row here, so the webhook logs it and moves on, and the
 * office had to sign in to Square to find out whether a customer was charged.
 * This asks Square directly and marks each charge as booked here or not, and
 * lets corporate book one onto an invoice without retyping the amount.
 */

/** How far back the lookup reads when nobody says. */
export const DEFAULT_DAYS = 180;
export const MAX_DAYS = 400;
/** Square pages at 100: this reads up to 2,000 of the location's payments. */
const MAX_PAGES = 20;

export interface SquareActivityRow {
  square_payment_id: string;
  created_at: string | null;
  /** What was charged, before refunds. */
  amount: string;
  refunded: string;
  currency: string;
  /** Square's own status, lower case: completed, pending, failed, canceled. */
  status: string;
  card: { brand: string | null; last4: string | null } | null;
  /** Where in Square it was taken: the Dashboard, Point of Sale, an invoice… */
  source: string | null;
  note: string | null;
  receipt_url: string | null;
  /** Why this payment is listed as this customer's. */
  matched_by: 'booked' | 'square_customer' | 'invoice_reference' | 'email';
  /** The CRM's own record of it; null when the CRM has never booked it. */
  booked: { payment_id: string; invoice_id: string; status: string } | null;
}

export interface OpenInvoice {
  id: string;
  billing_period_start: string;
  billing_period_end: string;
  amount_due: string;
  outstanding: string;
  status: string;
}

export interface SquareActivity {
  connected: boolean;
  days: number;
  since: string;
  /** True when there were more payments than one lookup reads. */
  truncated: boolean;
  payments: SquareActivityRow[];
  /** Invoices a charge could be booked against. */
  open_invoices: OpenInvoice[];
  /** Anything that made the match less complete than usual. */
  warnings: string[];
}

const PRODUCTS: Record<string, string> = {
  EXTERNAL_API: 'Avalanche CRM',
  VIRTUAL_TERMINAL: 'Square Dashboard (virtual terminal)',
  DASHBOARD: 'Square Dashboard',
  SQUARE_POS: 'Square Point of Sale',
  INVOICES: 'Square Invoices',
  BILLING: 'Square subscriptions',
  ECOMMERCE_API: 'Square Online checkout',
  ONLINE_STORE: 'Square Online',
  APPOINTMENTS: 'Square Appointments',
};

function sourceOf(payment: SquarePaymentRecord): string | null {
  const product = payment.application_details?.square_product;
  if (!product) return null;
  return (
    PRODUCTS[product] ??
    product
      .toLowerCase()
      .replace(/_/g, ' ')
      .replace(/^\w/, (c) => c.toUpperCase())
  );
}

interface BookedRow {
  payment_id: string;
  invoice_id: string;
  status: string;
  provider_transaction_id: string;
}

/** Everything that ties a Square payment to one customer of ours. */
interface Matcher {
  squareCustomerIds: Set<string>;
  invoiceIds: Set<string>;
  email: string | null;
  booked: Map<string, BookedRow>;
  warnings: string[];
}

async function matcherFor(
  customer: Customer,
  square: SquareGateway,
  db: Knex,
): Promise<Matcher> {
  const warnings: string[] = [];
  const squareCustomerIds = new Set<string>();
  if (customer.square_customer_id) squareCustomerIds.add(customer.square_customer_id);

  try {
    for (const id of await square.findCustomerIds({ email: customer.email, phone: customer.phone })) {
      squareCustomerIds.add(id);
    }
  } catch (err) {
    // Without the customer search the stored id, the invoices and the email
    // still match most charges, so this narrows the lookup rather than ending it.
    logger.warn({ err, customer_id: customer.id }, 'Square customer search failed');
    warnings.push(
      'Square would not search its customer list, so only charges made through the CRM or under this customer’s email are shown.',
    );
  }

  const invoices = (await db('invoices').where({ customer_id: customer.id }).select('id')) as { id: string }[];
  const booked = (await db('payments')
    .join('invoices', 'invoices.id', 'payments.invoice_id')
    .where('invoices.customer_id', customer.id)
    .andWhere('payments.provider', 'square')
    .whereNotNull('payments.provider_transaction_id')
    .select(
      'payments.id as payment_id',
      'payments.invoice_id',
      'payments.status',
      'payments.provider_transaction_id',
    )) as BookedRow[];

  return {
    squareCustomerIds,
    invoiceIds: new Set(invoices.map((i) => i.id)),
    email: customer.email ? customer.email.toLowerCase() : null,
    booked: new Map(booked.map((b) => [b.provider_transaction_id, b])),
    warnings,
  };
}

function matchOf(payment: SquarePaymentRecord, m: Matcher): SquareActivityRow['matched_by'] | null {
  if (m.booked.has(payment.id)) return 'booked';
  if (payment.customer_id && m.squareCustomerIds.has(payment.customer_id)) return 'square_customer';
  if (payment.reference_id && m.invoiceIds.has(payment.reference_id)) return 'invoice_reference';
  if (m.email && payment.buyer_email_address?.toLowerCase() === m.email) return 'email';
  return null;
}

function rowOf(payment: SquarePaymentRecord, matchedBy: SquareActivityRow['matched_by'], m: Matcher): SquareActivityRow {
  const card = payment.card_details?.card;
  const booked = m.booked.get(payment.id);
  return {
    square_payment_id: payment.id,
    created_at: payment.created_at ?? null,
    amount: fromMinorUnits(payment.amount_money?.amount ?? 0),
    refunded: fromMinorUnits(payment.refunded_money?.amount ?? 0),
    currency: (payment.amount_money?.currency ?? config.payments.currency).toUpperCase(),
    status: payment.status.toLowerCase(),
    card: card
      ? {
          brand: card.card_brand ? card.card_brand.toLowerCase() : null,
          last4: card.last_4 && /^\d{4}$/.test(card.last_4) ? card.last_4 : null,
        }
      : null,
    source: sourceOf(payment),
    note: payment.note ?? null,
    receipt_url: payment.receipt_url ?? null,
    matched_by: matchedBy,
    booked: booked ? { payment_id: booked.payment_id, invoice_id: booked.invoice_id, status: booked.status } : null,
  };
}

async function openInvoicesFor(customerId: string, db: Knex): Promise<OpenInvoice[]> {
  const rows = (await db('invoices')
    .where({ customer_id: customerId })
    .whereIn('status', ['sent', 'overdue'])
    .orderBy('billing_period_start', 'asc')
    .select('id', 'billing_period_start', 'billing_period_end', 'amount_due', 'amount_paid', 'status')) as {
    id: string;
    billing_period_start: string;
    billing_period_end: string;
    amount_due: string;
    amount_paid: string;
    status: string;
  }[];
  return rows.map((r) => ({
    id: r.id,
    billing_period_start: String(r.billing_period_start).slice(0, 10),
    billing_period_end: String(r.billing_period_end).slice(0, 10),
    amount_due: r.amount_due,
    outstanding: (Number(r.amount_due) - Number(r.amount_paid)).toFixed(2),
    status: r.status,
  }));
}

/**
 * This customer's payments, as Square has them, newest first, each marked
 * booked here or not.
 */
export async function squarePaymentsForCustomer(
  customerId: string,
  scope: BranchScope,
  days: number = DEFAULT_DAYS,
  db: Knex = defaultDb,
): Promise<SquareActivity> {
  const customer = await getCustomer(customerId, scope, db);
  const since = new Date(Date.now() - days * 86_400_000);
  const square = await squareGateway(db);

  if (!square) {
    return {
      connected: false,
      days,
      since: since.toISOString(),
      truncated: false,
      payments: [],
      open_invoices: [],
      warnings: [],
    };
  }

  const matcher = await matcherFor(customer, square, db);
  const rows: SquareActivityRow[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const page = await square.listPayments({ begin_time: since.toISOString(), cursor });
    for (const payment of page.payments) {
      const matched = matchOf(payment, matcher);
      if (matched) rows.push(rowOf(payment, matched, matcher));
    }
    cursor = page.cursor;
    pages += 1;
  } while (cursor && pages < MAX_PAGES);

  return {
    connected: true,
    days,
    since: since.toISOString(),
    truncated: Boolean(cursor),
    payments: rows,
    open_invoices: await openInvoicesFor(customer.id, db),
    warnings: matcher.warnings,
  };
}

/**
 * Books a charge Square took, but the CRM never heard about, onto one of the
 * customer's invoices. The amount, the date and the card come from Square,
 * not from the screen, and the Square id goes on the row, so a later refund
 * in the Square Dashboard reconciles here by webhook like any other payment.
 */
export async function bookSquarePayment(
  customerId: string,
  squarePaymentId: string,
  invoiceId: string,
  scope: BranchScope,
  actor: AuditActor,
  db: Knex = defaultDb,
): Promise<InvoiceWithPayments> {
  const customer = await getCustomer(customerId, scope, db);
  const square = await squareGateway(db);
  if (!square) {
    throw badRequest('Square is not connected, so there is nothing to look the charge up in');
  }

  const payment = await square.getPayment(squarePaymentId);
  if (!payment) {
    throw notFound('Square has no payment with that id');
  }
  if (payment.status !== 'COMPLETED') {
    throw conflict(`That charge is ${payment.status.toLowerCase()} at Square, so there is no money to book`);
  }

  const matcher = await matcherFor(customer, square, db);
  if (matcher.booked.has(payment.id)) {
    throw conflict('That charge is already booked in the CRM');
  }
  if (!matchOf(payment, matcher)) {
    throw conflict('That charge is not under this customer at Square');
  }

  const currency = (payment.amount_money?.currency ?? '').toUpperCase();
  if (currency && currency !== config.payments.currency.toUpperCase()) {
    throw conflict(`That charge is in ${currency}, but this CRM bills in ${config.payments.currency.toUpperCase()}`);
  }
  const netMinor = (payment.amount_money?.amount ?? 0) - (payment.refunded_money?.amount ?? 0);
  if (netMinor <= 0) {
    throw conflict('That charge has been refunded in full at Square, so there is nothing to book');
  }

  const invoice = await db('invoices').where({ id: invoiceId, customer_id: customer.id }).first('id');
  if (!invoice) {
    throw notFound('That invoice is not one of this customer’s');
  }

  const method: PaymentMethod = payment.card_details?.entry_method === 'ON_FILE' ? 'card_on_file' : 'online';

  return recordPayment(
    invoiceId,
    scope,
    {
      amount: Number(fromMinorUnits(netMinor)),
      method,
      provider_transaction_id: payment.id,
      provider: 'square',
      status: 'succeeded',
      failure_reason: null,
      processed_at: payment.created_at ? new Date(payment.created_at) : undefined,
    },
    actor,
    db,
  );
}
