// Client-side Albert Heijn .eml / .mbox delivery receipt parser (UTF-8 + Base64/QP safe, deduplicated)
import { dayFromISO, rawIntervalAt } from "./core.js";

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
const utf8Encoder = new TextEncoder();

const DUTCH_MONTHS = {
  januari: 1, februari: 2, maart: 3, april: 4,
  mei: 5, juni: 6, juli: 7, augustus: 8,
  september: 9, oktober: 10, november: 11, december: 12,
};

const RE_ORDER_NO = /(?:(?:uw|jouw)\s+bestelling|bestelnummer|ordernummer)\s*[:#]?\s*(\d{5,12})/i;
const RE_ORDER_NO_URL = /(?:orderNo=|mijnbestellingen\/)(\d{5,12})/i;
const RE_DUTCH_DATE = /(?:maandag|dinsdag|woensdag|donderdag|vrijdag|zaterdag|zondag)\s+(\d{1,2})\s+(januari|februari|maart|april|mei|juni|juli|augustus|september|oktober|november|december)\s+(20\d{2})/i;
// Single-line item: "AH Mozzarella    3    0.85    2.55" or "AH Kippenbouten    1    gew.    9.68"
const RE_SINGLE_LINE_ITEM = /^(.+?)(?:\t|\s{2,})(\d+)\s+(?:€\s*)?(\d+[.,]\d{2}|gew\.?)\s+(?:€\s*)?(\d+[.,]\d{2})$/i;
// Multi-line numbers row: "1  0.79  0.79" or "1  gew.  9.68"
const RE_QTY_PRICE_TOTAL = /^(\d+)\s+(?:€\s*)?(\d+[.,]\d{2}|gew\.?)\s+(?:€\s*)?(\d+[.,]\d{2})$/i;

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

function decodeBase64(b64) {
  const bin = atob(b64.replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return utf8Decoder.decode(bytes);
}

function decodeBase64Parts(raw) {
  return raw.replace(
    /Content-Transfer-Encoding:\s*base64[\r\n]+(?:[^\r\n]+[\r\n]+)*?[\r\n]+([A-Za-z0-9+/=\r\n]{40,})/gi,
    (full, b64) => {
      try {
        return "\n" + decodeBase64(b64) + "\n";
      } catch {
        return full;
      }
    }
  );
}

function decodeHeaderValue(val) {
  return val.replace(/=\?utf-8\?([bq])\?([^?]+)\?=/gi, (_, enc, text) => {
    try {
      if (enc.toLowerCase() === "b") return decodeBase64(text);
      return decodeQP(text.replace(/_/g, " "));
    } catch {
      return text;
    }
  });
}

function normTitle(s) {
  return s.toLowerCase().replace(/hoemoes/g, "hummus").replace(/\s+/g, " ").trim();
}

function parseCents(s) {
  const clean = s.replace(/^€\s*/, "").replace(",", ".").trim();
  const v = Number(clean);
  return Number.isFinite(v) && v > 0 ? Math.round(v * 100) : 0;
}

function extractDutchDate(s) {
  const m = s.match(RE_DUTCH_DATE);
  if (!m) return "";
  const day = Number(m[1]);
  const mon = DUTCH_MONTHS[m[2].toLowerCase()];
  const yr = Number(m[3]);
  if (!mon || day < 1 || day > 31) return "";
  return `${String(yr).padStart(4, "0")}-${String(mon).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function extractOrderNumber(body) {
  const m1 = body.match(RE_ORDER_NO);
  if (m1) return m1[1];
  const m2 = body.match(RE_ORDER_NO_URL);
  if (m2) return m2[1];
  return "";
}

function classifyEmail(subject) {
  const sl = subject.toLowerCase().trim();
  if (!sl) return "";
  if (sl.includes("geannuleerd")) return "cancelled";
  if (sl.includes("je boodschappen komen eraan")) return "delivery_slip";
  if (sl.includes("hier is je pakbon")) return "pakbon";
  if (sl.startsWith("bedankt voor uw bestelling") || sl.startsWith("bedankt voor jouw bestelling")) {
    return "order_confirm";
  }
  return "";
}

function kindPriority(kind) {
  if (kind === "delivery_slip") return 3;
  if (kind === "pakbon") return 2;
  if (kind === "order_confirm") return 1;
  return 0;
}

function htmlToLines(decoded) {
  const text = decoded
    .replace(/<style[\s\S]*?<\/style>/gi, "\n")
    .replace(/<script[\s\S]*?<\/script>/gi, "\n")
    .replace(/<\/(?:td|th)>/gi, "\t")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:tr|p|div|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&quot;/gi, '"');

  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((ln) => ln.replace(/[ \t]*\t[ \t]*/g, "\t").trim())
    .filter(Boolean);
}

export function parseSingleEmail(raw) {
  const subjM = raw.match(/^Subject:\s*(.+(?:\r?\n[ \t]+.+)*)$/im);
  const subject = subjM ? decodeHeaderValue(subjM[1].replace(/\r?\n[ \t]+/g, " ").trim()) : "";
  const dateM = raw.match(/^Date:\s*(.+)$/im);
  let emailTime = "";
  let emailDate = "";
  if (dateM) {
    const dt = new Date(dateM[1].trim());
    if (!Number.isNaN(dt.getTime())) {
      emailTime = dt.toISOString();
      emailDate = emailTime.slice(0, 10);
    }
  }

  const decoded = decodeQP(decodeBase64Parts(raw));
  const kind = subject ? classifyEmail(subject) : "order_confirm";
  if (subject && !kind) return null;

  const orderNo = extractOrderNumber(decoded);
  if (kind === "cancelled") {
    return {
      cancelled: true,
      orderKey: orderNo,
      isoDate: extractDutchDate(subject) || extractDutchDate(decoded) || emailDate,
    };
  }

  let isoDate = extractDutchDate(decoded) || extractDutchDate(subject) || emailDate;
  if (!isoDate) {
    const nlM = decoded.match(/(\d{2})-(\d{2})-(20\d{2})/);
    if (nlM) isoDate = `${nlM[3]}-${nlM[2]}-${nlM[1]}`;
  }
  if (!isoDate) return null;

  const orderKey = orderNo || `date-${isoDate}`;
  const rawLines = htmlToLines(decoded);
  const lines = [];

  const addItem = (title, qtyStr, priceStr, totalStr) => {
    const qty = parseInt(qtyStr, 10);
    const lineCents = parseCents(totalStr);
    const cleanTitle = title.replace(/\s+/g, " ").trim();
    if (!cleanTitle || cleanTitle.startsWith("+") || /^statiegeld$/i.test(cleanTitle) || lineCents <= 0 || qty <= 0) {
      return;
    }
    let unitCents = parseCents(priceStr);
    if (unitCents === 0) {
      unitCents = Math.round(lineCents / qty);
    }
    lines.push({ qty, name: cleanTitle, cents: unitCents });
  };

  let inItems = false;
  let pendingTitle = "";
  for (const ln of rawLines) {
    const lower = ln.toLowerCase();
    if (!inItems) {
      if (
        (lower.startsWith("boodschappen") && lower.includes("aantal")) ||
        (lower.startsWith("aantal") && lower.includes("prijs") && lower.includes("totaal"))
      ) {
        inItems = true;
        pendingTitle = "";
      }
      continue;
    }

    if (
      lower.startsWith("gratis ") ||
      lower.startsWith("totaal boodschappen") ||
      lower.startsWith("subtotaal") ||
      lower.startsWith("servicekosten") ||
      lower.startsWith("samenvatting") ||
      lower.startsWith("overig") ||
      lower.startsWith("voordeel") ||
      lower.startsWith("bonusvoordeel") ||
      lower.startsWith("statiegeld")
    ) {
      inItems = false;
      pendingTitle = "";
      continue;
    }

    if (ln === "Albert Heijn" || ln === "Gall & Gall" || ln === "Etos") {
      pendingTitle = "";
      continue;
    }

    const single = ln.match(RE_SINGLE_LINE_ITEM);
    if (single) {
      addItem(single[1], single[2], single[3], single[4]);
      pendingTitle = "";
      continue;
    }

    const multi = ln.match(RE_QTY_PRICE_TOTAL);
    if (multi && pendingTitle) {
      addItem(pendingTitle, multi[1], multi[2], multi[3]);
      pendingTitle = "";
      continue;
    }

    if (ln.startsWith("+") || /^statiegeld$/i.test(ln)) {
      pendingTitle = ln;
    } else if (pendingTitle && !pendingTitle.startsWith("+") && !/^statiegeld$/i.test(pendingTitle)) {
      pendingTitle = `${pendingTitle} ${ln}`;
    } else {
      pendingTitle = ln;
    }
  }

  return lines.length ? { cancelled: false, kind, emailTime, isoDate, orderKey, lines } : null;
}

export async function parseAHFiles(fileList, pubData) {
  const titleMap = new Map();
  for (const it of pubData.items) {
    const nt = normTitle(it.t);
    if (!titleMap.has(nt)) titleMap.set(nt, []);
    titleMap.get(nt).push(it);
  }

  const cancelledOrders = new Set();
  const cancelledDates = new Set();
  const bestByOrder = new Map();

  for (const file of fileList) {
    const content = await file.text();
    const chunks = file.name.toLowerCase().endsWith(".mbox")
      ? content.split(/^From /m)
      : [content];
    for (const chunk of chunks) {
      if (!chunk || !/albert heijn|ah\.nl|bestelling|bezorg|boodschappen|pakbon/i.test(chunk)) continue;
      const parsed = parseSingleEmail(chunk);
      if (!parsed) continue;
      if (parsed.cancelled) {
        if (parsed.orderKey) cancelledOrders.add(parsed.orderKey);
        else if (parsed.isoDate) cancelledDates.add(parsed.isoDate);
        continue;
      }
      const prev = bestByOrder.get(parsed.orderKey);
      if (!prev) {
        bestByOrder.set(parsed.orderKey, parsed);
        continue;
      }
      const pNew = kindPriority(parsed.kind);
      const pOld = kindPriority(prev.kind);
      if (pNew > pOld || (pNew === pOld && parsed.emailTime >= prev.emailTime)) {
        bestByOrder.set(parsed.orderKey, parsed);
      }
    }
  }

  const orders = [];
  for (const ord of bestByOrder.values()) {
    if (ord.kind === "order_confirm" && (cancelledOrders.has(ord.orderKey) || cancelledDates.has(ord.isoDate))) {
      continue;
    }
    orders.push(ord);
  }
  orders.sort((a, b) => a.isoDate.localeCompare(b.isoDate) || a.orderKey.localeCompare(b.orderKey));

  if (!orders.length) return null;

  const accMap = new Map();

  for (let idx = 0; idx < orders.length; idx++) {
    const ord = orders[idx];
    const day = dayFromISO(ord.isoDate);
    if (day == null) continue;
    for (const line of ord.lines) {
      const nt = normTitle(line.name);
      const cands = titleMap.get(nt) || (nt === "ah bananen" ? titleMap.get("ah bananen tros") : null);
      if (!cands || !cands.length) continue;
      // Pick closest regular price candidate on homonym titles
      let it = cands[0];
      if (cands.length > 1) {
        let bestDiff = Infinity;
        for (const c of cands) {
          const ref = rawIntervalAt(c.r, day) || c.now;
          const diff = Math.abs(ref - line.cents);
          if (diff < bestDiff) { bestDiff = diff; it = c; }
        }
      }
      let a = accMap.get(it.s);
      if (!a) {
        a = { s: it.s, p: [] };
        accMap.set(it.s, a);
      }
      a.p.push({ d: day, q: line.qty, c: line.cents, o: idx + 1 });
    }
  }

  for (const a of accMap.values()) a.p.sort((x, y) => x.d - y.d);
  return { delivery_shops: orders.length, switches: [], entries: [...accMap.values()] };
}
