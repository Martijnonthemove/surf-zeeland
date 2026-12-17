// Surf Zeeland Cloudflare Worker: cron-check + dashboard + instellingen (KV: SURF)
import SEED from "./spots.json";
const AMS = "Europe/Amsterdam";
const K = ["N","NNO","NO","ONO","O","OZO","ZO","ZZO","Z","ZZW","ZW","WZW","W","WNW","NW","NNW"];
const kompas = d => d == null ? "?" : K[Math.round((d % 360) / 22.5) % 16];
const inArc = (d, a, b) => d != null && (a <= b ? d >= a && d <= b : d >= a || d <= b);
const json = (o, s = 200) => new Response(JSON.stringify(o, null, 1), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

async function getCfg(env) { return (await env.SURF.get("config", "json")) || SEED; }

// Getij: laag/midden/hoog op basis van derden van het bereik tussen het omliggende laag- en hoogwater
const TIDE_PREFS = ["all", "low", "low_mid", "mid", "mid_high", "high"];
const TIDE_OK = { low: ["low"], low_mid: ["low", "mid"], mid: ["mid"], mid_high: ["mid", "high"], high: ["high"] };
const TIDE_NL = { low: "laag", mid: "midden", high: "hoog" };
function tideStages(sl) {
  const n = sl.length, ext = [];
  for (let i = 1; i < n - 1; i++) {
    if (sl[i] == null || sl[i - 1] == null || sl[i + 1] == null) continue;
    if (sl[i] >= sl[i - 1] && sl[i] >= sl[i + 1] && (sl[i] > sl[i - 1] || sl[i] > sl[i + 1])) ext.push({ i, hi: true });
    else if (sl[i] <= sl[i - 1] && sl[i] <= sl[i + 1] && (sl[i] < sl[i - 1] || sl[i] < sl[i + 1])) ext.push({ i, hi: false });
  }
  return sl.map((v, i) => {
    if (v == null) return { tide: null, trend: null };
    let a = null, b = null;
    for (const e of ext) { if (e.i <= i) a = e; if (e.i >= i && !b) b = e; }
    if (!a || !b) return { tide: null, trend: null };
    if (a === b) return { tide: a.hi ? "high" : "low", trend: null };
    const lo = a.hi ? b : a, hi = a.hi ? a : b, range = sl[hi.i] - sl[lo.i];
    const f = range > 0 ? (v - sl[lo.i]) / range : 0.5;
    return { tide: f < 1 / 3 ? "low" : f < 2 / 3 ? "mid" : "high", trend: a.hi ? "dalend" : "stijgend" };
  });
}

async function forecast(s, days = 5) {
  const w = await (await fetch(`https://marine-api.open-meteo.com/v1/marine?latitude=${s.wave_point.lat}&longitude=${s.wave_point.lon}&hourly=swell_wave_height,swell_wave_direction,swell_wave_period,wave_height,sea_level_height_msl&forecast_days=${days + 1}&past_days=1&timezone=UTC`)).json();
  const m = await (await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${s.wind_point.lat}&longitude=${s.wind_point.lon}&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m&models=knmi_seamless,ecmwf_ifs025&forecast_days=${days}&timezone=UTC`)).json();
  const H = m.hourly, idx = Object.fromEntries(H.time.map((t, i) => [t, i]));
  const f = (k, j) => H[k + "_knmi_seamless"]?.[j] ?? H[k + "_ecmwf_ifs025"]?.[j] ?? null;
  const sl = w.hourly.sea_level_height_msl || w.hourly.time.map(() => null), ts = tideStages(sl);
  return w.hourly.time.flatMap((t, i) => { const j = idx[t]; if (j == null) return [];
    return [{ t: t + ":00Z", h: w.hourly.swell_wave_height[i], d: w.hourly.swell_wave_direction[i], p: w.hourly.swell_wave_period[i], wh: w.hourly.wave_height[i],
      ws: f("wind_speed_10m", j), wd: f("wind_direction_10m", j), wg: f("wind_gusts_10m", j), sl: sl[i] ?? null, tide: ts[i].tide, trend: ts[i].trend }]; });
}
function score(s, r) {
  if ([r.h, r.p, r.d, r.ws, r.wd].includes(null) || r.h === undefined) return { n: 0, c: {} };
  const c = { hoogte: r.h >= s.swell_height_min && r.h <= s.swell_height_max, periode: r.p >= s.swell_period_min,
    richting: inArc(r.d, s.swell_dir_from, s.swell_dir_to),
    wind: r.ws <= s.light_wind_kmh || (inArc(r.wd, s.offshore_dir_from, s.offshore_dir_to) && r.ws <= s.max_wind_kmh) };
  const pref = s.tide_pref || "all";
  if (pref !== "all" && TIDE_OK[pref]) c.getij = r.tide != null && TIDE_OK[pref].includes(r.tide);
  return { n: Object.values(c).filter(Boolean).length, max: Object.keys(c).length, c };
}
function windows(s, rows, minH) {
  const out = []; let cur = [];
  for (const r of rows) { const sc = score(s, r); if (sc.max && sc.n === sc.max) cur.push(r); else { if (cur.length) out.push(cur); cur = []; } }
  if (cur.length) out.push(cur);
  return out.filter(c => c.length >= minH).map(c => {
    const a = k => c.reduce((x, r) => x + r[k], 0) / c.length;
    return { start: c[0].t, end: new Date(Date.parse(c.at(-1).t) + 36e5).toISOString(), h: a("h"), p: a("p"), d: a("d"), ws: a("ws"), wd: a("wd"), wg: Math.max(...c.map(r => r.wg || 0)) };
  });
}
const tideTxt = r => r && r.sl != null ? `${r.sl >= 0 ? "+" : "−"}${Math.abs(r.sl).toFixed(1)} m${r.tide ? " (" + TIDE_NL[r.tide] + (r.trend ? ", " + r.trend : "") + ")" : ""}` : "onbekend";
const fmt = (iso, o) => new Date(iso).toLocaleString("nl-NL", { timeZone: AMS, ...o });

async function check(env, { dryRun = false } = {}) {
  const cfg = await getCfg(env), now = Date.now();
  const sent = (await env.SURF.get("sent", "json")) || {};
  const log = (await env.SURF.get("alerts", "json")) || [];
  const result = [];
  for (const s of cfg.spots.filter(s => s.enabled !== false)) {
    const rows = (await forecast(s, 4)).filter(r => Date.parse(r.t) >= now - 36e5);
    for (const w of windows(s, rows, cfg.min_window_hours || 2)) {
      const hrs = (Date.parse(w.start) - now) / 36e5; if (hrs < 0) continue;
      const due = cfg.lead_times_hours.filter(L => hrs <= L); if (!due.length) continue;
      const lead = Math.min(...due), key = `${s.id}|${w.start}|${lead}`;
      if (sent[key]) continue;
      const title = `Surf alert ${s.name} (${lead}u vooraf)`;
      const msg = `${fmt(w.start, { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}–${fmt(w.end, { hour: "2-digit", minute: "2-digit" })} (NL-tijd), over ~${Math.round(hrs)} uur\n` +
        `Swell ${w.h.toFixed(1)} m, ${w.p.toFixed(0)} s uit ${kompas(w.d)} (${Math.round(w.d)}°)\nWind ${Math.round(w.ws)} km/u uit ${kompas(w.wd)}, vlagen ${Math.round(w.wg)}` +
        ((s.tide_pref || "all") !== "all" ? `\nGetij bij start: ${tideTxt(rows.find(r => r.t === w.start))}` : "");
      result.push({ key, title, msg });
      if (dryRun) continue;
      await fetch(`https://ntfy.sh/${cfg.ntfy_topic}`, { method: "POST", body: msg, headers: { Title: title, Tags: "ocean,surfer", Click: env.PUBLIC_URL || "" } });
      sent[key] = new Date(now).toISOString(); log.unshift({ at: sent[key], spot: s.name, lead, title, msg });
    }
  }
  if (!dryRun) {
    const cut = new Date(now - 3 * 864e5).toISOString();
    for (const k in sent) if (sent[k] < cut) delete sent[k];
    await env.SURF.put("sent", JSON.stringify(sent));
    await env.SURF.put("alerts", JSON.stringify(log.slice(0, 30)));
    await env.SURF.put("lastcheck", JSON.stringify({ at: new Date(now).toISOString(), sent: result.length }));
  }
  return result;
}

async function data(env) {
  const cfg = await getCfg(env), now = Date.now();
  const spots = await Promise.all(cfg.spots.map(async s => {
    const rows = (await forecast(s, 5)).filter(r => Date.parse(r.t) >= now - 36e5);
    const scored = rows.map(r => { const sc = score(s, r); return { ...r, score: sc.n, max: sc.max }; });
    return { id: s.id, name: s.name, tide_pref: s.tide_pref || "all", now: { ...rows[0], ...score(s, rows[0] || {}) }, hours: scored, windows: windows(s, rows, cfg.min_window_hours || 2) };
  }));
  return { generated: new Date(now).toISOString(), lastcheck: await env.SURF.get("lastcheck", "json"), alerts: (await env.SURF.get("alerts", "json")) || [], config: cfg, spots };
}

function validate(c) {
  if (!c || !Array.isArray(c.spots) || !c.ntfy_topic || !/^[\w-]{6,64}$/.test(c.ntfy_topic)) return "ongeldige config of ntfy-topic";
  if (!Array.isArray(c.lead_times_hours) || c.lead_times_hours.some(x => typeof x !== "number")) return "ongeldige lead times";
  for (const s of c.spots) for (const k of ["swell_height_min","swell_height_max","swell_period_min","swell_dir_from","swell_dir_to","offshore_dir_from","offshore_dir_to","max_wind_kmh","light_wind_kmh"])
    if (typeof s[k] !== "number" || isNaN(s[k])) return `${s.id}: ${k} moet een getal zijn`;
  for (const s of c.spots) if (s.tide_pref != null && !TIDE_PREFS.includes(s.tide_pref)) return `${s.id}: ongeldige getijvoorkeur`;
  return null;
}

export default {
  async scheduled(ev, env, ctx) { ctx.waitUntil(check(env)); },
  async fetch(req, env) {
    const u = new URL(req.url), p = u.pathname;
    if (p === "/api/data") return json(await data(env));
    if (p === "/api/config" && req.method === "GET") return json(await getCfg(env));
    if (p === "/api/check") return json({ dryRun: true, wouldSend: await check(env, { dryRun: true }) });
    if (p === "/api/config" && req.method === "PUT") {
      let c; try { c = await req.json(); } catch { return json({ error: "Geen geldige JSON" }, 400); }
      const e = validate(c); if (e) return json({ error: e }, 400);
      await env.SURF.put("config", JSON.stringify(c)); return json({ ok: true });
    }
    if (p === "/manifest.json") return new Response(JSON.stringify({ name: "Surf Zeeland", short_name: "Surf Zeeland", start_url: "/", display: "standalone", background_color: "#0b2233", theme_color: "#0b3d5c", icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }] }), { headers: { "content-type": "application/manifest+json" } });
    if (p === "/icon.svg") return new Response(ICON, { headers: { "content-type": "image/svg+xml", "cache-control": "max-age=86400" } });
    if (p === "/sw.js") return new Response(SW, { headers: { "content-type": "text/javascript" } });
    if (p === "/") return new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
    return new Response("Niet gevonden", { status: 404 });
  },
};

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="#0b3d5c"/><path d="M60 330c60-80 140-80 200 0s140 80 200 0M60 410c60-80 140-80 200 0s140 80 200 0" stroke="#7fd3ff" stroke-width="28" fill="none" stroke-linecap="round"/><circle cx="380" cy="150" r="56" fill="#ffd166"/></svg>`;
const SW = `const C="surf-v4";self.addEventListener("install",e=>{self.skipWaiting();e.waitUntil(caches.open(C).then(c=>c.addAll(["/","/icon.svg","/manifest.json"])))});
self.addEventListener("fetch",e=>{if(e.request.method!=="GET")return;e.respondWith(fetch(e.request).then(r=>{const cp=r.clone();caches.open(C).then(c=>c.put(e.request,cp));return r}).catch(()=>caches.match(e.request)))});`;

const HTML = `<!doctype html><html lang="nl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"><meta name="apple-mobile-web-app-title" content="Surf Zeeland">
<meta name="theme-color" content="#0b3d5c"><link rel="manifest" href="/manifest.json"><link rel="apple-touch-icon" href="/icon.svg"><link rel="icon" href="/icon.svg">
<title>Surf Zeeland</title><style>
*{box-sizing:border-box}body{font-family:-apple-system,system-ui,sans-serif;margin:0;background:#eef3f6;color:#123;-webkit-text-size-adjust:100%}
header{background:#0b3d5c;color:#fff;padding:calc(env(safe-area-inset-top) + 10px) 16px 10px;position:sticky;top:0;z-index:5;display:flex;align-items:center;justify-content:space-between}
h1{margin:0;font-size:20px}header button{background:#ffffff22;color:#fff;border:0;border-radius:8px;padding:8px 10px;font-size:15px}
main{padding:12px;max-width:760px;margin:auto}.card{background:#fff;border-radius:14px;padding:14px;margin-bottom:14px;box-shadow:0 1px 3px #0002}
h2{margin:0 0 8px;font-size:18px}h3{font-size:15px;margin:14px 0 6px}small,.muted{color:#5a6b78;font-size:13px}
.now{display:grid;grid-template-columns:1fr 1fr;gap:8px}.big{font-size:21px;font-weight:700}.arrow{display:inline-block;font-size:20px;line-height:1}
.badge{display:inline-block;padding:3px 8px;border-radius:20px;font-size:13px;font-weight:600}.s5,.s4{background:#2fbf71;color:#fff}.s3{background:#ffd34d}.s2{background:#ffe9a8}.s1,.s0{background:#e4e8eb;color:#667}
.crit{display:flex;flex-wrap:wrap;gap:4px;margin-top:6px}.crit span{font-size:12px;padding:2px 7px;border-radius:10px;background:#eef2f4;color:#667}.crit span.ok{background:#dff5e8;color:#176b3f}
.win{border-left:4px solid #2fbf71;padding:6px 10px;margin:6px 0;background:#f0fbf4;border-radius:6px;font-size:14px}
.alert{font-size:13px;border-bottom:1px solid #eee;padding:6px 0;white-space:pre-line}
.btn{display:block;background:#0b7a5c;color:#fff;text-align:center;padding:12px;border-radius:10px;text-decoration:none;font-weight:600;border:0;width:100%;font-size:16px;margin-top:8px}
code{background:#eee;padding:2px 4px;border-radius:4px;word-break:break-all}
/* forecast chart */
.fcwrap{display:flex;margin-top:4px;border:1px solid #e3e9ed;border-radius:10px;overflow:hidden;background:#fbfdfe}
.fclab{flex:none;width:62px;background:#f3f7f9;border-right:1px solid #e3e9ed;font-size:10px;color:#4a5d6b;text-align:right;padding-right:5px}
.fclab div{display:flex;align-items:center;justify-content:flex-end;line-height:1.1}
.fcscroll{overflow-x:auto;-webkit-overflow-scrolling:touch;flex:1;cursor:grab}
.fcscroll svg{display:block}
.legend{font-size:11px;color:#5a6b78;margin-top:4px}.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;vertical-align:-1px;margin:0 3px 0 8px}
/* settings */
dialog{border:0;border-radius:14px;padding:0;width:min(96vw,680px);max-height:92vh;max-height:92dvh}dialog::backdrop{background:#0008}
.dlg{display:flex;flex-direction:column;max-height:92vh;max-height:92dvh}.dlghead{padding:14px 16px 6px}.dlgbody{padding:0 16px;overflow:auto;-webkit-overflow-scrolling:touch;flex:1}
.dlgfoot{padding:10px 16px calc(10px + env(safe-area-inset-bottom));border-top:1px solid #e3e9ed;background:#fff;border-radius:0 0 14px 14px}
.dlgfoot .row{display:flex;gap:8px}.dlgfoot .btn{margin-top:0}.savemsg{min-height:18px;font-size:14px;margin:6px 0 0;text-align:center}
label{display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:14px;margin:6px 0}
select{font-size:16px;padding:6px;border:1px solid #ccd;border-radius:6px;background:#fff}input{font-size:16px;padding:6px;border:1px solid #ccd;border-radius:6px;width:110px}input[type=checkbox]{width:22px;height:22px}
.spotbox{border:1px solid #dde5ea;border-radius:12px;padding:10px;margin:12px 0;background:#fbfdfe}.spotbox h3{margin:0 0 4px;font-size:17px;color:#0b3d5c}
.grp{margin:10px 0 4px;font-size:13px;font-weight:700;color:#3b6f8f;text-transform:uppercase;letter-spacing:.04em}
.knobs{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px}
.knob{background:#fff;border:1px solid #e3e9ed;border-radius:12px;padding:8px 6px;text-align:center;user-select:none;-webkit-user-select:none}
.knob .t{font-size:13px;font-weight:600;min-height:32px;display:flex;align-items:center;justify-content:center}
.knob svg,.dial svg{touch-action:none;display:block;margin:auto;cursor:grab}
.knob .v{font-size:18px;font-weight:700;margin-top:2px}.knob .v2{font-size:13px;color:#3b6f8f;font-weight:600}
.knob .pm{display:flex;justify-content:center;gap:10px;margin-top:4px}.knob .pm button,.dial .pm button{width:38px;height:32px;border-radius:8px;border:1px solid #ccd;background:#f3f7f9;font-size:20px;line-height:1;color:#0b3d5c}
.dial{background:#fff;border:1px solid #e3e9ed;border-radius:12px;padding:8px;margin:6px 0;text-align:center;user-select:none;-webkit-user-select:none}
.dial .t{font-size:13px;font-weight:600}.dial .v{font-size:15px;font-weight:700;margin-top:2px}.dial .sub{font-size:12px;color:#5a6b78}
.dial .pm{display:flex;justify-content:center;gap:6px;flex-wrap:wrap;margin-top:6px;align-items:center}.dial .pm span{font-size:12px;font-weight:600;min-width:34px}
.dial .sel{outline:3px solid #ffd166;outline-offset:1px;border-radius:8px}
.seg{display:flex;flex-wrap:wrap;gap:6px;margin:4px 0 8px}.seg button{flex:1 1 30%;min-width:90px;border:1px solid #bcd;border-radius:10px;background:#fff;padding:9px 4px;font-size:14px;color:#123}
.seg button.on{background:#0b3d5c;color:#fff;border-color:#0b3d5c;font-weight:600}
.dirty{color:#b26a00;font-weight:600}
</style></head><body>
<header><h1>🏄 Surf Zeeland</h1><button onclick="openSet()">⚙︎ Instellingen</button></header>
<main><div id="app">Laden…</div>
<div class="card"><h2>🔔 Meldingen</h2><p>Installeer de gratis app <b>ntfy</b> (App Store) en abonneer je op topic <code id="topic"></code>.</p><a class="btn" id="sub" href="#">Abonneer in ntfy</a>
<small>Seintje 24, 12 en 6 uur voor een goed surfvenster. Data: Open-Meteo (golfmodellen ECMWF/DWD, wind KNMI HARMONIE met ECMWF als terugval).</small></div></main>
<dialog id="dlg"><div class="dlg"><div class="dlghead"><h2 style="margin:0">Instellingen</h2><small>Draai aan de knoppen of sleep de bolletjes op het kompas. Je kunt ook de +/− knoppen gebruiken.</small></div>
<div class="dlgbody"><div id="form"></div></div>
<div class="dlgfoot"><div class="row"><button class="btn" style="background:#888;flex:1" onclick="dlg.close()">Sluiten</button><button class="btn" id="savebtn" style="flex:2" onclick="save()">💾 Opslaan</button></div><p id="msg" class="savemsg muted"></p></div></div></dialog>
<script>
const K=["N","NNO","NO","ONO","O","OZO","ZO","ZZO","Z","ZZW","ZW","WZW","W","WNW","NW","NNW"],k=d=>d==null?"?":K[Math.round((((d%360)+360)%360)/22.5)%16];
const arr=(d,cls)=>'<span class="arrow '+(cls||'')+'" style="transform:rotate('+((d+180)%360)+'deg)">↑</span>';
const T=(iso,o)=>new Date(iso).toLocaleString("nl-NL",{timeZone:"Europe/Amsterdam",...o});
const TN={low:"laag",mid:"midden",high:"hoog"},TP={all:"alle getijden",low:"alleen laag",low_mid:"laag tot midden",mid:"alleen midden",mid_high:"midden tot hoog",high:"alleen hoog"};
const f1=x=>x==null?"–":(+x).toFixed(1).replace(".",","),f0=x=>x==null?"–":Math.round(x);
const d1=x=>(Math.round(x*10)/10).toFixed(1).replace(".",",");
// wind: intern km/u; tonen in m/s en knopen
const KMH_PER_MS=3.6,KMH_PER_KN=1.852;
const wMS=kmh=>kmh==null?null:kmh/KMH_PER_MS, wKN=kmh=>kmh==null?null:kmh/KMH_PER_KN;
const windTxt=kmh=>kmh==null?"–":d1(wMS(kmh))+" m/s · "+d1(wKN(kmh))+" kn";
const windShort=kmh=>kmh==null?"":d1(wMS(kmh))+"/"+d1(wKN(kmh));
const esc=s=>String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const CL={hoogte:"swellhoogte",periode:"periode",richting:"swellrichting",wind:"wind",getij:"getij"};
let D;
function badge(n,max){return n===max?4:Math.min(n,3)}

/* ---------- forecast chart (SVG) ---------- */
const ROWS={day:18,score:20,swell:58,period:42,swdir:26,wind:54,wndir:26,tide:40,time:16};
function chart(s,cfg){
  const H=s.hours, W=22, PAD=4, n=H.length, wpx=PAD*2+n*W;
  const tot=Object.values(ROWS).reduce((a,b)=>a+b,0);
  const y={};let yy=0;for(const r in ROWS){y[r]=yy;yy+=ROWS[r]}
  const sp=cfg.spots.find(x=>x.id===s.id)||{};
  const maxH=Math.max(2.5,sp.swell_height_max||0,...H.map(r=>r.h||0))*1.05;
  const maxP=Math.max(12,sp.swell_period_min||0,...H.map(r=>r.p||0))*1.05;
  const maxW=Math.max(12,wMS(sp.max_wind_kmh||0),...H.map(r=>wMS(r.ws)||0))*1.1;
  const sls=H.map(r=>r.sl).filter(v=>v!=null);const slMin=Math.min(-0.5,...sls),slMax=Math.max(0.5,...sls);
  const cx=i=>PAD+i*W+W/2;
  const good=(r,key)=>r.score===r.max;
  let g="";
  // day bands + labels
  let prevDay="",start=0;const days=[];
  H.forEach((r,i)=>{const d=T(r.t,{weekday:"short",day:"numeric"});if(d!==prevDay){if(prevDay)days.push([prevDay,start,i]);prevDay=d;start=i}});if(prevDay)days.push([prevDay,start,n]);
  days.forEach(([d,a,b],j)=>{if(j%2)g+='<rect x="'+(PAD+a*W)+'" y="0" width="'+((b-a)*W)+'" height="'+tot+'" fill="#f1f5f8"/>';
    if(a>0)g+='<line x1="'+(PAD+a*W)+'" y1="0" x2="'+(PAD+a*W)+'" y2="'+tot+'" stroke="#c9d5dd"/>';
    g+='<text x="'+(PAD+a*W+3)+'" y="'+(y.day+13)+'" font-size="11" font-weight="600" fill="#0b3d5c">'+d+'</text>'});
  // windows highlight
  for(const w of s.windows){const a=H.findIndex(r=>r.t===w.start);let b=H.findIndex(r=>Date.parse(r.t)>=Date.parse(w.end));if(b<0)b=n;if(a>=0)g+='<rect x="'+(PAD+a*W)+'" y="'+y.score+'" width="'+((b-a)*W)+'" height="'+(tot-y.score-ROWS.time)+'" fill="#2fbf71" opacity=".13"/>'}
  // row separators
  for(const r of ["score","swell","period","swdir","wind","wndir","tide","time"])g+='<line x1="0" y1="'+y[r]+'" x2="'+wpx+'" y2="'+y[r]+'" stroke="#e3e9ed"/>';
  // threshold lines
  const yS=v=>y.swell+ROWS.swell-3-(v/maxH)*(ROWS.swell-12);
  for(const v of [sp.swell_height_min,sp.swell_height_max]) if(v!=null) g+='<line x1="0" y1="'+yS(v)+'" x2="'+wpx+'" y2="'+yS(v)+'" stroke="#1d7fb8" stroke-dasharray="3 3" opacity=".6"/>';
  const yP=v=>y.period+ROWS.period-3-(v/maxP)*(ROWS.period-8);
  if(sp.swell_period_min!=null) g+='<line x1="0" y1="'+yP(sp.swell_period_min)+'" x2="'+wpx+'" y2="'+yP(sp.swell_period_min)+'" stroke="#7a5cc7" stroke-dasharray="3 3" opacity=".6"/>';
  const yW=v=>y.wind+ROWS.wind-3-(v/maxW)*(ROWS.wind-14);
  if(sp.max_wind_kmh!=null) g+='<line x1="0" y1="'+yW(wMS(sp.max_wind_kmh))+'" x2="'+wpx+'" y2="'+yW(wMS(sp.max_wind_kmh))+'" stroke="#d9822b" stroke-dasharray="3 3" opacity=".7"/>';
  if(sp.light_wind_kmh!=null) g+='<line x1="0" y1="'+yW(wMS(sp.light_wind_kmh))+'" x2="'+wpx+'" y2="'+yW(wMS(sp.light_wind_kmh))+'" stroke="#d9822b" stroke-dasharray="1 3" opacity=".7"/>';
  const tideCol={low:"#6fb7e8",mid:"#3b8fc4",high:"#1f5f8f"};
  let tidePts="";
  H.forEach((r,i)=>{const x=cx(i),hr=+T(r.t,{hour:"2-digit",hourCycle:"h23"});
    // score
    const ok=r.score===r.max, col=ok?"#2fbf71":r.score>=r.max-1?"#ffd34d":"#e4e8eb";
    g+='<rect x="'+(x-9)+'" y="'+(y.score+3)+'" width="18" height="14" rx="4" fill="'+col+'"/>';
    g+='<text x="'+x+'" y="'+(y.score+14)+'" font-size="10" font-weight="700" text-anchor="middle" fill="'+(ok?"#fff":"#334")+'">'+r.score+'</text>';
    // swell bars
    if(r.h!=null){const top=yS(r.h),bot=y.swell+ROWS.swell-4;const inr=sp.swell_height_min==null||(r.h>=sp.swell_height_min&&r.h<=sp.swell_height_max);
      g+='<rect x="'+(x-7)+'" y="'+top+'" width="14" height="'+Math.max(1,bot-top)+'" rx="2" fill="'+(inr?"#1d7fb8":"#a9c9dc")+'"/>'}
    if(hr%3===0&&r.h!=null)g+='<text x="'+x+'" y="'+(y.swell+9)+'" font-size="8.5" text-anchor="middle" fill="#1d4f6e">'+f1(r.h)+'</text>';
    // period bars
    if(r.p!=null){const top=yP(r.p),bot=y.period+ROWS.period-3;const inr=sp.swell_period_min==null||r.p>=sp.swell_period_min;
      g+='<rect x="'+(x-7)+'" y="'+top+'" width="14" height="'+Math.max(1,bot-top)+'" rx="2" fill="'+(inr?"#7a5cc7":"#c9bde6")+'"/>'}
    if(hr%3===0&&r.p!=null)g+='<text x="'+x+'" y="'+(y.period+8)+'" font-size="8.5" text-anchor="middle" fill="#4b3790">'+f0(r.p)+'</text>';
    // swell direction arrow (points where swell goes)
    if(r.d!=null)g+='<g transform="translate('+x+','+(y.swdir+ROWS.swdir/2)+') rotate('+((r.d+180)%360)+')"><path d="M0,-7 L4,5 L0,2.5 L-4,5 Z" fill="#1d7fb8"/></g>';
    // wind bars
    if(r.ws!=null){const ms=wMS(r.ws),top=yW(ms),bot=y.wind+ROWS.wind-3;
      g+='<rect x="'+(x-7)+'" y="'+top+'" width="14" height="'+Math.max(1,bot-top)+'" rx="2" fill="#e8973b"/>'}
    if(hr%3===0&&r.ws!=null)g+='<text x="'+x+'" y="'+(y.wind+8)+'" font-size="8" text-anchor="middle" fill="#8a4f10">'+d1(wMS(r.ws))+'</text>';
    if(r.wd!=null)g+='<g transform="translate('+x+','+(y.wndir+ROWS.wndir/2)+') rotate('+((r.wd+180)%360)+')"><path d="M0,-7 L4,5 L0,2.5 L-4,5 Z" fill="#b5651d"/></g>';
    // tide
    if(r.sl!=null){const ty=y.tide+ROWS.tide-4-((r.sl-slMin)/(slMax-slMin))*(ROWS.tide-12);tidePts+=(tidePts?" ":"")+x+","+ty.toFixed(1);
      g+='<circle cx="'+x+'" cy="'+ty.toFixed(1)+'" r="'+(hr%3===0?3:1.8)+'" fill="'+(tideCol[r.tide]||"#3b8fc4")+'"/>';
      if(hr%6===0)g+='<text x="'+x+'" y="'+(ty-5).toFixed(1)+'" font-size="8" text-anchor="middle" fill="#1f5f8f">'+(r.sl>=0?"+":"−")+Math.abs(r.sl).toFixed(1)+'</text>'}
    // hour labels
    if(hr%3===0)g+='<text x="'+x+'" y="'+(y.time+12)+'" font-size="9.5" text-anchor="middle" fill="#3b6f8f">'+String(hr).padStart(2,"0")+'</text>';
  });
  if(tidePts)g='<polyline points="'+tidePts+'" fill="none" stroke="#3b8fc4" stroke-width="1.5" opacity=".7"/>'+g;
  const lab=(r,t,sub)=>'<div style="height:'+ROWS[r]+'px;flex-direction:column;align-items:flex-end;justify-content:center">'+t+(sub?'<span style="font-size:9px;color:#7a8b97">'+sub+'</span>':'')+'</div>';
  const labs=lab("day","dag")+lab("score","score","x/"+(H[0]?(H[0].max||4):4))+lab("swell","swell","m")+lab("period","periode","s")+lab("swdir","swell →")+
    lab("wind","wind","m/s")+lab("wndir","wind →")+lab("tide","getij","m NAP")+lab("time","uur");
  return '<div class="fcwrap"><div class="fclab">'+labs+'</div><div class="fcscroll"><svg width="'+wpx+'" height="'+tot+'" viewBox="0 0 '+wpx+' '+tot+'" xmlns="http://www.w3.org/2000/svg">'+g+'</svg></div></div>'+
   '<div class="legend">Veeg opzij voor meer dagen. Stippellijnen = jouw grenzen. Pijlen wijzen waar swell/wind naartoe gaat. Wind in m/s.<i style="background:#2fbf71"></i>alles goed</div>';
}

async function load(){D=await (await fetch("/api/data",{cache:"no-store"})).json();const c=D.config;
 topic.textContent=c.ntfy_topic;sub.href="ntfy://ntfy.sh/"+c.ntfy_topic;
 let h="";for(const s of D.spots){const n=s.now;
  h+='<div class="card"><h2>'+esc(s.name)+' <span class="badge s'+badge(n.n,n.max)+'">'+n.n+'/'+(n.max||4)+'</span></h2><div class="now">'+
  '<div><small>Swell nu</small><div class="big">'+f1(n.h)+' m · '+f0(n.p)+' s</div>'+arr(n.d)+' uit '+k(n.d)+' ('+f0(n.d)+'°)</div>'+
  '<div><small>Wind nu</small><div class="big" style="font-size:18px">'+windTxt(n.ws)+'</div>'+arr(n.wd)+' uit '+k(n.wd)+', vlagen '+windTxt(n.wg)+'</div>'+
  '<div><small>Getij nu</small><div class="big">'+(n.sl==null?'–':(n.sl>=0?'+':'−')+Math.abs(n.sl).toFixed(1)+' m')+'</div>'+(n.tide?TN[n.tide]+(n.trend?' water, '+n.trend:''):'')+'</div></div>'+
  (s.tide_pref&&s.tide_pref!=='all'?'<small>Getijvoorkeur: '+TP[s.tide_pref]+'</small><br>':'')+
  '<div class="crit">'+Object.entries(n.c||{}).map(([a,b])=>'<span class="'+(b?"ok":"")+'">'+(b?"✓ ":"✗ ")+(CL[a]||a)+'</span>').join("")+'</div>';
  h+='<h3>Volgende goede vensters</h3>'+(s.windows.length?s.windows.map(w=>'<div class="win"><b>'+T(w.start,{weekday:"short",day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"})+'–'+T(w.end,{hour:"2-digit",minute:"2-digit"})+'</b><br>Swell '+f1(w.h)+' m, '+f0(w.p)+' s uit '+k(w.d)+' · wind '+windTxt(w.ws)+' uit '+k(w.wd)+'</div>').join(""):'<small>Geen goed venster in de komende dagen.</small>');
  h+='<h3>Verwachting per uur</h3>'+chart(s,c);
  h+='</div>'}
 h+='<div class="card"><h2>Status</h2><small>Laatste check: '+(D.lastcheck?T(D.lastcheck.at,{weekday:"short",hour:"2-digit",minute:"2-digit"})+' ('+D.lastcheck.sent+' meldingen)':'nog niet')+'</small><h3>Recente meldingen</h3>'+
  (D.alerts.length?D.alerts.slice(0,10).map(a=>'<div class="alert"><b>'+esc(a.title)+'</b> · '+T(a.at,{day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"})+'\\n'+esc(a.msg)+'</div>').join(""):'<small>Nog geen meldingen verstuurd.</small>')+'</div>';
 app.innerHTML=h}
load().catch(e=>app.textContent="Fout bij laden: "+e);setInterval(()=>{if(!dlg.open)load().catch(()=>{})},15*60e3);
if("serviceWorker" in navigator)navigator.serviceWorker.register("/sw.js");

/* ---------- settings with knobs ---------- */
let E=null,dirty=false;
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const norm=a=>((a%360)+360)%360;
function markDirty(){dirty=true;msg.innerHTML='<span class="dirty">Niet opgeslagen wijzigingen</span>'}
function polar(cx,cy,r,a){const t=a*Math.PI/180;return [cx+r*Math.sin(t),cy-r*Math.cos(t)]}
function angleAt(svg,ev){const rc=svg.getBoundingClientRect(),vb=svg.viewBox.baseVal;const x=(ev.clientX-rc.left)/rc.width*vb.width,yy=(ev.clientY-rc.top)/rc.height*vb.height;return norm(Math.atan2(x-vb.width/2,vb.height/2-yy)*180/Math.PI)}

// rotary knob for a single value. o: {get,set,min,max,step,label,fmt,sub}
function knobSVG(frac){const a0=-135,a1=135,a=a0+frac*(a1-a0),R=40,cx=60,cy=60;
  const arc=(f0,f1,col,wd)=>{const s=a0+f0*(a1-a0),e=a0+f1*(a1-a0);if(e-s<0.5)return"";const [x0,y0]=polar(cx,cy,R,s),[x1,y1]=polar(cx,cy,R,e);return '<path d="M'+x0.toFixed(1)+','+y0.toFixed(1)+' A'+R+','+R+' 0 '+(e-s>180?1:0)+' 1 '+x1.toFixed(1)+','+y1.toFixed(1)+'" stroke="'+col+'" stroke-width="'+wd+'" fill="none" stroke-linecap="round"/>'};
  let ticks="";for(let i=0;i<=10;i++){const t=a0+i*27;const [xa,ya]=polar(cx,cy,47,t),[xb,yb]=polar(cx,cy,i%5===0?54:51,t);ticks+='<line x1="'+xa.toFixed(1)+'" y1="'+ya.toFixed(1)+'" x2="'+xb.toFixed(1)+'" y2="'+yb.toFixed(1)+'" stroke="#9fb1bd" stroke-width="'+(i%5===0?2:1)+'"/>'}
  const [px,py]=polar(cx,cy,27,a);
  return '<svg viewBox="0 0 120 120" width="112" height="112" role="slider" tabindex="0">'+ticks+arc(0,1,"#e1e8ec",7)+arc(0,frac,"#0b7a5c",7)+
   '<circle cx="60" cy="60" r="32" fill="#f7fafb" stroke="#c5d2da" stroke-width="1.5"/><circle cx="60" cy="60" r="32" fill="url(#kg)"/>'+
   '<line x1="60" y1="60" x2="'+px.toFixed(1)+'" y2="'+py.toFixed(1)+'" stroke="#0b3d5c" stroke-width="4" stroke-linecap="round"/><circle cx="60" cy="60" r="4" fill="#0b3d5c"/></svg>'}
function mountKnob(el,o){
  const svg=el.querySelector("svg"),val=el.querySelector(".v"),sub=el.querySelector(".v2");
  const frac=()=>clamp((o.get()-o.min)/(o.max-o.min),0,1);
  const draw=()=>{const tmp=document.createElement("div");tmp.innerHTML=knobSVG(frac());const ns=tmp.firstChild;svg.innerHTML=ns.innerHTML;val.innerHTML=o.fmt(o.get());if(sub)sub.innerHTML=o.sub?o.sub(o.get()):""};
  const snap=v=>Math.round(v/o.step)*o.step;
  const set=v=>{v=clamp(snap(v),o.min,o.max);v=Math.round(v*1000)/1000;if(v!==o.get()){o.set(v);markDirty()}draw()};
  let st=null;
  svg.addEventListener("pointerdown",ev=>{ev.preventDefault();svg.setPointerCapture(ev.pointerId);st={a:angleAt(svg,ev),v:o.get(),moved:false}});
  svg.addEventListener("pointermove",ev=>{if(!st)return;ev.preventDefault();let d=angleAt(svg,ev)-st.a;if(d>180)d-=360;if(d<-180)d+=360;
    if(Math.abs(d)>1)st.moved=true;const nv=st.v+d/270*(o.max-o.min);const s=clamp(snap(nv),o.min,o.max);if(Math.round(s*1000)/1000!==o.get()){o.set(Math.round(s*1000)/1000);markDirty();draw()}
    // keep reference if clamped at ends
    if(nv<o.min||nv>o.max){st.a=angleAt(svg,ev);st.v=o.get()}});
  const end=()=>{st=null};svg.addEventListener("pointerup",end);svg.addEventListener("pointercancel",end);
  svg.addEventListener("keydown",ev=>{if(ev.key==="ArrowRight"||ev.key==="ArrowUp"){set(o.get()+o.step);ev.preventDefault()}if(ev.key==="ArrowLeft"||ev.key==="ArrowDown"){set(o.get()-o.step);ev.preventDefault()}});
  el.querySelector(".minus").onclick=()=>set(o.get()-o.step);el.querySelector(".plus").onclick=()=>set(o.get()+o.step);
  draw();
}
function knobHTML(id,label){return '<div class="knob" id="'+id+'"><div class="t">'+label+'</div><svg viewBox="0 0 120 120" width="112" height="112"></svg><div class="v"></div><div class="v2"></div><div class="pm"><button type="button" class="minus" aria-label="minder">−</button><button type="button" class="plus" aria-label="meer">+</button></div></div>'}

// compass range dial. o: {from,to,color,label}
function dialSVG(from,to,col,handles){const cx=110,cy=110,R=80;
  let s='<circle cx="110" cy="110" r="92" fill="#f7fafb" stroke="#d5dfe5"/>';
  for(let a=0;a<360;a+=10){const big=a%30===0;const [xa,ya]=polar(cx,cy,92,a),[xb,yb]=polar(cx,cy,big?84:88,a);s+='<line x1="'+xa.toFixed(1)+'" y1="'+ya.toFixed(1)+'" x2="'+xb.toFixed(1)+'" y2="'+yb.toFixed(1)+'" stroke="#9fb1bd" stroke-width="'+(big?1.6:1)+'"/>'}
  for(const [a,t] of [[0,"N"],[90,"O"],[180,"Z"],[270,"W"]]){const [x,yy]=polar(cx,cy,68,a);s+='<text x="'+x.toFixed(1)+'" y="'+(yy+5).toFixed(1)+'" text-anchor="middle" font-size="15" font-weight="700" fill="'+(a===0?"#c0392b":"#3b6f8f")+'">'+t+'</text>'}
  const span=norm(to-from);
  if(span<0.5){const [x,yy]=polar(cx,cy,R,from);s+='<circle cx="'+x.toFixed(1)+'" cy="'+yy.toFixed(1)+'" r="6" fill="'+col+'"/>'}
  else if(span>359.5){s+='<circle cx="110" cy="110" r="'+R+'" fill="none" stroke="'+col+'" stroke-width="14" opacity=".55"/>'}
  else{const [x0,y0]=polar(cx,cy,R,from),[x1,y1]=polar(cx,cy,R,to);s+='<path d="M'+x0.toFixed(1)+','+y0.toFixed(1)+' A'+R+','+R+' 0 '+(span>180?1:0)+' 1 '+x1.toFixed(1)+','+y1.toFixed(1)+'" stroke="'+col+'" stroke-width="14" fill="none" opacity=".6" stroke-linecap="round"/>'}
  // arrow showing middle of range (direction it comes from)
  const mid=norm(from+ (span>359.5?0:span)/2);const [mx,my]=polar(cx,cy,50,mid);s+='<line x1="110" y1="110" x2="'+mx.toFixed(1)+'" y2="'+my.toFixed(1)+'" stroke="'+col+'" stroke-width="2" stroke-dasharray="3 3" opacity=".7"/>';
  handles.forEach((h,i)=>{const [x,yy]=polar(cx,cy,R,h.a);s+='<circle cx="'+x.toFixed(1)+'" cy="'+yy.toFixed(1)+'" r="'+(h.sel?15:13)+'" fill="#fff" stroke="'+h.col+'" stroke-width="'+(h.sel?4:3)+'"/>'+
    '<text x="'+x.toFixed(1)+'" y="'+(yy+4).toFixed(1)+'" text-anchor="middle" font-size="11" font-weight="700" fill="'+h.col+'">'+h.t+'</text>'});
  s+='<circle cx="110" cy="110" r="3" fill="#3b6f8f"/>';
  return s}
function mountDial(el,o){
  const svg=el.querySelector("svg");let sel=0;
  const draw=()=>{const f=norm(o.from()),t=norm(o.to());
    svg.innerHTML=dialSVG(f,t,o.color,[{a:f,col:"#0b3d5c",t:"van",sel:sel===0},{a:t,col:"#c0392b",t:"tot",sel:sel===1}]);
    el.querySelector(".v").textContent=Math.round(f)+'° '+k(f)+'  →  '+Math.round(t)+'° '+k(t);
    const span=norm(t-f);el.querySelector(".sub").textContent=span<0.5?"één richting":"bereik "+Math.round(span)+"° met de klok mee"+(f>t?" (via het noorden)":"");
    el.querySelectorAll("[data-h]").forEach(b=>b.classList.toggle("sel",+b.dataset.h===sel))};
  const setH=(i,a)=>{a=Math.round(norm(a))%360;const cur=Math.round(norm(i===0?o.from():o.to()))%360;if(a!==cur){if(i===0)o.setFrom(a);else o.setTo(a);markDirty()}draw()};
  let drag=null;
  svg.addEventListener("pointerdown",ev=>{ev.preventDefault();svg.setPointerCapture(ev.pointerId);const a=angleAt(svg,ev);
    const df=Math.abs(((a-norm(o.from())+540)%360)-180),dt=Math.abs(((a-norm(o.to())+540)%360)-180);sel=df<=dt?0:1;drag={moved:false};setH(sel,a)});
  svg.addEventListener("pointermove",ev=>{if(!drag)return;ev.preventDefault();setH(sel,angleAt(svg,ev))});
  const end=()=>{drag=null};svg.addEventListener("pointerup",end);svg.addEventListener("pointercancel",end);
  el.querySelectorAll("[data-h]").forEach(b=>{const i=+b.dataset.h,d=+b.dataset.d;b.onclick=()=>{sel=i;setH(i,(i===0?o.from():o.to())+d)}});
  draw();
}
function dialHTML(id,label,color){return '<div class="dial" id="'+id+'"><div class="t">'+label+'</div><svg viewBox="0 0 220 220" width="210" height="210"></svg><div class="v"></div><div class="sub"></div>'+
 '<div class="pm"><span style="color:#0b3d5c">van</span><button type="button" data-h="0" data-d="-5">−</button><button type="button" data-h="0" data-d="5">+</button><span style="color:#c0392b">tot</span><button type="button" data-h="1" data-d="-5">−</button><button type="button" data-h="1" data-d="5">+</button></div><small>±5°. Tik of sleep op het kompas: het dichtstbijzijnde bolletje volgt je vinger.</small></div>'}

function openSet(){E=structuredClone(D.config);dirty=false;const c=E;
 let h='<div class="spotbox"><h3>Algemeen</h3><label>ntfy-topic <input id="c_topic" style="width:200px" value="'+esc(c.ntfy_topic)+'"></label><label>Meldingen (uren vooraf) <input id="c_leads" value="'+c.lead_times_hours.join(",")+'"></label><label>Min. uren per venster <input id="c_min" type="number" inputmode="numeric" value="'+(c.min_window_hours||2)+'"></label></div>';
 c.spots.forEach((s,i)=>{h+='<div class="spotbox"><h3>'+esc(s.name)+'</h3><label>Meldingen voor deze spot <input type="checkbox" id="e_'+i+'" '+(s.enabled!==false?"checked":"")+'></label>'+
  '<div class="grp">Swell</div><div class="knobs">'+knobHTML("k_"+i+"_swell_height_min","Min. swellhoogte")+knobHTML("k_"+i+"_swell_height_max","Max. swellhoogte")+knobHTML("k_"+i+"_swell_period_min","Min. periode")+'</div>'+
  dialHTML("d_"+i+"_swell","Swellrichting (waar de swell vandaan komt)","#1d7fb8")+
  '<div class="grp">Wind</div>'+dialHTML("d_"+i+"_wind","Offshore windrichting (waar de wind vandaan komt)","#e8973b")+
  '<div class="knobs">'+knobHTML("k_"+i+"_light_wind_kmh","Zwakke wind: elke richting oké tot")+knobHTML("k_"+i+"_max_wind_kmh","Max. wind als hij offshore is")+'</div>'+
  '<div class="grp">Getij</div><div class="seg" id="g_'+i+'">'+Object.entries(TP).map(([v,l])=>'<button type="button" data-v="'+v+'"'+((s.tide_pref||"all")===v?' class="on"':'')+'>'+l+'</button>').join("")+'</div></div>'});
 form.innerHTML=h+'<small>Richtingen zijn waar swell/wind vandaan komt, met de klok mee (N=0, O=90, Z=180, W=270). Windsnelheid in m/s en knopen.</small>';
 msg.textContent="";
 // general fields
 ["c_topic","c_leads","c_min"].forEach(id=>document.getElementById(id).addEventListener("input",markDirty));
 c.spots.forEach((s,i)=>{
  document.getElementById("e_"+i).addEventListener("change",markDirty);
  const num=(key,o)=>mountKnob(document.getElementById("k_"+i+"_"+key),Object.assign({get:()=>s[key],set:v=>s[key]=v},o));
  num("swell_height_min",{min:0,max:4,step:0.1,fmt:v=>d1(v)+" m"});
  num("swell_height_max",{min:0,max:5,step:0.1,fmt:v=>d1(v)+" m"});
  num("swell_period_min",{min:0,max:20,step:0.5,fmt:v=>d1(v)+" s"});
  // wind knobs: steps of 0.1 m/s; untouched values are kept exactly (no conversion drift)
  const wk=key=>({min:0,max:25,step:0.1,get:()=>wMS(s[key]),set:ms=>s[key]=Math.round(ms*KMH_PER_MS*1000)/1000,fmt:v=>d1(v)+" m/s",sub:v=>d1(v*KMH_PER_MS/KMH_PER_KN)+" kn · "+d1(v*KMH_PER_MS)+" km/u"});
  mountKnob(document.getElementById("k_"+i+"_light_wind_kmh"),wk("light_wind_kmh"));
  mountKnob(document.getElementById("k_"+i+"_max_wind_kmh"),wk("max_wind_kmh"));
  mountDial(document.getElementById("d_"+i+"_swell"),{color:"#1d7fb8",from:()=>s.swell_dir_from,to:()=>s.swell_dir_to,setFrom:v=>s.swell_dir_from=v,setTo:v=>s.swell_dir_to=v});
  mountDial(document.getElementById("d_"+i+"_wind"),{color:"#e8973b",from:()=>s.offshore_dir_from,to:()=>s.offshore_dir_to,setFrom:v=>s.offshore_dir_from=v,setTo:v=>s.offshore_dir_to=v});
  const seg=document.getElementById("g_"+i);seg.querySelectorAll("button").forEach(b=>b.onclick=()=>{if((s.tide_pref||"all")!==b.dataset.v){s.tide_pref=b.dataset.v;markDirty()}seg.querySelectorAll("button").forEach(x=>x.classList.toggle("on",x===b))});
 });
 dlg.showModal()}
dlg.addEventListener("cancel",ev=>{if(dirty&&!confirm("Je hebt niet-opgeslagen wijzigingen. Toch sluiten?"))ev.preventDefault()});
async function save(){const c=E;c.ntfy_topic=c_topic.value.trim();c.lead_times_hours=c_leads.value.split(",").map(x=>Number(x.trim())).filter(x=>x>0);c.min_window_hours=+c_min.value;
 c.spots.forEach((s,i)=>{s.enabled=document.getElementById("e_"+i).checked});
 savebtn.disabled=true;msg.textContent="Opslaan…";
 try{const r=await fetch("/api/config",{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify(c)});const j=await r.json();
  if(r.ok){dirty=false;msg.innerHTML='<b style="color:#0b7a5c">Opgeslagen ✅</b>';await load()}else msg.textContent="Fout: "+j.error}
 catch(e){msg.textContent="Opslaan mislukt: "+e}
 savebtn.disabled=false}
<\/script></body></html>`;
