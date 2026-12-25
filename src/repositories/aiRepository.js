const { Op, fn, col, where: sqlWhere } = require("sequelize");
const db = require("../models");

// Truy cập dữ liệu cho trợ lý AI: mọi thông tin sản phẩm model nhận đều đi qua đây.
class AiRepository {
  // ── Vocabulary ────────────────────────────────────────────────────────────

  // Danh mục, thông số so sánh được và thương hiệu mà model được phép lọc.
  async findFilterVocabulary() {
    const [categories, brands, counts] = await Promise.all([
      db.Category.findAll({
        where: { isActive: true },
        attributes: ["id", "name", "slug", "parentId"],
        include: [
          {
            model: db.SpecificationDefinition,
            as: "specificationDefinitions",
            attributes: ["key", "name", "dataType", "unit", "sortOrder"],
            where: { isComparable: true },
            required: false,
          },
        ],
        order: [
          ["sortOrder", "ASC"],
          ["name", "ASC"],
        ],
      }),
      db.Brand.findAll({ attributes: ["id", "name", "slug"], raw: true }),
      db.Product.findAll({
        where: { status: "ACTIVE" },
        attributes: ["categoryId", [fn("COUNT", col("id")), "total"]],
        group: ["categoryId"],
        raw: true,
      }),
    ]);

    const directCount = new Map(counts.map((row) => [row.categoryId, Number(row.total)]));

    // Danh mục cha tính cả sản phẩm của danh mục con.
    const reachableCount = (category) =>
      (directCount.get(category.id) || 0) +
      categories
        .filter((other) => other.parentId === category.id)
        .reduce((sum, child) => sum + (directCount.get(child.id) || 0), 0);

    return {
      // Bỏ danh mục rỗng để model không lọc vào chỗ không có hàng.
      categories: categories
        .filter((category) => reachableCount(category) > 0)
        .map((category) => ({
          slug: category.slug,
          name: category.name,
          productCount: reachableCount(category),
          // Giữ liên kết cha để prompt vẽ được cây danh mục.
          parentSlug: categories.find((other) => other.id === category.parentId)?.slug || null,
          isLeaf: categories.every((other) => other.parentId !== category.id),
          specs: (category.specificationDefinitions || [])
            .slice()
            .sort((a, b) => a.sortOrder - b.sortOrder)
            .map((definition) => ({
              key: definition.key,
              name: definition.name,
              dataType: definition.dataType,
              unit: definition.unit,
            })),
        })),
      brands: brands.map((brand) => ({ slug: brand.slug, name: brand.name })),
    };
  }

  // ── Grounding query ───────────────────────────────────────────────────────

  // Tìm sản phẩm theo điều kiện: lọc cơ bản bằng SQL, lọc thông số trong bộ nhớ.
  async searchProducts({
    categorySlug = null,
    brandNames = [],
    minPrice = null,
    maxPrice = null,
    specFilters = [],
    inStockOnly = false,
    sortBy = "relevance",
    limit = 8,
  } = {}) {
    const where = { status: "ACTIVE" };

    if (inStockOnly) {
      where.stockQuantity = { [Op.gt]: 0 };
    }

    // Lọc giá theo giá khách thực trả, tính cả giá khuyến mãi.
    const effectivePrice = fn("COALESCE", col("Product.sale_price"), col("Product.base_price"));
    const priceBounds = [];
    if (minPrice !== null) {
      priceBounds.push(sqlWhere(effectivePrice, { [Op.gte]: minPrice }));
    }
    if (maxPrice !== null) {
      priceBounds.push(sqlWhere(effectivePrice, { [Op.lte]: maxPrice }));
    }
    if (priceBounds.length > 0) {
      where[Op.and] = priceBounds;
    }

    const categoryIds = categorySlug ? await this.resolveCategoryIds(categorySlug) : null;
    if (categoryIds) {
      // Danh mục không tồn tại thì trả rỗng.
      where.categoryId = categoryIds;
    }

    const include = [
      { model: db.Category, as: "category", attributes: ["id", "name", "slug"] },
      {
        model: db.Brand,
        as: "brand",
        attributes: ["id", "name", "slug"],
        ...(brandNames.length > 0
          ? { required: true, where: { name: { [Op.in]: brandNames } } }
          : {}),
      },
      {
        model: db.ProductImage,
        as: "images",
        attributes: ["imageUrl", "isPrimary", "sortOrder"],
        separate: true,
        order: [
          ["isPrimary", "DESC"],
          ["sortOrder", "ASC"],
        ],
        limit: 1,
      },
    ];

    const candidates = await db.Product.findAll({
      where,
      include,
      attributes: [
        "id",
        "name",
        "slug",
        "shortDescription",
        "basePrice",
        "salePrice",
        "stockQuantity",
        "soldCount",
        "averageRating",
        "reviewCount",
      ],
      // Lấy dư để lọc thông số xong vẫn đủ kết quả.
      limit: 200,
    });

    const specsByProduct = await this.findComparableSpecs(candidates.map((row) => row.id));
    const matched = candidates.filter((product) =>
      matchesSpecFilters(specsByProduct[product.id] || {}, specFilters),
    );

    return sortProducts(matched, sortBy)
      .slice(0, limit)
      .map((product) => shapeProduct(product, specsByProduct[product.id] || {}));
  }

