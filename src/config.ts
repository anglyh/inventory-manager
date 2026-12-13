import { config } from 'dotenv';
import { resolve } from 'path';
import { cwd } from 'process';

config({ path: resolve(cwd(), '.env') })

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing env var: ${name}`);
  return value;
}

export const env = {
  NODE_ENV: process.env.NODE_ENV || 'development',
  PORT: process.env.PORT || 3000,
  DATABASE_URL: requireEnv('DATABASE_URL'),
  DB_SSL: process.env.DB_SSL === 'true',
  JWT_SECRET: requireEnv('JWT_SECRET'),
  // Off by default: only the first account can sign up. Set to true to let someone register a new store.
  ALLOW_REGISTRATION: process.env.ALLOW_REGISTRATION === 'true',
  // Optional: enables extracting product lists from photos using Google Gemini API.
  GEMINI_API_KEY: process.env.GEMINI_API_KEY?.trim() || undefined,
  GEMINI_MODEL: process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite',
}