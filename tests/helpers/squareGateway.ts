import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';

/**
 * A stand-in for Square's REST API, answering in Square's own shapes —
 * including the error-with-a-payment-attached that a real decline produces.
 *
 * Behaviour is chosen by the nonce, the way Square's sandbox test values
 * work: `cnon:card-nonce-declined` is refused, anything else goes through.
 */

export const SQUARE_TOKEN = 'sq_test_suite_token';
export const SQUARE_LOCATION = 'LOC_TEST';
export const DECLINED_NONCE = 'cnon:card-nonce-declined';

export interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, any>;
}

/** A payment as Square's list and lookup return it. */
export type FakePayment = Record<string, any> & { id: string; status: string; created_at: string };

export interface FakeSquare {
  url: string;
  requests: RecordedRequest[];
  /** Every payment the location has, newest last: charges made through the API land here too. */
  payments: FakePayment[];
  /** Customers the Dashboard knows, for the customer search. */
  customers: { id: string; email_address?: string; phone_number?: string }[];
  /** A charge somebody made in the Square Dashboard, which the CRM never saw. */
  addPayment: (payment: Partial<FakePayment> & { amount: number }) => FakePayment;
  /** Clears the payments and customers between tests. */
  reset: () => void;
  close: () => Promise<void>;
}

const id = (prefix: string): string => `${prefix}${randomUUID().replace(/-/g, '').slice(0, 20)}`;

