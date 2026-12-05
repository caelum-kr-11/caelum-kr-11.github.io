// Build p256-cas.json: every CA key disclosed in CCADB (roots + intermediates) plus the Chrome Root Store,
// its key type, and whether all paths from it up to a Chrome Root Store anchor pass through an ECDSA P-256 CA key.
// Usage: node build-ca-list.mjs [cacheDir]   (Node 18+, no dependencies; delete cacheDir to refresh)
// Sources:
//  - CCADB all certificate records (revocation status): https://ccadb.my.salesforce-sites.com/ccadb/AllCertificateRecordsCSVFormatv4
//  - CCADB all certificate PEMs, by NotBefore decade: https://ccadb.my.salesforce-sites.com/ccadb/AllCertificatePEMsCSVFormat?NotBeforeDecade=1990..2020
//  - Chrome Root Store (trust anchors): chromium/src net/data/ssl/chrome_root_store/root_store.certs
import { X509Certificate, createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const cache = process.argv[2] || join(here, '.cache');
mkdirSync(cache, { recursive: true });
const CCADB = 'https://ccadb.my.salesforce-sites.com/ccadb/';
const DECADES = [1990, 2000, 2010, 2020];
const SRC = {
  records: CCADB + 'AllCertificateRecordsCSVFormatv4',
  pems: DECADES.map(d => CCADB + 'AllCertificatePEMsCSVFormat?NotBeforeDecade=' + d),
  chrome: 'https://chromium.googlesource.com/chromium/src/+/main/net/data/ssl/chrome_root_store/root_store.certs?format=TEXT',
};
async function get(name, url, b64 = false) {
  const f = join(cache, name);
  if (!existsSync(f)) {
    const r = await fetch(url); if (!r.ok) throw new Error(`${url} ${r.status}`);
    let t = await r.text(); if (b64) t = Buffer.from(t, 'base64').toString('utf8');
    if (!b64 && !/^"/.test(t)) throw new Error(`${url}: unexpected response`);
    writeFileSync(f, t);
  }
  return readFileSync(f, 'utf8');
}
function csv(s) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < s.length; i++) { const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true; else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n') { row.push(f); rows.push(row); row = []; f = ''; } else if (c !== '\r') f += c; }
  if (f || row.length) { row.push(f); rows.push(row); }
  const h = rows.shift(); return rows.filter(r => r.length > 1).map(r => Object.fromEntries(h.map((k, i) => [k, r[i]])));
}
const pems = s => (s.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || []);
const spki = c => createHash('sha256').update(c.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
const now = new Date();

// Revoked records (by SHA-256 fingerprint) give no usable chain edge.
const revoked = new Set(csv(await get('records.csv', SRC.records))
  .filter(r => /^Revoked|Parent Cert Revoked/.test(r['Revocation Status'] || '')).map(r => r['SHA-256 Fingerprint']));
const certs = new Map(); // fingerprint (hex, no colons) -> X509Certificate
for (const [i, url] of SRC.pems.entries()) {
  for (const r of csv(await get('pems-' + DECADES[i] + '.csv', url))) {
    try { const c = new X509Certificate(r['X.509 Certificate (PEM)']); certs.set(c.fingerprint256.replace(/:/g, ''), c); } catch {}
  }
}
const chromeAnchors = new Set();
for (const p of pems(await get('chrome_roots.certs', SRC.chrome, true))) {
  const c = new X509Certificate(p); chromeAnchors.add(spki(c)); certs.set(c.fingerprint256.replace(/:/g, ''), c);
}
if (certs.size < 5000 || chromeAnchors.size < 50) throw new Error('source data looks incomplete');

// Key graph
const keyType = c => { const k = c.publicKey, d = k.asymmetricKeyDetails || {};
  if (k.asymmetricKeyType === 'ec') return { prime256v1: 'ECDSA P-256', secp384r1: 'ECDSA P-384', secp521r1: 'ECDSA P-521' }[d.namedCurve] || 'ECDSA ' + d.namedCurve;
  if (k.asymmetricKeyType === 'rsa') return 'RSA ' + d.modulusLength; return k.asymmetricKeyType; };
const dn = (c, k) => { const m = c.subject.match(new RegExp('(?:^|\\n)' + k + '=(.*)')); return m && m[1]; };
const cn = c => { const n = dn(c, 'CN') || dn(c, 'O') || c.subject, ou = dn(c, 'OU'); return ou && (n === dn(c, 'O') || n.length < 12) && !n.includes(ou) ? n + ' (' + ou + ')' : n; };
const keys = new Map(); // spki -> {n:Set, k, parents:Set}
const bySubject = new Map();
for (const c of certs.values()) { const s = c.subject; if (!bySubject.has(s)) bySubject.set(s, []); bySubject.get(s).push(c); }
for (const [fp, c] of certs) {
  const h = spki(c);
  if (!keys.has(h)) keys.set(h, { names: new Map(), k: keyType(c), parents: new Set() });
  const K = keys.get(h); K.names.set(cn(c), (K.names.get(cn(c)) || 0) + 1);
  if (new Date(c.validTo) < now || revoked.has(fp)) continue; // expired or revoked certs give no usable edge
  for (const p of bySubject.get(c.issuer) || []) {
    const ph = spki(p); if (ph === h) continue; // self-signed
    try { if (c.checkIssued(p) && c.verify(p.publicKey)) K.parents.add(ph); } catch {}
  }
}
// Enumerate paths to Chrome anchors (bounded)
function paths(h, seen = new Set()) {
  if (seen.has(h) || seen.size > 6) return [];
  const K = keys.get(h); if (!K) return [];
  const out = chromeAnchors.has(h) ? [[h]] : [];
  seen.add(h);
  for (const p of K.parents) for (const rest of paths(p, seen)) { out.push([h, ...rest]); if (out.length > 64) break; }
  seen.delete(h); return out;
}
const isP = h => keys.get(h).k === 'ECDSA P-256';
const name = h => [...keys.get(h).names.entries()].sort((a, b) => b[1] - a[1])[0][0];
const out = {};
const stats = {};
for (const [h, K] of keys) {
  const ps = paths(h);
  let v;
  if (!ps.length) v = 'noroot';
  else if (K.k === 'ECDSA P-256') v = 'self';
  else { const bad = ps.filter(p => p.some(isP)).length; v = bad === 0 ? 'none' : bad === ps.length ? 'all' : 'some'; }
  stats[v] = (stats[v] || 0) + 1;
  const clean = ps.filter(p => !p.some(isP)), dirty = ps.filter(p => p.some(isP));
  const fmt = p => p && p.map(x => [name(x), keys.get(x).k.replace('ECDSA ', '')]);
  const e = { n: name(h), k: K.k.replace('ECDSA ', ''), v };
  if (chromeAnchors.has(h)) e.r = 1;
  const np = p => p.filter(isP).length;
  const best = [...ps].sort((a, b) => np(a) - np(b) || a.length - b.length)[0];
  if (best && best.length > 1) e.p = fmt(best.slice(1));
  if (v === 'some') e.bad = fmt([...dirty].sort((a, b) => a.length - b.length)[0].slice(1));
  if (v !== 'noroot') out[h.slice(0, 32)] = e; // key: 128-bit prefix of the SPKI SHA-256; keys with no path to a Chrome root are left out
}
const result = { generated: now.toISOString().slice(0, 10), sources: SRC, counts: { keys: keys.size, certs: certs.size, chromeAnchors: chromeAnchors.size, verdicts: stats }, keys: out };
writeFileSync(join(here, 'p256-cas.json'), JSON.stringify(result));
console.log(JSON.stringify(result.counts));
