import { cartLineTotal, type CartItem, type Deal, type Product } from "@kassa/shared";
import { api, getToken } from "../api/client";
import { prepareCatalogPhotos, productAsset } from "../lib/catalogPhotoMatch";
import type { OrderSource, StockProduct, StockRow } from "./OrderPanel";

export const pilot = { lead: 62415782, order: 57642878 };
export function canEmbed() {
  if (window.parent === window) return true;
  const allowed = "https://mansband.amocrm.ru";
  const ancestors = window.location.ancestorOrigins;
  if (ancestors?.length) return Array.from(ancestors).every(origin => origin === allowed);
  try { return window.parent === window.top && new URL(document.referrer).origin === allowed; }
  catch { return false; }
}

let photoIndex: Promise<ReturnType<typeof prepareCatalogPhotos>> | undefined;
function index() {
  return photoIndex ??= import("../data/catalogPhotos.json").then(data => prepareCatalogPhotos(data.default));
}

function visibleProduct(name: string, id: string, unit: number, sku: string, asset?: string): StockProduct {
  const match = /^(.*?)\s*\(([^()]*)\)$/.exec(name);
  const title = match?.[1] || name;
  const parts = (match?.[2] || "").split(",").map(x => x.trim()).filter(Boolean);
  const article = sku || parts.find(part => /[a-zа-я]/i.test(part) && /[0-9]/.test(part)) || "";
  const size = parts[0] && /^\d{2,3}$/.test(parts[0]) ? parts[0] : "";
  const details = parts.filter((value, i) => value !== article && !(i === 0 && size));
  return { id, title, unit, sku:article, details:[...(size ? ["Размер "+size] : []),...details].join(" · "),
    ...(asset ? {thumb:"/catalog-photos/"+asset+"-s.webp",photo:"/catalog-photos/"+asset+"-l.webp"} : {}) };
}

export function warehouseSource(): OrderSource {
  let original: Deal | undefined;
  const products = new Map<string, Product>();
  function validate(deal: Deal) {
    if (deal.amoLeadId !== pilot.lead || deal.number !== pilot.order || !deal.isTest || deal.kind !== "sale"
      || deal.stage !== "Новая заявка" || deal.localPostedAt || deal.msOrderId || deal.msDemandId || deal.paid || deal.payments?.length
      || deal.moneyCancellation || deal.financialSyncRequired || deal.completedAt || deal.syncStatus==="pending" || deal.syncStatus==="failed") {
      throw Error("Редактор доступен только для открытого тестового заказа без оплат и документов.");
    }
    const ids = new Set(deal.items.map(x=>x.productId));
    if (ids.size!==deal.items.length || deal.items.some(x=>x.suitGroupId || x.isReturn || x.isGift || x.suitPriceApplied)) {
      throw Error("В заказе есть специальные позиции. Открой его в кассе.");
    }
  }
  async function getOrder() {
    const deal = await api.get<Deal>("/deals/"+pilot.order);
    validate(deal);
    return deal;
  }
  return {
    number: pilot.order,
    async load() {
      const [deal, photos] = await Promise.all([getOrder(),index()]);
      original = deal;
      if (window.parent !== window && location.protocol === "https:") {
        const token = getToken();
        if (token) document.cookie = "kassa_photo_session="+encodeURIComponent(token)+"; Path=/catalog-photos/; Secure; SameSite=None; Partitioned";
      }
      return deal.items.map(item => {
        const saved = products.get(item.productId);
        return {product:visibleProduct(item.name,item.productId,cartLineTotal({...item, qty:1}),saved?.sku ?? "",productAsset(photos,item.name)), qty:item.qty};
      }).sort((a,b)=>Number(!!b.product.photo)-Number(!!a.product.photo));
    },
    async search(query) {
      const [hits, photos] = await Promise.all([api.getQuery<Product[]>("/catalog/search", {
        q:query || undefined, browse:query ? undefined : "1", limit:20, store:original?.store || undefined
      }),index()]);
      return hits.map(item => {
        products.set(item.id,item);
        return visibleProduct(item.name,item.id,item.price,item.sku,productAsset(photos,item.name));
      });
    },
    async save(rows: StockRow[]) {
      if (!original) throw Error("Сначала загрузи заказ");
      const latest = await getOrder();
      const items = rows.map(({product,qty}): CartItem => {
        if (!Number.isSafeInteger(qty) || qty < 1 || qty > 999) throw Error("Проверь количество");
        const old = original!.items.find(x=>x.productId===product.id);
        if (old) return {...old, qty};
        const item = products.get(product.id);
        if (!item) throw Error("Добавь товар через поиск по каталогу");
        return {productId:item.id, name:item.name, price:item.price, barcode:item.barcode, category:item.category, qty, itemStatus:"waiting"};
      });
      const saved = await api.patch<Deal>("/deals/"+latest.number,{items,expectedItems:original.items});
      validate(saved);
      original = saved;
    }
  };
}
