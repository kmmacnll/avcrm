import type { Knex } from 'knex';
import { config } from '../config';
import { db as defaultDb } from '../db/client';
import { badRequest, notFound } from '../utils/errors';
import { recordAudit, type AuditActor } from './audit';
import { renderTemplate } from './messages';
import {
  CUSTOMER_EMAIL_TOKENS,
  MAX_BODY,
  MAX_SUBJECT,
  type CustomerEmailAudience,
  type CustomerEmailRecipient,
  type SendCustomerEmailResult,
} from '../types/customerEmail';

export {
  CUSTOMER_EMAIL_TOKENS,
  MAX_BODY,
  MAX_SUBJECT,
  type CustomerEmailAudience,
  type CustomerEmailRecipient,
  type SendCustomerEmailResult,
};

/**
 * One email, written in the office, sent to every current customer of a
 * branch: "thanks for the first day, tell us if anything was missed, and a
 * five-star review would mean a lot".
 *
 * Each copy is personalised with the customer's own name and goes through the
 * outbound queue like every other email, so it is sent by the queue worker
 * (Twilio SendGrid or SMTP, whichever MAIL_DRIVER is), signed as the branch,
 * with replies going to the branch's inbox, and it lands on the customer's
 * message history.
 *
 * "Current customers" means status `active` with an email on file. Leads have
 * not bought anything and churned customers have left: neither should get a
 * note thanking them for their business.
 */

export const CUSTOMER_EMAIL_TEMPLATE_CODE = 'customer_email';

const TOKEN_PATTERN = /\{\{\s*([\w.]+)\s*\}\}/g;

/** The starting draft, from Carter's note. The office edits it before sending. */
export function defaultCustomerEmail(reviewLink: string | null = config.messaging.googleReviewUrl ?? null): {
  subject: string;
  body: string;
} {
  return {
    subject: 'Thanks for a great first day, {{first_name}}',
    body: [
      'Hi {{first_name}},',
      '',
      'Thanks for choosing Drift Property Services. Our crews were out for the first time this season, and we hope everything was up to your standards.',
      '',
      'Since it was the first day, things can sometimes get missed. If anything wasn’t right, just reply to this email and let us know, and we’ll make it right.',
      '',
      'And if you were happy with the work, a five-star review would be greatly appreciated. It helps your neighbours find us.',
      ...(reviewLink ? ['', '→ Leave us a review: {{review_link}}'] : []),
      '',
      'Thanks,',
      'The {{branch_name}} team',
      'Drift Property Services',
    ].join('\n'),
  };
}

/**
 * Every current customer of the branch with an email address, one per
 * address: a household with two accounts on one inbox gets one copy, not two.
 */
export async function customerEmailRecipients(
  branchId: string,
  db: Knex = defaultDb,
): Promise<CustomerEmailRecipient[]> {
  const rows = (await db('customers')
    .where({ branch_id: branchId, status: 'active' })
    .whereNotNull('email')
    .whereRaw(`btrim(email) <> ''`)
    .orderBy([
      { column: 'last_name', order: 'asc' },
      { column: 'first_name', order: 'asc' },
      { column: 'created_at', order: 'asc' },
    ])
    .select('id', 'first_name', 'last_name', 'email')) as {
    id: string;
    first_name: string;
    last_name: string;
    email: string;
  }[];

  const seen = new Set<string>();
  const recipients: CustomerEmailRecipient[] = [];
  for (const row of rows) {
    const email = row.email.trim();
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    recipients.push({ customer_id: row.id, first_name: row.first_name, last_name: row.last_name, email });
  }
  return recipients;
}

async function branchOrThrow(branchId: string, db: Knex): Promise<{ id: string; name: string; contact_email: string | null }> {
  const branch = (await db('branches').where({ id: branchId }).first('id', 'name', 'contact_email')) as
    | { id: string; name: string; contact_email: string | null }
    | undefined;
  if (!branch) throw notFound('No such branch');
  return branch;
}

/** Everything the "Email customers" screen needs before anything is written. */
export async function customerEmailAudience(
  branchId: string,
  db: Knex = defaultDb,
): Promise<CustomerEmailAudience> {
  const branch = await branchOrThrow(branchId, db);
  const recipients = await customerEmailRecipients(branchId, db);

  const [missing] = (await db('customers')
    .where({ branch_id: branchId, status: 'active' })
    .andWhere((q) => q.whereNull('email').orWhereRaw(`btrim(email) = ''`))
    .count('* as n')) as { n: string }[];

  // The last send is every row queued in the same statement, which share a
  // created_at to the microsecond (now() is fixed for the transaction).
  // Compared in SQL: a JavaScript Date keeps only milliseconds.
  const sent = db('message_log').where({ branch_id: branchId, template_code: CUSTOMER_EMAIL_TEMPLATE_CODE });
  const [lastRow] = (await sent
    .clone()
    .where('created_at', sent.clone().max('created_at'))
    .select(db.raw('max(created_at) as created_at'), db.raw('count(*) as n'))) as {
    created_at: Date | null;
    n: string;
  }[];
  const last = lastRow?.created_at ? { created_at: lastRow.created_at } : undefined;
  const lastCount = Number(lastRow?.n ?? 0);

  const reviewLink = config.messaging.googleReviewUrl ?? null;
  return {
    branch: { id: branch.id, name: branch.name, reply_to: branch.contact_email || config.mail.replyTo || null },
    recipients,
    without_email: Number(missing?.n ?? 0),
    last_sent_at: last?.created_at ?? null,
    last_sent_count: lastCount,
    draft: defaultCustomerEmail(reviewLink),
    tokens: CUSTOMER_EMAIL_TOKENS,
    review_link: reviewLink,
  };
}

