/**
 * Tests for the framework-agnostic x402 payment gate: the three outcomes
 * (payment-required / paid / invalid) with a mocked facilitator, header
 * encode/decode, and the accepts-matching by (scheme, network). `node --test`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    runPaymentGate, decodePaymentHeader, encodePaymentResponse, PAYMENT_RESPONSE_HEADER,
    MERCHANT_ACTION_REASONS as MERCHANT_ACTION_REASONS_FROM_PAYMENT_GATE,
} from '../src/paymentGate.js';
import { MERCHANT_ACTION_REASONS } from '../src/index.js';
import { buildPaymentRequirements } from '../src/paymentRequirements.js';

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const reqs = buildPaymentRequirements({
    network: 'eip155:8453',
    asset: USDC,
    amount: '10000',
    payTo: '0xMerchant',
});

/**
 * Base64-encode a PaymentPayload as the X-PAYMENT header value.
 * @param payload
 */
function payHeader(payload) {
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

/**
 * Build a plain object from the facilitator's snake_case field names (`available_usd`, …) —
 * sidesteps the house camelCase lint rule, which the wire's own names can't follow.
 * @param entries
 */
function usdFields(entries) {
    return Object.fromEntries(entries);
}

/** A payment payload matching the requirements' scheme+network. */
const validPayload = {
    x402Version: 2,
    scheme: 'exact',
    network: 'eip155:8453',
    payload: {
        signature: '0xsig',
        authorization: {}
    }
};

test('no X-PAYMENT header → payment-required (402 + accepts body)', async () => {
    const res = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: undefined,
        accepts: [reqs],
        facilitator: {}
    });
    assert.equal(res.outcome, 'payment-required');
    assert.equal(res.status, 402);
    assert.equal(res.body.x402Version, 2);
    assert.deepEqual(res.body.accepts, [reqs]);
});

test('empty header → payment-required', async () => {
    const res = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: '',
        accepts: [reqs],
        facilitator: {}
    });
    assert.equal(res.outcome, 'payment-required');
});

test('valid payment → verify + settle → paid (200 + X-PAYMENT-RESPONSE)', async () => {
    const calls = [];
    const facilitator = {
        verify: async (a) => {
            calls.push(['verify', a]); return {
                isValid: true,
                payer: '0xBuyer'
            };
        },
        settle: async (a) => {
            calls.push(['settle', a]); return {
                success: true,
                payer: '0xBuyer',
                transaction: '0xtx',
                network: 'eip155:8453'
            };
        },
    };
    const res = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: payHeader(validPayload),
        accepts: [reqs],
        facilitator
    });
    assert.equal(res.outcome, 'paid');
    assert.equal(res.status, 200);
    assert.equal(res.payer, '0xBuyer');
    assert.equal(res.settlement.transaction, '0xtx');
    // X-PAYMENT-RESPONSE header carries the settlement (base64)
    const decoded = JSON.parse(Buffer.from(res.headers[PAYMENT_RESPONSE_HEADER], 'base64').toString('utf8'));
    assert.equal(decoded.transaction, '0xtx');
    // both facilitator calls used the matched requirements + payload
    assert.equal(calls[0][0], 'verify');
    assert.equal(calls[1][0], 'settle');
    assert.deepEqual(calls[0][1].paymentRequirements, reqs);
});

test('verify rejects → invalid (402, reason surfaced)', async () => {
    const facilitator = {
        verify: async () => ({
            isValid: false,
            invalidReason: 'insufficient_funds'
        }),
        settle: async () => { throw new Error('settle must NOT be called when verify fails'); },
    };
    const res = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: payHeader(validPayload),
        accepts: [reqs],
        facilitator
    });
    assert.equal(res.outcome, 'invalid');
    assert.equal(res.status, 402);
    assert.equal(res.reason, 'insufficient_funds');
    assert.equal(res.body.error, 'insufficient_funds');
});

