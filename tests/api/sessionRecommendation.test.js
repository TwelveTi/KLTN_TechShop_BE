// Test API gợi ý theo phiên: vừa tìm hoặc vừa xem là dải gợi ý đổi ngay, kể cả khách vãng lai.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { startTestApi, createCustomer } = require("./setup");

let app;
let db;
let laptopCat;
let laptops;
let phones;
let shopper;

const home = ({ sessionId, token } = {}) => {
  const req = request(app).get("/api/v1/recommendations").query({ limit: 4 });
  if (sessionId) req.set("X-Session-Id", sessionId);
  if (token) req.set("Authorization", `Bearer ${token}`);
  return req;
};

const searchFor = (keyword, { sessionId, token } = {}) => {
  const req = request(app).get("/api/v1/products").query({ keyword });
  if (sessionId) req.set("X-Session-Id", sessionId);
  if (token) req.set("Authorization", `Bearer ${token}`);
  return req;
};

before(async () => {
  ({ app, db } = await startTestApi("sessionrec"));

  laptopCat = await db.Category.create({ name: "Laptop", slug: "laptop" });
  const phoneCat = await db.Category.create({ name: "Phone", slug: "phone" });
  const asus = await db.Brand.create({ name: "Asus", slug: "asus" });
  const samsung = await db.Brand.create({ name: "Samsung", slug: "samsung" });

  const make = (category, brand, name, soldCount) =>
    db.Product.create({
      categoryId: category.id,
      brandId: brand.id,
      status: "ACTIVE",
      name,
      slug: name.toLowerCase().replace(/\s+/g, "-"),
      basePrice: 20000000,
      stockQuantity: 5,
      soldCount,
    });

  // Điện thoại bán chạy hơn hẳn, nên nếu dải chỉ là hàng bán chạy thì laptop không lên đầu.
  phones = [];
  for (let i = 1; i <= 4; i += 1) phones.push(await make(phoneCat, samsung, `Galaxy ${i}`, 100 - i));
  laptops = [];
  for (let i = 1; i <= 4; i += 1) laptops.push(await make(laptopCat, asus, `Zenbook ${i}`, 5 - i));

  await db.ProductSimilarity.bulkCreate(
    laptops.slice(1).map((other, index) => ({
      productId: laptops[0].id,
      similarProductId: other.id,
      similarityType: "CONTENT",
      score: 0.9 - index * 0.1,
    })),
  );

  shopper = await createCustomer(app, db, "session@example.com");
});

after(async () => {
  await db.sequelize.close();
});

test("khách vãng lai chưa làm gì thì vẫn nhận hàng bán chạy, ghi đúng là không cá nhân hoá", async () => {
  const res = await home({ sessionId: "guest-empty" });

  assert.equal(res.status, 200);
  assert.equal(res.body.data.strategy, "popularity");
  assert.equal(res.body.data.personalised, false);
});

test("khách vãng lai vừa tìm 'zenbook' thì dải gợi ý đưa laptop lên đầu", async () => {
  const search = await searchFor("zenbook", { sessionId: "guest-search" });
  assert.equal(search.status, 200);

  const res = await home({ sessionId: "guest-search" });
  const laptopIds = new Set(laptops.map((laptop) => laptop.id));

  assert.equal(res.body.data.strategy, "session-intent");
  assert.equal(res.body.data.personalised, true);
  assert.ok(laptopIds.has(res.body.data.items[0].product.id), "gợi ý đầu tiên phải là laptop");
  assert.equal(res.body.data.items[0].reasonCode, "MATCHES_YOUR_SEARCH");
  // Không lưu dải của khách vãng lai, nên không có itemId.
  assert.ok(res.body.data.items.every((item) => !item.itemId));
});

test("khách vãng lai vừa xem một laptop thì chính món đó rồi tới láng giềng của nó được gợi ý", async () => {
  const view = await request(app).get(`/api/v1/products/${laptops[0].id}`).set("X-Session-Id", "guest-view");
  assert.equal(view.status, 200);

  const res = await home({ sessionId: "guest-view" });
  const [first, second] = res.body.data.items;

  assert.equal(res.body.data.strategy, "session-intent");
  assert.equal(first.product.id, laptops[0].id);
  assert.equal(first.reasonCode, "RECENTLY_VIEWED");
  assert.equal(second.product.id, laptops[1].id);
  assert.equal(second.reasonCode, "SIMILAR_TO_VIEWED");
});

test("khách đã đăng nhập tìm không chọn bộ lọc thì danh mục vẫn vào hồ sơ sở thích và dải đổi ngay", async () => {
  const first = await home({ token: shopper.token });
  assert.equal(first.body.data.strategy, "popularity-fallback");

  const search = await searchFor("zenbook", { token: shopper.token });
  assert.equal(search.status, 200);

  const event = await db.UserBehavior.findOne({
    where: { userId: shopper.user.id, behaviorType: "SEARCH" },
    raw: true,
  });
  assert.equal(event.categoryId, laptopCat.id, "danh mục phải được suy ra từ kết quả tìm kiếm");

  const res = await home({ token: shopper.token });
  const laptopIds = new Set(laptops.map((laptop) => laptop.id));

  assert.equal(res.body.data.cached, false);
  assert.equal(res.body.data.strategy, "hybrid");
  assert.ok(res.body.data.weights.sessionIntent > 0, "ý định trong phiên phải có phần trọng số");
  assert.ok(laptopIds.has(res.body.data.items[0].product.id), "gợi ý đầu tiên phải là laptop");

  const profile = await db.UserPreferenceProfile.findOne({ where: { userId: shopper.user.id }, raw: true });
  assert.equal(profile.preferredCategories[0].id, laptopCat.id);
});

test("kết quả trải đều nhiều danh mục thì không đoán danh mục", async () => {
  const productService = require("../../src/services/productService");
  const mixed = [...laptops.slice(0, 2), ...phones.slice(0, 2)];

  assert.equal(productService.dominantCategoryId(mixed), null);
  assert.equal(productService.dominantCategoryId(laptops), laptopCat.id);
});