/**
 * Refuses a draft that would go out wrong: a misspelt {{token}} would render
 * blank in every copy, and {{review_link}} with no review page configured
 * would leave a dangling "Leave us a review:" in front of nothing.
 */
export function checkCustomerEmailDraft(
  subject: string,
  body: string,
  reviewLink: string | null = config.messaging.googleReviewUrl ?? null,
): void {
  if (!subject.trim()) throw badRequest('Write a subject line first');
  if (!body.trim()) throw badRequest('Write the email first');
  if (subject.length > MAX_SUBJECT) throw badRequest(`Keep the subject under ${MAX_SUBJECT} characters`);
  if (body.length > MAX_BODY) throw badRequest('That email is too long');

  const used = new Set<string>();
  for (const text of [subject, body]) {
    for (const match of text.matchAll(TOKEN_PATTERN)) used.add(match[1]!);
  }
  const unknown = [...used].filter((t) => !(CUSTOMER_EMAIL_TOKENS as readonly string[]).includes(t));
  if (unknown.length) {
    throw badRequest(
      `${unknown.map((t) => `{{${t}}}`).join(', ')} is not something we can fill in. ` +
        `Use ${CUSTOMER_EMAIL_TOKENS.map((t) => `{{${t}}}`).join(', ')}.`,
    );
  }
  if (used.has('review_link') && !reviewLink) {
    throw badRequest('There is no review page set up (GOOGLE_REVIEW_URL), so {{review_link}} would be blank. Take it out or paste the link in.');
  }
}

/** One customer's copy. */
export function personalise(
  text: string,
  recipient: Pick<CustomerEmailRecipient, 'first_name' | 'last_name'>,
  branchName: string,
  reviewLink: string | null,
): string {
  return renderTemplate(
    text,
    {
      first_name: recipient.first_name,
      last_name: recipient.last_name,
      branch_name: branchName,
      review_link: reviewLink,
    },
    CUSTOMER_EMAIL_TEMPLATE_CODE,
  );
}

export interface SendCustomerEmailInput {
  subject: string;
  body: string;
  /** Customers the office unticked. */
  exclude_customer_ids?: string[];
}

/**
 * Queues one personalised copy per recipient, all in one transaction: either
 * the whole branch is queued or nobody is, so a failure halfway never leaves
 * the office guessing who got it.
 */
export async function sendCustomerEmail(
  branchId: string,
  input: SendCustomerEmailInput,
  actor: AuditActor,
  db: Knex = defaultDb,
): Promise<SendCustomerEmailResult> {
  const reviewLink = config.messaging.googleReviewUrl ?? null;
  const subject = input.subject.trim();
  const body = input.body.trim();
  checkCustomerEmailDraft(subject, body, reviewLink);

  return db.transaction(async (trx) => {
    const branch = await branchOrThrow(branchId, trx);
    const everyone = await customerEmailRecipients(branchId, trx);
    const excluded = new Set(input.exclude_customer_ids ?? []);
    const recipients = everyone.filter((r) => !excluded.has(r.customer_id));
    if (recipients.length === 0) {
      throw badRequest(
        everyone.length === 0
          ? `${branch.name} has no current customers with an email address`
          : 'Everyone is unticked: choose at least one customer',
      );
    }

    const rows = recipients.map((r) => ({
      branch_id: branchId,
      customer_id: r.customer_id,
      template_code: CUSTOMER_EMAIL_TEMPLATE_CODE,
      channel: 'email' as const,
      recipient: r.email,
      subject: personalise(subject, r, branch.name, reviewLink),
      body: personalise(body, r, branch.name, reviewLink),
      status: 'queued' as const,
      sent_by_user_id: actor.user_id,
    }));
    // Batched so a large branch stays well inside Postgres's parameter limit.
    for (let i = 0; i < rows.length; i += 500) {
      await trx('message_log').insert(rows.slice(i, i + 500));
    }

    await recordAudit(
      actor,
      {
        action: 'customer_email.sent',
        entity_type: 'branch',
        entity_id: branchId,
        after: { subject, body, recipients: recipients.length, excluded: everyone.length - recipients.length },
      },
      trx,
    );

    return { queued: recipients.length, excluded: everyone.length - recipients.length };
  });
}
