import assert from "node:assert/strict";
import test from "node:test";
import {
  computeCompleteness,
  findSuitFrontConflicts,
  catalogSearchTerms,
  matchesCatalogTerms,
  countSuitsInLines,
  isHalfSetWarehouse,
  suitFamilyOf,
  suitLineOf,
  suitPartOf,
  suitPriceOf,
  suitTitle,
} from "../dist/index.js";

// Костюм в кассе — вычисление по характеристике «Вариация»: комплектов
// МойСклада нет, поэтому проверяем именно расчёт комплектности.

test("бархатный смокинг S03/333М1180 с брюками и жилетом SS101М1180 в ручном возврате и продаже", async () => {
  const { readFileSync } = await import("node:fs");
  const { createRequire } = await import("node:module");
  const { runInNewContext } = await import("node:vm");
  const api = new URL("../../../apps/api/", import.meta.url);
  const ts = createRequire(new URL("package.json", api))("typescript");
  const source = readFileSync(new URL("src/services/suitPricing.ts", api), "utf8");
  const exports = {};
  const info = new Map();
  const modules = {
    "@kassa/shared": await import("../dist/index.js"),
    "./catalog.js": { suitPricingInfoByMsIds: async ids => new Map(ids.map(id => [id, info.get(id)])) },
    "./settings.js": { getAppSettings: async () => ({}) },
  };
  runInNewContext(ts.transpile(source, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }),
    { exports, require: key => modules[key] });
  const jacket = "S03/333М1180";
  const parts = "SS101М1180";
  const add = (id, part, variation, extra = {}) => info.set(id, {
    ...line(part, "52", 1), line: "smoking", name: "Смокинг", variation,
    priceRub: part === "jacket" ? 18100 : 5500, ...extra,
  });
  add("j", "jacket", jacket);
  add("p", "trousers", parts);
  add("v", "vest", parts);
  add("ordinary", "jacket", jacket, { line: "regular" });
  add("other", "trousers", "SS101М1180+");
  add("native", "trousers", jacket);
  const group = (...ids) => exports.priceGroupSuits(ids.map(productId => ({ productId, qty: 1 })));
  const result = await group("v", "ordinary", "p", "j");
  assert.equal(result.groups.length, 1);
  const [suit] = result.groups;
  assert.equal(suit.matrixUnitPriceRub, 24800);
  assert.equal(suit.variation, jacket);
  assert.equal(suit.parts.reduce((sum, part) => sum + part.distributedUnitPriceRub, 0), 24800);
  assert.deepEqual(Array.from(suit.parts, p => p.productId), ["j", "p", "v"]);
  assert.deepEqual(Array.from(result.unmatchedProductIds), ["ordinary"]);
  assert.equal((await group("j", "native")).groups[0].matrixUnitPriceRub, 23700);
  assert.equal((await group("j", "p")).groups[0].matrixUnitPriceRub, 23700);
  assert.equal((await group("j", "other")).groups.length, 0);
  assert.equal((await group("ordinary", "p", "v")).groups.length, 0);
  add("blue", "trousers", parts, { color: "синий" });
  assert.equal((await group("j", "blue")).groups.length, 0);
});

function line(part, size, qty, extra = {}) {
  return {
    msId: `${part}-${size}-${extra.warehouse ?? "novo"}`,
    variation: "S23/33S3",
    size,
    height: "6",
    color: "чёрный",
    pattern: "однотонный",
    fit: "slim fit",
    part,
    line: "regular",
    warehouse: extra.warehouse ?? "На Новокузнецкой",
    qty,
    ...extra,
  };
}