  // Tra sản phẩm theo tên khách gõ, chấm điểm theo từ, dùng cho so sánh.
  async findProductsByNames(names, { limit = 4 } = {}) {
    if (!Array.isArray(names) || names.length === 0) {
      return [];
    }

    const rows = await db.Product.findAll({
      where: { status: "ACTIVE" },
      attributes: [
        "id",
        "name",
        "slug",
        "shortDescription",
        // Chỉ nạp mô tả dài khi tra theo tên.
        "description",
        "basePrice",
        "salePrice",
        "stockQuantity",
        "soldCount",
        "averageRating",
        "reviewCount",
      ],
      include: [
        { model: db.Category, as: "category", attributes: ["id", "name", "slug"] },
        { model: db.Brand, as: "brand", attributes: ["id", "name", "slug"] },
        {
          model: db.ProductImage,
          as: "images",
          attributes: ["imageUrl", "isPrimary", "sortOrder"],
          separate: true,
          order: [
            ["isPrimary", "DESC"],
            ["sortOrder", "ASC"],
          ],
          limit: 1,
        },
      ],
    });

    const picked = [];
    const used = new Set();

    for (const raw of names.slice(0, limit)) {
      const tokens = tokenize(raw);
      if (tokens.length === 0) continue;

      // Từ nhận dạng: hãng hoặc dòng máy đứng đầu, sau khi bỏ từ chỉ loại hàng.
      const anchor = tokens.find((token) => !hasDigit(token) && !NAME_FILLER.has(token));

      const askedVariants = tokens.filter((token) => VARIANT_WORDS.has(token));

      let best = null;
      let bestRank = null;

      for (const product of rows) {
        // Mỗi sản phẩm chỉ khớp một tên.
        if (used.has(product.id)) continue;

        const haystack = tokenize(`${product.name} ${product.brand?.name || ""}`);

        // Mã đời máy phải khớp hết, nếu không "Pixel 9 Pro" bị nhận nhầm thành "Pixel 8 Pro".
        if (tokens.some((token) => hasDigit(token) && !matchesToken(token, haystack))) continue;
        // Thiếu từ nhận dạng là khác dòng máy: "iPhone 16" không được khớp "Acer Helios 16".
        if (anchor && !matchesToken(anchor, haystack)) continue;
        // Khách nêu phiên bản thì sản phẩm phải có: "iPhone 14 Pro Max" không phải "iPhone 14".
        if (askedVariants.some((variant) => !haystack.includes(variant))) continue;

        const hits = tokens.filter((token) => matchesToken(token, haystack)).length;
        // Ngang điểm thì ưu tiên bản khách hỏi: "S24" ra bản thường, không ra Ultra.
        const rank = [
          hits / tokens.length,
          -haystack.filter((word) => VARIANT_WORDS.has(word) && !tokens.includes(word)).length,
          hits / haystack.length,
        ];

        if (!bestRank || isBetterRank(rank, bestRank)) {
          bestRank = rank;
          best = product;
        }
      }

      // Phải khớp ít nhất một nửa số từ.
      if (best && bestRank[0] >= 0.5) {
        used.add(best.id);
        picked.push(best);
      }
    }

    const pickedIds = picked.map((row) => row.id);
    const [specsByProduct, reviewsByProduct] = await Promise.all([
      this.findComparableSpecs(pickedIds),
      this.findRepresentativeReviews(pickedIds),
    ]);

    return picked.map((product) =>
      shapeProduct(product, specsByProduct[product.id] || {}, {
        description: product.description,
        reviews: reviewsByProduct[product.id] || [],
      }),
    );
  }

