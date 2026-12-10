import type { Knex } from 'knex';
import { db as defaultDb } from '../db/client';
import type { BranchScope } from '../types/auth';
import type { Payment, PaymentMethod, PaymentStatus } from '../types/models';
import { badRequest, conflict, notFound } from '../utils/errors';
import { logger } from '../utils/logger';
import { offsetOf, paginated, type Paginated, type Pagination } from '../utils/pagination';
import { isPgError, PG_UNIQUE_VIOLATION } from '../utils/pg';
import { applyBranchScope } from '../utils/scope';
import { recordAudit, type AuditActor } from './audit';
import { activeGateway, fromMinorUnits, gatewayNamed, toMinorUnits } from './gateway';
import {
  getInvoice,
  lock as lockInvoice,
  recomputeInvoiceTotals,
  type InvoiceWithPayments,
} from './invoices';
import { enqueueMessage } from './messages';

/** Money can only be taken against a bill the customer has actually seen. */
const PAYABLE_STATUSES = ['sent', 'overdue', 'paid'];

export interface PaymentInput {
  amount: number;
  method: PaymentMethod;
  provider_transaction_id: string | null;
  status: Extract<PaymentStatus, 'pending' | 'succeeded' | 'failed'>;
  failure_reason: string | null;
  /** The processor that moved the money; null for a cheque or a hand entry. */
  provider?: string | null;
  /** When the money actually moved, if not now: a charge found at Square after the fact. */
  processed_at?: Date;
}

/** Payments are scoped through their invoice's branch. */
function scoped(db: Knex, scope: BranchScope) {
  return applyBranchScope(
    db('payments').join('invoices', 'invoices.id', 'payments.invoice_id'),
    'invoices.branch_id',
    scope,
  );
}

export interface PaymentFilters {
  status?: PaymentStatus;
  method?: PaymentMethod;
  invoice_id?: string;
}

export async function listBranchPayments(
  scope: BranchScope,
  filters: PaymentFilters,
  pagination: Pagination,
  db: Knex = defaultDb,
): Promise<Paginated<Payment>> {
  const base = scoped(db, scope);

  if (filters.status) base.andWhere('payments.status', filters.status);
  if (filters.method) base.andWhere('payments.method', filters.method);
  if (filters.invoice_id) base.andWhere('payments.invoice_id', filters.invoice_id);

  const [rows, countRow] = await Promise.all([
    base
      .clone()
      .orderBy([
        { column: 'payments.created_at', order: 'desc' },
        { column: 'payments.id', order: 'desc' },
      ])
      .limit(pagination.page_size)
      .offset(offsetOf(pagination))
      .select('payments.*'),
    base.clone().count<{ count: string }[]>({ count: 'payments.id' }).first(),
  ]);

  return paginated(rows as Payment[], Number(countRow?.count ?? 0), pagination);
}

/**
 * Books money against an invoice, or records that an attempt failed.
 *
 * A succeeded payment recomputes the invoice from its payments rather than
 * incrementing a running total, so the two can never disagree. A failed card
 * charge tells the customer and the branch manager, per the spec.
 */
export async function recordPayment(
  invoiceId: string,
  scope: BranchScope,
  input: PaymentInput,
  actor: AuditActor,
  db: Knex = defaultDb,
): Promise<InvoiceWithPayments> {
  if (input.status === 'failed' && !input.failure_reason) {
    throw badRequest('failure_reason is required when a payment failed');
  }

  const payment = await db.transaction(async (trx) => {
    const invoice = await lockInvoice(invoiceId, scope, trx);
    if (!PAYABLE_STATUSES.includes(invoice.status)) {
      throw conflict(
        invoice.status === 'draft'
          ? 'Send this invoice before taking payment against it'
          : `This invoice is ${invoice.status}, so it cannot take a payment`,
      );
    }

    let created: Payment | undefined;
    try {
      [created] = await trx('payments')
        .insert({
          invoice_id: invoiceId,
          amount: input.amount.toFixed(2),
          method: input.method,
          provider_transaction_id: input.provider_transaction_id,
          provider: input.provider ?? null,
          status: input.status,
          failure_reason: input.status === 'failed' ? input.failure_reason : null,
          processed_at: input.status === 'pending' ? null : (input.processed_at ?? new Date()),
        })
        .returning('*');
    } catch (err) {
      // The processor replayed a webhook, or a rep double-tapped.
      if (isPgError(err, PG_UNIQUE_VIOLATION)) {
        throw conflict('That transaction has already been recorded');
      }
      throw err;
    }
    if (!created) {
      throw new Error('Insert returned no payment row');
    }

    if (created.status === 'succeeded') {
      await recomputeInvoiceTotals(invoiceId, trx);
    }

    await recordAudit(
      actor,
      {
        action: 'payment.recorded',
        entity_type: 'payment',
        entity_id: created.id,
        after: created,
      },
      trx,
    );

    return created;
  });

  if (payment.status === 'failed') {
    await notifyPaymentFailed(invoiceId, payment, db);
  }

  return getInvoice(invoiceId, scope, db);
}

