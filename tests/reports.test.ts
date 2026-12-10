import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { db } from './helpers/database';
import { harness } from './helpers/harness';
import { makeContract, makeWorkOrder } from './helpers/fixtures';
import { call, login } from './helpers/server';

describe('the roll-up reports', () => {
  const h = harness();

  /** A branch with one signed contract, one paid bill and two visits. */
  async function trading() {
    const world = h.world();
    const contract = await makeContract(world.branches.kingston, world.users.operator);
    const token = await login(h.server(), world.emails.corporate);

    const invoice = await call(h.server(), 'POST', '/invoices', {
      token,
      body: {
        contract_id: contract.contract_id,
        billing_period_start: '2027-01-01',
        billing_period_end: '2027-01-31',
        amount_due: 300,
        due_date: '2027-01-15',
      },
    });
    await call(h.server(), 'POST', `/invoices/${invoice.body.data.id}/send`, { token });
    await call(h.server(), 'POST', `/invoices/${invoice.body.data.id}/payments`, {
      token,
      body: { amount: 120, method: 'cheque', status: 'succeeded' },
    });

    await makeWorkOrder(contract, world.branches.kingston, {
      assigned_user_id: world.users.operator,
      status: 'completed',
      completed_at: new Date(),
    });
    await makeWorkOrder(contract, world.branches.kingston, {
      assigned_user_id: world.users.operator,
      status: 'scheduled',
    });

    return { token, contract, invoiceId: invoice.body.data.id as string };
  }

  it('counts each branch once, with money as a string', async () => {
    const { token } = await trading();
    const reply = await call(h.server(), 'GET', '/reports/branch-summary', { token });

    assert.equal(reply.status, 200);
    const kingston = reply.body.data.find((r: { branch_name: string }) => r.branch_name === 'Kingston');
    assert.ok(kingston, 'every branch has a row, trading or not');
    // Money is a string the whole way through, never a float.
    assert.equal(typeof kingston.revenue.collected, 'string');
    assert.equal(kingston.revenue.collected, '120.00');
    assert.equal(kingston.revenue.invoiced, '300.00');
    assert.equal(kingston.revenue.outstanding, '180.00');
    assert.equal(kingston.contracts.active, 1);
  });

  it('counts only card-billed agreements as outstanding', async () => {
    const { token, contract, invoiceId } = await trading();
    for (const payment_type of ['e_transfer', 'cheque', 'cash', 'other'] as const) {
      await db('quotes').where({ id: contract.quote_id }).update({ payment_type });
      const summary = await call(h.server(), 'GET', '/reports/branch-summary', { token });
      const kingston = summary.body.data.find((r: { branch_name: string }) => r.branch_name === 'Kingston');
      assert.equal(kingston.revenue.outstanding, '0.00', `${payment_type} is paid by hand`);
      assert.equal(kingston.revenue.invoiced, '300.00', 'still invoiced');
      const list = await call(h.server(), 'GET', '/invoices?outstanding=true', { token });
      assert.ok(!list.body.data.some((i: { id: string }) => i.id === invoiceId), `${payment_type} is not listed as outstanding`);
    }

    await db('quotes').where({ id: contract.quote_id }).update({ payment_type: 'credit_card' });
    const summary = await call(h.server(), 'GET', '/reports/branch-summary', { token });
    const kingston = summary.body.data.find((r: { branch_name: string }) => r.branch_name === 'Kingston');
    assert.equal(kingston.revenue.outstanding, '180.00');
    const list = await call(h.server(), 'GET', '/invoices?outstanding=true', { token });
    assert.ok(list.body.data.some((i: { id: string }) => i.id === invoiceId));
  });

  it('counts an e-Transfer agreement as card billing once the customer signed autopay for a card', async () => {
    const { token, contract, invoiceId } = await trading();
    await db('quotes').where({ id: contract.quote_id }).update({ payment_type: 'e_transfer' });
    const outstanding = async () => {
      const list = await call(h.server(), 'GET', '/invoices?outstanding=true', { token });
      return list.body.data.some((i: { id: string }) => i.id === invoiceId);
    };
    assert.equal(await outstanding(), false, 'paid by hand: not chased');

    // She saved a card and signed a year of autopay: the nightly run charges
    // it, so the bill is outstanding on the card, whatever the box says.
    await db('contracts').where({ id: contract.contract_id }).update({
      payment_method_token: 'ccof:janice',
      payment_method_last4: '8633',
      autopay_signed_at: new Date(),
      autopay_signature_url: 'signatures/2026/11/autopay.png',
      autopay_terms: 'I authorize the branch to charge this card.',
      autopay_signer_name: 'Janice Palmer',
      autopay_expires_on: '2099-03-31',
    });
    assert.equal(await outstanding(), true);
    const read = await call(h.server(), 'GET', `/contracts/${contract.contract_id}`, { token });
    assert.equal(read.body.data.payment_type, 'e_transfer', 'the contract screen can say why it differs');

    await db('contracts').where({ id: contract.contract_id }).update({ autopay_expires_on: '2020-03-31' });
    assert.equal(await outstanding(), false, 'past the signed year, back to being paid by hand');
  });

  it('buckets revenue by the month it was billed for', async () => {
    const { token } = await trading();
    const reply = await call(h.server(), 'GET', '/reports/revenue', { token });

    assert.equal(reply.status, 200);
    const january = reply.body.data.find((r: { month: string }) => r.month.startsWith('2027-01'));
    assert.ok(january, 'the period it covers, not the day the money arrived');
    assert.equal(january.invoiced, '300.00');
    assert.equal(january.collected, '120.00');
  });

  it('scores operators on what they actually did', async () => {
    const { token } = await trading();
    const reply = await call(h.server(), 'GET', '/reports/operators', { token });

    assert.equal(reply.status, 200);
    const otto = reply.body.data.find((r: { name: string }) => r.name.startsWith('Otto'));
    assert.ok(otto);
    assert.equal(otto.completed, 1);
    assert.equal(otto.skipped, 0);
    // Nobody has rated the visit, so there is no average to invent.
    assert.equal(otto.average_rating, null);
  });

  it('is corporate work, and an operator is told where their own is', async () => {
    const world = h.world();
    const token = await login(h.server(), world.emails.operator);

    for (const path of ['/reports/branch-summary', '/reports/revenue', '/reports/operators']) {
      const reply = await call(h.server(), 'GET', path, { token });
      assert.equal(reply.status, 403, path);
    }
  });

  it('narrows to one branch when asked', async () => {
    const { token } = await trading();
    const world = h.world();

    const reply = await call(
      h.server(),
      'GET',
      `/reports/branch-summary?branch_id=${world.branches.halifax}`,
      { token },
    );

    assert.equal(reply.status, 200);
    assert.equal(reply.body.data.length, 1);
    assert.equal(reply.body.data[0].branch_name, 'Halifax');
  });

  it('leaves a voided invoice out of the money', async () => {
    const world = h.world();
    const contract = await makeContract(world.branches.kingston, world.users.operator);
    const token = await login(h.server(), world.emails.corporate);

    const invoice = await call(h.server(), 'POST', '/invoices', {
      token,
      body: {
        contract_id: contract.contract_id,
        billing_period_start: '2027-02-01',
        billing_period_end: '2027-02-28',
        amount_due: 500,
        due_date: '2027-02-15',
      },
    });
    await call(h.server(), 'POST', `/invoices/${invoice.body.data.id}/void`, { token });

    const reply = await call(h.server(), 'GET', '/reports/revenue', { token });
    const february = reply.body.data.find((r: { month: string }) => r.month.startsWith('2027-02'));
    // A bill nobody owes is not revenue, invoiced or otherwise.
    assert.ok(!february || february.invoiced === '0.00', JSON.stringify(february));

    assert.equal((await db('invoices').where({ status: 'void' })).length, 1);
  });
});