test('verify ok but settle fails → invalid (settlement_failed)', async () => {
    const facilitator = {
        verify: async () => ({
            isValid: true,
            payer: '0xBuyer'
        }),
        settle: async () => ({
            success: false,
            errorReason: 'broadcast_rejected'
        }),
    };
    const res = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: payHeader(validPayload),
        accepts: [reqs],
        facilitator
    });
    assert.equal(res.outcome, 'invalid');
    assert.equal(res.reason, 'broadcast_rejected');
});

test('settle fails with NO errorReason → falls back to the spec code', async () => {
    const facilitator = {
        verify: async () => ({
            isValid: true,
            payer: '0xBuyer'
        }),
        // A facilitator that omits errorReason entirely (spec marks it Optional).
        settle: async () => ({ success: false }),
    };
    const res = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: payHeader(validPayload),
        accepts: [reqs],
        facilitator
    });
    assert.equal(res.outcome, 'invalid');
    // The fallback must be a code from x402 v2 §9, not an invented one — a merchant
    // branching on this string should never meet a non-standard value from us.
    assert.equal(res.reason, 'invalid_transaction_state');
});

test('settle:false → verify-only advisory paid (no settle call)', async () => {
    let settleCalled = false;
    const facilitator = {
        verify: async () => ({
            isValid: true,
            payer: '0xBuyer'
        }),
        settle: async () => { settleCalled = true; return {}; },
    };
    const res = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: payHeader(validPayload),
        accepts: [reqs],
        facilitator,
        settle: false
    });
    assert.equal(res.outcome, 'paid');
    assert.equal(res.payer, '0xBuyer');
    assert.equal(settleCalled, false);
});

test('accepts-matching: picks the requirement whose scheme+network matches the payload', async () => {
    const solReqs = buildPaymentRequirements({
        network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
        asset: 'MINT',
        amount: '1',
        payTo: 'sol'
    });
    let seen;
    const facilitator = {
        verify: async (a) => {
            seen = a.paymentRequirements; return {
                isValid: true,
                payer: 'p'
            };
        },
        settle: async () => ({ success: true }),
    };
    // payload is EVM → must match the EVM requirement, not the Solana one
    await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: payHeader(validPayload),
        accepts: [solReqs, reqs],
        facilitator
    });
    assert.equal(seen.network, 'eip155:8453');
});

test('malformed base64 header → treated as no payment (payment-required)', async () => {
    const res = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: '!!!not-base64-json!!!',
        accepts: [reqs],
        facilitator: {}
    });
    assert.equal(res.outcome, 'payment-required');
});

test('decode/encode header round-trip', () => {
    assert.equal(decodePaymentHeader(payHeader(validPayload)).scheme, 'exact');
    assert.equal(decodePaymentHeader(undefined), null);
    const enc = encodePaymentResponse({
        success: true,
        transaction: '0xtx'
    });
    assert.equal(JSON.parse(Buffer.from(enc, 'base64').toString('utf8')).transaction, '0xtx');
});

test('MERCHANT_ACTION_REASONS is exported and frozen', () => {
    assert.deepEqual(MERCHANT_ACTION_REASONS, [
        'insufficient_crypto_balance',
        'crypto_balance_unavailable',
        'testnet_daily_limit_reached',
        'settlement_in_progress',
        'price_unavailable',
    ]);
    assert.ok(Object.isFrozen(MERCHANT_ACTION_REASONS));
    assert.equal(
        MERCHANT_ACTION_REASONS,
        MERCHANT_ACTION_REASONS_FROM_PAYMENT_GATE,
        'the package root re-exports the same frozen array, not a copy'
    );
});

test('insufficient_crypto_balance on verify → merchantAction + detail with available/held/minimum', async () => {
    const facilitator = {
        verify: async () => ({
            isValid: false,
            invalidReason: 'insufficient_crypto_balance',
            invalidDetailMessage: 'top up your Crypto Balance',
            ...usdFields([['available_usd', '0.40'], ['held_usd', '0.10'], ['minimum_fee_usd', '0.50']]),
        }),
        settle: async () => { throw new Error('settle must NOT be called when verify fails'); },
    };
    const res = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: payHeader(validPayload),
        accepts: [reqs],
        facilitator
    });
    assert.equal(res.outcome, 'invalid');
    assert.equal(res.reason, 'insufficient_crypto_balance');
    assert.equal(res.merchantAction, true);
    assert.deepEqual(res.detail, {
        message: 'top up your Crypto Balance',
        ...usdFields([['available_usd', '0.40'], ['held_usd', '0.10'], ['minimum_fee_usd', '0.50']]),
    });
});