  // Lấy review được khen nhất và chê nhất của mỗi sản phẩm.
  async findRepresentativeReviews(productIds, { perProduct = 3 } = {}) {
    if (productIds.length === 0) {
      return {};
    }

    const rows = await db.Review.findAll({
      where: {
        productId: productIds,
        status: "APPROVED",
        content: { [Op.ne]: null },
      },
      attributes: ["productId", "rating", "title", "content"],
      order: [["rating", "DESC"]],
      raw: true,
    });

    const byProduct = {};

    for (const row of rows) {
      const content = (row.content || "").trim();
      if (content === "") continue;
      (byProduct[row.productId] = byProduct[row.productId] || []).push({
        rating: row.rating,
        title: row.title || null,
        // Cắt ngắn review để tiết kiệm token.
        content: content.length > 240 ? `${content.slice(0, 240)}…` : content,
      });
    }

    // Lấy từ hai đầu danh sách đã sắp theo số sao.
    for (const [productId, list] of Object.entries(byProduct)) {
      if (list.length <= perProduct) continue;

      const takeTop = perProduct - 1;
      byProduct[productId] = [...list.slice(0, takeTop), list[list.length - 1]];
    }

    return byProduct;
  }

  /** A parent category stands for its children — "laptop" must not exclude "gaming laptop". */
  async resolveCategoryIds(slugOrName) {
    const category = await db.Category.findOne({
      where: { [Op.or]: [{ slug: slugOrName }, { name: slugOrName }] },
      attributes: ["id"],
      raw: true,
    });

    if (!category) {
      return [];
    }

    const children = await db.Category.findAll({
      where: { parentId: category.id },
      attributes: ["id"],
      raw: true,
    });

    return [category.id, ...children.map((child) => child.id)];
  }

  // Thông số so sánh được của từng sản phẩm, giữ cả số lẫn chữ hiển thị.
  async findComparableSpecs(productIds) {
    if (productIds.length === 0) {
      return {};
    }

    const rows = await db.ProductSpecification.findAll({
      where: { productId: productIds },
      attributes: ["productId", "valueText", "valueNumber", "valueBoolean"],
      include: [
        {
          model: db.SpecificationDefinition,
          as: "definition",
          attributes: ["key", "name", "dataType", "unit"],
          where: { isComparable: true },
          required: true,
        },
      ],
    });

    const byProduct = {};
    rows.forEach((row) => {
      const bucket = (byProduct[row.productId] = byProduct[row.productId] || {});
      bucket[row.definition.key] = {
        name: row.definition.name,
        unit: row.definition.unit,
        dataType: row.definition.dataType,
        text: row.valueText,
        number: row.valueNumber === null ? null : Number(row.valueNumber),
        boolean: row.valueBoolean,
      };
    });

    return byProduct;
  }

  // ── Conversation state ────────────────────────────────────────────────────

  findConversation(conversationId) {
    return db.AiConversation.findByPk(conversationId, { raw: true });
  }

  createConversation({ userId, sessionId, conversationType, title }) {
    return db.AiConversation.create({ userId, sessionId, conversationType, title });
  }

  // Các lượt gần nhất theo thứ tự cũ → mới, không kèm tin TOOL.
  async findMessages(conversationId, { limit = 20 } = {}) {
    const rows = await db.AiMessage.findAll({
      where: { conversationId, role: { [Op.in]: ["USER", "ASSISTANT"] } },
      attributes: ["role", "content", "createdAt"],
      order: [["createdAt", "DESC"]],
      limit,
      raw: true,
    });

    return rows.reverse();
  }