/**
 * Gives money back. The original row flips to `refunded` rather than being
 * deleted or offset by a negative row, so the history of a disputed charge
 * stays readable, and the invoice total recomputes to match.
 */
export async function refundPayment(
  paymentId: string,
  scope: BranchScope,
  actor: AuditActor,
  db: Knex = defaultDb,
): Promise<InvoiceWithPayments> {
  const invoiceId = await db.transaction(async (trx) => {
    const payment = (await scoped(trx, scope)
      .andWhere('payments.id', paymentId)
      .forUpdate('payments')
      .first('payments.*')) as Payment | undefined;

    if (!payment) {
      throw notFound('Payment not found');
    }
    if (payment.status !== 'succeeded') {
      throw conflict(`Only a succeeded payment can be refunded (this one is ${payment.status})`);
    }

    // Money a processor took goes back through that processor. Flipping the
    // row alone would tell the office it was refunded while the customer
    // never saw a cent.
    if (payment.provider && payment.provider_transaction_id) {
      const processor = await gatewayNamed(payment.provider, trx);
      if (!processor?.canCharge) {
        throw conflict(
          `This payment went through ${payment.provider}, which is no longer connected. ` +
            `Refund it from the ${payment.provider} dashboard instead.`,
        );
      }
      await processor.refund(payment.provider_transaction_id, toMinorUnits(payment.amount));
    }

    const [updated] = await trx('payments')
      .where({ id: paymentId })
      .update({ status: 'refunded' })
      .returning('*');
    if (!updated) {
      throw notFound('Payment not found');
    }

    await recomputeInvoiceTotals(payment.invoice_id, trx);

    await recordAudit(
      actor,
      {
        action: 'payment.refunded',
        entity_type: 'payment',
        entity_id: paymentId,
        before: { status: payment.status },
        after: { status: updated.status },
      },
      trx,
    );

    return payment.invoice_id;
  });

  return getInvoice(invoiceId, scope, db);
}

interface FailureRow {
  branch_id: string;
  customer_id: string;
  customer_first_name: string;
  customer_email: string | null;
  customer_last_name: string;
  customer_phone: string | null;
  address_line1: string;
  branch_name: string;
  manager_email: string | null;
}

/**
 * The spec's rule: a failed card charge tells the customer and flags the
 * branch manager.
 *
 * Only a card gets the customer email — its wording is about a declined card,
 * and a bounced cheque is a conversation for the office rather than an
 * automated notice. The manager hears about either.
 */
async function notifyPaymentFailed(
  invoiceId: string,
  payment: Payment,
  db: Knex,
): Promise<void> {
  const row = (await db('invoices')
    .join('customers', 'customers.id', 'invoices.customer_id')
    .join('contracts', 'contracts.id', 'invoices.contract_id')
    .join('properties', 'properties.id', 'contracts.property_id')
    .join('branches', 'branches.id', 'invoices.branch_id')
    .leftJoin('users as manager', 'manager.id', 'branches.manager_user_id')
    .where('invoices.id', invoiceId)
    .first([
      'invoices.branch_id',
      'customers.id as customer_id',
      'customers.first_name as customer_first_name',
      'customers.last_name as customer_last_name',
      'customers.email as customer_email',
      'customers.phone as customer_phone',
      'properties.address_line1',
      'branches.name as branch_name',
      'manager.email as manager_email',
    ])) as FailureRow | undefined;

  if (!row) return;

  const context = {
    customer_first_name: row.customer_first_name,
    customer_name: `${row.customer_first_name} ${row.customer_last_name}`,
    customer_email: row.customer_email ?? 'no email on file',
    customer_phone: row.customer_phone ?? 'no phone on file',
    address_line1: row.address_line1,
    branch_name: row.branch_name,
    amount: payment.amount,
    method: payment.method.replace(/_/g, ' '),
    failure_reason: payment.failure_reason ?? 'no reason given',
  };

  if (payment.method === 'card_on_file' && row.customer_email) {
    await enqueueMessage(
      {
        template_code: 'payment_failed',
        channel: 'email',
        recipient: row.customer_email,
        branch_id: row.branch_id,
        customer_id: row.customer_id,
        context,
      },
      db,
    );
  }

  if (row.manager_email) {
    await enqueueMessage(
      {
        template_code: 'payment_failed_internal',
        channel: 'email',
        recipient: row.manager_email,
        branch_id: row.branch_id,
        customer_id: row.customer_id,
        context,
      },
      db,
    );
  } else {
    logger.warn({ invoice_id: invoiceId }, 'Payment failed with no branch manager to tell');
  }
}

