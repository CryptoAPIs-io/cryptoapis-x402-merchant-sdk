/**
 * HTTP client to the CryptoAPIs x402 facilitator (`ai.cryptoapis.io/x402/merchant/*`).
 *
 * The merchant calls `/verify` (does this payment authorize exactly the required
 * payment?) then `/settle` (submit it on-chain). Both take `{ paymentRequirements,
 * paymentPayload }` and require the merchant's CryptoAPIs `x-api-key` (the x402
 * product must be enabled on it). Protocol failures are HTTP 200 with `isValid/success:
 * false` bodies — a non-2xx is a transport/auth error, surfaced as a thrown Error
 * carrying `status` and, when the body is JSON, `reason`/`detail`.
 */

/** The production facilitator base URL (merchant-facing). @type {string} */
const DEFAULT_BASE_URL = 'https://ai.cryptoapis.io/x402/merchant';

/**
 * Create a facilitator client bound to a merchant API key.
 *
 * @param {Object} params inputs
 * @param {string} params.apiKey the merchant's CryptoAPIs API key (the x402 product enabled)
 * @param {string} [params.baseUrl] override the facilitator base URL (e.g. QA/local)
 * @param {Function} [params.fetchImpl] fetch implementation (injectable for tests)
 * @return {{verify: Function, settle: Function, supported: Function, discovery: Function}} the client
 */
function createFacilitatorClient({ apiKey, baseUrl = DEFAULT_BASE_URL, fetchImpl } = {}) {
    if (!apiKey) {
        throw new Error('createFacilitatorClient: apiKey is required');
    }
    const doFetch = fetchImpl ?? globalThis.fetch;
    const root = baseUrl.replace(/\/$/, '');

    /**
     * Build the Error for a non-2xx facilitator response: `status` always, plus — when the
     * body parses as JSON — `reason` (its `error`/`reason` field) and `detail` (its
     * `message`/`detail` field), so a merchant can tell a key problem (401/403) from the rest.
     *
     * @param {string} path the path that failed (e.g. `/verify`)
     * @param {Response} res the failed fetch Response
     * @return {Promise<Error>} the error to throw
     */
    async function facilitatorError(path, res) {
        const text = await res.text().catch(() => '');
        const err = new Error(`facilitator ${path} failed: ${res.status} ${text}`.trim());
        err.status = res.status;
        try {
            const parsed = JSON.parse(text);
            const reason = parsed?.error ?? parsed?.reason;
            const detail = parsed?.message ?? parsed?.detail;
            if (reason !== undefined) {
                err.reason = reason;
            }
            if (detail !== undefined) {
                err.detail = detail;
            }
        } catch {
            // Non-JSON body: status alone still tells transport failure from a protocol one.
        }
        return err;
    }

    /**
     * POST a JSON body to a facilitator path with auth, returning the parsed body.
     *
     * @param {string} path the path (e.g. `/verify`)
     * @param {Object} body the JSON request body
     * @return {Promise<Object>} the parsed response body
     * @throws {Error} on a non-2xx (transport/auth) response
     */
    async function post(path, body) {
        const res = await doFetch(`${root}${path}`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-api-key': apiKey,
            },
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            throw await facilitatorError(path, res);
        }
        return res.json();
    }

    return {
        /**
         * Verify a payment authorizes exactly the stated requirements (no settlement).
         *
         * @param {Object} params the request
         * @param {Object} params.paymentRequirements the seller's stated terms
         * @param {Object} params.paymentPayload the buyer's signed payment
         * @return {Promise<{isValid: boolean, payer?: string, invalidReason?: string}>} the verify result
         */
        verify({ paymentRequirements, paymentPayload }) {
            return post('/verify', {
                paymentRequirements: paymentRequirements,
                paymentPayload: paymentPayload
            });
        },
        /**
         * Settle a verified payment on-chain (the facilitator signs + broadcasts).
         *
         * @param {Object} params the request
         * @param {Object} params.paymentRequirements the seller's stated terms
         * @param {Object} params.paymentPayload the buyer's signed payment
         * @return {Promise<{success: boolean, payer?: string, transaction?: string, network?: string, errorReason?: string}>} the settle result
         */
        settle({ paymentRequirements, paymentPayload }) {
            return post('/settle', {
                paymentRequirements: paymentRequirements,
                paymentPayload: paymentPayload
            });
        },
        /**
         * Discover what the facilitator can settle: the `{x402Version, scheme, network}`
         * kinds, the extension identifiers it implements, and its public signer addresses
         * keyed by CAIP-2 namespace pattern (`eip155:*`, `solana:*`).
         *
         * PUBLIC — sends no API key. `/supported` is the protocol's discovery endpoint, so
         * it must be readable before you hold a credential; requiring one here would stop a
         * merchant checking whether we serve their chain before signing up.
         *
         * @return {Promise<{kinds: Array<Object>, extensions: Array<string>, signers: Object}>} the /supported body
         */
        async supported() {
            const res = await doFetch(`${root}/supported`, { method: 'GET' });
            if (!res.ok) {
                throw await facilitatorError('/supported', res);
            }
            return res.json();
        },

        /**
         * Browse the facilitator's Bazaar catalogue (x402 v2 §8) — the x402-enabled
         * resources registered behind it, with the payment requirements each accepts, so a
         * client can find an API and read its price before calling it.
         *
         * PUBLIC, like `/supported`: a catalogue you need a credential to read is not a
         * catalogue.
         *
         * @param {Object} [query] paging/filter
         * @param {string} [query.type] resource type filter (e.g. `'http'`)
         * @param {number} [query.limit] page size, 1-100 (default 20)
         * @param {number} [query.offset] rows to skip (default 0)
         * @return {Promise<{x402Version: number, items: Array<Object>, pagination: Object}>} the catalogue page
         */
        async discovery({ type, limit, offset } = {}) {
            const params = new URLSearchParams();
            if (type !== undefined) {
                params.set('type', String(type));
            }
            if (limit !== undefined) {
                params.set('limit', String(limit));
            }
            if (offset !== undefined) {
                params.set('offset', String(offset));
            }
            const qs = params.toString();
            const res = await doFetch(`${root}/discovery/resources${qs ? `?${qs}` : ''}`, { method: 'GET' });
            if (!res.ok) {
                throw await facilitatorError('/discovery/resources', res);
            }
            return res.json();
        },
    };
}

export {
    createFacilitatorClient, DEFAULT_BASE_URL
};