test("catalogue search finds inner code fragments and unordered attributes on the same garment", () => {
  const lines = [
    line("jacket", "48", 2, { variation: "M03/642MB3", color: "красный", barcode: "2940000123456" }),
    line("trousers", "52", 1, { variation: "M03/642MB3", color: "красный" }),
    line("jacket", "50", 3, { variation: "M03/642B3+", color: "черный" }),
  ];
  const models = q => computeCompleteness(lines, { q, tolerance: 0, keepZeroSizes: true }).models;
  for (const q of ["красный 03/", "03/ КРАСНЫЙ", "48 красная 42МВ", "М03642МВ3", "2940000123456"]) {
    assert.deepEqual(models(q).map(m => m.variation), ["M03/642MB3"], q);
  }
  assert.deepEqual(models("чёрный 642b3+").map(m => m.variation), ["M03/642B3+"]);
  for (const q of ["03/ зелёный", "брюки 48", "жилет 03/", "%_", "42B3+ красный"]) {
    assert.equal(models(q).length, 0, q);
  }
  assert.equal(models("брюки 52")[0].sizes.length, 2);
  const withoutSlash = ["M03642MB3"];
  assert.equal(matchesCatalogTerms(catalogSearchTerms("03/"), [], withoutSlash), false);
  assert.equal(matchesCatalogTerms(catalogSearchTerms("1234"), [], ["A12", "34B"]), false);
  assert.equal(matchesCatalogTerms(catalogSearchTerms(","), ["Пиджак (48, 6)"]), false);
  assert.equal(matchesCatalogTerms(catalogSearchTerms("44"), ["Брюки"], ["444"]), true);
});

test("partial title phrases keep the preposition and show the source garment in suit results", () => {
  const name = "Пиджак двубортный на застёжке";
  const terms = catalogSearchTerms("  синий  На   засте  ");
  assert.equal(matchesCatalogTerms(terms, [name, "синий"]), true);
  assert.equal(matchesCatalogTerms(terms, ["Монки с двумя застёжками", "тёмно-синий"]), false);
  assert.equal(matchesCatalogTerms(terms, ["Застёжка длинная", "синий"]), false);
  assert.equal(matchesCatalogTerms(terms, ["Ремень", "синий"], ["на-засте"]), false);

  const lines = [
    line("jacket", "48", 1, { name, color: "синий" }),
    line("trousers", "48", 1, { name: "Брюки", color: "синий" }),
    line("jacket", "50", 1, { variation: "OTHER", name: "Застёжка длинная", color: "синий" }),
  ];
  const models = computeCompleteness(lines, { q: "на засте синий", tolerance: 0 }).models;
  assert.equal(models.length, 1);
  assert.deepEqual(models[0].matchedKinds, [name]);
});

test("catalogue quantities follow the selected warehouse while known sizes remain searchable", () => {
  const lines = [
    line("jacket", "48", 2, { warehouse: "Центральный склад" }),
    line("trousers", "48", 2, { warehouse: "Центральный склад" }),
  ];
  const options = { tolerance: 0, warehouse: "На Бауманской", q: "48 чёрный" };
  assert.equal(computeCompleteness(lines, options).models.length, 0);
  const [model] = computeCompleteness(lines, { ...options, keepZeroSizes: true }).models;
  assert.equal(model.whole, 0);
  assert.deepEqual(model.sizes.map(s => s.size), ["48"]);
  assert.deepEqual(model.sizes[0].warehouses, []);
});

test("catalogue suit front uses explicit, consistent jacket names across warehouses and sizes", () => {
  function front(names) {
    const jackets = names.map((name, i) => line("jacket", String(48 + 2 * i), i ? 0 : 1, {
      name, warehouse: i ? "Центральный склад" : "На Бауманской",
    }));
    const trousers = line("trousers", "48", 1, { name: "Брюки однобортного костюма" });
    return computeCompleteness([...jackets, trousers], {
      tolerance: 0, keepZeroSizes: true, warehouse: "На Бауманской", q: "48",
    }).models[0].jacketFront;
  }
  assert.equal(front(["Пиджак ДВУБОРТНЫЙ с 1 пуговицей", "Пиджак двухбортный"]), "Двубортный");
  assert.equal(front(["Пиджак однобортный (48)", "Пиджак однобортный (50)"]), "Однобортный");
  assert.equal(front(["Пиджак от смокинга"]), null);
  assert.equal(front(["Пиджак псевдодвубортный"]), null);
  assert.equal(front(["Пиджак однобортный / двубортный"]), null);
  assert.equal(front(["Пиджак двубортный", "Пиджак однобортный"]), null);
  assert.equal(front(["Пиджак двубортный", "Пиджак"]), null);
  assert.equal(front(["Пиджак", "Пиджак двубортный"]), null);
});

