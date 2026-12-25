// Test Advisor tra đúng sản phẩm khách gọi tên: dựng lại ca 23/10, hãng có 12 máy, máy được hỏi
// bán chậm nhất nên rơi khỏi top 8 của search_products. Không gọi Gemini, chỉ chạy tool như vòng lặp thật.
// Chạy trên MySQL thật (DB techshop_advisor_named_test).
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startTestApi } = require("./setup");

let db;
let aiService;
let target;

const TARGET_NAME = "Laptop ASUS Vivobook 15 X1504VA (Core i5-1335U / 16GB / 512GB)";

before(async () => {
  ({ db } = await startTestApi("advisor_named"));
  aiService = require("../../src/services/aiService");

  const parent = await db.Category.create({ name: "Laptops & Máy Tính", slug: "laptop-may-tinh" });
  const office = await db.Category.create({ name: "Laptop Văn Phòng", slug: "laptop-van-phong", parentId: parent.id });
  const brand = await db.Brand.create({ name: "ASUS", slug: "asus" });

  for (let i = 1; i <= 11; i += 1) {
    await db.Product.create({
      categoryId: office.id,
      brandId: brand.id,
      name: `Laptop ASUS Zenbook Model ${i}`,
      slug: `asus-zenbook-${i}`,
      basePrice: 20000000 + i * 1000000,
      stockQuantity: 10,
      soldCount: 100 + i,
      status: "ACTIVE",
    });
  }
  target = await db.Product.create({
    categoryId: office.id,
    brandId: brand.id,
    name: TARGET_NAME,
    slug: "asus-vivobook-15-x1504va",
    basePrice: 14990000,
    salePrice: 12990000,
    stockQuantity: 52,
    soldCount: 3,
    status: "ACTIVE",
  });
});

after(async () => {
  await db.sequelize.close();
});

test("Advisor được khai tool tra theo tên, và prompt bắt dùng nó khi khách gọi tên sản phẩm", () => {
  const advisor = require("../../src/services/ai/prompts/advisor");

  assert.ok(advisor.toolNames.includes("find_products_by_name"));
  const instruction = advisor.buildSystemInstruction({ categories: [], brands: [] }, "vi");
  assert.match(instruction, /find_products_by_name/);
});

test("lọc theo hãng như model đã làm thì máy được hỏi rơi khỏi top 8: đây là lỗi cũ", async () => {
  const result = await aiService.runTool({
    name: "search_products",
    args: { brandNames: ["ASUS"], categorySlug: "laptop-may-tinh", sortBy: "relevance", limit: 8 },
  });

  assert.equal(result.products.length, 8);
  assert.equal(result.products.some((product) => product.id === target.id), false);
});

test("tra theo tên tìm ra đúng máy kèm giá thật, và gắn được thẻ sản phẩm", async () => {
  const result = await aiService.runTool({
    name: "find_products_by_name",
    args: { names: ["ASUS Vivobook 15 X1504VA"] },
  });

  assert.equal(result.payload.count, 1);
  const [found] = result.payload.products;
  assert.equal(found.name, TARGET_NAME);
  assert.equal(JSON.stringify(found).includes("12990000"), true, "model phải đọc được giá bán thật");
  assert.deepEqual(result.products.map((product) => product.id), [target.id]);
});

test("tên không có trong kho được báo trong notFound để model nói thẳng là không bán", async () => {
  const result = await aiService.runTool({
    name: "find_products_by_name",
    args: { names: ["iPhone 99 Pro Max"] },
  });

  assert.equal(result.payload.count, 0);
  assert.deepEqual(result.payload.notFound, ["iPhone 99 Pro Max"]);
});

// Ca 20/12: "Google Pixel 9 Pro" bị khớp nhầm thành "Pixel 8 Pro" vì số "9" bị bỏ khi tách từ.
test("đời máy và phiên bản phải khớp, sai đời thì báo notFound chứ không lấy máy gần giống", async () => {
  const category = await db.Category.create({ name: "Điện thoại", slug: "dien-thoai" });
  const make = async (brandName, name) => {
    const [brand] = await db.Brand.findOrCreate({
      where: { slug: brandName.toLowerCase() },
      defaults: { name: brandName },
    });
    return db.Product.create({
      categoryId: category.id,
      brandId: brand.id,
      name,
      slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      basePrice: 20000000,
      stockQuantity: 5,
      status: "ACTIVE",
    });
  };

  await make("Google", "Google Pixel 8 Pro (12GB / 256GB)");
  await make("Apple", "Apple iPad Pro 12.9 inch M2 (Wi-Fi / 128GB)");
  await make("Apple", "Apple iPhone 14 (128GB)");
  const s24 = await make("Samsung", "Samsung Galaxy S24 5G (8GB / 256GB)");
  await make("Samsung", "Samsung Galaxy S24 Ultra 5G");

  const lookup = (name) => aiService.runTool({ name: "find_products_by_name", args: { names: [name] } });

  for (const name of ["Google Pixel 9 Pro", "iPhone 14 Pro Max", "iPhone 16"]) {
    const result = await lookup(name);
    assert.equal(result.payload.count, 0, `${name} không được khớp máy khác đời`);
    assert.deepEqual(result.payload.notFound, [name]);
  }

  const base = await lookup("Samsung S24");
  assert.deepEqual(base.products.map((product) => product.id), [s24.id], "không nêu Ultra thì lấy bản thường");
});