test('the 402 body for insufficient_crypto_balance never carries detail, message or an amount', async () => {
    const facilitator = {
        verify: async () => ({
            isValid: false,
            invalidReason: 'insufficient_crypto_balance',
            invalidDetailMessage: 'top up your Crypto Balance',
            ...usdFields([['available_usd', '0.40'], ['held_usd', '0.10'], ['minimum_fee_usd', '0.50']]),
        }),
        settle: async () => { throw new Error('settle must NOT be called when verify fails'); },
    };
    const res = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: payHeader(validPayload),
        accepts: [reqs],
        facilitator
    });
    assert.deepEqual(res.body, {
        x402Version: 2,
        resource: { url: 'https://api.example.test/premium' },
        accepts: [reqs],
        error: 'insufficient_crypto_balance',
    });
});

test('insufficient_crypto_balance on settle → merchantAction + detail with fee_usd', async () => {
    const facilitator = {
        verify: async () => ({
            isValid: true,
            payer: '0xBuyer'
        }),
        settle: async () => ({
            success: false,
            errorReason: 'insufficient_crypto_balance',
            errorMessage: 'top up your Crypto Balance',
            ...usdFields([['fee_usd', '0.50']]),
        }),
    };
    const res = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: payHeader(validPayload),
        accepts: [reqs],
        facilitator
    });
    assert.equal(res.outcome, 'invalid');
    assert.equal(res.reason, 'insufficient_crypto_balance');
    assert.equal(res.merchantAction, true);
    assert.deepEqual(res.detail, {
        message: 'top up your Crypto Balance',
        ...usdFields([['fee_usd', '0.50']]),
    });
});

test('testnet_daily_limit_reached on settle → merchantAction + detail with limit', async () => {
    const facilitator = {
        verify: async () => ({
            isValid: true,
            payer: '0xBuyer'
        }),
        settle: async () => ({
            success: false,
            errorReason: 'testnet_daily_limit_reached',
            errorMessage: 'the free testnet daily limit was reached',
            limit: 100,
        }),
    };
    const res = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: payHeader(validPayload),
        accepts: [reqs],
        facilitator
    });
    assert.equal(res.merchantAction, true);
    assert.deepEqual(res.detail, {
        message: 'the free testnet daily limit was reached',
        limit: 100,
    });
});

const MERCHANT_REASON_MESSAGES = Object.fromEntries([
    ['insufficient_crypto_balance', 'top up your Crypto Balance'],
    ['crypto_balance_unavailable', 'the balance service could not be reached'],
    ['testnet_daily_limit_reached', 'the free testnet daily limit was reached'],
    ['settlement_in_progress', 'this payment is already being settled'],
    ['price_unavailable', 'no recent USD price for this network\'s coin'],
]);

for (const reason of MERCHANT_ACTION_REASONS) {
    test(`${reason} on verify → merchantAction: true`, async () => {
        const facilitator = {
            verify: async () => ({
                isValid: false,
                invalidReason: reason,
                invalidDetailMessage: MERCHANT_REASON_MESSAGES[reason],
            }),
            settle: async () => { throw new Error('settle must NOT be called when verify fails'); },
        };
        const res = await runPaymentGate({
            resource: { url: 'https://api.example.test/premium' },
            paymentHeader: payHeader(validPayload),
            accepts: [reqs],
            facilitator
        });
        assert.equal(res.reason, reason);
        assert.equal(res.merchantAction, true);
        assert.deepEqual(res.detail, { message: MERCHANT_REASON_MESSAGES[reason] });
    });

    test(`${reason} on settle → merchantAction: true`, async () => {
        const facilitator = {
            verify: async () => ({
                isValid: true,
                payer: '0xBuyer'
            }),
            settle: async () => ({
                success: false,
                errorReason: reason,
                errorMessage: MERCHANT_REASON_MESSAGES[reason],
            }),
        };
        const res = await runPaymentGate({
            resource: { url: 'https://api.example.test/premium' },
            paymentHeader: payHeader(validPayload),
            accepts: [reqs],
            facilitator
        });
        assert.equal(res.reason, reason);
        assert.equal(res.merchantAction, true);
        assert.deepEqual(res.detail, { message: MERCHANT_REASON_MESSAGES[reason] });
    });
}

