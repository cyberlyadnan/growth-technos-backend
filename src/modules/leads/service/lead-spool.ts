import fs from 'node:fs/promises';
import path from 'node:path';
import { Types } from 'mongoose';
import { loggers } from '@core/logger';
import { Lead } from '../model/lead.model';

/**
 * Safety copy for leads the database could not take. Each lead is one JSON file, added to
 * MongoDB by `replaySpooledLeads` once it is back.
 *
 * Keep this folder out of `uploads/`: that one is served publicly.
 */
function spoolDir(): string {
  return process.env.LEAD_SPOOL_DIR?.trim() || path.join(process.cwd(), 'data', 'lead-spool');
}

export type SpooledLead = { _id: string; submissionId?: string } & Record<string, unknown>;

export async function spoolLead(lead: SpooledLead): Promise<void> {
  const dir = spoolDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `${lead._id}.json`);
  // Write then rename, so a crash never leaves a half-written lead behind.
  await fs.writeFile(`${target}.tmp`, JSON.stringify(lead), { mode: 0o600 });
  await fs.rename(`${target}.tmp`, target);
}

export function isDuplicateKeyError(error: unknown): boolean {
  return (error as { code?: number } | null)?.code === 11000;
}

let running = false;

/** Moves waiting leads into MongoDB. Returns how many were added. */
export async function replaySpooledLeads(): Promise<number> {
  if (running) return 0;
  running = true;
  let added = 0;
  try {
    const dir = spoolDir();
    const files = (await fs.readdir(dir).catch(() => [] as string[])).filter((file) =>
      file.endsWith('.json'),
    );
    for (const file of files) {
      const source = path.join(dir, file);
      try {
        const { _id, ...lead } = JSON.parse(await fs.readFile(source, 'utf8')) as SpooledLead;
        await Lead.create({ ...lead, _id: new Types.ObjectId(_id) });
        added += 1;
      } catch (error) {
        const name = (error as Error)?.name;
        if (name === 'ValidationError' || name === 'SyntaxError') {
          // Will never save as it is. Set aside for a person, not deleted.
          await fs.rename(source, `${source}.needs-review`);
          loggers.api.error('Saved lead file needs a manual check', { file });
          continue;
        }
        if (!isDuplicateKeyError(error)) {
          // The database is most likely still down: keep the files and try later.
          loggers.api.error('Could not add saved leads to MongoDB yet', {
            waiting: files.length - added,
            error: error instanceof Error ? error.message : String(error),
          });
          break;
        }
      }
      await fs.unlink(source);
    }
    if (added) loggers.api.info('Saved leads added to MongoDB', { added });
  } finally {
    running = false;
  }
  return added;
}

export function startLeadSpoolReplay(intervalMs = 60_000): NodeJS.Timeout {
  const run = () =>
    void replaySpooledLeads().catch((error) =>
      loggers.api.error('Lead file replay failed', {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return timer;
}
