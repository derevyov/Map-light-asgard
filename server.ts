import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  getFallbackSeedPayload,
  parseDpemGrafHtml,
  parseOperOrPlannedHtml,
} from './src/lib/parser.ts';
import { initTelegramBot } from './src/lib/telegramBot.ts';
import type {
  ArchivedDaySnapshot,
  ArchivedStreetIncident,
  DpemApiPayload,
  DualQueueType,
  FavoriteAddress,
  OutageAnalyticsPayload,
  SubqueueId,
  TelegramFavoriteItem,
} from './src/lib/types.ts';
import { SUBQUEUES } from './src/lib/types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const DPEM_CACHE_TTL_MS = 300_000; // 5 min server cache (ideal for free hosting & <=50 users)
const OSM_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const SERVER_DATA_DIR = process.env.DATA_DIR?.trim() || '/tmp';
try {
  if (SERVER_DATA_DIR !== '/tmp' && !fs.existsSync(SERVER_DATA_DIR)) {
    fs.mkdirSync(SERVER_DATA_DIR, { recursive: true });
  }
} catch {
  // Fallback safely if custom DATA_DIR is not writable
}
const AUDIT_STORE_PATH = path.join(SERVER_DATA_DIR, 'dpem_audit_visits_v1.json');
const ANALYTICS_STORE_PATH = path.join(SERVER_DATA_DIR, 'dpem_analytics_30d_v1.json');
const AUDIT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const ANALYTICS_MAX_DAYS = 400;
const ANALYTICS_MAX_INCIDENTS = 400;
const AUDIT_DEDUP_MS = 10 * 60 * 1000; // 10 min dedup per visitor/auth state
const AUDIT_MAX_EVENTS = 5000;

// Strictly allowlisted upstream URLs — never accept user-supplied URLs on the server.
const DPEM_ENDPOINTS = {
  graf: 'https://info.dpem.mk.ua/off_graf.html',
  oper: 'https://info.dpem.mk.ua/off_o.html',
  emergency: 'https://info.dpem.mk.ua/off_a.html',
  planned: 'https://info.dpem.mk.ua/off_p.html',
} as const;

// 4 compact tiles covering Pivdennoukrainsk for official OSM API v0.6 (fast & under 50k node limit)
const OSM_V06_TILES: ReadonlyArray<readonly [number, number, number, number]> = [
  [31.148, 47.81, 31.17, 47.825],
  [31.17, 47.81, 31.196, 47.825],
  [31.148, 47.825, 31.17, 47.842],
  [31.17, 47.825, 31.196, 47.842],
];

const OVERPASS_MIRRORS = [
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
  'https://z.overpass-api.de/api/interpreter',
] as const;

const OVERPASS_QUERY = `[out:json][timeout:25];
(
  way["building"]["addr:housenumber"](47.805,31.135,47.845,31.205);
  way["power"="substation"](47.805,31.135,47.845,31.205);
);
out geom;`;

let dpemCache: { expiresAt: number; payload: DpemApiPayload } | null = null;
let osmCache: { expiresAt: number; data: unknown } | null = null;

function loadBundledOsmSnapshot(): unknown | null {
  try {
    const snapPath = path.resolve(__dirname, 'data', 'osm_buildings_snapshot.json');
    if (!fs.existsSync(snapPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
    if (parsed && Array.isArray(parsed.elements) && parsed.elements.length > 0) {
      return parsed;
    }
  } catch {
    // ignore
  }
  return null;
}

async function fetchTextSafe(url: string, timeoutMs = 9000): Promise<string | null> {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'User-Agent': 'Pivdennoukrainsk-DPEM-Outage-Map/1.0',
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      },
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

async function fetchDpemPayload(forceRefresh = false): Promise<DpemApiPayload> {
  if (!forceRefresh && dpemCache && Date.now() < dpemCache.expiresAt) {
    return dpemCache.payload;
  }

  const [grafHtml, operHtml, emergencyHtml, plannedHtml] = await Promise.all([
    fetchTextSafe(DPEM_ENDPOINTS.graf),
    fetchTextSafe(DPEM_ENDPOINTS.oper),
    fetchTextSafe(DPEM_ENDPOINTS.emergency),
    fetchTextSafe(DPEM_ENDPOINTS.planned),
  ]);

  const operParsed = operHtml
    ? parseOperOrPlannedHtml(operHtml, 'oper')
    : { updatedAt: null, notices: [], autoTransfers: [] };
  const emergencyParsed = emergencyHtml
    ? parseOperOrPlannedHtml(emergencyHtml, 'emergency')
    : { updatedAt: null, notices: [], autoTransfers: [] };
  const plannedParsed = plannedHtml
    ? parseOperOrPlannedHtml(plannedHtml, 'planned')
    : { updatedAt: null, notices: [], autoTransfers: [] };

  let payload: DpemApiPayload;

  if (grafHtml) {
    try {
      const parsed = parseDpemGrafHtml(grafHtml);
      const fallback = getFallbackSeedPayload();
      payload = {
        fetchedAt: new Date().toISOString(),
        source: 'live',
        operUpdatedAt: operParsed.updatedAt,
        emergencyUpdatedAt: emergencyParsed.updatedAt,
        plannedUpdatedAt: plannedParsed.updatedAt,
        scheduleByDate:
          Object.keys(parsed.scheduleByDate).length > 0
            ? parsed.scheduleByDate
            : fallback.scheduleByDate,
        feederRows: parsed.feederRows.length > 0 ? parsed.feederRows : fallback.feederRows,
        operOutages: operParsed.notices,
        emergencyOutages: emergencyParsed.notices,
        plannedOutages: plannedParsed.notices,
        autoTransfers: emergencyParsed.autoTransfers,
      };
    } catch {
      const fallback = getFallbackSeedPayload();
      payload = {
        fetchedAt: new Date().toISOString(),
        source: 'fallback',
        warning: 'Сервер ДПЕМ повернув нестандартний формат — використано базовий довідник.',
        operUpdatedAt: operParsed.updatedAt,
        emergencyUpdatedAt: emergencyParsed.updatedAt,
        plannedUpdatedAt: plannedParsed.updatedAt,
        scheduleByDate: fallback.scheduleByDate,
        feederRows: fallback.feederRows,
        operOutages: operParsed.notices,
        emergencyOutages: emergencyParsed.notices,
        plannedOutages: plannedParsed.notices,
        autoTransfers: emergencyParsed.autoTransfers,
      };
    }
  } else {
    const fallback = getFallbackSeedPayload();
    payload = {
      fetchedAt: new Date().toISOString(),
      source: 'fallback',
      warning: 'info.dpem.mk.ua тимчасово недоступний — активний базовий довідник ДПЕМ (можна завантажити локальний off_graf.html).',
      operUpdatedAt: null,
      emergencyUpdatedAt: null,
      plannedUpdatedAt: null,
      scheduleByDate: fallback.scheduleByDate,
      feederRows: fallback.feederRows,
      operOutages: [],
      emergencyOutages: [],
      plannedOutages: [],
      autoTransfers: [],
    };
  }

  dpemCache = {
    expiresAt: Date.now() + DPEM_CACHE_TTL_MS,
    payload,
  };
  recordDpemPayloadToAnalytics(payload);
  return payload;
}

interface CompactOsmWay {
  type: 'way';
  id: number;
  tags: Record<string, string>;
  geometry: Array<{ lat: number; lon: number }>;
}

async function fetchOsmViaOfficialV06(): Promise<{ elements: CompactOsmWay[] } | null> {
  const waysById = new Map<number, CompactOsmWay>();

  const tileResponses = await Promise.all(
    OSM_V06_TILES.map(async ([w, s, e, n]) => {
      try {
        const url = `https://api.openstreetmap.org/api/0.6/map.json?bbox=${w},${s},${e},${n}`;
        const res = await fetch(url, {
          signal: AbortSignal.timeout(12000),
          headers: {
            Accept: 'application/json',
            'User-Agent': 'Pivdennoukrainsk-DPEM-Outage-Map/1.0',
          },
        });
        if (!res.ok) return null;
        return (await res.json()) as {
          elements?: Array<{
            type: string;
            id: number;
            lat?: number;
            lon?: number;
            nodes?: number[];
            tags?: Record<string, string>;
          }>;
        };
      } catch {
        return null;
      }
    })
  );

  for (const data of tileResponses) {
    if (!data?.elements) continue;
    const nodes = new Map<number, { lat: number; lon: number }>();
    for (const el of data.elements) {
      if (el.type === 'node' && typeof el.lat === 'number' && typeof el.lon === 'number') {
        nodes.set(el.id, {
          lat: Number(el.lat.toFixed(6)),
          lon: Number(el.lon.toFixed(6)),
        });
      }
    }
    for (const el of data.elements) {
      if (el.type !== 'way' || !el.tags || !Array.isArray(el.nodes)) continue;
      const isAddrBldg = Boolean(
        el.tags.building && (el.tags['addr:housenumber'] || el.tags['addr:street'])
      );
      const isSub = el.tags.power === 'substation';
      if (!isAddrBldg && !isSub) continue;
      if (waysById.has(el.id)) continue;

      const geometry = el.nodes
        .map((id) => nodes.get(id))
        .filter((pt): pt is { lat: number; lon: number } => Boolean(pt));
      if (geometry.length < 3) continue;

      const tags: Record<string, string> = {};
      for (const k of ['building', 'addr:street', 'addr:housenumber', 'name', 'power']) {
        if (el.tags[k]) tags[k] = el.tags[k];
      }
      waysById.set(el.id, { type: 'way', id: el.id, tags, geometry });
    }
  }

  const elements = [...waysById.values()];
  return elements.length > 50 ? { elements } : null;
}

async function fetchOsmData(forceRefresh = false): Promise<unknown> {
  if (!forceRefresh && osmCache && Date.now() < osmCache.expiresAt) {
    return osmCache.data;
  }

  // 1. Primary: Official OpenStreetMap API v0.6 (reliable, zero Overpass 502 queue timeouts)
  const v06Data = await fetchOsmViaOfficialV06();
  if (v06Data) {
    osmCache = {
      expiresAt: Date.now() + OSM_CACHE_TTL_MS,
      data: v06Data,
    };
    return v06Data;
  }

  // 2. Secondary: Overpass API mirrors with proper form-urlencoded + Accept: application/json
  const body = new URLSearchParams({ data: OVERPASS_QUERY }).toString();
  for (const mirror of OVERPASS_MIRRORS) {
    try {
      const res = await fetch(mirror, {
        method: 'POST',
        body,
        signal: AbortSignal.timeout(15000),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          Accept: 'application/json',
          'User-Agent': 'Pivdennoukrainsk-DPEM-Outage-Map/1.0',
        },
      });
      if (!res.ok) continue;
      const json = await res.json();
      if (json && Array.isArray(json.elements) && json.elements.length > 0) {
        osmCache = {
          expiresAt: Date.now() + OSM_CACHE_TTL_MS,
          data: json,
        };
        return json;
      }
    } catch {
      // Try next mirror
    }
  }

  // 3. Guaranteed fallback: real bundled Pivdennoukrainsk OpenStreetMap snapshot
  const snapshot = loadBundledOsmSnapshot();
  if (snapshot) {
    osmCache = {
      expiresAt: Date.now() + 15 * 60 * 1000,
      data: snapshot,
    };
    return snapshot;
  }

  throw new Error('OpenStreetMap тимчасово недоступний');
}

interface StoredVisitEvent {
  ts: number;
  visitorId: string;
  isAuthenticated: boolean;
  authProvider?: 'google' | 'telegram';
  authLabel?: string;
}

const FIREBASE_PROJECT_ID = (() => {
  try {
    const cfgPath = path.resolve(__dirname, 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { projectId?: string };
      if (typeof cfg.projectId === 'string' && cfg.projectId.trim()) {
        return cfg.projectId.trim();
      }
    }
  } catch {
    // fallback below
  }
  return 'gen-lang-client-0744147914';
})();

const SUPER_ADMIN_EMAIL = 'derevyov@gmail.com';
let firebaseCertsCache: { expiresAt: number; certs: Record<string, string> } | null = null;

async function getFirebasePublicCerts(): Promise<Record<string, string>> {
  if (firebaseCertsCache && Date.now() < firebaseCertsCache.expiresAt) {
    return firebaseCertsCache.certs;
  }
  const res = await fetch(
    'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com',
    { signal: AbortSignal.timeout(8000) }
  );
  if (!res.ok) throw new Error('Failed to fetch Firebase public certs');
  const certs = (await res.json()) as Record<string, string>;
  const cc = res.headers.get('cache-control') || '';
  const maxAgeMatch = /max-age=(\d+)/i.exec(cc);
  const ttlSec = maxAgeMatch ? Math.min(21600, Math.max(300, Number(maxAgeMatch[1]))) : 3600;
  firebaseCertsCache = { expiresAt: Date.now() + ttlSec * 1000, certs };
  return certs;
}

interface VerifiedFirebaseUser {
  uid: string;
  email: string;
  name?: string;
}

async function verifyFirebaseUserToken(idToken: string): Promise<VerifiedFirebaseUser | null> {
  if (!idToken || idToken.length > 8192) return null;
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as {
      alg?: string;
      kid?: string;
    };
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;
    const certs = await getFirebasePublicCerts();
    const cert = certs[header.kid];
    if (!cert) return null;

    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${parts[0]}.${parts[1]}`);
    verifier.end();
    const sigBuf = Buffer.from(parts[2], 'base64url');
    if (!verifier.verify(cert, sigBuf)) return null;

    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      aud?: string;
      iss?: string;
      exp?: number;
      sub?: string;
      user_id?: string;
      email?: string;
      email_verified?: boolean;
      name?: string;
    };
    const nowSec = Math.floor(Date.now() / 1000);
    const uid = typeof payload.sub === 'string' ? payload.sub : typeof payload.user_id === 'string' ? payload.user_id : '';
    if (
      payload.aud !== FIREBASE_PROJECT_ID ||
      payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}` ||
      typeof payload.exp !== 'number' ||
      payload.exp < nowSec ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(uid) ||
      payload.email_verified !== true ||
      typeof payload.email !== 'string' ||
      payload.email.length < 3
    ) {
      return null;
    }
    return {
      uid,
      email: payload.email.trim().toLowerCase().slice(0, 120),
      name: typeof payload.name === 'string' ? payload.name.trim().slice(0, 80) : undefined,
    };
  } catch {
    return null;
  }
}