test('sanctioned_address on verify → merchantAction: false (concerns the payment, not the merchant)', async () => {
    const facilitator = {
        verify: async () => ({
            isValid: false,
            invalidReason: 'sanctioned_address',
        }),
        settle: async () => { throw new Error('settle must NOT be called when verify fails'); },
    };
    const res = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: payHeader(validPayload),
        accepts: [reqs],
        facilitator
    });
    assert.equal(res.reason, 'sanctioned_address');
    assert.equal(res.merchantAction, false);
});

test('sanctioned_address on settle → merchantAction: false', async () => {
    const facilitator = {
        verify: async () => ({
            isValid: true,
            payer: '0xBuyer'
        }),
        settle: async () => ({
            success: false,
            errorReason: 'sanctioned_address',
        }),
    };
    const res = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: payHeader(validPayload),
        accepts: [reqs],
        facilitator
    });
    assert.equal(res.reason, 'sanctioned_address');
    assert.equal(res.merchantAction, false);
});

test('a refusal with no extra fields and no message has no detail', async () => {
    const facilitator = {
        verify: async () => ({
            isValid: false,
            invalidReason: 'insufficient_funds',
        }),
        settle: async () => { throw new Error('settle must NOT be called when verify fails'); },
    };
    const res = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: payHeader(validPayload),
        accepts: [reqs],
        facilitator
    });
    assert.equal(res.merchantAction, false);
    assert.equal('detail' in res, false);
});

test('onRefusal is called once with the refusal result, never for a paid result', async () => {
    const seen = [];
    const paidFacilitator = {
        verify: async () => ({
            isValid: true,
            payer: '0xBuyer'
        }),
        settle: async () => ({
            success: true,
            payer: '0xBuyer',
            transaction: '0xtx',
            network: 'eip155:8453'
        }),
    };
    const paidRes = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: payHeader(validPayload),
        accepts: [reqs],
        facilitator: paidFacilitator,
        onRefusal: (r) => seen.push(r),
    });
    assert.equal(paidRes.outcome, 'paid');
    assert.equal(seen.length, 0);

    const refusingFacilitator = {
        verify: async () => ({
            isValid: false,
            invalidReason: 'insufficient_crypto_balance',
            invalidDetailMessage: 'top up',
            ...usdFields([['available_usd', '0.10']]),
        }),
        settle: async () => { throw new Error('settle must NOT be called when verify fails'); },
    };
    const refusedRes = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: payHeader(validPayload),
        accepts: [reqs],
        facilitator: refusingFacilitator,
        onRefusal: (r) => seen.push(r),
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].reason, 'insufficient_crypto_balance');
    assert.deepEqual(seen[0], refusedRes);
});

test('a throwing or rejecting onRefusal leaves the response unchanged', async () => {
    const facilitator = {
        verify: async () => ({
            isValid: false,
            invalidReason: 'insufficient_crypto_balance',
        }),
        settle: async () => { throw new Error('settle must NOT be called when verify fails'); },
    };
    const throwingRes = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: payHeader(validPayload),
        accepts: [reqs],
        facilitator,
        onRefusal: () => { throw new Error('boom'); },
    });
    assert.equal(throwingRes.outcome, 'invalid');
    assert.equal(throwingRes.reason, 'insufficient_crypto_balance');

    const rejectingRes = await runPaymentGate({
        resource: { url: 'https://api.example.test/premium' },
        paymentHeader: payHeader(validPayload),
        accepts: [reqs],
        facilitator,
        onRefusal: async () => { throw new Error('boom'); },
    });
    assert.equal(rejectingRes.outcome, 'invalid');
    assert.equal(rejectingRes.reason, 'insufficient_crypto_balance');
});