test("front review uses catalogue model keys and includes the exact jackets behind both types", () => {
  const jacket = (id, name, extra = {}) => line("jacket", "50", 0, { msId: id, name, ...extra });
  const single = "Пиджак однобортный", double = "Пиджак двубортный";
  const models = findSuitFrontConflicts([
    jacket("s", single, {size: "48"}), jacket("d", double), jacket("u", "Блейзер"),
    jacket("t", single, {height: "8"}), jacket("v", double, {fit: "regular"}),
    jacket("a", single + " / двухбортный", {variation: "B2"}),
    jacket("b", single, {variation: "B3"}), jacket("c", "Смокинг", {variation: "B3"}),
  ]);
  assert.deepEqual(models.map(m => m.variation), ["B2", "S23/33S3"]);
  assert.deepEqual(models[0].jackets[0].fronts, ["Однобортный", "Двубортный"]);
  assert.deepEqual(new Set(models[1].jackets.map(j => j.msId)), new Set(["s", "d", "u"]));
  assert.equal(models[1].jackets[0].size, "48");
});

test("suit part and line are read from the product kind name", () => {
  assert.equal(suitPartOf("Пиджак однобортный (48/6, чёрный)"), "jacket");
  assert.equal(suitPartOf("Блейзер смокинг (50/6)"), "jacket");
  assert.equal(suitPartOf("Брюки классические (48/6)"), "trousers");
  assert.equal(suitPartOf("Слаксы (48)"), "trousers");
  assert.equal(suitPartOf("Жилет (48/6)"), "vest");
  // Не костюмный вид в комплектность не попадает.
  assert.equal(suitPartOf("Рубашка (41)"), null);
  assert.equal(suitLineOf("Пиджак смокинг двубортный"), "smoking");
  assert.equal(suitLineOf("Пиджак однобортный"), "regular");
});

test("suit title reads like the consultant says it", () => {
  assert.equal(
    suitTitle({ hasVest: true, line: "regular", color: "чёрный", pattern: "однотонный", fit: "slim fit" }),
    "Костюм тройка чёрный однотонный slim fit"
  );
  assert.equal(suitTitle({ hasVest: false, line: "smoking" }), "Смокинг двойка");
});

test("suit family splits doubles, triples and smokings", () => {
  assert.equal(suitFamilyOf({ line: "regular", composition: ["jacket", "trousers"] }), "double");
  assert.equal(suitFamilyOf({ line: "regular", composition: ["jacket", "trousers", "vest"] }), "triple");
  assert.equal(suitFamilyOf({ line: "smoking", composition: ["jacket", "trousers"] }), "smoking");
  assert.equal(suitFamilyOf({ line: "smoking", composition: ["jacket", "trousers", "vest"] }), "smoking");
});

test("half-set warehouses are recognised by name", () => {
  assert.equal(isHalfSetWarehouse("Полупарки на Бауманской"), true);
  assert.equal(isHalfSetWarehouse("На Бауманской"), false);
});

test("whole suits are the minimum across the composition at one size", () => {
  const res = computeCompleteness(
    [line("jacket", "48", 2), line("trousers", "48", 3), line("vest", "48", 2)],
    { tolerance: 0 }
  );
  assert.equal(res.totals.models, 1);
  assert.equal(res.totals.whole, 2);
  // Лишние брюки остаются без пары: это неправильный полупарк.
  assert.equal(res.totals.orphans, 1);
  const model = res.models[0];
  assert.deepEqual(model.composition, ["jacket", "trousers", "vest"]);
  assert.equal(model.title, "Костюм тройка чёрный однотонный slim fit");
});

test("size tolerance turns a mismatch into a sellable suit", () => {
  const lines = [line("jacket", "48", 1), line("trousers", "50", 1)];
  const strict = computeCompleteness(lines, { tolerance: 0 });
  assert.equal(strict.totals.whole, 0);
  assert.equal(strict.totals.tolerant, 0);
  assert.equal(strict.totals.orphans, 2);

  const tolerant = computeCompleteness(lines, { tolerance: 2 });
  assert.equal(tolerant.totals.whole, 0);
  assert.equal(tolerant.totals.tolerant, 1);
  assert.equal(tolerant.totals.orphans, 0);
});

test("orphan row says what is missing and where the pair lies", () => {
  const res = computeCompleteness(
    [line("jacket", "48", 1), line("trousers", "48", 1, { warehouse: "Центральный склад" })],
    { tolerance: 0, warehouse: "На Новокузнецкой" }
  );
  // По складу магазина цельного костюма нет: брюки лежат на центральном.
  assert.equal(res.totals.whole, 0);
  const orphan = res.models[0].sizes[0].orphans[0];
  assert.equal(orphan.part, "jacket");
  assert.deepEqual(orphan.missing, ["trousers"]);
});

