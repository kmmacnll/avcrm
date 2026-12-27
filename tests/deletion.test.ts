import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { db } from './helpers/database';
import { makeContract, makeCustomer, makeQuote, makeWorkOrder } from './helpers/fixtures';
import { harness } from './helpers/harness';
import { call, login } from './helpers/server';

describe('deleting records and everything beneath them', () => {
  const h = harness();

  /** A signed customer with a sent invoice, a payment on it, and a visit. */
  async function paperwork() {
    const world = h.world();
    const corporate = await login(h.server(), world.emails.corporate);
    const contract = await makeContract(world.branches.kingston, world.users.operator);
    const workOrder = await makeWorkOrder(contract, world.branches.kingston);

    const invoice = await call(h.server(), 'POST', '/invoices', {
      token: corporate,
      body: {
        contract_id: contract.contract_id,
        billing_period_start: '2027-01-01',
        billing_period_end: '2027-01-31',
        amount_due: 100,
        due_date: '2027-01-15',
      },
    });
    assert.equal(invoice.status, 201, JSON.stringify(invoice.body));
    const invoiceId = invoice.body.data.id as string;
    await call(h.server(), 'POST', `/invoices/${invoiceId}/send`, { token: corporate });
    const paid = await call(h.server(), 'POST', `/invoices/${invoiceId}/payments`, {
      token: corporate,
      body: { amount: 40, method: 'cash' },
    });
    assert.equal(paid.status, 201, JSON.stringify(paid.body));

    return { world, corporate, contract, workOrder, invoiceId };
  }

  /**
   * The same customer, but one who signed from the link they were emailed:
   * the invitation is kept as completed, and names the contract it produced.
   */
  async function signedFromTheEmail() {
    const signed = await paperwork();
    const { world, contract } = signed;
    const [invitation] = await db('signing_requests')
      .insert({
        quote_id: contract.quote_id,
        customer_id: contract.customer_id,
        branch_id: world.branches.kingston,
        contract_id: contract.contract_id,
        sent_to: 'harold@example.test',
        status: 'completed',
        completed_at: new Date(),
        expires_at: new Date(Date.now() + 86_400_000),
      })
      .returning('id');
    return { ...signed, invitationId: invitation!.id as string };
  }

  /** The branch's own shared sign-in, which is what a branch office uses. */
  async function branchSignIn(): Promise<string> {
    const signedIn = await call(h.server(), 'POST', '/auth/sign-in', {
      body: { choice: 'Kingston', password: '1234' },
    });
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
    return signedIn.body.data.token as string;
  }

  it('deletes a signed customer with every contract, invoice, payment and visit under them', async () => {
    const { corporate, contract, workOrder, invoiceId } = await paperwork();

    const reply = await call(h.server(), 'DELETE', `/customers/${contract.customer_id}?confirm=DELETE`, { token: corporate });
    assert.equal(reply.status, 204, JSON.stringify(reply.body));

    assert.equal(await db('customers').where({ id: contract.customer_id }).first(), undefined);
    assert.equal(await db('contracts').where({ id: contract.contract_id }).first(), undefined);
    assert.equal(await db('invoices').where({ id: invoiceId }).first(), undefined);
    assert.equal((await db('payments').where({ invoice_id: invoiceId })).length, 0);
    assert.equal(await db('work_orders').where({ id: workOrder }).first(), undefined);
    assert.equal(await db('properties').where({ id: contract.property_id }).first(), undefined);

    const audit = await db('audit_log').where({ action: 'customer.deleted', entity_id: contract.customer_id }).first();
    assert.ok(audit, 'the delete itself is on the record');
  });

  it('refuses a sales rep a signed customer, and leaves everything in place', async () => {
    const { world, contract, invoiceId } = await paperwork();
    const sales = await login(h.server(), world.emails.sales);

    const reply = await call(h.server(), 'DELETE', `/customers/${contract.customer_id}?confirm=DELETE`, { token: sales });
    assert.equal(reply.status, 403);
    assert.ok(await db('invoices').where({ id: invoiceId }).first());
  });

  it('lets a branch’s own sign-in delete a signed customer in its branch', async () => {
    const { contract, invoiceId } = await paperwork();
    const branch = await branchSignIn();

    const reply = await call(h.server(), 'DELETE', `/customers/${contract.customer_id}?confirm=DELETE`, { token: branch });
    assert.equal(reply.status, 204, JSON.stringify(reply.body));
    assert.equal(await db('invoices').where({ id: invoiceId }).first(), undefined);
    const audit = await db('audit_log').where({ action: 'customer.deleted', entity_id: contract.customer_id }).first();
    assert.ok(audit, 'who did it is on the record');
  });

  it('deletes a customer who signed from the emailed link, for a branch’s own sign-in too', async () => {
    const { contract, invoiceId, invitationId } = await signedFromTheEmail();
    const branch = await branchSignIn();

    const reply = await call(h.server(), 'DELETE', `/customers/${contract.customer_id}?confirm=DELETE`, { token: branch });
    assert.equal(reply.status, 204, JSON.stringify(reply.body));

    assert.equal(await db('customers').where({ id: contract.customer_id }).first(), undefined);
    assert.equal(await db('contracts').where({ id: contract.contract_id }).first(), undefined);
    assert.equal(await db('invoices').where({ id: invoiceId }).first(), undefined);
    assert.equal(await db('signing_requests').where({ id: invitationId }).first(), undefined);
  });

  it('deletes the address or the quote of a customer who signed from the emailed link', async () => {
    for (const record of ['properties', 'quotes'] as const) {
      const { corporate, contract } = await signedFromTheEmail();
      const id = record === 'properties' ? contract.property_id : contract.quote_id;

      const reply = await call(h.server(), 'DELETE', `/${record}/${id}`, { token: corporate });
      assert.equal(reply.status, 204, `${record}: ${JSON.stringify(reply.body)}`);

      assert.equal(await db(record).where({ id }).first(), undefined, record);
      assert.equal(await db('contracts').where({ id: contract.contract_id }).first(), undefined, record);
      assert.ok(await db('customers').where({ id: contract.customer_id }).first(), `${record}: the customer stays`);
    }
  });

  it('deletes nobody without DELETE typed to confirm', async () => {
    const { corporate, contract } = await paperwork();
    for (const query of ['', '?confirm=delete', '?confirm=yes']) {
      const reply = await call(h.server(), 'DELETE', `/customers/${contract.customer_id}${query}`, { token: corporate });
      assert.equal(reply.status, 400, query);
    }
    assert.ok(await db('customers').where({ id: contract.customer_id }).first());
  });

  it('lets a sales rep delete a lead and a presented quote', async () => {
    const world = h.world();
    const sales = await login(h.server(), world.emails.sales);
    const lead = await makeCustomer(world.branches.kingston, world.users.sales);
    const quote = await makeQuote(lead.property_id, world.users.sales, { status: 'presented' });

    const quoteReply = await call(h.server(), 'DELETE', `/quotes/${quote}`, { token: sales });
    assert.equal(quoteReply.status, 204, JSON.stringify(quoteReply.body));
    const customerReply = await call(h.server(), 'DELETE', `/customers/${lead.customer_id}?confirm=DELETE`, { token: sales });
    assert.equal(customerReply.status, 204, JSON.stringify(customerReply.body));
  });

  it('deletes a contract with its invoices, and puts the quote back so it can be signed again', async () => {
    const { corporate, contract, invoiceId } = await paperwork();

    const reply = await call(h.server(), 'DELETE', `/contracts/${contract.contract_id}`, { token: corporate });
    assert.equal(reply.status, 204, JSON.stringify(reply.body));

    assert.equal(await db('contracts').where({ id: contract.contract_id }).first(), undefined);
    assert.equal(await db('invoices').where({ id: invoiceId }).first(), undefined);
    const quote = await db('quotes').where({ id: contract.quote_id }).first();
    assert.equal(quote?.status, 'presented');
    assert.ok(await db('customers').where({ id: contract.customer_id }).first(), 'the customer stays');
  });

  it('closes the emailed link that a deleted contract was signed from', async () => {
    const { corporate, contract, invitationId } = await signedFromTheEmail();

    const reply = await call(h.server(), 'DELETE', `/contracts/${contract.contract_id}`, { token: corporate });
    assert.equal(reply.status, 204, JSON.stringify(reply.body));

    assert.equal((await db('quotes').where({ id: contract.quote_id }).first())?.status, 'presented');
    // Not "completed", which would say it is signed, and not live again
    // either: a new link is sent to sign it again.
    const invitation = await db('signing_requests').where({ id: invitationId }).first();
    assert.equal(invitation?.status, 'cancelled');
    assert.equal(invitation?.contract_id, null);
  });

  it('deletes an invoice and its payments, corporate only', async () => {
    const { world, corporate, invoiceId } = await paperwork();
    const sales = await login(h.server(), world.emails.sales);

    assert.equal((await call(h.server(), 'DELETE', `/invoices/${invoiceId}`, { token: sales })).status, 403);
    const reply = await call(h.server(), 'DELETE', `/invoices/${invoiceId}`, { token: corporate });
    assert.equal(reply.status, 204, JSON.stringify(reply.body));
    assert.equal((await db('payments').where({ invoice_id: invoiceId })).length, 0);
  });

  it('deletes a visit, but not for the operator doing it', async () => {
    const { world, corporate, workOrder } = await paperwork();
    const operator = await login(h.server(), world.emails.operator);

    assert.equal((await call(h.server(), 'DELETE', `/work-orders/${workOrder}`, { token: operator })).status, 403);
    const reply = await call(h.server(), 'DELETE', `/work-orders/${workOrder}`, { token: corporate });
    assert.equal(reply.status, 204, JSON.stringify(reply.body));
    assert.equal(await db('work_orders').where({ id: workOrder }).first(), undefined);
  });

  it('deletes a staff account, unassigning their visits, but never your own', async () => {
    const { world, corporate, workOrder } = await paperwork();
    await db('work_orders').where({ id: workOrder }).update({ assigned_user_id: world.users.operator });

    const self = await call(h.server(), 'DELETE', `/users/${world.users.corporate}`, { token: corporate });
    assert.equal(self.status, 400);

    const reply = await call(h.server(), 'DELETE', `/users/${world.users.operator}`, { token: corporate });
    assert.equal(reply.status, 204, JSON.stringify(reply.body));
    assert.equal(await db('users').where({ id: world.users.operator }).first(), undefined);
    const order = await db('work_orders').where({ id: workOrder }).first();
    assert.equal(order?.assigned_user_id, null);
  });
});
