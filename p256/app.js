// P-256 CA checker. Data: Cert Spotter CT API (CORS) + p256-cas.json built from CCADB.
'use strict';
(function () {
  var form = document.getElementById('f'), input = document.getElementById('d'), out = document.getElementById('out'), btn = document.getElementById('go');
  var dataP = null;
  function loadData() {
    if (!dataP) dataP = fetch('p256-cas.json').then(function (r) { if (!r.ok) throw new Error('CA list ' + r.status); return r.json(); });
    return dataP;
  }
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function cleanDomain(v) {
    v = v.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[\/?#:].*$/, '').replace(/\.$/, '');
    if (v.indexOf('*.') === 0) v = v.slice(2);
    return /^(?=.{1,253}$)([a-z0-9_]([a-z0-9-_]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/.test(v) ? v : null;
  }
  function leafKey(b64) {
    try {
      var s = atob(b64), hex = '';
      for (var i = 0; i < Math.min(s.length, 40); i++) hex += ('0' + s.charCodeAt(i).toString(16)).slice(-2);
      if (hex.indexOf('06082a8648ce3d030107') >= 0) return 'ECDSA P-256';
      if (hex.indexOf('06052b81040022') >= 0) return 'ECDSA P-384';
      if (hex.indexOf('06052b81040023') >= 0) return 'ECDSA P-521';
      if (hex.indexOf('2a864886f70d010101') >= 0) return 'RSA ' + (s.length > 400 ? (s.length > 530 ? '4096' : '3072') : '2048');
    } catch (e) {}
    return 'unknown';
  }
  function cnOf(dn) { var m = /(?:^|, )CN=([^,]+)/.exec(dn || ''); return m ? m[1] : (dn || 'unknown'); }

  async function fetchIssuances(domain, setStatus) {
    var all = [], after = '', pages = 0, truncated = false;
    while (true) {
      var url = 'https://api.certspotter.com/v1/issuances?domain=' + encodeURIComponent(domain) +
        '&match_wildcards=true&expand=issuer&expand=pubkey_der' + (after ? '&after=' + after : '');
      var r = await fetch(url);
      if (r.status === 429) throw new Error('ratelimit');
      if (!r.ok) throw new Error('Cert Spotter returned HTTP ' + r.status);
      var page = await r.json();
      all = all.concat(page); pages++;
      if (page.length < 100) break;
      if (pages >= 12) { truncated = true; break; }
      after = page[page.length - 1].id;
      setStatus('Reading Certificate Transparency logs... ' + all.length + ' certificates so far');
    }
    return { certs: all, truncated: truncated };
  }

  function judge(e) {
    if (!e) return 'unknown';
    if (e.v === 'self' || e.v === 'all') return 'bad';
    if (e.v === 'none' || e.v === 'some') return 'ok';
    if (e.v === 'noroot') return 'noroot';
    return 'unknown';
  }
  function chainHtml(e) {
    var parts = ['<b>' + esc(e.n) + '</b> (' + esc(e.k) + ')'];
    (e.p || []).forEach(function (x) { parts.push(esc(x[0]) + ' (' + esc(x[1]) + ')'); });
    return parts.join(' &rarr; ');
  }

  async function check(domain) {
    out.hidden = false;
    out.className = 'res';
    out.innerHTML = '<p role="status">Reading Certificate Transparency logs for <b>' + esc(domain) + '</b>...</p>';
    btn.disabled = true;
    try {
      var both = await Promise.all([loadData(), fetchIssuances(domain, function (s) { out.querySelector('p').textContent = s; })]);
      render(domain, both[0], both[1]);
    } catch (err) {
      out.className = 'res unknown';
      out.innerHTML = '<h2 class="v">Couldn\'t tell</h2><p>' + (err.message === 'ratelimit'
        ? 'The free Certificate Transparency API (Cert Spotter) is rate limiting this network. Wait a while and try again, or use the command line check below.'
        : 'Lookup failed: ' + esc(err.message) + '. Try again, or use the command line check below.') + '</p>';
    } finally { btn.disabled = false; }
  }

  function render(domain, data, res) {
    var now = Date.now();
    var certs = res.certs.filter(function (c) { return Date.parse(c.not_after) > now && !c.revoked; });
    if (!certs.length) {
      out.className = 'res unknown';
      out.innerHTML = '<h2 class="v">Couldn\'t tell</h2><p>No unexpired certificates for <b>' + esc(domain) +
        '</b> were found in Certificate Transparency logs. Check the spelling, try the exact host name people visit (for example <code>www.' + esc(domain) +
        '</code>), or use the command line check below. Sites without HTTPS, or only reachable on private networks, will not show up.</p>';
      return;
    }
    certs.sort(function (a, b) { return Date.parse(b.not_before) - Date.parse(a.not_before); });
    // Servers often hold one RSA and one ECDSA certificate; Chrome is served one of them.
    // "Current" = the newest certificate of each server key family (RSA, EC).
    var current = {};
    certs.forEach(function (c) { var f = leafKey(c.pubkey_der).split(' ')[0]; if (!current[f]) current[f] = c; });
    var currentIds = {}; Object.keys(current).forEach(function (f) { currentIds[current[f].id] = 1; });
    var groups = {}; // issuer key hash -> info
    certs.forEach(function (c) {
      var h = c.issuer.pubkey_sha256, g = groups[h];
      if (!g) g = groups[h] = { h: h, name: cnOf(c.issuer.name), op: c.issuer.operator ? c.issuer.operator.name : (c.issuer.friendly_name || ''), e: data.keys[h.slice(0, 32)], n: 0, latest: c, recent: false, leaf: {} };
      g.n++;
      if (currentIds[c.id]) g.recent = true;
      g.leaf[leafKey(c.pubkey_der)] = 1;
    });
    var list = Object.keys(groups).map(function (k) { return groups[k]; })
      .sort(function (a, b) { return Date.parse(b.latest.not_before) - Date.parse(a.latest.not_before); });
    var recent = list.filter(function (g) { return g.recent; });
    var verdict;
    if (recent.some(function (g) { return judge(g.e) === 'bad'; })) verdict = 'bad';
    else if (recent.every(function (g) { return judge(g.e) === 'ok'; })) verdict = 'ok';
    else verdict = 'unknown';
    var olderBad = list.some(function (g) { return !g.recent && judge(g.e) === 'bad'; });
    var some = recent.some(function (g) { return g.e && g.e.v === 'some'; });
    var leafP256 = recent.some(function (g) { return g.leaf['ECDSA P-256']; });

    var title = { bad: 'Likely affected', ok: 'Likely fine', unknown: 'Couldn\'t tell' }[verdict];
    var h = '<h2 class="v">' + title + '</h2>';
    if (verdict === 'bad') h += '<p>The newest certificate' + (recent.length > 1 ? 's' : '') + ' for <b>' + esc(domain) + '</b> (newest of each server key type) include one issued by a CA whose chain to Chrome\'s root store depends on an <b>ECDSA P-256 CA key</b>. From 15 March 2027, Chrome and Edge intend to show a full-page warning for such certificates (if the P-256 key is a root, Windows already drops it on 23 February 2027). Get a replacement certificate from a CA chain without P-256 keys before then.</p>';
    else if (verdict === 'ok') h += '<p>The newest certificate' + (recent.length > 1 ? 's' : '') + ' for <b>' + esc(domain) + '</b> (newest of each server key type) came from a CA that does not use an ECDSA P-256 key, and its chain to Chrome\'s root store has no P-256 CA key. Confirm with the command line check below, because CT logs show issued certificates, not necessarily the one your server sends today.</p>';
    else h += '<p>At least one recent issuer of certificates for <b>' + esc(domain) + '</b> is not in our CA list (or has no known path to a Chrome root), so we can\'t judge it. Use the command line check below and look at the key type of every CA certificate in the chain.</p>';
    if (verdict !== 'bad' && olderBad) h += '<p class="note">Note: older certificates for this name that are still valid came from an affected CA. If any server (for example a CDN edge, mail or API host) still serves one of those, it will break in Chrome.</p>';
    if (some) h += '<p class="note">This CA key has more than one path to a root. At least one path avoids P-256, so Chrome should still find a valid chain, but make sure your server sends the intermediate shown below, not a P-256 cross-certificate.</p>';
    if (res.truncated) h += '<p class="note">This name has a very large number of certificates; only the oldest ' + res.certs.length + ' unexpired entries could be read, so newer certificates may be missing.</p>';

    h += '<h3>Issuers seen in CT logs (unexpired certificates, newest first)</h3><ul class="iss">';
    list.forEach(function (g) {
      var j = judge(g.e);
      var tag = j === 'bad' ? '<span class="tag bad">P-256 in chain</span>' : j === 'ok' ? '<span class="tag ok">no P-256 CA key</span>' : '<span class="tag unk">not in Chrome-trusted CA list</span>';
      h += '<li>' + tag + ' <b>' + esc(g.e ? g.e.n : g.name) + '</b>' + (g.op ? ' &middot; ' + esc(g.op) : '') +
        (g.recent ? ' <span class="tag">current</span>' : '') + '<br><small>' + g.n + ' cert' + (g.n > 1 ? 's' : '') + ', latest issued ' + esc(g.latest.not_before.slice(0, 10)) +
        ', server key: ' + esc(Object.keys(g.leaf).join(', ')) + '</small>';
      if (g.e) {
        h += '<br><small>Chain: ' + chainHtml(g.e) + '</small>';
        if (g.e.v === 'self') h += '<br><small>This issuing CA itself uses an ECDSA P-256 key.</small>';
        else if (g.e.v === 'all') h += '<br><small>Every path from this CA to a Chrome root goes through a P-256 CA key.</small>';
        if (g.e.bad) h += '<br><small>Alternative path with P-256: ' + g.e.bad.map(function (x) { return esc(x[0]) + ' (' + esc(x[1]) + ')'; }).join(' &rarr; ') + '</small>';
      }
      h += '</li>';
    });
    h += '</ul>';
    if (verdict === 'bad') {
      h += '<h3>What to do</h3><ul><li>Ask your CA or hosting provider for a certificate from an issuing CA with an <b>ECDSA P-384 or RSA</b> key that chains to a non-P-256 root. Google recommends a CNSA 1.0 compliant CA (P-384 or RSA 3072+).</li>' +
        '<li>Using ACME (Certbot, acme.sh, Caddy, Traefik)? See the Let\'s Encrypt and Cloudflare answers in the FAQ below; often a different key type or CA setting is enough.</li>' +
        '<li>On Cloudflare (proxied, orange cloud)? Visitors get Cloudflare\'s edge certificate, not your origin\'s. Check which CA your edge certificate uses in SSL/TLS &rarr; Edge Certificates and switch CA if needed; see the FAQ.</li><li>Then re-run this check and confirm the served chain with <code>openssl</code>.</li></ul>';
    }
    if (leafP256) h += '<p class="note">Your own server key (the leaf) is ECDSA P-256. That alone does not trigger the March 2027 warning, but Google "strongly encourages" moving server keys away from P-256 too, for example to P-384.</p>';
    h += '<p><small>CA list built ' + esc(data.generated) + ' from CCADB and the Chrome Root Store. CT data from Cert Spotter.</small></p>';
    out.className = 'res ' + verdict;
    out.innerHTML = h;
    out.querySelector('h2').focus();
  }

  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var d = cleanDomain(input.value);
    if (!d) { out.hidden = false; out.className = 'res unknown'; out.innerHTML = '<p role="alert">Enter a domain name such as <code>example.com</code>.</p>'; return; }
    input.value = d;
    history.replaceState(null, '', '?d=' + encodeURIComponent(d));
    check(d);
  });
  var q = new URLSearchParams(location.search).get('d');
  if (q) { input.value = q; form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit')); }
  input.addEventListener('focus', loadData, { once: true });
})();
