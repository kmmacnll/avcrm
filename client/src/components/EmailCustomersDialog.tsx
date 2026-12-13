import * as React from 'react';
import { CheckCircle2 } from 'lucide-react';
import type { Branch } from '../../../src/types/models';
import type {
  CustomerEmailAudience,
  CustomerEmailToken,
  SendCustomerEmailResult,
} from '../../../src/types/customerEmail';
import { ErrorNotice, Loading } from '@/components/Misc';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import * as api from '@/lib/api';
import { relative } from '@/lib/format';
import { useSubmit } from '@/lib/useSubmit';

/** The JSON shape of the audience: dates arrive as strings. */
type Audience = Omit<CustomerEmailAudience, 'last_sent_at'> & { last_sent_at: string | null };

const TOKEN_LABELS: Record<CustomerEmailToken, string> = {
  first_name: 'First name',
  last_name: 'Last name',
  branch_name: 'Branch',
  review_link: 'Review link',
};

const DRAFT_KEY = 'avcrm.customerEmailDraft';

interface Draft {
  subject: string;
  body: string;
}

function savedDraft(): Draft | null {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    return raw ? (JSON.parse(raw) as Draft) : null;
  } catch {
    return null;
  }
}

function fill(text: string, values: Record<string, string>): string {
  return text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, token: string) => values[token] ?? match);
}

/**
 * "Email customers": one note to every current customer of the branch, each
 * copy addressed to the customer by name. The list fills itself in; the
 * office writes (or keeps) the message and presses Send.
 */
