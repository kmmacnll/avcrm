import * as React from 'react';
import { CircleCheck } from 'lucide-react';
import type { Invoice } from '../../../src/types/models';
import { useAuth } from '@/auth/AuthContext';
import { ErrorNotice } from '@/components/Misc';
import { StatusPill } from '@/components/StatusPill';
import { Button, type ButtonProps } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import * as api from '@/lib/api';
import { date, money } from '@/lib/format';
import { useSubmit } from '@/lib/useSubmit';
import { cn } from '@/lib/utils';

/** The ways of paying the CRM never hears about on its own, and what a branch may record. */
const PAID_BY = [
  { value: 'etransfer', label: 'e-Transfer' },
  { value: 'cheque', label: 'Cheque' },
  { value: 'cash', label: 'Cash' },
] as const;

const owingOn = (invoice: Invoice): string => (Number(invoice.amount_due) - Number(invoice.amount_paid)).toFixed(2);

/**
 * "They've paid." A card payment marks its own invoice; an e-Transfer, a
 * cheque or cash does not, and until somebody says so the customer is chased
 * for a bill they have settled. Records everything still owing in one go —
 * part of it is recorded under Payments on the invoice.
 *
 * Shows nothing on an invoice with nothing to mark, or to someone who cannot,
 * so a table can hand it every row.
 */
export function MarkPaidButton({
  invoice,
  customerName,
  onChanged,
  variant = 'secondary',
}: {
  invoice: Invoice;
  customerName: string;
  /** Loads the invoice again: it was marked paid here, or turned out to have been already. */
  onChanged: () => void;
  variant?: ButtonProps['variant'];
}): JSX.Element | null {
  const { isCorporate, isBranch } = useAuth();
  const [open, setOpen] = React.useState(false);
  const [method, setMethod] = React.useState<(typeof PAID_BY)[number]['value'] | null>(null);
  const [unanswered, setUnanswered] = React.useState(false);
  const group = React.useId();
  const { run, pending, error, clearError } = useSubmit(() => {
    setOpen(false);
    onChanged();
  });

  const owing = owingOn(invoice);
  const unpaid = (invoice.status === 'sent' || invoice.status === 'overdue') && Number(owing) > 0;
  if (!unpaid || !(isCorporate || isBranch)) return null;

  const submit = (event: React.FormEvent): void => {
    event.preventDefault();
    if (!method) {
      setUnanswered(true);
      return;
    }
    run(async () => {
      // The page may have been open since before somebody else marked it, or
      // the customer paid by card. The same money must not go in twice.
      if (owingOn(await api.get<Invoice>(`/invoices/${invoice.id}`)) !== owing) {
        onChanged();
        throw new api.ApiError(409, 'changed', 'What they owe has changed. Check the amount and try again.', []);
      }
      await api.post(`/invoices/${invoice.id}/payments`, { amount: Number(owing), method, status: 'succeeded' });
    });
  };

  return (
    // In a table whose rows open the invoice, a click in here is not one on the row.
    <span className="inline-flex" onClick={(e) => e.stopPropagation()}>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (pending) return;
          setMethod(null);
          setUnanswered(false);
          clearError();
          setOpen(next);
        }}
      >
        <DialogTrigger asChild>
          <Button type="button" size="sm" variant={variant}>
            <CircleCheck className="size-3.5" /> Mark as paid
          </Button>
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Mark as paid</DialogTitle>
            <DialogDescription>
              {customerName} owes {money(owing)} for {date(invoice.billing_period_start)} –{' '}
              {date(invoice.billing_period_end)}. This records all of it as paid and sends them a receipt
              {invoice.status === 'sent' ? ', so they won’t get an overdue reminder for it' : ''}.
            </DialogDescription>
          </DialogHeader>
          <form className="flex flex-col gap-4" onSubmit={submit}>
            <fieldset>
              <legend className="mb-1.5 text-sm font-medium">How did they pay?</legend>
              <div className="grid grid-cols-3 gap-2">
                {PAID_BY.map(({ value, label }) => (
                  <label
                    key={value}
                    className={cn(
                      'flex h-11 cursor-pointer items-center justify-center rounded-lg border text-sm font-medium transition-colors focus-within:ring-2 focus-within:ring-ring',
                      method === value ? 'border-primary bg-primary/15 text-primary' : 'border-border hover:bg-accent',
                    )}
                  >
                    <input
                      type="radio"
                      name={group}
                      className="sr-only"
                      checked={method === value}
                      onChange={() => {
                        setMethod(value);
                        setUnanswered(false);
                      }}
                    />
                    {label}
                  </label>
                ))}
              </div>
              {unanswered ? <p className="mt-2 text-sm text-critical">Choose how they paid first.</p> : null}
            </fieldset>
            <p className="text-xs text-muted-foreground">
              Only paid part of it? Record that amount under Payments on the invoice instead. Paid by card in Square?
              Book it under Square Payments on their page.{isCorporate ? '' : ' Only corporate can undo this.'}
            </p>
            {error ? <ErrorNotice message={error} /> : null}
            <div className="flex justify-end gap-2">
              <DialogClose asChild>
                <Button type="button" variant="secondary" disabled={pending}>
                  Cancel
                </Button>
              </DialogClose>
              <Button type="submit" disabled={pending}>
                {pending ? 'Saving…' : 'Yes, mark as paid'}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </span>
  );
}

/**
 * An invoice's status in a table, with the button beside it. A list shows it
 * twice, one or the other by width: in its Status column, and under the name
 * where the screen is too narrow for that column to be on it.
 */
export function InvoiceStatus({
  className,
  ...button
}: {
  invoice: Invoice;
  customerName: string;
  onChanged: () => void;
  className?: string;
}): JSX.Element {
  return (
    <div className={cn('flex flex-wrap items-center gap-2', className)}>
      <StatusPill status={button.invoice.status} />
      <MarkPaidButton {...button} />
    </div>
  );
}