interface ChargeableRow {
  invoice_id: string;
  invoice_status: string;
  amount_due: string;
  amount_paid: string;
  branch_id: string;
  address_line1: string;
  payment_method_token: string | null;
  payment_method_provider: string | null;
  payment_method_last4: string | null;
  payment_method_brand: string | null;
  autopay_expires_on: string | Date | null;
  square_customer_id: string | null;
  customer_name: string;
}

type ChargeGateway = Awaited<ReturnType<typeof activeGateway>>;

async function chargeableRow(
  invoiceId: string,
  scope: BranchScope,
  db: Knex,
): Promise<ChargeableRow> {
  const row = (await applyBranchScope(
    db('invoices')
      .join('contracts', 'contracts.id', 'invoices.contract_id')
      .join('customers', 'customers.id', 'invoices.customer_id')
      .join('properties', 'properties.id', 'contracts.property_id'),
    'invoices.branch_id',
    scope,
  )
    .andWhere('invoices.id', invoiceId)
    .first([
      'invoices.id as invoice_id',
      'invoices.status as invoice_status',
      'invoices.amount_due',
      'invoices.amount_paid',
      'invoices.branch_id',
      'properties.address_line1',
      'contracts.payment_method_token',
      'contracts.payment_method_provider',
      'contracts.payment_method_last4',
      'contracts.payment_method_brand',
      'contracts.autopay_expires_on',
      'customers.square_customer_id',
      db.raw("customers.first_name || ' ' || customers.last_name as customer_name"),
    ])) as ChargeableRow | undefined;

  if (!row) {
    throw notFound('Invoice not found');
  }
  return row;
}

function isoDate(value: string | Date | null): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

/**
 * Why the card on file cannot be charged for this invoice, or null when it
 * can. The same rules the nightly billing run follows, so the invoice screen
 * can say why a customer was not charged rather than leave it a mystery.
 */
function chargeBlocker(
  row: ChargeableRow,
  gateway: ChargeGateway,
): { kind: 'conflict' | 'bad_request'; message: string } | null {
  if (!gateway.canCharge) {
    return {
      kind: 'bad_request',
      message: 'No payment processor is connected, so nothing can be charged automatically',
    };
  }
  if (!PAYABLE_STATUSES.includes(row.invoice_status)) {
    return {
      kind: 'conflict',
      message:
        row.invoice_status === 'draft'
          ? 'Send this invoice before charging it'
          : `This invoice is ${row.invoice_status}, so it cannot be charged`,
    };
  }
  const processorCustomerId = gateway.customerColumn ? row[gateway.customerColumn] : null;
  if (!row.payment_method_token || !processorCustomerId) {
    return {
      kind: 'bad_request',
      message: 'There is no card on file for this contract',
    };
  }
  // The customer signed for a year of automatic charges, not for ever.
  // Contracts carded before signed authorizations existed have no date.
  const autopayEnds = isoDate(row.autopay_expires_on);
  if (autopayEnds && autopayEnds < new Date().toISOString().slice(0, 10)) {
    return {
      kind: 'bad_request',
      message:
        `The customer's autopay authorization ended on ${autopayEnds}. ` +
        'Ask them to add their card again, which renews it for another year.',
    };
  }
  if (row.payment_method_provider && row.payment_method_provider !== gateway.name) {
    return {
      kind: 'bad_request',
      message:
        `The card on file was saved with ${row.payment_method_provider}, and payments now go ` +
        `through ${gateway.name}. Ask the customer to add their card again.`,
    };
  }
  if (Number(row.amount_due) - Number(row.amount_paid) <= 0) {
    return { kind: 'conflict', message: 'This invoice is already settled' };
  }
  return null;
}

export interface ChargeReadiness {
  can_charge: boolean;
  /** Why not, in words the office can act on; null when it can be charged. */
  reason: string | null;
  card: { brand: string | null; last4: string } | null;
  outstanding: string;
  autopay_expires_on: string | null;
}

/** Whether the card on file can be charged for this invoice now, and if not, why. */
export async function chargeReadiness(
  invoiceId: string,
  scope: BranchScope,
  db: Knex = defaultDb,
): Promise<ChargeReadiness> {
  const [row, gateway] = await Promise.all([chargeableRow(invoiceId, scope, db), activeGateway(db)]);
  const blocker = chargeBlocker(row, gateway);
  return {
    can_charge: !blocker,
    reason: blocker?.message ?? null,
    card: row.payment_method_last4 ? { brand: row.payment_method_brand, last4: row.payment_method_last4 } : null,
    outstanding: Math.max(0, Number(row.amount_due) - Number(row.amount_paid)).toFixed(2),
    autopay_expires_on: isoDate(row.autopay_expires_on),
  };
}

