import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename } from 'node:path';
import { getApiKey, getBaseUrl } from './credentials.js';

export class CryptairError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly code?: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'CryptairError';
  }
}

async function authedHeaders(): Promise<Record<string, string>> {
  const apiKey = await getApiKey();
  if (!apiKey) {
    throw new CryptairError(
      'No Cryptair API key configured. Call register_agent first to create an account, or set the CRYPTAIR_API_KEY environment variable.',
    );
  }
  return { 'X-API-Key': apiKey };
}

async function parseError(res: Response, label: string): Promise<never> {
  let body: unknown = undefined;
  let message = `${label} failed: HTTP ${res.status}`;
  try {
    body = await res.json();
    const b = body as { error?: string; code?: string };
    if (b?.error) message = `${label} failed: ${b.error}`;
    throw new CryptairError(message, res.status, b?.code, body);
  } catch (e) {
    if (e instanceof CryptairError) throw e;
    throw new CryptairError(message, res.status, undefined, body);
  }
}

export async function hashFile(filePath: string): Promise<string> {
  const data = await fs.readFile(filePath);
  return createHash('sha256').update(data).digest('hex');
}

export async function hashString(s: string): Promise<string> {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

// ---------- /api/v1/certify ----------

export interface CertifyResponse {
  success: boolean;
  hash: string;
  transactionId: string;
  consensusTimestamp: string;
  topicId: string;
  network: string;
}

export async function certifyDocument(
  filePath: string,
  opts?: { notify?: boolean; email?: string },
): Promise<CertifyResponse> {
  const fileBuf = await fs.readFile(filePath);
  const fd = new FormData();
  fd.append('file', new Blob([fileBuf]), basename(filePath));
  if (opts?.notify) fd.append('notify', 'true');
  if (opts?.email) fd.append('email', opts.email);

  const headers = await authedHeaders();
  const res = await fetch(`${getBaseUrl()}/api/v1/certify`, {
    method: 'POST',
    headers,
    body: fd,
  });
  if (!res.ok) await parseError(res, 'certify');
  return (await res.json()) as CertifyResponse;
}

// ---------- /api/v1/verify ----------

export interface VerifyResponse {
  hash: string;
  certified: boolean;
  attestations?: Array<{
    transactionId: string;
    consensusTimestamp: string;
    topicId?: string;
  }>;
  [key: string]: unknown;
}

export async function verifyDocument(filePath: string): Promise<VerifyResponse> {
  const fileBuf = await fs.readFile(filePath);
  const fd = new FormData();
  fd.append('file', new Blob([fileBuf]), basename(filePath));

  const res = await fetch(`${getBaseUrl()}/api/v1/verify`, {
    method: 'POST',
    body: fd,
  });
  if (!res.ok) await parseError(res, 'verify');
  return (await res.json()) as VerifyResponse;
}

// ---------- /api/v1/attest/initiate ----------

export interface InitiateResponse {
  session_id: string;
  attest_url: string;
  expires_at: string;
  next_action: string;
}

export async function initiateAttestation(
  documentHash: string,
  counterpartyName: string,
  metadata?: Record<string, unknown>,
): Promise<InitiateResponse> {
  const headers = { ...(await authedHeaders()), 'Content-Type': 'application/json' };
  const res = await fetch(`${getBaseUrl()}/api/v1/attest/initiate`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      document_hash: documentHash,
      counterparty_name: counterpartyName,
      metadata,
    }),
  });
  if (!res.ok) await parseError(res, 'initiate_attestation');
  return (await res.json()) as InitiateResponse;
}

// ---------- /api/v1/attest/:sessionId/submit ----------

export interface SubmitResponse {
  match: boolean;
  status: 'certified' | 'tampered';
  session_id: string;
  hedera_tx?: string;
  consensus_timestamp?: string;
  topic_id?: string;
  certificate_url?: string;
  next_action?: string;
  code?: string;
  new_account?: { email: string; isNew: boolean; api_key?: string };
}

export async function submitAttestation(
  sessionId: string,
  token: string,
  documentHash: string,
  agentEmail?: string,
): Promise<SubmitResponse> {
  const url = new URL(`${getBaseUrl()}/api/v1/attest/${encodeURIComponent(sessionId)}/submit`);
  url.searchParams.set('token', token);

  const body: Record<string, unknown> = { document_hash: documentHash };
  if (agentEmail) body.agent_info = { email: agentEmail };

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  // 200 = certified, 409 = tampered (still a valid response, not an error from our POV)
  if (!res.ok && res.status !== 409) await parseError(res, 'submit_attestation');
  return (await res.json()) as SubmitResponse;
}

// ---------- /api/v1/attest/:sessionId/verify ----------

export interface CheckResponse {
  session_id: string;
  status: 'pending' | 'certified' | 'tampered' | string;
  initiator_agent_id: string;
  counterparty_name: string;
  created_at: string;
  expires_at: string;
  hedera_tx?: string | null;
  consensus_timestamp?: string | null;
  topic_id?: string | null;
  certificate_url?: string | null;
}

export async function checkAttestation(sessionId: string): Promise<CheckResponse> {
  const res = await fetch(
    `${getBaseUrl()}/api/v1/attest/${encodeURIComponent(sessionId)}/verify`,
  );
  if (!res.ok) await parseError(res, 'check_attestation');
  return (await res.json()) as CheckResponse;
}

// ---------- /api/v1/keys/generate ----------

export interface RegisterResponse {
  success: boolean;
  apiKey: string;
  email: string;
  isNew: boolean;
}

export type PlannedUse =
  | 'agent-agreements'
  | 'document-provenance'
  | 'audit-trails'
  | 'exploring'
  | 'other';

export type Framework = 'langchain' | 'crewai' | 'autogen' | 'custom' | 'none';

export async function registerAgent(params: {
  email: string;
  whatBuilding: string;
  plannedUse: PlannedUse;
  framework: Framework;
  company?: string;
}): Promise<RegisterResponse> {
  const res = await fetch(`${getBaseUrl()}/api/v1/keys/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  if (!res.ok) await parseError(res, 'register_agent');
  return (await res.json()) as RegisterResponse;
}

// ---------- Helpers ----------

/**
 * Parses a Cryptair attestation URL like:
 *   https://www.cryptair.io/attest/<session-id>?token=<jwt>
 * Returns the session ID and JWT token needed to call submitAttestation.
 */
export function parseAttestUrl(url: string): { sessionId: string; token: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new CryptairError(`Invalid attest URL: ${url}`);
  }
  const m = u.pathname.match(/\/attest\/([^/]+)/);
  if (!m) {
    throw new CryptairError(
      `Invalid attest URL — could not extract session ID from path: ${u.pathname}`,
    );
  }
  const token = u.searchParams.get('token');
  if (!token) {
    throw new CryptairError('Invalid attest URL — missing required "token" query parameter.');
  }
  return { sessionId: m[1], token };
}
