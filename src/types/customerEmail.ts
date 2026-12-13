/**
 * "Email customers": the shapes the API and the browser client share. The
 * service is services/customerEmail.ts.
 */

/** What can be written into the subject or body, and what each becomes. */
export const CUSTOMER_EMAIL_TOKENS = ['first_name', 'last_name', 'branch_name', 'review_link'] as const;
export type CustomerEmailToken = (typeof CUSTOMER_EMAIL_TOKENS)[number];

export const MAX_SUBJECT = 200;
export const MAX_BODY = 10_000;

export interface CustomerEmailRecipient {
  customer_id: string;
  first_name: string;
  last_name: string;
  email: string;
}

export interface CustomerEmailAudience {
  branch: { id: string; name: string; reply_to: string | null };
  recipients: CustomerEmailRecipient[];
  /** Active customers left out because there is no email on file for them. */
  without_email: number;
  /** When this branch last sent one, so nobody sends the same note twice by accident. */
  last_sent_at: Date | null;
  last_sent_count: number;
  draft: { subject: string; body: string };
  tokens: readonly CustomerEmailToken[];
  review_link: string | null;
}

export interface SendCustomerEmailResult {
  queued: number;
  excluded: number;
}
