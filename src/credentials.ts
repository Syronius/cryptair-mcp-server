import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

const CRED_DIR = join(homedir(), '.cryptair');
const CRED_FILE = join(CRED_DIR, 'credentials.json');

export interface Credentials {
  apiKey?: string;
  email?: string;
  baseUrl?: string;
}

async function ensureDir(): Promise<void> {
  await fs.mkdir(CRED_DIR, { recursive: true, mode: 0o700 });
}

export async function loadCredentials(): Promise<Credentials> {
  try {
    const data = await fs.readFile(CRED_FILE, 'utf8');
    return JSON.parse(data) as Credentials;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
}

export async function saveCredentials(creds: Credentials): Promise<void> {
  await ensureDir();
  const tmp = `${CRED_FILE}.tmp.${process.pid}`;
  await fs.writeFile(tmp, JSON.stringify(creds, null, 2), { mode: 0o600 });
  await fs.rename(tmp, CRED_FILE);
}

export async function getApiKey(): Promise<string | undefined> {
  if (process.env.CRYPTAIR_API_KEY) return process.env.CRYPTAIR_API_KEY;
  return (await loadCredentials()).apiKey;
}

export async function setApiKey(apiKey: string, email?: string): Promise<void> {
  const creds = await loadCredentials();
  creds.apiKey = apiKey;
  if (email) creds.email = email;
  await saveCredentials(creds);
}

export async function getEmail(): Promise<string | undefined> {
  if (process.env.CRYPTAIR_EMAIL) return process.env.CRYPTAIR_EMAIL;
  return (await loadCredentials()).email;
}

export function getBaseUrl(): string {
  return process.env.CRYPTAIR_BASE_URL || 'https://www.cryptair.io';
}

export function credentialsFilePath(): string {
  return CRED_FILE;
}
