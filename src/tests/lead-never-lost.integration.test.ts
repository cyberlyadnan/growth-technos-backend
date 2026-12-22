import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { AppError, NotFoundError } from '@core/errors';
import { Lead } from '@modules/leads/model/lead.model';
import { replaySpooledLeads } from '@modules/leads/service/lead-spool';
import { app } from './helpers/http';
import { skipWithoutMongo } from './helpers/mongo-gate';

function itMongo(name: string, fn: () => Promise<void>) {
  it(name, async () => {
    if (skipWithoutMongo()) return;
    await fn();
  });
}

const lead = (submissionId: string, phone = '+919876543210') => ({
  formSlug: 'process-audit',
  name: 'Asha Verma',
  phone,
  businessType: 'We print wedding cards',
  source: 'paid_ads',
  consent: true,
  customFields: { submissionId, placement: 'meta_ads_landing' },
});

const submit = (body: object) => request(app).post('/api/v1/leads/submit').send(body);

describe('a website lead is never lost', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lead-spool-'));
    process.env.LEAD_SPOOL_DIR = dir;
    await Lead.init();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    delete process.env.LEAD_SPOOL_DIR;
    await fs.rm(dir, { recursive: true, force: true });
  });

  itMongo('saves one lead when the same submission is sent twice', async () => {
    const first = await submit(lead('retry-0001')).expect(201);
    const second = await submit(lead('retry-0001')).expect(201);
    expect(second.body.data.leadId).toBe(first.body.data.leadId);
    expect(await Lead.countDocuments()).toBe(1);
  });

  it('recognises a missing form as "not found"', () => {
    expect(new NotFoundError('Lead form')).toBeInstanceOf(NotFoundError);
    expect(new NotFoundError('Lead form')).toBeInstanceOf(AppError);
  });

  itMongo('keeps separate leads that have no submission ID', async () => {
    await submit({ ...lead('x'), customFields: {} }).expect(201);
    await submit({ ...lead('x'), customFields: {} }).expect(201);
    expect(await Lead.countDocuments()).toBe(2);
  });

  itMongo('keeps the lead in a file when the database fails, then adds it', async () => {
    jest.spyOn(Lead, 'create').mockRejectedValueOnce(new Error('database is down') as never);
    const response = await submit(lead('outage-0001')).expect(201);
    expect(await Lead.countDocuments()).toBe(0);
    expect(await fs.readdir(dir)).toHaveLength(1);

    expect(await replaySpooledLeads()).toBe(1);
    const saved = await Lead.findById(response.body.data.leadId);
    expect(saved).toMatchObject({
      name: 'Asha Verma',
      phone: '+919876543210',
      businessType: 'We print wedding cards',
      source: 'paid_ads',
      submissionId: 'outage-0001',
    });
    expect(await fs.readdir(dir)).toHaveLength(0);
  });

  itMongo('keeps the file while the database is still down', async () => {
    jest.spyOn(Lead, 'create').mockRejectedValue(new Error('database is down') as never);
    await submit(lead('outage-0002')).expect(201);
    expect(await replaySpooledLeads()).toBe(0);
    expect(await fs.readdir(dir)).toHaveLength(1);
  });

  itMongo('answers with an error when nothing could be saved, so the browser retries', async () => {
    jest.spyOn(Lead, 'create').mockRejectedValue(new Error('database is down') as never);
    jest.spyOn(fs, 'writeFile').mockRejectedValue(new Error('disk is full'));
    await submit(lead('outage-0003')).expect(503);
  });

  itMongo('accepts many people behind one mobile network address', async () => {
    for (let i = 0; i < 20; i += 1) {
      await submit(lead(`network-${i}-id`, `+9198765432${10 + i}`)).expect(201);
    }
    expect(await Lead.countDocuments()).toBe(20);
  });
});
