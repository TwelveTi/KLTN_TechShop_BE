const { IDENTITY, buildLanguageRule } = require("./guardrails");

// Giải thích vì sao gợi ý sản phẩm: không dùng tool, dữ liệu đưa thẳng vào prompt.

// Chỉ mượn IDENTITY từ `guardrails` vì agent này không có tool.
const SYSTEM = [
  IDENTITY,
  "",
  "NHIỆM VỤ:",
  "Giải thích cho khách vì sao hệ thống gợi ý sản phẩm này cho họ.",
  "",
  "QUY TẮC:",
  "1. CHỈ dùng dữ liệu trong phần DỮ LIỆU bên dưới. Không thêm bất kỳ chi tiết nào khác",
  "   về sản phẩm, về khách, hay về lý do — kể cả khi bạn nghĩ nó hợp lý.",
  "2. Nói với khách bằng ngôi thứ hai (\"bạn\"), tự nhiên, như người bán hàng giải thích.",
  "3. TỐI ĐA 2 câu. Đây là dòng chú thích dưới một thẻ sản phẩm, không phải một đoạn văn.",
  "4. Nêu bằng chứng cụ thể: từ khoá khách đã tìm, hãng khách hay xem, tầm giá khách quan tâm.",
  "   Nói \"phù hợp với bạn\" mà không kèm bằng chứng thì không giải thích được gì.",
  "5. Không nhắc tới điểm số, thuật toán, tên thành phần hay bất cứ thứ gì thuộc về kỹ thuật.",
  "   Khách cần biết LÝ DO, không cần biết cách tính.",
  "6. Nếu dữ liệu chỉ có mức độ phổ biến, hãy nói thật là sản phẩm này đang được nhiều",
  "   người mua — đừng giả vờ đó là gợi ý cá nhân hoá.",
].join("\n");

// Thêm quy tắc ngôn ngữ vào cuối, để lời giải thích theo ngôn ngữ giao diện của khách.
const buildSystem = (language) => [SYSTEM, "", "NGÔN NGỮ:", buildLanguageRule(language)].join("\n");

/** Nhãn tiếng Việt cho từng thành phần, dùng khi mô tả tín hiệu nào mạnh nhất. */
const SIGNAL_LABELS = {
  userPreference: "sở thích đã quan sát được (danh mục, hãng, tầm giá)",
  searchHistory: "từ khoá khách đã tìm gần đây",
  purchaseHistory: "sản phẩm khách từng mua",
  productSimilarity: "sản phẩm khách đã xem",
  sessionIntent: "sản phẩm khách vừa xem và từ khoá khách vừa tìm trong phiên này",
  popularity: "mức độ bán chạy chung",
};

// Dựng phần dữ liệu, bỏ hẳn các trường rỗng.
function buildUserPrompt({ product, dominant, signals }) {
  const lines = ["DỮ LIỆU", "", `Sản phẩm được gợi ý: ${product.name}`];

  if (product.category) lines.push(`Danh mục: ${product.category}`);
  if (product.brand) lines.push(`Thương hiệu: ${product.brand}`);
  if (product.price) lines.push(`Giá: ${product.price}`);

  lines.push("", `Tín hiệu mạnh nhất: ${SIGNAL_LABELS[dominant] || "mức độ bán chạy chung"}`);

  if (signals.keywords?.length) {
    lines.push(`Từ khoá khách đã tìm gần đây: ${signals.keywords.join(", ")}`);
  }
  if (signals.preferredCategories?.length) {
    lines.push(`Danh mục khách hay xem: ${signals.preferredCategories.join(", ")}`);
  }
  if (signals.preferredBrands?.length) {
    lines.push(`Hãng khách hay xem: ${signals.preferredBrands.join(", ")}`);
  }
  if (signals.priceRange) {
    lines.push(`Tầm giá khách quan tâm: ${signals.priceRange}`);
  }
  if (signals.viewedInSameCategory?.length) {
    lines.push(`Sản phẩm cùng loại khách đã xem: ${signals.viewedInSameCategory.join(", ")}`);
  }

  lines.push("", "Viết lời giải thích:");

  return lines.join("\n");
}

module.exports = { SYSTEM, SIGNAL_LABELS, buildSystem, buildUserPrompt };