  createMessage(payload) {
    return db.AiMessage.create(payload);
  }

  // Hội thoại của một người, mới nhất trước.
  findConversations({ userId, sessionId, limit = 50 }) {
    const where = userId
      ? { userId, status: "ACTIVE" }
      : { userId: null, sessionId, status: "ACTIVE" };

    return db.AiConversation.findAll({
      where,
      attributes: ["id", "title", "conversationType", "createdAt", "updatedAt"],
      order: [["updatedAt", "DESC"]],
      limit,
      raw: true,
    });
  }

  // Tin nhắn của hội thoại kèm sản phẩm đã gợi ý ở từng lượt.
  async findConversationMessages(conversationId) {
    const messages = await db.AiMessage.findAll({
      where: { conversationId, role: { [Op.in]: ["USER", "ASSISTANT"] } },
      attributes: ["id", "role", "content", "structuredData", "createdAt"],
      order: [["createdAt", "ASC"]],
      raw: true,
    });

    const assistantIds = messages.filter((row) => row.role === "ASSISTANT").map((row) => row.id);

    if (assistantIds.length === 0) {
      return { messages, productsByMessage: {} };
    }

    const links = await db.AiRecommendedProduct.findAll({
      where: { messageId: assistantIds },
      attributes: ["messageId", "productId", "rankPosition"],
      order: [["rankPosition", "ASC"]],
      raw: true,
    });

    const cards = await this.findProductCardsByIds([...new Set(links.map((row) => row.productId))]);

    const productsByMessage = {};
    links.forEach((link) => {
      const card = cards[link.productId];
      // Bỏ qua sản phẩm đã bị xoá.
      if (card) {
        (productsByMessage[link.messageId] = productsByMessage[link.messageId] || []).push(card);
      }
    });

    return { messages, productsByMessage };
  }

  /** Thẻ sản phẩm cho lịch sử hội thoại, khoá theo id. */
  async findProductCardsByIds(productIds) {
    if (productIds.length === 0) {
      return {};
    }

    const rows = await db.Product.findAll({
      where: { id: productIds },
      attributes: [
        "id",
        "name",
        "slug",
        "shortDescription",
        "basePrice",
        "salePrice",
        "stockQuantity",
        "soldCount",
        "averageRating",
        "reviewCount",
      ],
      include: [
        { model: db.Category, as: "category", attributes: ["id", "name", "slug"] },
        { model: db.Brand, as: "brand", attributes: ["id", "name", "slug"] },
        {
          model: db.ProductImage,
          as: "images",
          attributes: ["imageUrl", "isPrimary", "sortOrder"],
          separate: true,
          order: [
            ["isPrimary", "DESC"],
            ["sortOrder", "ASC"],
          ],
          limit: 1,
        },
      ],
    });

    const specsByProduct = await this.findComparableSpecs(rows.map((row) => row.id));

    return rows.reduce((acc, product) => {
      acc[product.id] = shapeProduct(product, specsByProduct[product.id] || {});
      return acc;
    }, {});
  }

  // Đóng hội thoại bằng cách đặt CLOSED, không xoá dữ liệu.
  async closeConversation(conversationId) {
    const [affected] = await db.AiConversation.update(
      { status: "CLOSED" },
      { where: { id: conversationId } },
    );

    return affected > 0;
  }

