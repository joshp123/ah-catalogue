// Client-side Albert Heijn .eml / .mbox delivery receipt parser (UTF-8 + Base64 safe, deduplicated)
import { dayFromISO, intervalAt } from "./core.js";

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
const utf8Encoder = new TextEncoder();

function decodeQP(str) {
  const cleaned = str.replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] === "=" && i + 2 < cleaned.length && /^[0-9A-Fa-f]{2}$/.test(cleaned.slice(i + 1, i + 3))) {
      bytes.push(parseInt(cleaned.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = cleaned.charCodeAt(i);
      if (code < 128) bytes.push(code);
      else for (const b of utf8Encoder.encode(cleaned[i])) bytes.push(b);
    }
  }
  return utf8Decoder.decode(new Uint8Array(bytes));
}

function decodeBase64Parts(raw) {
  return raw.replace(
    /Content-Transfer-Encoding:\s*base64[\r\n]+(?:[^\r\n]+[\r\n]+)*?[\r\n]+([A-Za-z0-9+/=\r\n]{40,})/gi,
    (full, b64) => {
      try {
        const bin = atob(b64.replace(/\s+/g, ""));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return "\n" + utf8Decoder.decode(bytes) + "\n";
      } catch {
        return full;
      }
    }
  );
}

function normTitle(s) {
  return s.toLowerCase().replace(/hoemoes/g, "hummus").replace(/\s+/g, " ").trim();
}

function parseSingleEmail(raw) {
  const decoded = decodeQP(decodeBase64Parts(raw));
  const dateM = decoded.match(/^Date:\s*(.+)$/im);
  let isoDate = "";
  if (dateM) {
    const dt = new Date(dateM[1].trim());
    if (!Number.isNaN(dt.getTime())) isoDate = dt.toISOString().slice(0, 10);
  }
  if (!isoDate) {
    const nlM = decoded.match(/(\d{2})-(\d{2})-(20\d{2})/);
    if (nlM) isoDate = `${nlM[3]}-${nlM[2]}-${nlM[1]}`;
  }
  if (!isoDate) return null;

  const ordM = decoded.match(/(?:bestelnummer|ordernummer|bestelling)\s*[:#]?\s*(\d{6,12})/i);
  const orderKey = ordM ? ordM[1] : `${isoDate}:${decoded.length}`;

  const text = decoded
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:tr|p|div|li)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");

  const lines = [];
  // Use lookahead (?=\r?\n|$) so consecutive product lines are never skipped!
  const re = /(?:^|\n)[ \t]*(\d{1,2})[ \t]+([A-Za-zÀ-ÿ0-9'’.,&%+\-\/ ]{3,70}?)[ \t]+(\d{1,3}[.,]\d{2})[ \t]+(\d{1,3}[.,]\d{2})[ \t]*(?=\r?\n|$)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const qty = Number(m[1]);
    const name = m[2].replace(/\s+/g, " ").trim();
    const unit = Number(m[3].replace(",", "."));
    const total = Number(m[4].replace(",", "."));
    if (qty <= 0 || unit <= 0) continue;
    if (Math.abs(qty * unit - total) > 0.05) continue;
    if (/subtotaal|totaal|bezorgkosten|statiegeld|bonus/i.test(name)) continue;
    lines.push({ qty, name, cents: Math.round(unit * 100) });
  }
  return lines.length ? { isoDate, orderKey, lines } : null;
}

export async function parseAHFiles(fileList, pubData) {
  const titleMap = new Map();
  for (const it of pubData.items) {
    const nt = normTitle(it.t);
    if (!titleMap.has(nt)) titleMap.set(nt, []);
    titleMap.get(nt).push(it);
  }

  const seenOrders = new Set();
  const orders = [];
  for (const file of fileList) {
    const content = await file.text();
    const chunks = file.name.toLowerCase().endsWith(".mbox")
      ? content.split(/^From /m)
      : [content];
    for (const chunk of chunks) {
      if (!chunk || !/albert heijn|ah\.nl|bestelling|bezorg/i.test(chunk)) continue;
      const parsed = parseSingleEmail(chunk);
      if (!parsed) continue;
      const sig = `${parsed.orderKey}:${parsed.lines.length}`;
      if (seenOrders.has(sig)) continue;
      seenOrders.add(sig);
      orders.push(parsed);
    }
  }

  if (!orders.length) return null;

  const todayDay = dayFromISO(pubData.today);
  const d1y = todayDay - 365;
  const accMap = new Map();

  for (let idx = 0; idx < orders.length; idx++) {
    const ord = orders[idx];
    const day = dayFromISO(ord.isoDate);
    if (day == null) continue;
    for (const line of ord.lines) {
      const cands = titleMap.get(normTitle(line.name));
      if (!cands || !cands.length) continue;
      // Pick closest regular price candidate on homonym titles
      let it = cands[0];
      if (cands.length > 1) {
        let bestDiff = Infinity;
        for (const c of cands) {
          const ref = intervalAt(c.r, day) || c.now;
          const diff = Math.abs(ref - line.cents);
          if (diff < bestDiff) { bestDiff = diff; it = c; }
        }
      }
      let a = accMap.get(it.s);
      if (!a) {
        a = { s: it.s, t: it.t, u1: 0, sh1: new Set(), ut: 0, sht: new Set(), p: [], last: 0, lastC: 0 };
        accMap.set(it.s, a);
      }
      a.ut += line.qty;
      a.sht.add(idx);
      if (day >= d1y) { a.u1 += line.qty; a.sh1.add(idx); }
      if (day >= a.last) { a.last = day; a.lastC = line.cents; }
      a.p.push({ d: day, q: line.qty, c: line.cents, ch: "del", o: idx + 1 });
    }
  }

  const entries = [];
  for (const a of accMap.values()) {
    const it = pubData.items.find((x) => x.s === a.s);
    if (!it) continue;
    entries.push({
      s: a.s,
      t: a.t,
      active: a.u1 > 0,
      former: a.u1 === 0,
      u1: a.u1,
      sh1: a.sh1.size,
      ut: a.ut,
      sht: a.sht.size,
      spend_yr: Math.round(a.u1 * it.now) / 100,
      last_paid_c: a.lastC,
      p: a.p.sort((x, y) => x.d - y.d),
      r: it.r || [],
      a: it.a || [],
      o: it.o || [],
      z: it.z || [],
    });
  }

  return {
    delivery_shops: orders.length,
    confirmed_shops: 0,
    store_shops: 0,
    yoy: [],
    switches: [],
    entries,
    extra_items: [],
  };
}
