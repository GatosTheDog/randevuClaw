// qrcode/sharp are not installed in this checkout; the invite generator is irrelevant here.
jest.mock('../src/invites/generator', () => ({ sendBusinessInvite: jest.fn() }));

import request from 'supertest';
import app from '../src/server';
import { GOOGLE_CALENDAR_SCOPE } from '../src/google/constants';

describe('Public pages', () => {
  it('GET / returns the bilingual landing page', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html; charset=utf-8/);
    expect(res.text).toContain('ραντεβού');
  });

  it('GET /privacy returns the bilingual privacy policy, including the real Google Calendar scope', async () => {
    const res = await request(app).get('/privacy');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html; charset=utf-8/);
    expect(res.text).toContain('Απορρήτου');
    expect(res.text).toContain(GOOGLE_CALENDAR_SCOPE);
  });

  it('GET /terms returns the bilingual terms of service', async () => {
    const res = await request(app).get('/terms');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html; charset=utf-8/);
    expect(res.text).toContain('Όροι');
  });

  it('GET /healthz still returns the unchanged JSON health response (route-ordering regression guard)', async () => {
    const res = await request(app).get('/healthz');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });
});
