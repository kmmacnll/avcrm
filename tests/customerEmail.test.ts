import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { hashPassword } from '../src/services/auth';
import { db } from './helpers/database';
import { harness } from './helpers/harness';
import { makeCustomer } from './helpers/fixtures';
import { call, login } from './helpers/server';

describe('emailing every current customer of a branch', () => {
  const h = harness();

  /** A branch account for Kingston, as the sign-in screen makes one. */
  async function branchLogin(): Promise<string> {
    const email = `kingston.branch.${Date.now()}@test.local`;
    await db('users').insert({
      email,
      password_hash: await hashPassword('Password123!'),
      first_name: 'Kingston',
      last_name: 'Branch',
      role: 'branch',
      branch_id: h.world().branches.kingston,
      onboarding_status: 'approved',
    });
    return login(h.server(), email);
  }

  async function book(): Promise<Record<string, string>> {
    const { branches, users } = h.world();
    const harold = await makeCustomer(branches.kingston, users.corporate, {
      first_name: 'Harold',
      last_name: 'Bell',
      email: 'harold@example.test',
    });
    const maggie = await makeCustomer(branches.kingston, users.corporate, {
      first_name: 'Maggie',
      last_name: 'Chen',
      email: 'maggie@example.test',
      address_line1: '2 Elm St',
    });
    // Same household inbox as Maggie: one copy, not two.
    await makeCustomer(branches.kingston, users.corporate, {
      first_name: 'Tom',
      last_name: 'Chen',
      email: 'MAGGIE@example.test',
      address_line1: '4 Elm St',
    });
    const noEmail = await makeCustomer(branches.kingston, users.corporate, {
      first_name: 'Nobody',
      email: null,
      preferred_contact: 'sms',
      address_line1: '6 Elm St',
    });
    const lead = await makeCustomer(branches.kingston, users.corporate, {
      first_name: 'Lead',
      email: 'lead@example.test',
      address_line1: '8 Elm St',
    });
    await db('customers').where({ id: lead.customer_id }).update({ status: 'lead' });
    const halifax = await makeCustomer(branches.halifax, users.corporate, {
      first_name: 'Hal',
      email: 'hal@example.test',
      address_line1: '1 Water St',
    });
    return {
      harold: harold.customer_id,
      maggie: maggie.customer_id,
      noEmail: noEmail.customer_id,
      lead: lead.customer_id,
      halifax: halifax.customer_id,
    };
  }

  it('lists the branch’s current customers with an email, once per address', async () => {
    await book();
    const token = await branchLogin();
    const reply = await call(h.server(), 'GET', '/customers/email-all', { token });

    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    const audience = reply.body.data;
    assert.deepEqual(
      audience.recipients.map((r: { email: string }) => r.email.toLowerCase()).sort(),
      ['harold@example.test', 'maggie@example.test'],
    );
    assert.equal(audience.without_email, 1);
    assert.equal(audience.last_sent_at, null);
    assert.match(audience.draft.body, /five-star review/);
    assert.match(audience.draft.body, /\{\{review_link\}\}/, 'the review link is offered when one is configured');
  });

  it('sends each customer their own copy, and only to that branch', async () => {
    const ids = await book();
    const token = await branchLogin();
    const reply = await call(h.server(), 'POST', '/customers/email-all', {
      token,
      body: {
        subject: 'Thanks, {{first_name}}',
        body: 'Hi {{first_name}} {{last_name}},\n\nReview us: {{review_link}}\n\n{{branch_name}}',
      },
    });

    assert.equal(reply.status, 201, JSON.stringify(reply.body));
    assert.deepEqual(reply.body.data, { queued: 2, excluded: 0 });

    const rows = await db('message_log').where({ template_code: 'customer_email' }).orderBy('recipient');
    assert.equal(rows.length, 2);
    const harold = rows.find((r) => r.customer_id === ids.harold)!;
    assert.equal(harold.subject, 'Thanks, Harold');
    assert.equal(harold.body, 'Hi Harold Bell,\n\nReview us: https://example.test/review\n\nKingston');
    assert.equal(harold.channel, 'email');
    assert.equal(harold.status, 'queued');
    assert.equal(harold.branch_id, h.world().branches.kingston);
    assert.ok(harold.sent_by_user_id, 'who sent it is on the record');
    assert.ok(!rows.some((r) => [ids.lead, ids.halifax, ids.noEmail].includes(r.customer_id as string)));

    const audit = await db('audit_log').where({ action: 'customer_email.sent' }).first();
    assert.ok(audit);

    const again = await call(h.server(), 'GET', '/customers/email-all', { token });
    assert.ok(again.body.data.last_sent_at, 'the next visit warns it was already sent');
    assert.equal(again.body.data.last_sent_count, 2);
  });

  it('leaves out the customers the office unticked', async () => {
    const ids = await book();
    const token = await login(h.server(), h.world().emails.corporate);
    const reply = await call(h.server(), 'POST', '/customers/email-all', {
      token,
      body: {
        branch_id: h.world().branches.kingston,
        subject: 'Hello',
        body: 'Hi {{first_name}}',
        exclude_customer_ids: [ids.harold],
      },
    });
    assert.equal(reply.status, 201, JSON.stringify(reply.body));
    assert.deepEqual(reply.body.data, { queued: 1, excluded: 1 });
    const rows = await db('message_log').where({ template_code: 'customer_email' });
    assert.deepEqual(rows.map((r) => r.customer_id), [ids.maggie]);
  });

  it('refuses a misspelt token rather than mailing a blank', async () => {
    await book();
    const token = await branchLogin();
    const reply = await call(h.server(), 'POST', '/customers/email-all', {
      token,
      body: { subject: 'Hi', body: 'Hi {{firstname}}' },
    });
    assert.equal(reply.status, 400);
    assert.match(reply.body.error.message, /\{\{firstname\}\}/);
    assert.equal((await db('message_log').where({ template_code: 'customer_email' })).length, 0);
  });

  it('makes corporate name the branch', async () => {
    await book();
    const token = await login(h.server(), h.world().emails.corporate);
    const reply = await call(h.server(), 'POST', '/customers/email-all', {
      token,
      body: { subject: 'Hi', body: 'Hi' },
    });
    assert.equal(reply.status, 400);
  });

  it('is not for a door-to-door rep', async () => {
    await book();
    const token = await login(h.server(), h.world().emails.sales);
    const reply = await call(h.server(), 'GET', '/customers/email-all', { token });
    assert.equal(reply.status, 403);
  });
});
