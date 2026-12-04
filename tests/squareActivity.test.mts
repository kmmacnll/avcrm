/*
 * "Did this customer get charged?" answered from inside the CRM: what Square
 * says the customer paid, each charge marked booked here or not, and booking
 * one the CRM never heard about onto an invoice.
 *
 * Square comes from the environment, against the same stand-in the other
 * payment suites use. The stand-in pages its payment list two at a time, so
 * every lookup here also follows Square's cursor.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { SQUARE_LOCATION, SQUARE_TOKEN, startSquare } from './helpers/squareGateway';

const square = await startSquare();
process.env.SQUARE_API_BASE = square.url;
process.env.SQUARE_ENVIRONMENT = 'sandbox';
process.env.SQUARE_APPLICATION_ID = 'sandbox-sq0idb-suite';
process.env.SQUARE_LOCATION_ID = SQUARE_LOCATION;
process.env.SQUARE_ACCESS_TOKEN = SQUARE_TOKEN;

const { db, resetDatabase } = await import('./helpers/database');
const { buildWorld, makeContract, setTemplate } = await import('./helpers/fixtures');
const { call, login, startServer } = await import('./helpers/server');

const OK_NONCE = 'cnon:card-nonce-ok';
const SIGNATURE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

describe('Square payments on the customer page', () => {
  let server: Awaited<ReturnType<typeof startServer>>;
  let corporate: string;
  let world: Awaited<ReturnType<typeof buildWorld>>;

  before(async () => {
    server = await startServer();
  });

  after(async () => {
    await server.close();
    await square.close();
  });

  beforeEach(async () => {
    await resetDatabase();
    square.requests.length = 0;
    square.reset();
    world = await buildWorld();
    corporate = await login(server, world.emails.corporate);
    await setTemplate(
      'card_setup_request',
      'email',
      'Hi {{customer_first_name}}, add your card here: {{card_url}}',
      'Your card for {{address_line1}}',
    );
  });

  async function janice() {
    return makeContract(world.branches.kingston, world.users.operator, {
      first_name: 'Janice',
      email: 'janice@example.test',
      phone: '(306) 555-0144',
    });
  }

  async function sentInvoice(contractId: string, amount = 149.5, month = '01') {
    const created = await call(server, 'POST', '/invoices', {
      token: corporate,
      body: {
        contract_id: contractId,
        billing_period_start: `2027-${month}-01`,
        billing_period_end: `2027-${month}-28`,
        amount_due: amount,
        due_date: '2027-01-15',
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    await call(server, 'POST', `/invoices/${created.body.data.id}/send`, { token: corporate });
    return created.body.data.id as string;
  }

  async function cardOnFile(contractId: string, token = corporate) {
    const asked = await call(server, 'POST', '/card-setups', { token, body: { contract_id: contractId } });
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    const link = new URL(asked.body.data.url).pathname.split('/').pop() ?? '';
    const saved = await call(server, 'POST', `/portal/cards/${link}`, {
      body: { source_id: OK_NONCE, signer_name: 'Janice Bell', signature_png: SIGNATURE },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
  }

  async function branchToken(choice: string): Promise<string> {
    const reply = await call(server, 'POST', '/auth/sign-in', { body: { choice, password: '1234' } });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return reply.body.data.token as string;
  }

  it('lists what Square charged the customer, booked here or not, and nobody else’s', async () => {
    const contract = await janice();
    await cardOnFile(contract.contract_id);
    const invoiceId = await sentInvoice(contract.contract_id);
    const charged = await call(server, 'POST', `/invoices/${invoiceId}/charge`, { token: corporate });
    assert.equal(charged.status, 200, JSON.stringify(charged.body));

    // Someone charged her again from the Square Dashboard under a customer
    // record they made there, with her email on it.
    square.customers.push({ id: 'SQCUS_DASHBOARD_JANICE', email_address: 'Janice@Example.test' });
    const dashboard = square.addPayment({ amount: 5000, customer_id: 'SQCUS_DASHBOARD_JANICE', note: 'Extra push-back' });
    // A Point of Sale charge with only her phone number on the customer.
    square.customers.push({ id: 'SQCUS_POS_JANICE', phone_number: '+13065550144' });
    const pos = square.addPayment({
      amount: 2500,
      customer_id: 'SQCUS_POS_JANICE',
      application_details: { square_product: 'SQUARE_POS' },
    });
    // Somebody else entirely.
    square.addPayment({ amount: 9900, customer_id: 'SQCUS_SOMEONE_ELSE' });
    square.addPayment({ amount: 1200, buyer_email_address: 'other@example.test' });

    const reply = await call(server, 'GET', `/customers/${contract.customer_id}/square-payments`, { token: corporate });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    const activity = reply.body.data;
    assert.equal(activity.connected, true);
    assert.equal(activity.truncated, false);
    assert.equal(
      square.requests.filter((r) => r.method === 'GET' && r.path === '/v2/payments').length,
      3,
      'five payments, two to a page: every page read',
    );

    const byId = new Map<string, any>(activity.payments.map((p: any) => [p.square_payment_id, p]));
    assert.equal(byId.size, 3, 'hers, and only hers');

    const fromCrm = activity.payments.find((p: any) => p.booked);
    assert.ok(fromCrm, 'the charge the CRM made is there');
    assert.equal(fromCrm.amount, '149.50');
    assert.equal(fromCrm.booked.invoice_id, invoiceId);
    assert.equal(fromCrm.source, 'Avalanche CRM');

    const keyed = byId.get(dashboard.id);
    assert.equal(keyed.booked, null, 'never booked here');
    assert.equal(keyed.amount, '50.00');
    assert.equal(keyed.status, 'completed');
    assert.equal(keyed.matched_by, 'square_customer');
    assert.equal(keyed.source, 'Square Dashboard (virtual terminal)');
    assert.deepEqual(keyed.card, { brand: 'mastercard', last4: '4444' });
    assert.equal(keyed.note, 'Extra push-back');

    assert.equal(byId.get(pos.id).source, 'Square Point of Sale');

    // Nothing owing, so there is nothing to book against.
    assert.deepEqual(activity.open_invoices, []);
  });

  it('books a Dashboard charge onto an invoice, with Square’s amount and date', async () => {
    const contract = await janice();
    const invoiceId = await sentInvoice(contract.contract_id, 120);
    const chargedAt = '2026-11-28T15:04:05.000Z';
    square.customers.push({ id: 'SQCUS_DASHBOARD_JANICE', email_address: 'janice@example.test' });
    const dashboard = square.addPayment({
      amount: 12000,
      customer_id: 'SQCUS_DASHBOARD_JANICE',
      created_at: chargedAt,
    });

    const listed = await call(server, 'GET', `/customers/${contract.customer_id}/square-payments?days=365`, {
      token: corporate,
    });
    assert.equal(listed.body.data.open_invoices.length, 1);
    assert.equal(listed.body.data.open_invoices[0].outstanding, '120.00');

    const booked = await call(server, 'POST', `/customers/${contract.customer_id}/square-payments/${dashboard.id}/book`, {
      token: corporate,
      body: { invoice_id: invoiceId },
    });
    assert.equal(booked.status, 201, JSON.stringify(booked.body));
    assert.equal(booked.body.data.status, 'paid');

    const row = await db('payments').where({ provider_transaction_id: dashboard.id }).first();
    assert.ok(row?.processed_at, 'booked');
    assert.equal(row.provider, 'square', 'so a refund in Square reconciles here by webhook');
    assert.equal(row.amount, '120.00');
    assert.equal(row.method, 'online', 'keyed in, not the saved card');
    assert.equal(new Date(row.processed_at).toISOString(), chargedAt, 'in the month it was charged');

    const again = await call(server, 'GET', `/customers/${contract.customer_id}/square-payments?days=365`, {
      token: corporate,
    });
    assert.equal(again.body.data.payments[0].booked.invoice_id, invoiceId);

    const twice = await call(server, 'POST', `/customers/${contract.customer_id}/square-payments/${dashboard.id}/book`, {
      token: corporate,
      body: { invoice_id: invoiceId },
    });
    assert.equal(twice.status, 409);
    assert.equal(await db('payments').where({ provider_transaction_id: dashboard.id }).count('* as n').first().then((r: any) => Number(r.n)), 1);
  });

  it('books only what Square says: net of refunds, completed, and this customer’s', async () => {
    const contract = await janice();
    const invoiceId = await sentInvoice(contract.contract_id, 200);
    square.customers.push({ id: 'SQCUS_J', email_address: 'janice@example.test' });

    const partlyRefunded = square.addPayment({
      amount: 10000,
      refunded_money: { amount: 2500, currency: 'CAD' },
      customer_id: 'SQCUS_J',
    });
    const declined = square.addPayment({ amount: 5000, status: 'FAILED', customer_id: 'SQCUS_J' });
    const someoneElse = square.addPayment({ amount: 5000, customer_id: 'SQCUS_SOMEONE_ELSE' });
    const other = await makeContract(world.branches.kingston, world.users.operator, { email: 'other@example.test' });
    const otherInvoice = await sentInvoice(other.contract_id);

    const book = (paymentId: string, invoice = invoiceId) =>
      call(server, 'POST', `/customers/${contract.customer_id}/square-payments/${paymentId}/book`, {
        token: corporate,
        body: { invoice_id: invoice },
      });

    assert.equal((await book(declined.id)).status, 409, 'a decline moved no money');
    assert.equal((await book(someoneElse.id)).status, 409, 'not hers at Square');
    assert.equal((await book(partlyRefunded.id, otherInvoice)).status, 404, 'not her invoice');
    assert.equal((await book('SQPAY_NOT_A_REAL_ONE')).status, 404);

    const ok = await book(partlyRefunded.id);
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.data.amount_paid, '75.00', 'what she actually paid, after the refund');
  });

  it('lets a branch check and book its own customers’ charges, and nobody else’s', async () => {
    const contract = await janice();
    const invoiceId = await sentInvoice(contract.contract_id);
    square.customers.push({ id: 'SQCUS_J', email_address: 'janice@example.test' });
    const dashboard = square.addPayment({ amount: 14950, customer_id: 'SQCUS_J' });

    const regina = await branchToken('Regina');
    const elsewhere = await call(server, 'GET', `/customers/${contract.customer_id}/square-payments`, { token: regina });
    assert.equal(elsewhere.status, 404, 'another branch’s customer');
    const elsewhereBook = await call(server, 'POST', `/customers/${contract.customer_id}/square-payments/${dashboard.id}/book`, {
      token: regina,
      body: { invoice_id: invoiceId },
    });
    assert.equal(elsewhereBook.status, 404, 'nor book onto them');

    const operator = await login(server, world.emails.operator);
    const crew = await call(server, 'GET', `/customers/${contract.customer_id}/square-payments`, { token: operator });
    assert.equal(crew.status, 403, 'crews have no business with payments');

    const kingston = await branchToken('Kingston');
    const seen = await call(server, 'GET', `/customers/${contract.customer_id}/square-payments`, { token: kingston });
    assert.equal(seen.status, 200, JSON.stringify(seen.body));
    assert.equal(seen.body.data.payments.length, 1);

    const booking = await call(server, 'POST', `/customers/${contract.customer_id}/square-payments/${dashboard.id}/book`, {
      token: kingston,
      body: { invoice_id: invoiceId },
    });
    assert.equal(booking.status, 201, JSON.stringify(booking.body));
    assert.equal(booking.body.data.status, 'paid');
    const audit = await db('audit_log').where({ action: 'payment.recorded' }).orderBy('created_at', 'desc').first();
    assert.ok(audit?.user_id, 'the books show which sign-in booked it');
  });

  it('says why an invoice was not charged, and lets a branch charge its own', async () => {
    const contract = await janice();
    const invoiceId = await sentInvoice(contract.contract_id, 149.5);
    const kingston = await branchToken('Kingston');

    // No card yet: the nightly run skips it, and now the screen says why.
    const noCard = await call(server, 'GET', `/invoices/${invoiceId}/charge-status`, { token: kingston });
    assert.equal(noCard.status, 200, JSON.stringify(noCard.body));
    assert.equal(noCard.body.data.can_charge, false);
    assert.match(noCard.body.data.reason, /no card on file/);
    const refused = await call(server, 'POST', `/invoices/${invoiceId}/charge`, { token: kingston });
    assert.equal(refused.status, 400);

    await cardOnFile(contract.contract_id, kingston);
    const ready = await call(server, 'GET', `/invoices/${invoiceId}/charge-status`, { token: kingston });
    assert.equal(ready.body.data.can_charge, true, JSON.stringify(ready.body));
    assert.equal(ready.body.data.reason, null);
    assert.equal(ready.body.data.outstanding, '149.50');
    assert.deepEqual(ready.body.data.card, { brand: 'visa', last4: '1111' });

    // Another branch can neither see nor charge it.
    const regina = await branchToken('Regina');
    assert.equal((await call(server, 'GET', `/invoices/${invoiceId}/charge-status`, { token: regina })).status, 404);
    assert.equal((await call(server, 'POST', `/invoices/${invoiceId}/charge`, { token: regina })).status, 404);
    const operator = await login(server, world.emails.operator);
    assert.equal((await call(server, 'POST', `/invoices/${invoiceId}/charge`, { token: operator })).status, 403);

    const charged = await call(server, 'POST', `/invoices/${invoiceId}/charge`, { token: kingston });
    assert.equal(charged.status, 200, JSON.stringify(charged.body));
    assert.equal(charged.body.data.status, 'paid');
    assert.equal(
      square.requests.filter((r) => r.method === 'POST' && r.path === '/v2/payments').length,
      1,
      'one charge at Square',
    );

    const settled = await call(server, 'GET', `/invoices/${invoiceId}/charge-status`, { token: kingston });
    assert.equal(settled.body.data.can_charge, false);
    assert.equal(settled.body.data.outstanding, '0.00');

    // And autopay past its year is named, not silently skipped.
    const second = await sentInvoice(contract.contract_id, 80, '02');
    await db('contracts').where({ id: contract.contract_id }).update({ autopay_expires_on: '2025-01-01' });
    const lapsed = await call(server, 'GET', `/invoices/${second}/charge-status`, { token: kingston });
    assert.equal(lapsed.body.data.can_charge, false);
    assert.match(lapsed.body.data.reason, /autopay authorization ended on 2025-01-01/);
  });

  it('lets a branch send a customer a link to replace the card already on file', async () => {
    const contract = await janice();
    const kingston = await branchToken('Kingston');
    await cardOnFile(contract.contract_id, kingston);
    const first = await db('contracts').where({ id: contract.contract_id }).first();
    assert.ok(first?.payment_method_token);

    // A second link, with a card already saved: the new one replaces it.
    square.requests.length = 0;
    await cardOnFile(contract.contract_id, kingston);
    const second = await db('contracts').where({ id: contract.contract_id }).first();
    assert.ok(second);
    assert.notEqual(second.payment_method_token, first.payment_method_token, 'the new card is the one on file');
    assert.ok(square.requests.some((r) => r.path === '/v2/cards'), 'saved at Square, not just here');
  });
});