test("size row keeps complete suits per warehouse, not pooled across stores", () => {
  const res = computeCompleteness(
    [
      line("jacket", "48", 1),
      line("trousers", "48", 1),
      line("jacket", "48", 2, { warehouse: "На Бауманской" }),
      line("trousers", "48", 2, { warehouse: "На Бауманской" }),
    ],
    { tolerance: 0 }
  );
  const size = res.models[0].sizes.find((row) => row.size === "48");
  assert.equal(size.whole, 3);
  assert.deepEqual(
    size.warehouses.map((row) => [row.name, row.whole]).sort(),
    [
      ["На Бауманской", 2],
      ["На Новокузнецкой", 1],
    ]
  );
});

test("physical half-set stock is counted apart from computed orphans", () => {
  const res = computeCompleteness(
    [
      line("jacket", "48", 1),
      line("trousers", "48", 1),
      line("jacket", "52", 2, { warehouse: "Полупарки на Новокузнецкой" }),
    ],
    { tolerance: 0 }
  );
  assert.equal(res.totals.whole, 1);
  assert.equal(res.totals.orphans, 0);
  // Склад полупарков не смешивается с расчётом, иначе изделие попало бы дважды.
  assert.equal(res.models[0].onHalfSetWarehouse, 2);
});

test("a three-piece sale is one suit and one unit, not three", () => {
  const sold = countSuitsInLines([
    { qty: 1, part: "jacket", variation: "S23/33S3" },
    { qty: 1, part: "trousers", variation: "S23/33S3" },
    { qty: 1, part: "vest", variation: "S23/33S3" },
  ]);
  assert.equal(sold.suits, 1);
  assert.equal(sold.units, 1);
});

test("suit counts even when the sizes differ, but a lone jacket does not", () => {
  // Размеры верха и низа могут расходиться — костюм всё равно продан.
  const mixedSizes = countSuitsInLines([
    { qty: 1, part: "jacket", variation: "S23/33S3" },
    { qty: 1, part: "trousers", variation: "S23/33S3" },
  ]);
  assert.equal(mixedSizes.suits, 1);

  const jacketOnly = countSuitsInLines([{ qty: 1, part: "jacket", variation: "S23/33S3" }]);
  assert.equal(jacketOnly.suits, 0);
  assert.equal(jacketOnly.units, 1);
});

test("two suits in one check give two suits, leftovers stay separate units", () => {
  const sold = countSuitsInLines([
    { qty: 2, part: "jacket", variation: "S23/33S3" },
    { qty: 2, part: "trousers", variation: "S23/33S3" },
    { qty: 1, part: "vest", variation: "S23/33S3" },
    { qty: 1, part: "trousers", variation: "M03/636S" },
    { qty: 1, part: null, variation: null }, // рубашка
  ]);
  assert.equal(sold.suits, 2);
  // Два костюма плюс одиночные брюки плюс рубашка.
  assert.equal(sold.units, 4);
});

test("parts of different models do not glue into a suit", () => {
  const sold = countSuitsInLines([
    { qty: 1, part: "jacket", variation: "S23/33S3" },
    { qty: 1, part: "trousers", variation: "M03/636S" },
  ]);
  assert.equal(sold.suits, 0);
  assert.equal(sold.units, 2);
});

test("a model without a jacket is standalone trousers, not a broken suit", () => {
  const res = computeCompleteness([line("trousers", "48", 5)], { tolerance: 0 });
  assert.equal(res.totals.models, 0);
});

test("double-breasted oversize two-piece uses its own price before the ordinary double-breasted rule", () => {
  const quote = (name, pieces = 2) => suitPriceOf({
    jacketName: name, category: "1. Костюмы", line: "regular", height: "6", pieces
  });
  const result = quote("Пиджак двубортный оверсайз (46, ER6400over41d6, Черный, 6, Oversize, Однотонный)");
  assert.equal(result.rule.id, "oversize_double_2");
  assert.equal(result.priceRub, 24700);
  assert.equal(quote("Пиджак двубортный").rule.id, "double_breasted");
  assert.equal(quote("Пиджак двубортный оверсайз", 3).rule.id, "double_breasted");
  assert.equal(quote("Пиджак оверсайз с накладными карманами").rule.id, "regular_2");
});
