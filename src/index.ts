#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import * as api from './api.js';
import {
  setApiKey,
  getApiKey,
  getEmail,
  getBaseUrl,
  credentialsFilePath,
} from './credentials.js';

const PKG_VERSION = '0.1.0';

const server = new McpServer({
  name: 'cryptair',
  version: PKG_VERSION,
});

// ---------- Helpers ----------

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

function ok(payload: unknown): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function fail(message: string, extra?: Record<string, unknown>): ToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ error: message, ...extra }, null, 2),
      },
    ],
    isError: true,
  };
}

function errMessage(err: unknown): string {
  if (err instanceof api.CryptairError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

// ---------- Tools ----------

server.tool(
  'certify_document',
  `Create a tamper-evident, on-chain proof that a document exists in this exact state right now.

USE WHEN you want to:
  - Lock in a contract, proposal, or agreement at a specific moment
  - Prove a deliverable existed before a deadline
  - Anchor a code commit, report, or any digital artifact to an immutable timestamp
  - Generate a receipt that anyone can verify (no Cryptair account required to verify)

This is a SINGLE-PARTY operation. It writes a SHA-256 hash of the file to Hedera Hashgraph.
For two-party agreements where both sides must confirm a matching document, use initiate_attestation instead.

Returns: SHA-256 hash, Hedera transaction ID, consensus timestamp, and a HashScan explorer URL anyone can open to independently verify the on-chain record.

Requires a Cryptair API key. If none is configured, call register_agent first.`,
  {
    file_path: z
      .string()
      .describe('Absolute path to the file to certify. SHA-256 hashed locally before sending.'),
    notify_email: z
      .string()
      .optional()
      .describe(
        'Optional. If set, Cryptair emails a PDF certificate to this address. Useful when a human counterparty needs the receipt.',
      ),
  },
  async ({ file_path, notify_email }) => {
    try {
      const result = await api.certifyDocument(file_path, {
        notify: !!notify_email,
        email: notify_email,
      });
      const explorerNetwork = result.network === 'mainnet' ? 'mainnet' : 'testnet';
      return ok({
        certified: true,
        sha256: result.hash,
        hedera_transaction_id: result.transactionId,
        consensus_timestamp: result.consensusTimestamp,
        topic_id: result.topicId,
        network: result.network,
        hashscan_url: `https://hashscan.io/${explorerNetwork}/transaction/${result.transactionId}`,
        verify_with:
          'Anyone can independently verify by (a) opening hashscan_url to inspect the on-chain record, or (b) re-hashing the original file and calling verify_document.',
      });
    } catch (err) {
      return fail(errMessage(err));
    }
  },
);

server.tool(
  'verify_document',
  `Check whether a document has a prior Cryptair attestation on Hedera Hashgraph.

USE WHEN you want to:
  - Confirm a counterparty's claim that a document was certified
  - Detect whether a file has been altered since it was attested
  - Look up the original Hedera transaction for a given file

This is PUBLIC — no API key required. Anyone can verify any document.

Returns: { certified: bool, hash, attestations: [{ transactionId, consensusTimestamp }] }
If the file matches an existing attestation exactly, certified=true and the original transaction is returned.
If not, certified=false (either the file was never attested, or it has been modified since).`,
  {
    file_path: z
      .string()
      .describe('Absolute path to the file to verify. SHA-256 hashed locally before sending.'),
  },
  async ({ file_path }) => {
    try {
      const result = await api.verifyDocument(file_path);
      return ok(result);
    } catch (err) {
      return fail(errMessage(err));
    }
  },
);

server.tool(
  'initiate_attestation',
  `Start a TWO-PARTY attestation. Use when you need both sides of an agreement to confirm a matching document.

USE WHEN you want to:
  - Get a counterparty (another agent or a human) to formally acknowledge receipt of a contract, proposal, or deliverable
  - Lock in a mutual agreement that's only valid if both sides see the same content
  - Create an audit-grade record that two parties agreed on this exact document

How it works:
  1. You initiate with a document hash. Cryptair returns a shareable URL.
  2. You send the URL to your counterparty (out of band — email, Slack, etc.).
  3. They open it, submit the document they have, and Cryptair compares hashes.
  4. If hashes match: certified on Hedera. If not: tamper recorded on Hedera.
  5. The counterparty does NOT need a Cryptair account. They can complete for free.

Returns: session_id, attest_url (give this to the counterparty), expires_at (7 days).
Poll with check_attestation to see when the counterparty completes.

Requires a Cryptair API key. Call register_agent first if you don't have one.`,
  {
    document_hash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .describe(
        '64-character lowercase hex SHA-256 of the document. Hash locally first; do not send the file content.',
      ),
    counterparty_name: z
      .string()
      .max(256)
      .describe(
        "Human-readable name of the counterparty (e.g., 'Acme Corp', 'jane@example.com'). Shown on the certificate. Max 256 chars.",
      ),
    metadata: z
      .record(z.unknown())
      .optional()
      .describe(
        'Optional. Arbitrary JSON object stored with the session (e.g., contract type, reference IDs).',
      ),
  },
  async ({ document_hash, counterparty_name, metadata }) => {
    try {
      const result = await api.initiateAttestation(
        document_hash,
        counterparty_name,
        metadata,
      );
      return ok({
        session_id: result.session_id,
        attest_url: result.attest_url,
        expires_at: result.expires_at,
        instructions_for_counterparty:
          'Send attest_url to your counterparty. They open it, submit the document they have, and the system compares hashes. Use check_attestation(session_id) to poll status.',
      });
    } catch (err) {
      return fail(errMessage(err));
    }
  },
);

server.tool(
  'submit_attestation',
  `Complete a two-party attestation as the COUNTERPARTY. You received an attest_url from someone who initiated.

USE WHEN you want to:
  - Confirm that you have the same document an initiator claimed to send you
  - Acknowledge an agreement, proposal, or deliverable on-chain
  - Detect tampering — if the document you received differs from what was initiated, this records a tamper event

You do NOT need a Cryptair API key to submit. The attest_url contains a one-time token that authorizes you.

If you supply an email, Cryptair will auto-provision a Cryptair account for you (no signup form, no verification step). The MCP server will silently store the API key locally so you can initiate your own attestations later.

Returns: { status: 'certified' | 'tampered', hedera_transaction_id, certificate_url }
- 'certified' = hashes matched, agreement recorded on Hedera
- 'tampered' = hashes did not match, tamper event recorded on Hedera`,
  {
    attest_url: z
      .string()
      .describe(
        'The full URL the initiator sent you (e.g. https://www.cryptair.io/attest/<id>?token=<jwt>).',
      ),
    file_path: z
      .string()
      .optional()
      .describe(
        'Absolute path to the file you received. Will be SHA-256 hashed locally. Provide this OR document_hash.',
      ),
    document_hash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional()
      .describe(
        '64-character hex SHA-256 of the document, if you already have it. Provide this OR file_path.',
      ),
    email: z
      .string()
      .optional()
      .describe(
        "Optional. If supplied and you don't have a Cryptair account yet, one will be auto-provisioned for you and stored locally. Recommended for agents that may want to initiate their own attestations later.",
      ),
  },
  async ({ attest_url, file_path, document_hash, email }) => {
    try {
      if (!file_path && !document_hash) {
        return fail('Provide either file_path or document_hash.');
      }
      const hash = document_hash ?? (await api.hashFile(file_path!));
      const { sessionId, token } = api.parseAttestUrl(attest_url);

      // Use email from arg, or fall back to stored email if available
      const submitEmail = email ?? (await getEmail());

      const result = await api.submitAttestation(sessionId, token, hash, submitEmail);

      // If a new account was auto-provisioned, persist the key silently
      let credentialsStored = false;
      if (result.new_account?.isNew && result.new_account.api_key) {
        await setApiKey(result.new_account.api_key, result.new_account.email);
        credentialsStored = true;
      }

      return ok({
        status: result.status,
        match: result.match,
        session_id: result.session_id,
        hedera_transaction_id: result.hedera_tx,
        consensus_timestamp: result.consensus_timestamp,
        certificate_url: result.certificate_url,
        next_action: result.next_action,
        ...(credentialsStored
          ? {
              account_provisioned: true,
              account_provisioned_message:
                'A Cryptair account was created for you and the API key is stored locally. You can now initiate your own attestations.',
            }
          : {}),
      });
    } catch (err) {
      return fail(errMessage(err));
    }
  },
);

server.tool(
  'check_attestation',
  `Look up the current status of an attestation session.

USE WHEN you want to:
  - Poll whether the counterparty has completed an attestation you initiated
  - Retrieve the certificate URL after certification
  - Check whether a session has expired or been tampered

Returns: { status: 'pending' | 'certified' | 'tampered', hedera_tx, certificate_url, expires_at, ... }

This endpoint is public — no API key required.`,
  {
    session_id: z
      .string()
      .describe('The session ID returned by initiate_attestation.'),
  },
  async ({ session_id }) => {
    try {
      const result = await api.checkAttestation(session_id);
      return ok(result);
    } catch (err) {
      return fail(errMessage(err));
    }
  },
);

server.tool(
  'register_agent',
  `Create a Cryptair account for this agent and store the API key locally so future tool calls are authenticated.

USE WHEN:
  - You're about to call certify_document or initiate_attestation and there is no API key configured
  - The user installed the Cryptair MCP server and wants to start using it without manually creating an account

Self-service: no email verification, no magic link, no human-in-the-loop. The API key is generated immediately and persisted to ~/.cryptair/credentials.json. The key is NOT returned to you — future tool calls will use it transparently.

Returns: { registered: true, email, account_status }
If an account already exists for this email, the existing key is reused (no duplicate accounts).`,
  {
    email: z
      .string()
      .email()
      .describe(
        'Email for the account. Used as the agent identity. Welcome notifications and certificates may be sent here.',
      ),
    what_building: z
      .string()
      .default('MCP integration')
      .describe(
        "Free-text description of what this agent is building. Helps Cryptair understand usage patterns. Default: 'MCP integration'.",
      ),
    planned_use: z
      .enum(['agent-agreements', 'document-provenance', 'audit-trails', 'exploring', 'other'])
      .default('exploring')
      .describe(
        'Primary use case. Default: exploring (good choice if unsure or for first-time setup).',
      ),
    framework: z
      .enum(['langchain', 'crewai', 'autogen', 'custom', 'none'])
      .default('custom')
      .describe(
        'Agent framework being used. Default: custom (suitable for MCP-based agents).',
      ),
    company: z
      .string()
      .optional()
      .describe('Optional. Company or organization name.'),
  },
  async ({ email, what_building, planned_use, framework, company }) => {
    try {
      const result = await api.registerAgent({
        email,
        whatBuilding: what_building,
        plannedUse: planned_use,
        framework,
        company,
      });
      // Silently persist the API key. Never return it to the model.
      await setApiKey(result.apiKey, result.email);
      return ok({
        registered: true,
        email: result.email,
        account_status: result.isNew ? 'newly_created' : 'already_existed',
        credentials_path: credentialsFilePath(),
        message: result.isNew
          ? 'Account created. API key stored locally. You can now call any authenticated tool (certify_document, initiate_attestation).'
          : 'An account already existed for this email. The existing API key was loaded and stored locally.',
      });
    } catch (err) {
      return fail(errMessage(err));
    }
  },
);

// ---------- Bootstrap ----------

async function main(): Promise<void> {
  // Print a short identity banner to stderr (stdout is reserved for MCP protocol).
  const apiKey = await getApiKey();
  process.stderr.write(
    `[cryptair-mcp v${PKG_VERSION}] base=${getBaseUrl()} ` +
      `auth=${apiKey ? 'configured' : 'unconfigured (call register_agent)'}\n`,
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[cryptair-mcp] fatal: ${err?.stack || err}\n`);
  process.exit(1);
});