/**
 * Charges the card the customer saved, with nobody present.
 *
 * This is the whole point of capturing a reusable payment method: the monthly
 * invoice is taken automatically. A decline is not an error here — it comes
 * back as a recorded failed payment, which is what fires the notice to the
 * customer and the flag to the branch manager.
 */
export async function chargeInvoice(
  invoiceId: string,
  scope: BranchScope,
  actor: AuditActor,
  db: Knex = defaultDb,
): Promise<InvoiceWithPayments> {
  const gateway = await activeGateway(db);
  if (!gateway.canCharge) {
    throw badRequest(
      'No payment processor is connected, so nothing can be charged automatically',
    );
  }

  const row = await chargeableRow(invoiceId, scope, db);
  const blocker = chargeBlocker(row, gateway);
  if (blocker) {
    throw blocker.kind === 'conflict' ? conflict(blocker.message) : badRequest(blocker.message);
  }
  const processorCustomerId = (gateway.customerColumn ? row[gateway.customerColumn] : null) as string;
  const paymentMethod = row.payment_method_token as string;
  const outstanding = Number(row.amount_due) - Number(row.amount_paid);

  const amountMinor = toMinorUnits(outstanding);
  const result = await gateway.charge({
    processor_customer_id: processorCustomerId,
    payment_method: paymentMethod,
    amount_minor: amountMinor,
    description: `Snow clearing — ${row.address_line1}`,
    // Keyed on the invoice, what it owed and the card: retrying the same
    // charge is a no-op at the processor, while a different balance or a new
    // card is a genuinely different charge. Without the card, a customer who
    // replaced a declined card could never be charged for that invoice:
    // Square refuses a key it has seen with different parameters.
    idempotency_key: `invoice:${invoiceId}:${amountMinor}:${paymentMethod}`,
    metadata: { avcrm_invoice_id: invoiceId, avcrm_branch_id: row.branch_id },
  });

  return recordPayment(
    invoiceId,
    scope,
    {
      amount: Number(fromMinorUnits(amountMinor)),
      method: 'card_on_file',
      provider_transaction_id: result.transaction_id,
      provider: gateway.name,
      status: result.status,
      failure_reason: result.failure_reason,
    },
    actor,
    db,
  );
}

/**
 * Where a webhook may move a payment, and nowhere else.
 *
 * Refunded is final. Square sends `payment.updated` again after a refund —
 * still COMPLETED, now with refunded_money on it — and webhooks arrive out of
 * order, so taking every event at its word would flip refunded money back to
 * "succeeded" and mark the invoice paid while the customer has it back. A
 * completed payment never fails afterwards at Square either.
 */
const WEBHOOK_TRANSITIONS: Record<PaymentStatus, PaymentStatus[]> = {
  pending: ['succeeded', 'failed'],
  succeeded: ['refunded'],
  failed: [],
  refunded: [],
};

/**
 * Brings a payment into line with what the processor says asynchronously.
 * Idempotent by design: it is keyed on the processor's own transaction id and
 * does nothing when the state already matches, so a replayed webhook is
 * harmless.
 *
 * `refundedMinor` is how much a refund gave back. Less than the whole payment
 * is left for the office: this table has no partial refund, and calling the
 * whole payment refunded would put the full amount back on the customer's
 * bill — and in front of the next automatic charge.
 */
export async function reconcilePayment(
  transactionId: string,
  status: Extract<PaymentStatus, 'succeeded' | 'failed' | 'refunded'>,
  failureReason: string | null,
  db: Knex = defaultDb,
  refundedMinor: number | null = null,
): Promise<void> {
  const payment = await db('payments')
    .where({ provider_transaction_id: transactionId })
    .first();

  if (!payment) {
    logger.warn({ transactionId, status }, 'Webhook for a payment we never recorded');
    return;
  }
  if (payment.status === status) return;
  if (!WEBHOOK_TRANSITIONS[payment.status as PaymentStatus].includes(status)) {
    logger.info(
      { payment_id: payment.id, from: payment.status, to: status },
      'Webhook would move a payment backwards; ignored',
    );
    return;
  }
  if (status === 'refunded' && refundedMinor !== null && refundedMinor < toMinorUnits(payment.amount)) {
    logger.warn(
      { payment_id: payment.id, invoice_id: payment.invoice_id, refunded_minor: refundedMinor },
      'Partial refund made at the processor; record it against the invoice by hand',
    );
    return;
  }

  await db.transaction(async (trx) => {
    await trx('payments')
      .where({ id: payment.id })
      .update({
        status,
        failure_reason: status === 'failed' ? (failureReason ?? 'Declined') : null,
        processed_at: payment.processed_at ?? new Date(),
      });

    await recomputeInvoiceTotals(payment.invoice_id, trx);
  });

  logger.info(
    { payment_id: payment.id, from: payment.status, to: status },
    'Payment reconciled from a webhook',
  );
}