  /** The audit trail: which products a given answer was actually built from. */
  linkRecommendedProducts(messageId, products) {
    if (products.length === 0) {
      return Promise.resolve([]);
    }

    return db.AiRecommendedProduct.bulkCreate(
      products.map((product, index) => ({
        messageId,
        productId: product.id,
        rankPosition: index + 1,
        reason: product.matchReason || null,
      })),
      { ignoreDuplicates: true },
    );
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

// Chuỗi → danh sách từ không dấu để so khớp tên.
const tokenize = (value) =>
  String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/g, "d")
    .split(/[^a-z0-9]+/)
    // Giữ số một chữ số như "9" trong "Pixel 9": đó là đời máy, không phải từ thừa.
    .filter((word) => word.length > 1 || /^\d$/.test(word));

const hasDigit = (word) => /\d/.test(word);

// Từ chỉ loại hàng hoặc từ nối trong câu hỏi, không dùng làm từ nhận dạng sản phẩm.
const NAME_FILLER = new Set([
  "laptop", "gaming", "dien", "thoai", "smartphone", "phone", "tai", "nghe", "ban", "phim", "chuot",
  "man", "hinh", "loa", "dong", "ho", "may", "tinh", "bang", "tablet", "the", "chiec", "cai", "con",
  "so", "sanh", "voi", "va", "hay", "compare", "with", "and", "vs", "versus", "khong", "day",
]);

// Từ chỉ phiên bản trong cùng dòng máy.
const VARIANT_WORDS = new Set(["pro", "max", "ultra", "plus", "mini", "fe", "lite", "air"]);

/** So hai bộ điểm theo thứ tự từng phần tử, lớn hơn là tốt hơn. */
const isBetterRank = (rank, other) => {
  const index = rank.findIndex((value, i) => value !== other[i]);
  return index !== -1 && rank[index] > other[index];
};

// Mã máy có số phải khớp nguyên từ: "15" không khớp "150".
const matchesToken = (token, haystack) =>
  hasDigit(token)
    ? haystack.some((word) => word === token || (/[a-z]/.test(token) && token.length >= 3 && word.startsWith(token)))
    : haystack.some((word) => word.includes(token));

const matchesSpecFilters = (specs, filters) =>
  filters.every((filter) => {
    const spec = specs[filter.key];
    if (!spec) {
      return false;
    }

    if (filter.op === "contains") {
      return String(spec.text || "")
        .toLowerCase()
        .includes(String(filter.value).toLowerCase());
    }

    const target = Number(filter.value);
    if (spec.number === null || !Number.isFinite(target)) {
      return false;
    }

    switch (filter.op) {
      case "gte":
        return spec.number >= target;
      case "lte":
        return spec.number <= target;
      case "eq":
        return spec.number === target;
      default:
        return false;
    }
  });

const priceOf = (product) =>
  Number(product.salePrice === null ? product.basePrice : product.salePrice);

const sortProducts = (products, sortBy) => {
  const sorted = products.slice();

  switch (sortBy) {
    case "priceAsc":
      return sorted.sort((a, b) => priceOf(a) - priceOf(b));
    case "priceDesc":
      return sorted.sort((a, b) => priceOf(b) - priceOf(a));
    case "rating":
      return sorted.sort((a, b) => Number(b.averageRating) - Number(a.averageRating));
    case "bestSelling":
      return sorted.sort((a, b) => b.soldCount - a.soldCount);
    default:
      // Mặc định sắp theo lượt bán.
      return sorted.sort((a, b) => b.soldCount - a.soldCount);
  }
};

/** Flattens a product row plus its specs into what the model and the client both read. */
const shapeProduct = (product, specs, extras = {}) => ({
  id: product.id,
  name: product.name,
  slug: product.slug,
  shortDescription: product.shortDescription,
  description: extras.description ?? null,
  reviews: extras.reviews ?? [],
  price: priceOf(product),
  basePrice: Number(product.basePrice),
  salePrice: product.salePrice === null ? null : Number(product.salePrice),
  inStock: product.stockQuantity > 0,
  stockQuantity: product.stockQuantity,
  averageRating: Number(product.averageRating),
  reviewCount: product.reviewCount,
  category: product.category ? { name: product.category.name, slug: product.category.slug } : null,
  brand: product.brand ? { name: product.brand.name, slug: product.brand.slug } : null,
  imageUrl: product.images?.[0]?.imageUrl || null,
  specs: Object.entries(specs).reduce((acc, [key, spec]) => {
    acc[key] = {
      label: spec.name,
      value: spec.text,
      number: spec.number,
      unit: spec.unit,
    };
    return acc;
  }, {}),
});

module.exports = new AiRepository();