export async function startSquare(): Promise<FakeSquare> {
  const requests: RecordedRequest[] = [];
  const payments: FakePayment[] = [];
  const customers: FakeSquare['customers'] = [];
  /**
   * Square replays the original answer for a repeated idempotency key, and
   * refuses the key outright when the rest of the request has changed.
   */
  const seen = new Map<string, { status: number; payload: unknown; request: string }>();

  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const json = (status: number, payload: unknown): void => {
        const text = JSON.stringify(payload);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(text);
      };

      const body = raw ? (JSON.parse(raw) as Record<string, any>) : {};
      const [path = '', search = ''] = (req.url ?? '').split('?');
      const query = new URLSearchParams(search);
      requests.push({ method: req.method ?? '', path, body });

      if (req.headers.authorization !== `Bearer ${SQUARE_TOKEN}`) {
        return json(401, {
          errors: [{ category: 'AUTHENTICATION_ERROR', code: 'UNAUTHORIZED', detail: 'This request could not be authorized.' }],
        });
      }
      if (!req.headers['square-version']) {
        return json(400, { errors: [{ category: 'INVALID_REQUEST_ERROR', code: 'MISSING_VERSION' }] });
      }

      const { idempotency_key: _key, ...params } = body;
      const request = JSON.stringify(params);
      /** What Square answers for a key it has seen, or null for a new one. */
      const answered = (key: string): boolean => {
        const prior = seen.get(`${path}:${key}`);
        if (!prior) return false;
        if (prior.request !== request) {
          json(400, {
            errors: [
              {
                category: 'INVALID_REQUEST_ERROR',
                code: 'IDEMPOTENCY_KEY_REUSED',
                detail: `Different request parameters used for the same idempotency_key: ${key}.`,
              },
            ],
          });
        } else {
          json(prior.status, prior.payload);
        }
        return true;
      };
      const replay = (key: string, status: number, payload: unknown): void => {
        if (answered(key)) return;
        seen.set(`${path}:${key}`, { status, payload, request });
        return json(status, payload);
      };

      if (req.method === 'GET' && path.startsWith('/v2/locations/')) {
        const location = decodeURIComponent(path.slice('/v2/locations/'.length));
        if (location !== SQUARE_LOCATION) {
          return json(404, { errors: [{ category: 'INVALID_REQUEST_ERROR', code: 'NOT_FOUND', detail: 'Location not found.' }] });
        }
        return json(200, { location: { id: location, name: 'Kingston yard', currency: 'CAD', status: 'ACTIVE' } });
      }

      if (req.method === 'POST' && path === '/v2/customers') {
        return replay(body.idempotency_key, 200, {
          customer: { id: id('SQCUS'), given_name: body.given_name, family_name: body.family_name },
        });
      }

      if (req.method === 'POST' && path === '/v2/cards') {
        if (body.source_id === DECLINED_NONCE) {
          return json(400, { errors: [{ category: 'PAYMENT_METHOD_ERROR', code: 'CARD_DECLINED', detail: 'Authorization error: CARD_DECLINED' }] });
        }
        const cardId = `ccof:${id('')}`;
        return replay(body.idempotency_key, 200, {
          card: { id: cardId, card_brand: 'VISA', last_4: '1111', customer_id: body.card?.customer_id },
        });
      }

      if (req.method === 'POST' && path === '/v2/payments') {
        const paymentId = id('SQPAY');
        if (body.source_id === DECLINED_NONCE) {
          return replay(body.idempotency_key, 400, {
            errors: [{ category: 'PAYMENT_METHOD_ERROR', code: 'CARD_DECLINED', detail: 'Authorization error: CARD_DECLINED' }],
            payment: { id: paymentId, status: 'FAILED' },
          });
        }
        if (answered(body.idempotency_key)) return;
        const payment: FakePayment = {
          id: paymentId,
          status: 'COMPLETED',
          created_at: new Date().toISOString(),
          amount_money: body.amount_money,
          reference_id: body.reference_id,
          customer_id: body.customer_id,
          location_id: body.location_id,
          card_details: { card: { card_brand: 'VISA', last_4: '1111' }, entry_method: 'ON_FILE' },
          application_details: { square_product: 'EXTERNAL_API' },
        };
        payments.push(payment);
        return replay(body.idempotency_key, 200, { payment });
      }

      // Newest first, two to a page, so a test sees the cursor being followed.
      if (req.method === 'GET' && path === '/v2/payments') {
        const begin = query.get('begin_time') ?? '';
        const matching = payments
          .filter((p) => !begin || p.created_at >= begin)
          .filter((p) => !query.get('location_id') || !p.location_id || p.location_id === query.get('location_id'))
          .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
        const start = Number(query.get('cursor') ?? '0');
        const page = matching.slice(start, start + 2);
        const next = start + 2 < matching.length ? String(start + 2) : undefined;
        return json(200, { payments: page, ...(next ? { cursor: next } : {}) });
      }

      if (req.method === 'GET' && path.startsWith('/v2/payments/')) {
        const found = payments.find((p) => p.id === decodeURIComponent(path.slice('/v2/payments/'.length)));
        if (!found) {
          return json(404, { errors: [{ category: 'INVALID_REQUEST_ERROR', code: 'NOT_FOUND', detail: 'Payment not found.' }] });
        }
        return json(200, { payment: found });
      }

      if (req.method === 'POST' && path === '/v2/customers/search') {
        const filter = body.query?.filter ?? {};
        const email = filter.email_address?.exact?.toLowerCase();
        const phone = filter.phone_number?.fuzzy;
        const found = customers.filter(
          (c) =>
            (email && c.email_address?.toLowerCase() === email) ||
            (phone && (c.phone_number ?? '').replace(/\D/g, '').includes(phone)),
        );
        return json(200, found.length ? { customers: found } : {});
      }

      if (req.method === 'POST' && path === '/v2/refunds') {
        return replay(body.idempotency_key, 200, {
          refund: { id: id('SQREF'), status: 'PENDING', payment_id: body.payment_id },
        });
      }

      return json(404, { errors: [{ category: 'INVALID_REQUEST_ERROR', code: 'NOT_FOUND', detail: `No route ${path}` }] });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    payments,
    customers,
    addPayment: ({ amount, ...rest }) => {
      const payment: FakePayment = {
        id: id('SQPAY'),
        status: 'COMPLETED',
        created_at: new Date().toISOString(),
        amount_money: { amount, currency: 'CAD' },
        card_details: { card: { card_brand: 'MASTERCARD', last_4: '4444' }, entry_method: 'KEYED' },
        application_details: { square_product: 'VIRTUAL_TERMINAL' },
        receipt_url: 'https://squareup.com/receipt/preview/test',
        ...rest,
      };
      payments.push(payment);
      return payment;
    },
    reset: () => {
      payments.length = 0;
      customers.length = 0;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}
