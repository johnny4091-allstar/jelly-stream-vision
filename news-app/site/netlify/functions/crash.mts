import { getStore } from '@netlify/blobs';

// Crash reports from the News Hammer app: from the recovery screen (the user taps "Send crash
// report") and from the Android crash reporter, which sends one automatically when the app is about
// to close. Each holds only the error, the app version, and the Android version and phone model.
//
//   POST /api/crash                  store a report (also written to the function log)
//   GET  /api/crash?key=<key>        the latest 50 reports, newest first, for the holder of the read
//                                    key (only its SHA-256 fingerprint is stored here)

const MAX_FIELD = 6000;
const store = () => getStore('crash-reports');
const READ_KEY_SHA256 = '428f16cf1454a33a2d66f1d8af5732236f3d5f7bde54282cfd9527a117fad00e';

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export default async (req: Request) => {
  if (req.method === 'GET') {
    const key = new URL(req.url).searchParams.get('key') ?? '';
    if ((await sha256(key)) !== READ_KEY_SHA256) return new Response('Not found', { status: 404 });
    const { blobs } = await store().list();
    const keys = blobs.map((b) => b.key).sort().reverse().slice(0, 50);
    const reports = await Promise.all(keys.map((k) => store().get(k, { type: 'json' })));
    return Response.json(reports.filter(Boolean));
  }
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return new Response('Bad report', { status: 400 });
  }
  const field = (k: string) => String(body[k] ?? '').slice(0, MAX_FIELD);
  const at = new Date().toISOString();
  const report = { at, version: field('version'), android: field('android'), where: field('where'), message: field('message'), stack: field('stack') };
  console.log(`[crash-report] ${JSON.stringify(report)}`);
  // Keys sort by time, so listing newest first is a reverse sort.
  await store().setJSON(`${at}-${Math.random().toString(36).slice(2, 8)}`, report);
  return Response.json({ ok: true });
};

export const config = { path: '/api/crash', method: ['GET', 'POST'] };
