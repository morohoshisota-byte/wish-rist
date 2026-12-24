const APP = "https://morohoshisota-byte.github.io";
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

export default {
  async fetch(req) {
    const cors = { "Access-Control-Allow-Origin": APP };
    const json = (d, status = 200) => Response.json(d, { status, headers: cors });
    if (req.headers.get("Origin") !== APP) return json({ error: "forbidden" }, 403);
    const q = new URL(req.url).searchParams;
    let target = q.get("url") || q.get("image");
    if (!/^https?:\/\//i.test(target || "")) return json({ error: "url" }, 400);
    // Amazonの長いURLは商品ページの短い形にする
    const asin = q.get("url") && target.match(/^https:\/\/www\.amazon\.co\.jp\/(?:[^?]*\/)?(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})/);
    if (asin) target = "https://www.amazon.co.jp/dp/" + asin[1];
    try {
      const res = await fetch(target, { headers: { "User-Agent": UA, "Accept-Language": "ja" } });
      if (!res.ok) return json({ error: "blocked", status: res.status }, 502);
      const type = res.headers.get("Content-Type") || "";
      if (q.get("image")) {
        if (!type.startsWith("image/")) return json({ error: "not image" }, 415);
        return new Response(res.body, { headers: { ...cors, "Content-Type": type } });
      }
      const buf = await res.arrayBuffer();
      const head = new TextDecoder().decode(buf.slice(0, 3000));
      const cs = (type + " " + head).match(/charset=["']?([\w-]+)/i)?.[1] || "utf-8";
      let html;
      try { html = new TextDecoder(cs).decode(buf); } catch { html = new TextDecoder().decode(buf); }
      const data = parse(html, res.url || target);
      const price = await uniqloPrice(html, res.url || target);
      if (price) data.price = price;
      return json(data);
    } catch {
      return json({ error: "failed" }, 502);
    }
  }
};

const unescape = s => String(s || "").replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);/gi, (m, e) =>
  e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : +e.slice(1))
  : ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " })[e.toLowerCase()]).trim();

function findProduct(node) {
  if (!node || typeof node !== "object") return null;
  if ([].concat(node["@type"]).some(t => t === "Product" || t === "ProductGroup")) return node;
  for (const v of Object.values(node)) { const f = findProduct(v); if (f) return f; }
  return null;
}

