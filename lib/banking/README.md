# Read-only banking MCP

Runs in the main Next.js website at /api/mcp. No second Vercel project or standalone server. Run npm run test:banking on Node 24. Tests use synthetic bank data and ephemeral signing keys.

## Activation checklist

1. Leave BANK_ENABLED unset until configured. Set BANK_HOST to the canonical HTTPS hostname only, without scheme or path. Register the exact audience https://HOST/api/mcp with a dedicated Auth0 API using RS256, a maximum 900 second token lifetime and bank:read permission. Configure AUTH0_DOMAIN (issuer hostname), AUTH0_CLIENT_ID (approved client) and OWNER_SUB (immutable user ID). Require MFA, PKCE, exact callback allowlisting, restricted client registration and refresh token rotation at the provider. Verify signed client authentication if available. Bearer tokens can be replayed until expiry.
2. Use BANK_MODE=sandbox with sandbox-only STARLING_TOKEN and STARLING_ACCOUNT_UID in a trusted test environment. Set BANK_ENABLED=true and redeploy. The metadata paths are /.well-known/oauth-protected-resource and /.well-known/oauth-protected-resource/api/mcp. Check OAuth discovery, unauthenticated 401 challenge, denied identities and all seven tools from ChatGPT. Compare results against sandbox statements, including delayed settlements and space transfers. No live integration is implied by passing local tests.
3. Before live use, confirm permitted use with Starling and the required read scopes in the developer portal. Revoke any previously exposed credentials. Set production-only sensitive variables for the replacement read-only token and account UID. BANK_MODE=live requires VERCEL_ENV=production. Never use NEXT_PUBLIC_ variables or commit environment files. All server-side website code shares the project trust boundary. Restrict production deployments to reviewed changes, keep credentials out of previews and logs, configure edge rate limits, review provider retention and ensure immediate blocking at the firewall. Disabling BANK_ENABLED requires redeployment. Revoke credentials at source to immediately stop bank access.

## Starling API v2 mapping

- get_accounts uses GET /accounts and returns only the configured GBP account.
- get_balance uses GET /accounts/{accountUid}/balance. Main cleared and effective amounts exclude spaces. Total fields already include them.
- get_transactions and search_transactions use GET /feed/account/{accountUid}/settled-transactions-between with minTransactionTimestamp and maxTransactionTimestamp. Dates are inclusive London settlement dates, up to 366 days split into 90-day requests. Results retain transactionTime separately. Pass nextOffset as offset to continue. The live feed can change between requests.
- get_income, get_expenses and get_cashflow use the same feed. Integer pence totals are gross movements including transfers and refunds in their actual direction. These are not accounting profit or confirmed rent. Grouped results default to counterparty, with spendingCategory and reference alternatives. No pending entries or payment operations. Missing or malformed data and explicit upstream continuation indicators fail the report.