export function EmailCustomersDialog({
  open,
  onOpenChange,
  branches,
  chooseBranch,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  branches: Branch[];
  /** ADMIN picks the branch; a branch sign-in is already in one. */
  chooseBranch: boolean;
}): JSX.Element {
  const [branchId, setBranchId] = React.useState('');
  const [audience, setAudience] = React.useState<Audience | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [subject, setSubject] = React.useState('');
  const [body, setBody] = React.useState('');
  const [excluded, setExcluded] = React.useState<Set<string>>(new Set());
  const [showList, setShowList] = React.useState(false);
  const [preview, setPreview] = React.useState(false);
  const [confirming, setConfirming] = React.useState(false);
  const [sent, setSent] = React.useState<SendCustomerEmailResult | null>(null);
  const lastField = React.useRef<'subject' | 'body'>('body');
  const subjectRef = React.useRef<HTMLInputElement>(null);
  const bodyRef = React.useRef<HTMLTextAreaElement>(null);
  const result = React.useRef<SendCustomerEmailResult | null>(null);

  const { run, pending, error, clearError } = useSubmit(() => {
    setConfirming(false);
    setSent(result.current);
    localStorage.removeItem(DRAFT_KEY);
  });

  // Fetch who it goes to whenever the dialog opens or the branch changes.
  React.useEffect(() => {
    if (!open) return;
    if (chooseBranch && !branchId) {
      setAudience(null);
      return;
    }
    let live = true;
    setLoading(true);
    setLoadError(null);
    api
      .get<Audience>('/customers/email-all', chooseBranch ? { branch_id: branchId } : {})
      .then((data) => {
        if (!live) return;
        setAudience(data);
        setExcluded(new Set());
        setSubject((s) => s || savedDraft()?.subject || data.draft.subject);
        setBody((b) => b || savedDraft()?.body || data.draft.body);
      })
      .catch((err: unknown) => {
        if (live) setLoadError(err instanceof api.ApiError ? err.full : String(err));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [open, branchId, chooseBranch]);

  // Keep what they wrote if the dialog is closed before sending.
  React.useEffect(() => {
    if (!subject && !body) return;
    localStorage.setItem(DRAFT_KEY, JSON.stringify({ subject, body }));
  }, [subject, body]);

  const close = (next: boolean): void => {
    if (pending) return;
    if (!next) {
      clearError();
      setConfirming(false);
      setPreview(false);
      if (sent) {
        setSent(null);
        setSubject('');
        setBody('');
      }
    }
    onOpenChange(next);
  };

  const recipients = audience?.recipients ?? [];
  const chosen = recipients.filter((r) => !excluded.has(r.customer_id));
  const sample = chosen[0] ?? recipients[0];
  const values: Record<string, string> = {
    first_name: sample?.first_name ?? 'Harold',
    last_name: sample?.last_name ?? 'Bell',
    branch_name: audience?.branch.name ?? '',
    ...(audience?.review_link ? { review_link: audience.review_link } : {}),
  };

  const insert = (token: CustomerEmailToken): void => {
    const text = `{{${token}}}`;
    const field = lastField.current === 'subject' ? subjectRef.current : bodyRef.current;
    const setter = lastField.current === 'subject' ? setSubject : setBody;
    if (!field) return;
    const start = field.selectionStart ?? field.value.length;
    const end = field.selectionEnd ?? field.value.length;
    const next = field.value.slice(0, start) + text + field.value.slice(end);
    setter(next);
    requestAnimationFrame(() => {
      field.focus();
      field.setSelectionRange(start + text.length, start + text.length);
    });
  };

  const send = (): void => {
    if (!audience) return;
    run(async () => {
      result.current = await api.post<SendCustomerEmailResult>('/customers/email-all', {
        ...(chooseBranch ? { branch_id: audience.branch.id } : {}),
        subject,
        body,
        exclude_customer_ids: [...excluded],
      });
    });
  };

  const toggle = (id: string, on: boolean): void => {
    setExcluded((prev) => {
      const next = new Set(prev);
      if (on) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const people = (n: number): string => `${n} customer${n === 1 ? '' : 's'}`;

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-h-[92vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Email customers</DialogTitle>
          <DialogDescription>
            One email to every current customer, each addressed to them by name. Replies come back to the branch.
          </DialogDescription>
        </DialogHeader>

        {sent ? (
          <div className="flex flex-col items-start gap-3">
            <p className="flex items-center gap-2 text-sm">
              <CheckCircle2 className="size-5 text-emerald-500" />
              Sending to {people(sent.queued)}. They go out over the next minute or two.
            </p>
            {audience?.branch.reply_to ? (
              <p className="text-sm text-muted-foreground">Any replies will come to {audience.branch.reply_to}.</p>
            ) : null}
            <div className="flex w-full justify-end">
              <Button type="button" onClick={() => close(false)}>
                Done
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {chooseBranch ? (
              <div className="flex flex-col gap-1">
                <Label htmlFor="email-branch">Branch</Label>
                <Select value={branchId} onValueChange={setBranchId}>
                  <SelectTrigger id="email-branch">
                    <SelectValue placeholder="Which branch's customers?" />
                  </SelectTrigger>
                  <SelectContent>
                    {branches.map((b) => (
                      <SelectItem key={b.id} value={b.id}>
                        {b.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}

            {loading ? <Loading /> : null}
            {loadError ? <ErrorNotice message={loadError} /> : null}

            {audience && !loading ? (
              <>
                <div className="rounded-lg border border-border p-3 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      <span className="font-medium">To:</span> {people(chosen.length)} of {audience.branch.name}
                      {excluded.size ? <span className="text-muted-foreground"> ({excluded.size} left out)</span> : null}
                    </span>
                    {recipients.length ? (
                      <Button type="button" variant="ghost" size="sm" onClick={() => setShowList((v) => !v)}>
                        {showList ? 'Hide list' : 'See who'}
                      </Button>
                    ) : null}
                  </div>
                  {audience.without_email ? (
                    <p className="mt-1 text-muted-foreground">
                      {people(audience.without_email)} have no email on file and won't get it.
                    </p>
                  ) : null}
                  {audience.last_sent_at ? (
                    <p className="mt-1 text-amber-600 dark:text-amber-400">
                      {audience.branch.name} last sent one of these {relative(audience.last_sent_at)}, to{' '}
                      {people(audience.last_sent_count)}.
                    </p>
                  ) : null}
                  {showList ? (
                    <ul className="mt-3 max-h-56 divide-y divide-border overflow-y-auto rounded-md border border-border">
                      {recipients.map((r) => {
                        const id = `email-to-${r.customer_id}`;
                        return (
                          <li key={r.customer_id} className="flex items-center gap-3 px-3 py-2">
                            <Checkbox
                              id={id}
                              checked={!excluded.has(r.customer_id)}
                              onCheckedChange={(v) => toggle(r.customer_id, v === true)}
                            />
                            <label htmlFor={id} className="flex min-w-0 flex-1 flex-wrap justify-between gap-x-3">
                              <span>
                                {r.first_name} {r.last_name}
                              </span>
                              <span className="truncate text-muted-foreground">{r.email}</span>
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                </div>

                {recipients.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    {audience.branch.name} has no current customers with an email address yet.
                  </p>
                ) : (
                  <>
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="email-subject">Subject</Label>
                      <Input
                        id="email-subject"
                        ref={subjectRef}
                        value={subject}
                        maxLength={200}
                        onFocus={() => (lastField.current = 'subject')}
                        onChange={(e) => setSubject(e.target.value)}
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between">
                        <Label htmlFor="email-body">Message</Label>
                        <Button type="button" variant="ghost" size="sm" onClick={() => setPreview((v) => !v)}>
                          {preview ? 'Edit' : 'Preview'}
                        </Button>
                      </div>
                      {preview ? (
                        <div className="rounded-lg border border-border bg-card/40 p-3 text-sm">
                          <p className="mb-2 font-medium">{fill(subject, values)}</p>
                          <p className="whitespace-pre-wrap">{fill(body, values)}</p>
                          <p className="mt-3 text-xs text-muted-foreground">
                            As {sample ? `${sample.first_name} ${sample.last_name}` : 'a customer'} will see it.
                          </p>
                        </div>
                      ) : (
                        <Textarea
                          id="email-body"
                          ref={bodyRef}
                          rows={14}
                          value={body}
                          onFocus={() => (lastField.current = 'body')}
                          onChange={(e) => setBody(e.target.value)}
                        />
                      )}
                    </div>
                    {!preview ? (
                      <div className="flex flex-wrap items-center gap-2 text-sm">
                        <span className="text-muted-foreground">Fill in for each customer:</span>
                        {audience.tokens
                          .filter((t) => t !== 'review_link' || audience.review_link)
                          .map((t) => (
                            <Button key={t} type="button" variant="secondary" size="sm" onClick={() => insert(t)}>
                              {TOKEN_LABELS[t]}
                            </Button>
                          ))}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="ml-auto"
                          onClick={() => {
                            setSubject(audience.draft.subject);
                            setBody(audience.draft.body);
                          }}
                        >
                          Reset to the starter email
                        </Button>
                      </div>
                    ) : null}
                    {audience.branch.reply_to ? (
                      <p className="text-xs text-muted-foreground">Replies go to {audience.branch.reply_to}.</p>
                    ) : null}
                  </>
                )}

                {error ? <ErrorNotice message={error} /> : null}

                {confirming ? (
                  <div className="flex flex-wrap items-center justify-end gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
                    <span className="mr-auto text-sm">
                      This emails {people(chosen.length)} now. It can't be taken back.
                    </span>
                    <Button type="button" variant="secondary" disabled={pending} onClick={() => setConfirming(false)}>
                      Go back
                    </Button>
                    <Button type="button" disabled={pending} onClick={send}>
                      {pending ? 'Sending…' : `Send ${chosen.length} email${chosen.length === 1 ? '' : 's'}`}
                    </Button>
                  </div>
                ) : (
                  <div className="flex justify-end gap-2">
                    <Button type="button" variant="secondary" onClick={() => close(false)}>
                      Cancel
                    </Button>
                    <Button
                      type="button"
                      disabled={!chosen.length || !subject.trim() || !body.trim()}
                      onClick={() => {
                        clearError();
                        setConfirming(true);
                      }}
                    >
                      Send to {people(chosen.length)}
                    </Button>
                  </div>
                )}
              </>
            ) : null}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