// ページの文章から「¥12,800（税込）」の形の価格を探す（商品名の見出し以降を優先）
function textPrice(html) {
  const start = Math.max(0, html.search(/<h1[\s>]/i));
  const text = html.slice(start, start + 100000)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*>/g, " ")
    .replace(/&yen;|&#165;|&#xa5;/gi, "¥").replace(/&nbsp;|\s+/g, " ");
  const m = text.match(/[¥￥] ?([\d,]{3,}) ?円? ?[（(]? ?税込|([\d,]{3,}) ?円 ?[（(]? ?税込/) || text.match(/[¥￥] ?([\d,]{3,})/);
  return m ? Number((m[1] || m[2]).replace(/,/g, "")) : 0;
}

// 商品のメイン写真だと分かる場所だけから取る（広告やアイコンは使わない）
function amazonImage(html) {
  const tag = html.match(/<img\b[^>]*\bid="(?:landingImage|main-image|imgBlkFront)"[^>]*>/)?.[0] || "";
  const attr = n => tag.match(new RegExp("\\s" + n + '="(https:[^"]+)"'))?.[1];
  const dynamic = unescape(tag.match(/data-a-dynamic-image="([^"]+)"/)?.[1]).match(/https:[^"]+/)?.[0];
  const gallery = html.match(/['"](?:colorImages|imageGalleryData)['"][\s\S]{0,600}?"(?:hiRes|mainUrl|large)"\s*:\s*"(https:[^"]+)"/)?.[1];
  return attr("data-old-hires") || attr("data-a-hires") || dynamic || gallery || attr("src") || "";
}

// ユニクロは価格を後から読み込むので、商品ページが使う価格データを読む
async function uniqloPrice(html, url) {
  const u = new URL(url);
  const m = u.hostname === "www.uniqlo.com" && u.pathname.match(/^\/jp\/ja\/products\/(E\d{6}-\d{3})(?:\/(\d{2}))?/);
  if (!m) return 0;
  try {
    const res = await fetch(`https://www.uniqlo.com/jp/api/commerce/v5/ja/products/${m[1]}/price-groups/${m[2] || "00"}/details`,
      { headers: { "User-Agent": UA, "Accept": "application/json", "Accept-Language": "ja" } });
    if (res.ok) {
      const p = (await res.json()).result?.prices;
      const v = Number(p?.promo?.value || p?.base?.value);
      if (v > 0) return v;
    }
  } catch {}
  // 取れない場合は、ページに埋め込まれたデータから探す
  const i = html.indexOf('"' + m[1]);
  const part = i < 0 ? "" : html.slice(i, i + 30000);
  const prices = part.slice(Math.max(0, part.indexOf('"prices":')));
  if (!prices.startsWith('"prices":')) return 0;
  const near = prices.slice(0, 600);
  const v = near.match(/"promo":\{(?:[^{}]|\{[^{}]*\})*?"value":(\d+)/) || near.match(/"value":(\d+)/);
  return v ? Number(v[1]) : 0;
}

// AmazonはSNS向けの商品情報がないので、ページ内の決まった場所から読む
function amazon(html) {
  const pick = re => html.match(re)?.[1] || "";
  const price = pick(/"priceAmount"\s*:\s*([\d.]+)/)
    || pick(/id="(?:corePrice|apex_desktop|apex_mobile)[\s\S]{0,4000}?class="a-offscreen">\s*[¥￥]\s*([\d,]+)/)
    || pick(/class="a-price-whole">\s*([\d,]+)/);
  const byline = pick(/id="bylineInfo"[^>]*>([^<]+)</).trim();
  return {
    name: unescape(pick(/id="(?:productTitle|title)"[^>]*>\s*([^<]+)</)),
    price: Math.round(Number(price.replace(/,/g, ""))),
    brand: unescape(byline.replace(/^ブランド\s*[:：]\s*|のストアを表示$|^Visit the | Store$|^Brand:\s*/g, "")),
    image: amazonImage(html)
  };
}

function parse(html, base) {
  const meta = {};
  for (const [tag] of html.matchAll(/<meta\s[^>]*>/gi)) {
    const a = {};
    for (const m of tag.matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) a[m[1].toLowerCase()] = m[3] ?? m[4];
    const key = a.property || a.name || a.itemprop;
    if (key && a.content && !meta[key]) meta[key] = a.content;
  }
  let p = null;
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { p = findProduct(JSON.parse(m[1])); } catch {}
    if (p) break;
  }
  const one = v => Array.isArray(v) ? v[0] : v;
  const offer = one(p?.offers) || one(one(p?.hasVariant)?.offers) || {};
  const currency = offer.priceCurrency || meta["product:price:currency"] || meta.priceCurrency || "JPY";
  const rawPrice = offer.price ?? offer.lowPrice ?? meta["product:price:amount"] ?? meta["og:price:amount"] ?? meta.price;
  let price = currency === "JPY" ? Math.round(Number(String(rawPrice ?? "").replace(/[,¥￥円\s]/g, ""))) : 0;
  if (!(price > 0) && currency === "JPY") price = textPrice(html);
  let image = one(p?.image) || meta["og:image"] || "";
  image = image.url || image.contentUrl || image;
  try { image = image ? new URL(unescape(image), base).href : ""; } catch { image = ""; }
  const brand = one(p?.brand);
  const name = unescape(p?.name || meta["og:title"] || html.match(/<title[^>]*>([^<]*)/i)?.[1]).slice(0, 100);
  const tagged = name.match(/^[＜<【]([^＞>】]+)[＞>】]/)?.[1];
  const out = {
    name,
    price: price > 0 ? price : null,
    brand: unescape(brand?.name || brand || meta["product:brand"] || tagged || meta["og:site_name"]).slice(0, 60),
    image
  };
  if (/\.amazon\.(co\.jp|com)$/.test(new URL(base).hostname)) {
    const a = amazon(html);
    out.name = a.name.slice(0, 100) || out.name;
    out.price = a.price > 0 ? a.price : null;
    out.brand = a.brand.slice(0, 60);
    out.image = a.image || out.image;
  }
  return out;
}
