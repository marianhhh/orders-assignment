import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { UnrecoverableError } from 'bullmq';
import { emailTags, forcesEmailFailure } from '../domain/simulation.js';

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Stable per notification; a real provider would receive it as an idempotency key. */
  idempotencyKey: string;
  /** Human-readable file name hint for the simulated provider. */
  tag: string;
}

export interface EmailProvider {
  send(message: EmailMessage): Promise<void>;
}

/** Retryable (e.g. SMTP 4xx, timeouts). */
export class TemporaryEmailError extends Error {
  override name = 'TemporaryEmailError';
}

/** Permanent (e.g. SMTP 550 unknown mailbox): retrying cannot help, so the queue gives up immediately. */
export class PermanentEmailError extends UnrecoverableError {
  override name = 'PermanentEmailError';
}

/**
 * Simulated provider: "delivers" by writing the email to a local folder. Re-sending the same notification
 * overwrites the same file (idempotent). Failures are injected deterministically by recipient plus-tag
 * (`+fail` → temporary, `+bounce` → permanent) and at a configurable random rate (temporary).
 */
export class FileEmailProvider implements EmailProvider {
  constructor(
    private readonly outputDir: string,
    private readonly failureRate = 0,
    private readonly random: () => number = Math.random,
  ) {}

  async send(message: EmailMessage): Promise<void> {
    if (emailTags(message.to).includes('bounce')) {
      throw new PermanentEmailError(`550 Simulated permanent failure: mailbox ${message.to} does not exist`);
    }
    if (forcesEmailFailure(message.to) || this.random() < this.failureRate) {
      throw new TemporaryEmailError(`451 Simulated temporary failure delivering to ${message.to}`);
    }
    await mkdir(this.outputDir, { recursive: true });
    const header = `<!--\nTo: ${message.to}\nSubject: ${message.subject}\nIdempotency-Key: ${message.idempotencyKey}\n-->\n`;
    await writeFile(path.join(this.outputDir, `${message.tag}.html`), header + message.html, 'utf8');
  }
}