async function verifyFirebaseSuperAdminToken(idToken: string): Promise<boolean> {
  const user = await verifyFirebaseUserToken(idToken);
  return Boolean(user && user.email === SUPER_ADMIN_EMAIL);
}

function sanitizeAuthLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\r\n|]+/g, ' ').trim().slice(0, 110);
  return cleaned.length > 0 ? cleaned : undefined;
}

let auditVisits: StoredVisitEvent[] = (() => {
  try {
    if (!fs.existsSync(AUDIT_STORE_PATH)) return [];
    const parsed = JSON.parse(fs.readFileSync(AUDIT_STORE_PATH, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    const cutoff = Date.now() - AUDIT_RETENTION_MS;
    return parsed
      .filter(
        (v): v is StoredVisitEvent =>
          Boolean(v) &&
          typeof v.ts === 'number' &&
          v.ts >= cutoff &&
          typeof v.visitorId === 'string' &&
          typeof v.isAuthenticated === 'boolean'
      )
      .slice(-AUDIT_MAX_EVENTS);
  } catch {
    return [];
  }
})();

const lastVisitByKey = new Map<string, number>();
let auditSaveTimer: ReturnType<typeof setTimeout> | null = null;

function recordAuditVisit(
  visitorId: string,
  isAuthenticated: boolean,
  authProvider?: 'google' | 'telegram',
  authLabel?: string
): void {
  const now = Date.now();
  const dedupKey = `${visitorId}:${isAuthenticated ? '1' : '0'}:${authProvider || ''}`;
  const lastTs = lastVisitByKey.get(dedupKey) || 0;
  if (now - lastTs < AUDIT_DEDUP_MS) {
    // Still upgrade existing recent visit entry if it didn't have authLabel yet
    if (isAuthenticated && authLabel) {
      for (let i = auditVisits.length - 1; i >= Math.max(0, auditVisits.length - 40); i--) {
        if (
          auditVisits[i].visitorId === visitorId &&
          auditVisits[i].isAuthenticated &&
          !auditVisits[i].authLabel
        ) {
          auditVisits[i].authLabel = authLabel;
          if (authProvider) auditVisits[i].authProvider = authProvider;
          scheduleAuditFlush();
          break;
        }
      }
    }
    return;
  }

  lastVisitByKey.set(dedupKey, now);
  if (lastVisitByKey.size > 4000) {
    const stale = now - AUDIT_DEDUP_MS;
    for (const [k, ts] of lastVisitByKey.entries()) {
      if (ts < stale) lastVisitByKey.delete(k);
    }
  }

  const cutoff = now - AUDIT_RETENTION_MS;
  if (auditVisits.length > 0 && auditVisits[0].ts < cutoff) {
    auditVisits = auditVisits.filter((v) => v.ts >= cutoff);
  }

  auditVisits.push({
    ts: now,
    visitorId,
    isAuthenticated,
    ...(isAuthenticated && authProvider ? { authProvider } : {}),
    ...(isAuthenticated && authLabel ? { authLabel } : {}),
  });
  if (auditVisits.length > AUDIT_MAX_EVENTS) {
    auditVisits = auditVisits.slice(-AUDIT_MAX_EVENTS);
  }
  scheduleAuditFlush();
}

function scheduleAuditFlush(): void {
  if (auditSaveTimer) return;
  auditSaveTimer = setTimeout(() => {
    auditSaveTimer = null;
    try {
      fs.writeFileSync(AUDIT_STORE_PATH, JSON.stringify(auditVisits));
    } catch {
      // Ephemeral memory fallback is fine if disk is read-only
    }
  }, 3000);
}

// 30-day rolling archive of DPEM queue outage hours & street incidents (zero PII, zero extra upstream fetches)
const analyticsArchive: OutageAnalyticsPayload = (() => {
  try {
    if (!fs.existsSync(ANALYTICS_STORE_PATH)) {
      return { updatedAt: new Date().toISOString(), days: [], streetIncidents: [] };
    }
    const raw = JSON.parse(fs.readFileSync(ANALYTICS_STORE_PATH, 'utf8')) as Partial<OutageAnalyticsPayload>;
    return {
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
      days: Array.isArray(raw.days) ? raw.days.slice(-ANALYTICS_MAX_DAYS) : [],
      streetIncidents: Array.isArray(raw.streetIncidents)
        ? raw.streetIncidents.slice(0, ANALYTICS_MAX_INCIDENTS)
        : [],
    };
  } catch {
    return { updatedAt: new Date().toISOString(), days: [], streetIncidents: [] };
  }
})();

let analyticsSaveTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleAnalyticsFlush(): void {
  if (analyticsSaveTimer) return;
  analyticsSaveTimer = setTimeout(() => {
    analyticsSaveTimer = null;
    try {
      fs.writeFileSync(ANALYTICS_STORE_PATH, JSON.stringify(analyticsArchive));
    } catch {
      // ignore read-only disk
    }
  }, 4000);
}

function getKyivTodayIso(): string {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = fmt.formatToParts(new Date());
  const pick = (t: string) => parts.find((p) => p.type === t)?.value || '01';
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

function extractIncidentStreets(text: string): string[] {
  const re =
    /(?:вул\.?|просп\.?|пр-т\.?|пр\.?|бул\.?|б-р\.?|пров\.?|площа|пл\.?|мкрн\.?|кв\.?)\s*[А-ЯІЇЄҐа-яіїєґ'’\-]{3,28}(?:\s+[А-ЯІЇЄҐа-яіїєґ'’\-]{3,24})?/gi;
  const found: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const clean = m[0].replace(/[.,;:\s]+$/, '').trim();
    if (clean.length >= 5) found.push(clean);
  }
  return [...new Set(found)];
}

function recordDpemPayloadToAnalytics(payload: DpemApiPayload): void {
  const nowIso = new Date().toISOString();
  const daysMap = new Map<string, ArchivedDaySnapshot>();
  for (const d of analyticsArchive.days) {
    daysMap.set(d.date, d);
  }

  for (const [date, day] of Object.entries(payload.scheduleByDate || {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !day?.queues) continue;
    const queueOffHours: Partial<Record<SubqueueId, number>> = {};
    const queueSwitchOffHours: Partial<Record<SubqueueId, number>> = {};
    const queueSwitchOnHours: Partial<Record<SubqueueId, number>> = {};
    const queuePossibleHours: Partial<Record<SubqueueId, number>> = {};
    const queueOffSlotMask: Partial<Record<SubqueueId, string>> = {};

    for (const q of SUBQUEUES) {
      const slots = day.queues[q];
      if (!Array.isArray(slots) || slots.length === 0) continue;
      let off = 0;
      let swOff = 0;
      let swOn = 0;
      let poss = 0;
      let mask = '';
      for (let i = 0; i < Math.min(48, slots.length); i++) {
        const s = slots[i];
        if (s === 'off') {
          off += 0.5;
          mask += '1';
        } else if (s === 'switch_off') {
          swOff += 0.5;
          mask += '2';
        } else if (s === 'switch_on') {
          swOn += 0.5;
          mask += '3';
        } else if (s === 'possible') {
          poss += 0.5;
          mask += '4';
        } else {
          mask += '0';
        }
      }
      queueOffHours[q] = off;
      queueSwitchOffHours[q] = swOff;
      queueSwitchOnHours[q] = swOn;
      queuePossibleHours[q] = poss;
      if (mask.length === 48) {
        queueOffSlotMask[q] = mask;
      }
    }

    const existing = daysMap.get(date);
    if (!existing || existing.source === 'fallback' || payload.source === 'live') {
      const mergedMasks = {
        ...(existing?.queueOffSlotMask || {}),
        ...queueOffSlotMask,
      };
      daysMap.set(date, {
        date,
        queueOffHours,
        queueSwitchOffHours,
        queueSwitchOnHours,
        queuePossibleHours,
        ...(Object.keys(mergedMasks).length > 0 ? { queueOffSlotMask: mergedMasks } : {}),
        source: payload.source,
        updatedAt: nowIso,
      });
    }
  }

  analyticsArchive.days = [...daysMap.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-ANALYTICS_MAX_DAYS);

  const todayIso = getKyivTodayIso();
  const incMap = new Map<string, ArchivedStreetIncident>();
  for (const inc of analyticsArchive.streetIncidents) {
    incMap.set(inc.id, inc);
  }

  const allNotices = [
    ...(payload.operOutages || []),
    ...(payload.emergencyOutages || []),
    ...(payload.plannedOutages || []),
  ];
  for (const notice of allNotices) {
    const rawText = `${notice.substation || ''} ${notice.feeder || ''} ${notice.description}`;
    const streets = extractIncidentStreets(rawText);
    for (const street of streets) {
      const hash = crypto
        .createHash('sha1')
        .update(`${todayIso}:${notice.type}:${street.toLowerCase()}:${notice.description.slice(0, 80)}`)
        .digest('hex')
        .slice(0, 12);
      const id = `inc_${todayIso}_${hash}`;
      if (!incMap.has(id)) {
        incMap.set(id, {
          id,
          date: todayIso,
          street,
          kind: notice.type,
          summary: notice.description.slice(0, 160),
        });
      }
    }
  }

  for (const tr of payload.autoTransfers || []) {
    if (!tr.street) continue;
    const hash = crypto
      .createHash('sha1')
      .update(`${todayIso}:transfer:${tr.street.toLowerCase()}:${tr.targetQueue}`)
      .digest('hex')
      .slice(0, 12);
    const id = `inc_${todayIso}_${hash}`;
    if (!incMap.has(id)) {
      incMap.set(id, {
        id,
        date: todayIso,
        street: tr.street,
        kind: 'transfer',
        summary: `Перенос на ${tr.targetQueue} (${tr.houses.join(', ')})`.slice(0, 160),
      });
    }
  }

  const minDate =
    analyticsArchive.days.length > 0 ? analyticsArchive.days[0].date : todayIso;
  analyticsArchive.streetIncidents = [...incMap.values()]
    .filter((i) => i.date >= minDate)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, ANALYTICS_MAX_INCIDENTS);
  analyticsArchive.updatedAt = nowIso;
  scheduleAnalyticsFlush();
}

async function startServer() {
  const app = express();

  app.get('/api/dpem', async (req, res) => {
    try {
      const force = req.query.force === '1';
      const payload = await fetchDpemPayload(force);
      res.setHeader('Cache-Control', 'public, max-age=180');
      res.json(payload);
    } catch (err) {
      const fallback = getFallbackSeedPayload();
      res.status(200).json({
        fetchedAt: new Date().toISOString(),
        source: 'fallback',
        warning: err instanceof Error ? err.message : 'Помилка опитування ДПЕМ',
        operUpdatedAt: null,
        emergencyUpdatedAt: null,
        plannedUpdatedAt: null,
        scheduleByDate: fallback.scheduleByDate,
        feederRows: fallback.feederRows,
        operOutages: [],
        emergencyOutages: [],
        plannedOutages: [],
        autoTransfers: [],
      } satisfies DpemApiPayload);
    }
  });

  app.get('/api/analytics/outages', async (_req, res) => {
    try {
      if (analyticsArchive.days.length === 0) {
        await fetchDpemPayload(false);
      }
      res.setHeader('Cache-Control', 'public, max-age=180');
      res.json(analyticsArchive);
    } catch {
      res.status(200).json(analyticsArchive);
    }
  });

  // Lightweight visit beacon (1 request per session; 10 min server dedup)
  app.post('/api/audit/visit', express.json({ limit: '4kb' }), (req, res) => {
    const body = req.body as
      | {
          visitorId?: unknown;
          isAuthenticated?: unknown;
          authProvider?: unknown;
          authLabel?: unknown;
        }
      | undefined;
    const rawId = typeof body?.visitorId === 'string' ? body.visitorId.trim() : '';
    const isAuthenticated = body?.isAuthenticated === true;

    if (!/^[a-zA-Z0-9_-]{6,64}$/.test(rawId)) {
      res.status(400).json({ ok: false });
      return;
    }

    const authProvider =
      body?.authProvider === 'google' || body?.authProvider === 'telegram'
        ? body.authProvider
        : undefined;
    const authLabel = isAuthenticated ? sanitizeAuthLabel(body?.authLabel) : undefined;

    recordAuditVisit(rawId, isAuthenticated, authProvider, authLabel);
    res.status(204).end();
  });

  app.get('/api/audit/stats', async (req, res) => {
    const now = Date.now();
    const cutoff = now - AUDIT_RETENTION_MS;
    const activeCutoff = now - 15 * 60 * 1000;
    const recent = auditVisits.filter((v) => v.ts >= cutoff);

    // Reveal authorized user login labels ONLY to cryptographically verified Admins
    const fbToken = String(req.header('x-firebase-token') || '').trim();
    const authHeader = req.headers.authorization || '';
    const tgToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const tgSession = tgToken ? verifyTelegramSessionToken(tgToken) : null;
    const isVerifiedAdmin =
      Boolean(tgSession?.isTelegramAdmin) || (fbToken ? await verifyFirebaseSuperAdminToken(fbToken) : false);

    const loggedInVisitors = new Set<string>();
    const anonVisitors = new Set<string>();
    const activeLoggedIn = new Set<string>();
    const activeAnon = new Set<string>();
    let totalAnonymousVisits = 0;
    let totalLoggedInVisits = 0;

    for (const v of recent) {
      if (v.isAuthenticated) {
        totalLoggedInVisits++;
        loggedInVisitors.add(v.visitorId);
        if (v.ts >= activeCutoff) activeLoggedIn.add(v.visitorId);
      } else {
        totalAnonymousVisits++;
        anonVisitors.add(v.visitorId);
        if (v.ts >= activeCutoff) activeAnon.add(v.visitorId);
      }
    }

    // Do not double-count a browser that started anonymous and then signed in
    for (const id of loggedInVisitors) {
      anonVisitors.delete(id);
    }
    for (const id of activeLoggedIn) {
      activeAnon.delete(id);
    }

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      uniqueAnonymous: anonVisitors.size,
      uniqueLoggedIn: loggedInVisitors.size,
      totalAnonymousVisits,
      totalLoggedInVisits,
      activeLast15mAnon: activeAnon.size,
      activeLast15mLoggedIn: activeLoggedIn.size,
      visits: recent.slice(-1500).map((v) => ({
        ts: v.ts,
        isAuthenticated: v.isAuthenticated,
        visitorTag: v.visitorId.slice(0, 6),
        ...(isVerifiedAdmin && v.isAuthenticated && v.authProvider
          ? { authProvider: v.authProvider }
          : {}),
        ...(isVerifiedAdmin && v.isAuthenticated && v.authLabel
          ? { authLabel: v.authLabel }
          : {}),
      })),
    });
  });

  // ============================================================================
  // Telegram Mini App & Login Widget Cryptographic Authentication (HMAC-SHA256)
  // ============================================================================
  const SESSION_SECRET =
    process.env.SESSION_SIGNING_SECRET?.trim() ||
    (process.env.TELEGRAM_BOT_TOKEN?.trim()
      ? crypto
          .createHmac('sha256', process.env.TELEGRAM_BOT_TOKEN.trim())
          .update('dpem-tg-session-signing-v1')
          .digest('hex')
      : crypto.randomBytes(32).toString('hex'));
  const TELEGRAM_AUTH_MAX_AGE_SEC = 24 * 60 * 60; // 24h freshness window

  const DEFAULT_TELEGRAM_ADMIN_ID = 385900759;

  function parseTelegramAdminIds(): Set<number> {
    const raw = process.env.TELEGRAM_ADMIN_IDS || '';
    const set = new Set<number>([DEFAULT_TELEGRAM_ADMIN_ID]);
    for (const part of raw.split(',')) {
      const n = Number(part.trim());
      if (Number.isSafeInteger(n) && n > 0) set.add(n);
    }
    return set;
  }

  function sanitizeHttpsUrl(raw: unknown): string | undefined {
    if (typeof raw !== 'string' || !raw) return undefined;
    try {
      const u = new URL(raw);
      return u.protocol === 'https:' ? u.toString().slice(0, 300) : undefined;
    } catch {
      return undefined;
    }
  }

  function signTelegramSessionToken(payload: {
    id: number;
    firstName: string;
    lastName?: string;
    username?: string;
    photoUrl?: string;
    isTelegramAdmin: boolean;
  }): string {
    const exp = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60;
    const body = Buffer.from(JSON.stringify({ ...payload, exp })).toString('base64url');
    const sig = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
    return `${body}.${sig}`;
  }

  function verifyTelegramSessionToken(token: string): {
    id: number;
    firstName: string;
    lastName?: string;
    username?: string;
    photoUrl?: string;
    isTelegramAdmin: boolean;
  } | null {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [body, sig] = parts;
    const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    try {
      const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
        id: number;
        firstName: string;
        lastName?: string;
        username?: string;
        photoUrl?: string;
        isTelegramAdmin: boolean;
        exp: number;
      };
      if (typeof parsed.exp !== 'number' || parsed.exp < Math.floor(Date.now() / 1000)) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function verifyTimingSafeHex(actualHex: string, expectedHex: string): boolean {
    if (!/^[a-f0-9]{64}$/i.test(actualHex) || !/^[a-f0-9]{64}$/i.test(expectedHex)) {
      return false;
    }
    const a = Buffer.from(actualHex.toLowerCase(), 'hex');
    const b = Buffer.from(expectedHex.toLowerCase(), 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  // ============================================================================
  // Per-Telegram-User Favorites Sync (bridges Mini App favorites <-> Telegram Bot)
  // ============================================================================
  const TG_FAVORITES_STORE_PATH =
    process.env.TG_FAVORITES_STORE_PATH?.trim() ||
    path.join(SERVER_DATA_DIR, 'dpem_tg_user_favorites_v1.json');
  const TG_FAVORITES_MAX_ITEMS = 15;
  const TG_FAVORITES_MAX_USERS = 2000;
  const VALID_DUAL_TYPES: DualQueueType[] = ['none', 'backup', 'split_entrances', 'split_lifts'];

  const tgUserFavorites = new Map<string, TelegramFavoriteItem[]>();
  try {
    if (fs.existsSync(TG_FAVORITES_STORE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(TG_FAVORITES_STORE_PATH, 'utf8')) as Record<
        string,
        unknown
      >;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [uid, list] of Object.entries(parsed)) {
          if (!/^\d{4,20}$/.test(uid) || !Array.isArray(list)) continue;
          const clean = sanitizeTelegramFavoritesList(list);
          if (clean.length > 0) tgUserFavorites.set(uid, clean);
        }
      }
    }
  } catch {
    // start empty on corrupted cache
  }

  let tgFavoritesFlushTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleTgFavoritesFlush() {
    if (tgFavoritesFlushTimer) return;
    tgFavoritesFlushTimer = setTimeout(() => {
      tgFavoritesFlushTimer = null;
      try {
        const obj: Record<string, TelegramFavoriteItem[]> = {};
        for (const [uid, items] of tgUserFavorites.entries()) {
          obj[uid] = items;
        }
        fs.writeFileSync(TG_FAVORITES_STORE_PATH, JSON.stringify(obj), 'utf8');
      } catch {
        // ignore ephemeral write failure
      }
    }, 1500);
  }

  function sanitizeTelegramFavoritesList(raw: unknown): TelegramFavoriteItem[] {
    if (!Array.isArray(raw)) return [];
    const out: TelegramFavoriteItem[] = [];
    const seen = new Set<string>();
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const q = typeof e.queue === 'string' ? e.queue.trim() : '';
      if (!SUBQUEUES.includes(q as SubqueueId)) continue;
      const label =
        typeof e.label === 'string'
          ? e.label.replace(/[\r\n<>]+/g, ' ').trim().slice(0, 72)
          : '';
      if (!label) continue;
      const sq =
        typeof e.secondaryQueue === 'string' && SUBQUEUES.includes(e.secondaryQueue as SubqueueId)
          ? (e.secondaryQueue as SubqueueId)
          : undefined;
      const dt =
        typeof e.dualType === 'string' && VALID_DUAL_TYPES.includes(e.dualType as DualQueueType)
          ? (e.dualType as DualQueueType)
          : undefined;
      const isHome = e.isHome === true;
      const dedupKey = `${label.toLowerCase()}|${q}|${sq || ''}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      out.push({
        label,
        queue: q as SubqueueId,
        ...(sq && sq !== q ? { secondaryQueue: sq } : {}),
        ...(dt && dt !== 'none' ? { dualType: dt } : {}),
        ...(isHome ? { isHome: true } : {}),
      });
      if (out.length >= TG_FAVORITES_MAX_ITEMS) break;
    }
    return out;
  }

  function getTelegramUserFavorites(userId: number): TelegramFavoriteItem[] {
    return tgUserFavorites.get(String(userId)) || [];
  }

  function setTelegramUserFavorites(
    userId: number,
    items: TelegramFavoriteItem[]
  ): TelegramFavoriteItem[] {
    const clean = sanitizeTelegramFavoritesList(items);
    const key = String(userId);
    if (clean.length === 0) {
      tgUserFavorites.delete(key);
    } else {
      if (!tgUserFavorites.has(key) && tgUserFavorites.size >= TG_FAVORITES_MAX_USERS) {
        const oldest = tgUserFavorites.keys().next().value;
        if (oldest) tgUserFavorites.delete(oldest);
      }
      tgUserFavorites.set(key, clean);
    }
    scheduleTgFavoritesFlush();
    return clean;
  }

  function toggleTelegramUserFavoriteQueue(
    userId: number,
    queue: SubqueueId
  ): { added: boolean; items: TelegramFavoriteItem[] } {
    const current = getTelegramUserFavorites(userId);
    const existingIdx = current.findIndex(
      (f) => f.queue === queue && !f.secondaryQueue && f.label === `Черга ${queue.replace('-', '.')}`
    );
    const anyWithQueueIdx = current.findIndex((f) => f.queue === queue);
    if (existingIdx !== -1) {
      const next = current.filter((_, i) => i !== existingIdx);
      return { added: false, items: setTelegramUserFavorites(userId, next) };
    }
    if (anyWithQueueIdx !== -1 && current.length >= TG_FAVORITES_MAX_ITEMS) {
      return { added: false, items: current };
    }
    const next: TelegramFavoriteItem[] = [
      ...current,
      { label: `Черга ${queue.replace('-', '.')}`, queue },
    ];
    return { added: true, items: setTelegramUserFavorites(userId, next) };
  }

  // ============================================================================
  // Google <-> Telegram Account Linking & Full Favorites Bidirectional Sync
  // ============================================================================
  interface AccountLinkRecord {
    googleUid: string;
    googleEmail: string;
    googleName?: string;
    telegramId: number;
    telegramUsername?: string;
    telegramFirstName?: string;
    linkedAt: string;
    linkProof: string;
  }

  interface StoredFullFavoritesRecord {
    myHomeKey: string | null;
    fullFavorites: FavoriteAddress[];
    updatedAt: string;
  }

  const ACCOUNT_LINKS_STORE_PATH = path.join(SERVER_DATA_DIR, 'dpem_account_links_v1.json');
  const TG_FULL_FAVORITES_STORE_PATH = path.join(SERVER_DATA_DIR, 'dpem_tg_full_favorites_v1.json');
  const LINK_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
  const LINK_MAX_RECORDS = 3000;

  function computeAccountLinkProof(googleUid: string, telegramId: number): string {
    return crypto
      .createHmac('sha256', SESSION_SECRET)
      .update(`tg-link-v1:${googleUid}:${telegramId}`)
      .digest('hex')
      .slice(0, 32);
  }

  function verifyAccountLinkProof(googleUid: string, telegramId: number, proof: string): boolean {
    if (typeof proof !== 'string' || !/^[a-f0-9]{32}$/i.test(proof)) return false;
    const expected = computeAccountLinkProof(googleUid, telegramId);
    const a = Buffer.from(proof.toLowerCase(), 'utf8');
    const b = Buffer.from(expected.toLowerCase(), 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function sanitizeFullFavoritesList(raw: unknown): FavoriteAddress[] {
    if (!Array.isArray(raw)) return [];
    const out: FavoriteAddress[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const e = item as Record<string, unknown>;
      const key = typeof e.key === 'string' ? e.key.trim().slice(0, 160) : '';
      if (!key || seen.has(key)) continue;
      const street = typeof e.street === 'string' ? e.street.replace(/[\r\n<>]+/g, ' ').trim().slice(0, 100) : '';
      const label = typeof e.label === 'string' ? e.label.replace(/[\r\n<>]+/g, ' ').trim().slice(0, 100) : undefined;
      if (!street && !label) continue;
      const house = typeof e.house === 'string' ? e.house.replace(/[\r\n<>]+/g, ' ').trim().slice(0, 32) : '';
      const note = typeof e.note === 'string' ? e.note.replace(/[\r\n<>]+/g, ' ').trim().slice(0, 120) : '';
      const buildingId = typeof e.buildingId === 'string' ? e.buildingId.trim().slice(0, 120) : key;
      const queue =
        typeof e.queue === 'string' && SUBQUEUES.includes(e.queue as SubqueueId)
          ? (e.queue as SubqueueId)
          : undefined;
      const feeder = typeof e.feeder === 'string' ? e.feeder.trim().slice(0, 80) : undefined;
      const lat = typeof e.lat === 'number' && Number.isFinite(e.lat) ? e.lat : 0;
      const lng = typeof e.lng === 'number' && Number.isFinite(e.lng) ? e.lng : 0;
      const savedAt =
        typeof e.savedAt === 'string' && e.savedAt.length >= 10
          ? e.savedAt.slice(0, 40)
          : new Date().toISOString();
      seen.add(key);
      out.push({
        id: typeof e.id === 'string' && e.id.trim() ? e.id.trim().slice(0, 80) : `fav_sync_${out.length}`,
        key,
        buildingId,
        street: street || label || '',
        house,
        ...(label ? { label } : {}),
        note,
        ...(queue ? { queue } : {}),
        ...(feeder ? { feeder } : {}),
        lat,
        lng,
        savedAt,
      });
      if (out.length >= 30) break;
    }
    return out;
  }

  const linkByGoogleUid = new Map<string, AccountLinkRecord>();
  const linkByTelegramId = new Map<number, AccountLinkRecord>();
  const tgUserFullFavorites = new Map<string, StoredFullFavoritesRecord>();
  const pendingLinkCodes = new Map<
    string,
    { code: string; googleUid: string; googleEmail: string; googleName?: string; expiresAt: number }
  >();

  // Load persisted account links
  try {
    if (fs.existsSync(ACCOUNT_LINKS_STORE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(ACCOUNT_LINKS_STORE_PATH, 'utf8')) as unknown;
      if (Array.isArray(parsed)) {
        for (const rec of parsed) {
          if (
            rec &&
            typeof rec === 'object' &&
            typeof (rec as AccountLinkRecord).googleUid === 'string' &&
            typeof (rec as AccountLinkRecord).telegramId === 'number' &&
            Number.isSafeInteger((rec as AccountLinkRecord).telegramId)
          ) {
            const r = rec as AccountLinkRecord;
            const normalized: AccountLinkRecord = {
              googleUid: r.googleUid,
              googleEmail: typeof r.googleEmail === 'string' ? r.googleEmail : '',
              googleName: typeof r.googleName === 'string' ? r.googleName : undefined,
              telegramId: r.telegramId,
              telegramUsername: typeof r.telegramUsername === 'string' ? r.telegramUsername : undefined,
              telegramFirstName: typeof r.telegramFirstName === 'string' ? r.telegramFirstName : undefined,
              linkedAt: typeof r.linkedAt === 'string' ? r.linkedAt : new Date().toISOString(),
              linkProof: computeAccountLinkProof(r.googleUid, r.telegramId),
            };
            linkByGoogleUid.set(normalized.googleUid, normalized);
            linkByTelegramId.set(normalized.telegramId, normalized);
          }
        }
      }
    }
  } catch {
    // ignore corrupted link cache
  }

  // Load persisted full favorites
  try {
    if (fs.existsSync(TG_FULL_FAVORITES_STORE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(TG_FULL_FAVORITES_STORE_PATH, 'utf8')) as Record<
        string,
        unknown
      >;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [uid, val] of Object.entries(parsed)) {
          if (!/^\d{4,20}$/.test(uid) || !val || typeof val !== 'object') continue;
          const v = val as Record<string, unknown>;
          const fullFavorites = sanitizeFullFavoritesList(v.fullFavorites);
          const myHomeKey =
            typeof v.myHomeKey === 'string' && v.myHomeKey.trim()
              ? v.myHomeKey.trim().slice(0, 160)
              : null;
          const updatedAt =
            typeof v.updatedAt === 'string' ? v.updatedAt.slice(0, 40) : new Date().toISOString();
          if (fullFavorites.length > 0 || myHomeKey) {
            tgUserFullFavorites.set(uid, { myHomeKey, fullFavorites, updatedAt });
          }
        }
      }
    }
  } catch {
    // ignore corrupted full favorites cache
  }

  let accountLinksFlushTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleAccountLinksFlush() {
    if (accountLinksFlushTimer) return;
    accountLinksFlushTimer = setTimeout(() => {
      accountLinksFlushTimer = null;
      try {
        fs.writeFileSync(
          ACCOUNT_LINKS_STORE_PATH,
          JSON.stringify(Array.from(linkByGoogleUid.values())),
          'utf8'
        );
      } catch {
        // ignore ephemeral write failure
      }
    }, 1000);
  }

  let tgFullFavsFlushTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleTgFullFavoritesFlush() {
    if (tgFullFavsFlushTimer) return;
    tgFullFavsFlushTimer = setTimeout(() => {
      tgFullFavsFlushTimer = null;
      try {
        const obj: Record<string, StoredFullFavoritesRecord> = {};
        for (const [uid, rec] of tgUserFullFavorites.entries()) {
          obj[uid] = rec;
        }
        fs.writeFileSync(TG_FULL_FAVORITES_STORE_PATH, JSON.stringify(obj), 'utf8');
      } catch {
        // ignore ephemeral write failure
      }
    }, 1200);
  }

  function saveAccountLink(params: {
    googleUid: string;
    googleEmail: string;
    googleName?: string;
    telegramId: number;
    telegramUsername?: string;
    telegramFirstName?: string;
  }): AccountLinkRecord {
    // Clean any old mapping for either side
    const prevByGoogle = linkByGoogleUid.get(params.googleUid);
    if (prevByGoogle && prevByGoogle.telegramId !== params.telegramId) {
      linkByTelegramId.delete(prevByGoogle.telegramId);
    }
    const prevByTg = linkByTelegramId.get(params.telegramId);
    if (prevByTg && prevByTg.googleUid !== params.googleUid) {
      linkByGoogleUid.delete(prevByTg.googleUid);
    }
    if (linkByGoogleUid.size >= LINK_MAX_RECORDS) {
      const oldest = linkByGoogleUid.values().next().value;
      if (oldest) {
        linkByGoogleUid.delete(oldest.googleUid);
        linkByTelegramId.delete(oldest.telegramId);
      }
    }
    const record: AccountLinkRecord = {
      googleUid: params.googleUid,
      googleEmail: params.googleEmail.slice(0, 120),
      googleName: params.googleName?.slice(0, 80),
      telegramId: params.telegramId,
      telegramUsername: params.telegramUsername?.replace(/^@/, '').slice(0, 64),
      telegramFirstName: params.telegramFirstName?.slice(0, 80),
      linkedAt: new Date().toISOString(),
      linkProof: computeAccountLinkProof(params.googleUid, params.telegramId),
    };
    linkByGoogleUid.set(record.googleUid, record);
    linkByTelegramId.set(record.telegramId, record);
    scheduleAccountLinksFlush();
    return record;
  }

  function removeAccountLinkByGoogleUid(googleUid: string): boolean {
    const existing = linkByGoogleUid.get(googleUid);
    if (!existing) return false;
    linkByGoogleUid.delete(googleUid);
    linkByTelegramId.delete(existing.telegramId);
    scheduleAccountLinksFlush();
    return true;
  }

  function removeAccountLinkByTelegramId(telegramId: number): boolean {
    const existing = linkByTelegramId.get(telegramId);
    if (!existing) return false;
    linkByTelegramId.delete(telegramId);
    linkByGoogleUid.delete(existing.googleUid);
    scheduleAccountLinksFlush();
    return true;
  }

  function generateLinkCodeForGoogleUser(user: VerifiedFirebaseUser): string {
    const now = Date.now();
    for (const [k, v] of pendingLinkCodes.entries()) {
      if (v.expiresAt <= now || v.googleUid === user.uid) {
        pendingLinkCodes.delete(k);
      }
    }
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(8);
    let code = '';
    for (let i = 0; i < 8; i++) {
      code += alphabet[bytes[i] % alphabet.length];
    }
    pendingLinkCodes.set(code, {
      code,
      googleUid: user.uid,
      googleEmail: user.email,
      googleName: user.name,
      expiresAt: now + LINK_CODE_TTL_MS,
    });
    return code;
  }

  function completeAccountLinkFromBot(
    rawCode: string,
    tgUser: { id: number; username?: string; firstName?: string }
  ): { ok: boolean; googleEmail?: string; googleName?: string; favCount?: number; error?: string } {
    const cleaned = rawCode.replace(/^link[_-]?/i, '').trim().toUpperCase();
    if (!/^[A-Z0-9]{6,16}$/.test(cleaned)) {
      return { ok: false, error: 'Невірний формат коду привʼязки.' };
    }
    const entry = pendingLinkCodes.get(cleaned);
    if (!entry) {
      return {
        ok: false,
        error: 'Код привʼязки не знайдено або вже використано. Згенеруйте новий код на сайті.',
      };
    }
    pendingLinkCodes.delete(cleaned);
    if (entry.expiresAt < Date.now()) {
      return {
        ok: false,
        error: 'Термін дії коду (10 хв) минув. Згенеруйте новий код на сайті.',
      };
    }
    const record = saveAccountLink({
      googleUid: entry.googleUid,
      googleEmail: entry.googleEmail,
      googleName: entry.googleName,
      telegramId: tgUser.id,
      telegramUsername: tgUser.username,
      telegramFirstName: tgUser.firstName,
    });
    const favCount = getTelegramUserFavorites(tgUser.id).length;
    return {
      ok: true,
      googleEmail: record.googleEmail,
      googleName: record.googleName,
      favCount,
    };
  }

  function setTelegramUserFullFavorites(
    telegramId: number,
    myHomeKey: string | null,
    fullFavorites: FavoriteAddress[]
  ): StoredFullFavoritesRecord {
    const cleanFavs = sanitizeFullFavoritesList(fullFavorites);
    const cleanHome = myHomeKey && myHomeKey.trim() ? myHomeKey.trim().slice(0, 160) : null;
    const rec: StoredFullFavoritesRecord = {
      myHomeKey: cleanHome,
      fullFavorites: cleanFavs,
      updatedAt: new Date().toISOString(),
    };
    const key = String(telegramId);
    if (!tgUserFullFavorites.has(key) && tgUserFullFavorites.size >= TG_FAVORITES_MAX_USERS) {
      const oldest = tgUserFullFavorites.keys().next().value;
      if (oldest) tgUserFullFavorites.delete(oldest);
    }
    tgUserFullFavorites.set(key, rec);
    scheduleTgFullFavoritesFlush();
    return rec;
  }

  function getTelegramUserFullFavorites(telegramId: number): StoredFullFavoritesRecord | null {
    return tgUserFullFavorites.get(String(telegramId)) || null;
  }

  app.get('/api/telegram/favorites', (req, res) => {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const session = token ? verifyTelegramSessionToken(token) : null;
    res.setHeader('Cache-Control', 'no-store');
    if (!session) {
      res.status(401).json({ error: 'Потрібна авторизація Telegram' });
      return;
    }
    const fullRec = getTelegramUserFullFavorites(session.id);
    const linked = linkByTelegramId.get(session.id) || null;
    res.json({
      favorites: getTelegramUserFavorites(session.id),
      fullFavorites: fullRec?.fullFavorites || [],
      myHomeKey: fullRec?.myHomeKey || null,
      updatedAt: fullRec?.updatedAt || null,
      linkedGoogle: linked
        ? {
            email: linked.googleEmail,
            name: linked.googleName || null,
            linkedAt: linked.linkedAt,
          }
        : null,
    });
  });

  app.post('/api/telegram/favorites', express.json({ limit: '48kb' }), (req, res) => {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const session = token ? verifyTelegramSessionToken(token) : null;
    res.setHeader('Cache-Control', 'no-store');
    if (!session) {
      res.status(401).json({ error: 'Потрібна авторизація Telegram' });
      return;
    }
    const body = req.body as
      | { favorites?: unknown; fullFavorites?: unknown; myHomeKey?: unknown }
      | undefined;
    const saved = setTelegramUserFavorites(session.id, sanitizeTelegramFavoritesList(body?.favorites));
    let fullUpdatedAt: string | null = null;
    if (Array.isArray(body?.fullFavorites) || body?.myHomeKey !== undefined) {
      const cleanHome =
        typeof body?.myHomeKey === 'string' && body.myHomeKey.trim()
          ? body.myHomeKey.trim().slice(0, 160)
          : null;
      const fullRec = setTelegramUserFullFavorites(
        session.id,
        cleanHome,
        sanitizeFullFavoritesList(body?.fullFavorites)
      );
      fullUpdatedAt = fullRec.updatedAt;
    }
    res.json({ ok: true, count: saved.length, favorites: saved, updatedAt: fullUpdatedAt });
  });

  // Google <-> Telegram Account Link Status & Sync Endpoints (authenticated by RS256 Firebase ID token)
  app.get('/api/account/link-status', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const fbToken = String(req.header('x-firebase-token') || '').trim();
    const fbUser = fbToken ? await verifyFirebaseUserToken(fbToken) : null;
    if (!fbUser) {
      res.status(401).json({ error: 'Потрібна авторизація Google' });
      return;
    }
    const link = linkByGoogleUid.get(fbUser.uid) || null;
    if (!link) {
      res.json({ linked: false });
      return;
    }
    const fullRec = getTelegramUserFullFavorites(link.telegramId);
    res.json({
      linked: true,
      link: {
        telegramId: link.telegramId,
        telegramUsername: link.telegramUsername || null,
        telegramFirstName: link.telegramFirstName || null,
        linkedAt: link.linkedAt,
        linkProof: link.linkProof,
      },
      botFavorites: getTelegramUserFavorites(link.telegramId),
      fullFavorites: fullRec?.fullFavorites || [],
      myHomeKey: fullRec?.myHomeKey || null,
      updatedAt: fullRec?.updatedAt || null,
    });
  });

  app.post('/api/account/link-telegram/start', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const fbToken = String(req.header('x-firebase-token') || '').trim();
    const fbUser = fbToken ? await verifyFirebaseUserToken(fbToken) : null;
    if (!fbUser) {
      res.status(401).json({ error: 'Потрібна авторизація Google' });
      return;
    }
    const code = generateLinkCodeForGoogleUser(fbUser);
    const diag = telegramBotStatus.getDiagnostics();
    const botUsername = (
      diag.resolvedBotUsername ||
      process.env.TELEGRAM_BOT_USERNAME ||
      'Map_light_asgard_bot'
    )
      .trim()
      .replace(/^@/, '');
    res.json({
      code,
      expiresInSec: Math.round(LINK_CODE_TTL_MS / 1000),
      botUsername,
      deepLinkUrl: `https://t.me/${botUsername}?start=link_${code}`,
    });
  });

  app.post('/api/account/link-telegram/direct', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const fbToken = String(req.header('x-firebase-token') || '').trim();
    const authHeader = req.headers.authorization || '';
    const tgToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const [fbUser, tgSession] = await Promise.all([
      fbToken ? verifyFirebaseUserToken(fbToken) : Promise.resolve(null),
      Promise.resolve(tgToken ? verifyTelegramSessionToken(tgToken) : null),
    ]);
    if (!fbUser || !tgSession) {
      res.status(401).json({ error: 'Потрібні підтверджені сесії Google та Telegram' });
      return;
    }
    const record = saveAccountLink({
      googleUid: fbUser.uid,
      googleEmail: fbUser.email,
      googleName: fbUser.name,
      telegramId: tgSession.id,
      telegramUsername: tgSession.username,
      telegramFirstName: tgSession.firstName,
    });
    res.json({
      ok: true,
      link: {
        telegramId: record.telegramId,
        telegramUsername: record.telegramUsername || null,
        telegramFirstName: record.telegramFirstName || null,
        linkedAt: record.linkedAt,
        linkProof: record.linkProof,
      },
    });
  });

  app.post('/api/account/link-telegram/restore', express.json({ limit: '8kb' }), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const fbToken = String(req.header('x-firebase-token') || '').trim();
    const fbUser = fbToken ? await verifyFirebaseUserToken(fbToken) : null;
    if (!fbUser) {
      res.status(401).json({ error: 'Потрібна авторизація Google' });
      return;
    }
    const body = req.body as
      | {
          telegramId?: unknown;
          telegramUsername?: unknown;
          telegramFirstName?: unknown;
          linkProof?: unknown;
        }
      | undefined;
    const tgId = Number(body?.telegramId);
    const proof = typeof body?.linkProof === 'string' ? body.linkProof.trim() : '';
    if (!Number.isSafeInteger(tgId) || tgId <= 0 || !verifyAccountLinkProof(fbUser.uid, tgId, proof)) {
      res.status(403).json({ ok: false, error: 'Недійсний підпис звʼязки' });
      return;
    }
    const record = saveAccountLink({
      googleUid: fbUser.uid,
      googleEmail: fbUser.email,
      googleName: fbUser.name,
      telegramId: tgId,
      telegramUsername: typeof body?.telegramUsername === 'string' ? body.telegramUsername : undefined,
      telegramFirstName: typeof body?.telegramFirstName === 'string' ? body.telegramFirstName : undefined,
    });
    res.json({
      ok: true,
      link: {
        telegramId: record.telegramId,
        telegramUsername: record.telegramUsername || null,
        telegramFirstName: record.telegramFirstName || null,
        linkedAt: record.linkedAt,
        linkProof: record.linkProof,
      },
    });
  });

  app.delete('/api/account/link-telegram', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const fbToken = String(req.header('x-firebase-token') || '').trim();
    const authHeader = req.headers.authorization || '';
    const tgToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const fbUser = fbToken ? await verifyFirebaseUserToken(fbToken) : null;
    const tgSession = tgToken ? verifyTelegramSessionToken(tgToken) : null;
    if (!fbUser && !tgSession) {
      res.status(401).json({ error: 'Потрібна авторизація' });
      return;
    }
    let removed = false;
    if (fbUser) removed = removeAccountLinkByGoogleUid(fbUser.uid) || removed;
    if (tgSession) removed = removeAccountLinkByTelegramId(tgSession.id) || removed;
    res.json({ ok: true, removed });
  });

  app.post('/api/account/sync-favorites', express.json({ limit: '48kb' }), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const fbToken = String(req.header('x-firebase-token') || '').trim();
    const fbUser = fbToken ? await verifyFirebaseUserToken(fbToken) : null;
    if (!fbUser) {
      res.status(401).json({ error: 'Потрібна авторизація Google' });
      return;
    }
    const link = linkByGoogleUid.get(fbUser.uid);
    if (!link) {
      res.json({ ok: false, linked: false });
      return;
    }
    const body = req.body as
      | { favorites?: unknown; fullFavorites?: unknown; myHomeKey?: unknown }
      | undefined;
    const savedBot = setTelegramUserFavorites(
      link.telegramId,
      sanitizeTelegramFavoritesList(body?.favorites)
    );
    const cleanHome =
      typeof body?.myHomeKey === 'string' && body.myHomeKey.trim()
        ? body.myHomeKey.trim().slice(0, 160)
        : null;
    const fullRec = setTelegramUserFullFavorites(
      link.telegramId,
      cleanHome,
      sanitizeFullFavoritesList(body?.fullFavorites)
    );
    res.json({
      ok: true,
      linked: true,
      telegramId: link.telegramId,
      count: savedBot.length,
      updatedAt: fullRec.updatedAt,
    });
  });

  const telegramBotStatus = initTelegramBot({
    app,
    getDpemPayload: () => fetchDpemPayload(false),
    getUserFavorites: getTelegramUserFavorites,
    toggleUserFavoriteQueue: toggleTelegramUserFavoriteQueue,
    completeAccountLink: completeAccountLinkFromBot,
    getLinkedAccountInfo: (tgUserId: number) => {
      const link = linkByTelegramId.get(tgUserId);
      return link ? { googleEmail: link.googleEmail, googleName: link.googleName } : null;
    },
    unlinkTelegramAccount: removeAccountLinkByTelegramId,
  });

  app.get('/api/auth/telegram/config', (_req, res) => {
    const hasToken = Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim());
    const diag = telegramBotStatus.getDiagnostics();
    const rawUsername = (
      diag.resolvedBotUsername ||
      process.env.TELEGRAM_BOT_USERNAME ||
      ''
    )
      .trim()
      .replace(/^@/, '');
    const validUsername = /^[a-zA-Z0-9_]{3,64}$/.test(rawUsername) ? rawUsername : null;
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      enabled: hasToken,
      botUsername: hasToken ? validUsername : null,
      botMode: telegramBotStatus.mode,
      hasWebAppUrl: telegramBotStatus.hasWebAppUrl,
      profileSynced: diag.profileSynced,
    });
  });

  app.get('/api/auth/telegram/me', (req, res) => {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const session = token ? verifyTelegramSessionToken(token) : null;
    res.setHeader('Cache-Control', 'no-store');
    if (!session) {
      res.status(401).json({ verified: false });
      return;
    }
    res.json({
      verified: true,
      user: { ...session, verified: true },
    });
  });

  app.post('/api/auth/telegram', express.json({ limit: '8kb' }), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
    if (!botToken) {
      res.status(200).json({
        verified: false,
        configured: false,
        error: 'TELEGRAM_BOT_TOKEN не налаштовано на сервері',
      });
      return;
    }

    const body = req.body as {
      initData?: unknown;
      loginWidget?: Record<string, unknown>;
    };
    const nowSec = Math.floor(Date.now() / 1000);
    const adminIds = parseTelegramAdminIds();

    // Path 1: Telegram Mini App WebApp.initData verification
    if (typeof body?.initData === 'string' && body.initData.length > 0 && body.initData.length <= 4096) {
      const params = new URLSearchParams(body.initData);
      const hash = params.get('hash') || '';
      const authDate = Number(params.get('auth_date') || '0');
      if (
        !hash ||
        !Number.isFinite(authDate) ||
        nowSec - authDate > TELEGRAM_AUTH_MAX_AGE_SEC ||
        authDate > nowSec + 300
      ) {
        res.status(401).json({ verified: false, configured: true, error: 'Недійсний або застарілий підпис Telegram' });
        return;
      }

      const entries: string[] = [];
      params.forEach((val, key) => {
        if (key !== 'hash') entries.push(`${key}=${val}`);
      });
      entries.sort();
      const dataCheckString = entries.join('\n');

      const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
      const expectedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

      if (!verifyTimingSafeHex(hash, expectedHash)) {
        res.status(401).json({ verified: false, configured: true, error: 'Помилка перевірки підпису Telegram' });
        return;
      }

      try {
        const userJson = params.get('user');
        const parsedUser = userJson ? (JSON.parse(userJson) as Record<string, unknown>) : null;
        const id = Number(parsedUser?.id);
        if (!Number.isSafeInteger(id) || id <= 0) {
          res.status(400).json({ verified: false, configured: true, error: 'Некоректний профіль Telegram' });
          return;
        }
        const profile = {
          id,
          firstName: String(parsedUser?.first_name || 'Telegram').slice(0, 64),
          lastName: parsedUser?.last_name ? String(parsedUser.last_name).slice(0, 64) : undefined,
          username: parsedUser?.username ? String(parsedUser.username).slice(0, 64) : undefined,
          photoUrl: sanitizeHttpsUrl(parsedUser?.photo_url),
          isTelegramAdmin: adminIds.has(id),
        };
        const tgDisplayName = [profile.firstName, profile.lastName].filter(Boolean).join(' ').trim();
        const tgAuditLabel = sanitizeAuthLabel(
          `${tgDisplayName}${profile.username ? ` (@${profile.username})` : ''} · ID ${profile.id}`
        );
        recordAuditVisit(`tg_${profile.id}`, true, 'telegram', tgAuditLabel);
        const token = signTelegramSessionToken(profile);
        res.json({
          verified: true,
          configured: true,
          user: { ...profile, verified: true },
          token,
        });
        return;
      } catch {
        res.status(400).json({ verified: false, configured: true, error: 'Некоректний JSON профілю Telegram' });
        return;
      }
    }

    // Path 2: Telegram Login Widget verification (standard browser)
    if (body?.loginWidget && typeof body.loginWidget === 'object' && !Array.isArray(body.loginWidget)) {
      const w = body.loginWidget;
      const hash = typeof w.hash === 'string' ? w.hash : '';
      const authDate = Number(w.auth_date || 0);
      const id = Number(w.id || 0);
      if (
        !hash ||
        !Number.isSafeInteger(id) ||
        id <= 0 ||
        !Number.isFinite(authDate) ||
        nowSec - authDate > TELEGRAM_AUTH_MAX_AGE_SEC ||
        authDate > nowSec + 300
      ) {
        res.status(401).json({ verified: false, configured: true, error: 'Недійсні дані Telegram Login Widget' });
        return;
      }

      const allowedKeys = ['auth_date', 'first_name', 'id', 'last_name', 'photo_url', 'username'];
      const entries: string[] = [];
      for (const key of allowedKeys) {
        const v = w[key];
        if (v !== undefined && v !== null && v !== '') {
          entries.push(`${key}=${String(v)}`);
        }
      }
      entries.sort();
      const dataCheckString = entries.join('\n');

      const secretKey = crypto.createHash('sha256').update(botToken).digest();
      const expectedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

      if (!verifyTimingSafeHex(hash, expectedHash)) {
        res.status(401).json({ verified: false, configured: true, error: 'Помилка перевірки підпису Telegram Widget' });
        return;
      }

      const profile = {
        id,
        firstName: String(w.first_name || 'Telegram').slice(0, 64),
        lastName: w.last_name ? String(w.last_name).slice(0, 64) : undefined,
        username: w.username ? String(w.username).slice(0, 64) : undefined,
        photoUrl: sanitizeHttpsUrl(w.photo_url),
        isTelegramAdmin: adminIds.has(id),
      };
      const tgDisplayName = [profile.firstName, profile.lastName].filter(Boolean).join(' ').trim();
      const tgAuditLabel = sanitizeAuthLabel(
        `${tgDisplayName}${profile.username ? ` (@${profile.username})` : ''} · ID ${profile.id}`
      );
      recordAuditVisit(`tg_${profile.id}`, true, 'telegram', tgAuditLabel);
      const token = signTelegramSessionToken(profile);
      res.json({
        verified: true,
        configured: true,
        user: { ...profile, verified: true },
        token,
      });
      return;
    }

    res.status(400).json({ verified: false, configured: true, error: 'Відсутні дані Telegram для перевірки' });
  });

  // ============================================================================
  // Public Community Manual Points (shared across all visitors, incl. Telegram Mini App)
  // ============================================================================
  interface StoredPublicManualPoint {
    id: string;
    label: string;
    queue: SubqueueId;
    feeder: string;
    note: string;
    lat: number;
    lng: number;
    createdAt: string;
    authorName?: string;
    creatorHash?: string;
  }

  const PUBLIC_POINTS_PATH =
    process.env.PUBLIC_POINTS_PATH?.trim() ||
    path.join(SERVER_DATA_DIR, 'dpem_public_manual_points_v1.json');
  const PUBLIC_POINTS_MAX = 500;
  const PUBLIC_POINT_DEDUP_METERS = 15;
  const PUBLIC_POINT_RATE_WINDOW_MS = 60 * 60 * 1000;
  const PUBLIC_POINT_RATE_MAX = 20;
  const pointCreateRateByIp = new Map<string, number[]>();

  let publicManualPoints: StoredPublicManualPoint[] = [];
  try {
    if (fs.existsSync(PUBLIC_POINTS_PATH)) {
      const raw = JSON.parse(fs.readFileSync(PUBLIC_POINTS_PATH, 'utf8'));
      if (Array.isArray(raw)) {
        publicManualPoints = raw
          .filter(
            (p): p is StoredPublicManualPoint =>
              Boolean(p) &&
              typeof p.id === 'string' &&
              typeof p.label === 'string' &&
              typeof p.queue === 'string' &&
              SUBQUEUES.includes(p.queue as SubqueueId) &&
              typeof p.lat === 'number' &&
              typeof p.lng === 'number' &&
              typeof p.createdAt === 'string'
          )
          .slice(0, PUBLIC_POINTS_MAX);
      }
    }
  } catch {
    publicManualPoints = [];
  }

  let publicPointsFlushTimer: ReturnType<typeof setTimeout> | null = null;
  function schedulePublicPointsFlush() {
    if (publicPointsFlushTimer) return;
    publicPointsFlushTimer = setTimeout(() => {
      publicPointsFlushTimer = null;
      try {
        fs.writeFileSync(
          PUBLIC_POINTS_PATH,
          JSON.stringify(publicManualPoints.slice(0, PUBLIC_POINTS_MAX)),
          'utf8'
        );
      } catch {
        // ignore ephemeral disk write error
      }
    }, 1500);
  }

  function hashVisitorCreator(visitorId: string): string {
    return crypto.createHmac('sha256', SESSION_SECRET).update(visitorId).digest('hex').slice(0, 32);
  }

  function distanceMetersBetween(lat1: number, lng1: number, lat2: number, lng2: number): number {
    const mLat = 111_132;
    const mLng = 111_320 * Math.cos(((lat1 + lat2) * 0.5 * Math.PI) / 180);
    return Math.hypot((lat1 - lat2) * mLat, (lng1 - lng2) * mLng);
  }

  function toPublicManualPointResponse(p: StoredPublicManualPoint) {
    return {
      id: p.id,
      label: p.label,
      queue: p.queue,
      feeder: p.feeder,
      note: p.note,
      lat: p.lat,
      lng: p.lng,
      createdAt: p.createdAt,
      authorName: p.authorName,
      isCloud: true,
    };
  }

  app.get('/api/manual-points', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      points: publicManualPoints.map(toPublicManualPointResponse),
    });
  });

  app.post('/api/manual-points', express.json({ limit: '8kb' }), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const ip =
      String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown')
        .split(',')[0]
        .trim()
        .slice(0, 64);
    const now = Date.now();
    const recentHits = (pointCreateRateByIp.get(ip) || []).filter(
      (ts) => now - ts < PUBLIC_POINT_RATE_WINDOW_MS
    );
    if (recentHits.length >= PUBLIC_POINT_RATE_MAX) {
      res.status(429).json({ error: 'Забагато нових точок за годину — спробуйте пізніше' });
      return;
    }

    const body = req.body as Record<string, unknown> | undefined;
    const label = typeof body?.label === 'string' ? body.label.trim().slice(0, 100) : '';
    const queue = typeof body?.queue === 'string' ? body.queue.trim() : '';
    const feeder = typeof body?.feeder === 'string' ? body.feeder.trim().slice(0, 80) : '';
    const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 240) : '';
    const lat = Number(body?.lat);
    const lng = Number(body?.lng);
    const visitorId =
      typeof body?.visitorId === 'string' && /^[a-zA-Z0-9_-]{4,64}$/.test(body.visitorId)
        ? body.visitorId
        : '';

    if (label.length < 2) {
      res.status(400).json({ error: 'Назва точки має містити щонайменше 2 символи' });
      return;
    }
    if (!SUBQUEUES.includes(queue as SubqueueId)) {
      res.status(400).json({ error: 'Некоректна підчерга ДПЕМ' });
      return;
    }
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < 47.7 ||
      lat > 47.95 ||
      lng < 31.0 ||
      lng > 31.35
    ) {
      res.status(400).json({ error: 'Координати виходять за межі району Південноукраїнська' });
      return;
    }

    const cleanLat = Number(lat.toFixed(6));
    const cleanLng = Number(lng.toFixed(6));

    // Deduplicate: if a public point already exists within 15m, reuse it instead of duplicating
    const existingNearby = publicManualPoints.find(
      (p) => distanceMetersBetween(p.lat, p.lng, cleanLat, cleanLng) < PUBLIC_POINT_DEDUP_METERS
    );
    if (existingNearby) {
      res.status(200).json({
        point: toPublicManualPointResponse(existingNearby),
        duplicate: true,
      });
      return;
    }

    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const tgSession = bearer ? verifyTelegramSessionToken(bearer) : null;
    const authorName = tgSession
      ? (tgSession.username ? `@${tgSession.username}` : tgSession.firstName).slice(0, 80)
      : 'Користувач карти';

    const newPoint: StoredPublicManualPoint = {
      id: `mp_pub_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      label,
      queue: queue as SubqueueId,
      feeder,
      note,
      lat: cleanLat,
      lng: cleanLng,
      createdAt: new Date().toISOString(),
      authorName,
      creatorHash: visitorId ? hashVisitorCreator(visitorId) : undefined,
    };

    recentHits.push(now);
    pointCreateRateByIp.set(ip, recentHits);
    if (pointCreateRateByIp.size > 2000) {
      for (const [k, hits] of pointCreateRateByIp.entries()) {
        if (hits.every((ts) => now - ts >= PUBLIC_POINT_RATE_WINDOW_MS)) {
          pointCreateRateByIp.delete(k);
        }
      }
    }

    publicManualPoints = [newPoint, ...publicManualPoints].slice(0, PUBLIC_POINTS_MAX);
    schedulePublicPointsFlush();

    res.status(201).json({
      point: toPublicManualPointResponse(newPoint),
      duplicate: false,
    });
  });

  app.delete('/api/manual-points/:id', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const id = req.params.id || '';
    if (!/^[a-zA-Z0-9_-]{4,64}$/.test(id)) {
      res.status(400).json({ error: 'Некоректний ID точки' });
      return;
    }
    const idx = publicManualPoints.findIndex((p) => p.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Точку не знайдено' });
      return;
    }

    const target = publicManualPoints[idx];
    const visitorHeader = String(req.header('x-visitor-id') || '').trim();
    const isCreator =
      Boolean(target.creatorHash) &&
      /^[a-zA-Z0-9_-]{4,64}$/.test(visitorHeader) &&
      hashVisitorCreator(visitorHeader) === target.creatorHash;

    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const tgSession = bearer ? verifyTelegramSessionToken(bearer) : null;
    const isTgAdmin = Boolean(tgSession?.isTelegramAdmin);

    if (!isCreator && !isTgAdmin) {
      res.status(403).json({ error: 'Видалити спільну точку може лише її автор або адміністратор' });
      return;
    }

    publicManualPoints.splice(idx, 1);
    schedulePublicPointsFlush();
    res.status(200).json({ ok: true });
  });

  app.get('/api/osm', async (req, res) => {
    try {
      const force = req.query.force === '1';
      const data = await fetchOsmData(force);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.json(data);
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : 'Не вдалося завантажити OSM',
      });
    }
  });

  // Server-side CARTO Basemaps proxy (keeps CARTO_API_KEY strictly on the server)
  const ALLOWED_CARTO_STYLES: Record<string, string> = {
    dark_all: 'https://basemaps.cartocdn.com/dark_all',
    voyager: 'https://basemaps.cartocdn.com/rastertiles/voyager',
    light_all: 'https://basemaps.cartocdn.com/light_all',
  };

  app.get('/api/tiles/status', (_req, res) => {
    res.json({ cartoEnabled: Boolean(process.env.CARTO_API_KEY?.trim()) });
  });

  app.get('/api/tiles/:style/:z/:x/:y', async (req, res) => {
    const apiKey = process.env.CARTO_API_KEY?.trim();
    if (!apiKey) {
      res.status(404).end();
      return;
    }

    const baseUrl = ALLOWED_CARTO_STYLES[req.params.style];
    const z = Number(req.params.z);
    const x = Number(req.params.x);
    const y = Number(req.params.y);

    if (
      !baseUrl ||
      !Number.isInteger(z) ||
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      z < 0 ||
      z > 19 ||
      x < 0 ||
      y < 0 ||
      x >= 1 << z ||
      y >= 1 << z
    ) {
      res.status(400).end();
      return;
    }

    try {
      const upstream = `${baseUrl}/${z}/${x}/${y}.png?key=${encodeURIComponent(apiKey)}`;
      const tileRes = await fetch(upstream, {
        signal: AbortSignal.timeout(8000),
      });
      if (!tileRes.ok) {
        res.status(tileRes.status).end();
        return;
      }
      const buf = Buffer.from(await tileRes.arrayBuffer());
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
      res.send(buf);
    } catch {
      res.status(502).end();
    }
  });

  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`DPEM Outage Map server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
