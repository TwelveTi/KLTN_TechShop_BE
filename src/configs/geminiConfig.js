const { GoogleGenAI } = require("@google/genai");

// Không tạo client lúc khởi động để server vẫn chạy khi chưa có API key.

const num = (raw, fallback) => {
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
};

// Cố định phiên bản model để số đo không đổi.
const MODEL = process.env.GEMINI_MODEL || "gemini-3.6-flash";

// Nhiệt độ thấp để model không thêm thắt thông số.
const TEMPERATURE = num(process.env.GEMINI_TEMPERATURE, 0.2);

// Chừa đủ token vì phần suy nghĩ cũng tính vào giới hạn output.
const MAX_OUTPUT_TOKENS = num(process.env.GEMINI_MAX_OUTPUT_TOKENS, 4096);

// Mức suy nghĩ thấp để trả lời nhanh hơn.
const THINKING_LEVEL = process.env.GEMINI_THINKING_LEVEL || "LOW";

// Tối đa 3 vòng gọi tool cho mỗi câu hỏi.
const MAX_TOOL_TURNS = num(process.env.GEMINI_MAX_TOOL_TURNS, 3);

// Mỗi lượt gọi tối đa 50 giây, cả câu hỏi tối đa 60 giây.
const CALL_TIMEOUT_MS = num(process.env.GEMINI_CALL_TIMEOUT_MS, 50000);
const FALLBACK_BUDGET_MS = num(process.env.GEMINI_FALLBACK_BUDGET_MS, 60000);

// Chuỗi model dự phòng; để trống là tắt fallback.
const FALLBACK_MODELS = (process.env.GEMINI_FALLBACK_MODELS ?? "gemini-3.7-flash,gemini-3.8-flash")
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);

// Model nào đang tạm nghỉ, tới lúc nào.
const cooldownUntil = new Map();

const COOLDOWN_MS = {
  // Hết hạn mức ngày: thử lại sau 30 phút.
  quotaDaily: 30 * 60 * 1000,
  // Hạn mức PHÚT — vài chục giây là qua.
  quotaMinute: 60 * 1000,
  // Model không tồn tại với key này: nghỉ 1 giờ.
  modelMissing: 60 * 60 * 1000,
  // Google quá tải: nghỉ ngắn rồi thử lại.
  overloaded: 2 * 60 * 1000,
};

// Phân loại lỗi Gemini và quyết định có thử model khác không.
const classifyError = (error) => {
  const raw = String(error?.message || "");

  if (raw.includes("RESOURCE_EXHAUSTED") || raw.includes('"code":429')) {
    const isDaily = raw.includes("PerDay") || raw.includes("per_day");
    return { kind: isDaily ? "quotaDaily" : "quotaMinute", tryNextModel: true };
  }

  if (raw.includes('"code":404') || raw.includes("NOT_FOUND")) {
    return { kind: "modelMissing", tryNextModel: true };
  }

  // Quá tải hoặc quá hạn phía Google (500, 503, 504): thử model khác.
  if (
    error?.name === "AbortError" ||
    raw.includes("UNAVAILABLE") ||
    raw.includes("DEADLINE_EXCEEDED") ||
    raw.includes('"code":503') ||
    raw.includes('"code":504') ||
    raw.includes('"code":500') ||
    raw.includes("INTERNAL")
  ) {
    return { kind: "overloaded", tryNextModel: true };
  }

  // Sai key thì model nào cũng lỗi như nhau, không thử tiếp.
  if (
    raw.includes("API_KEY_INVALID") ||
    raw.includes('"code":401') ||
    raw.includes('"code":403') ||
    raw.includes("PERMISSION_DENIED")
  ) {
    return { kind: "auth", tryNextModel: false };
  }

  return { kind: "other", tryNextModel: false };
};

/** Đánh dấu một model tạm thời không dùng được. */
const markCooldown = (model, kind) => {
  const duration = COOLDOWN_MS[kind];
  if (duration) cooldownUntil.set(model, Date.now() + duration);
};

// Các model nên thử theo thứ tự, bỏ những model đang nghỉ.
const resolveModelChain = () => {
  const chain = [MODEL, ...FALLBACK_MODELS.filter((name) => name !== MODEL)];
  const now = Date.now();
  const available = chain.filter((name) => (cooldownUntil.get(name) ?? 0) <= now);

  return available.length > 0 ? available : chain;
};

/** Chỉ dùng cho test — xoá trạng thái nghỉ giữa các ca kiểm. */
const resetCooldowns = () => cooldownUntil.clear();

let client = null;

const isConfigured = () => Boolean(process.env.GEMINI_API_KEY);

const getClient = () => {
  if (!isConfigured()) {
    return null;
  }

  if (!client) {
    client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, httpOptions: { timeout: CALL_TIMEOUT_MS } });
  }

  return client;
};

module.exports = {
  MODEL,
  FALLBACK_MODELS,
  TEMPERATURE,
  MAX_OUTPUT_TOKENS,
  THINKING_LEVEL,
  MAX_TOOL_TURNS,
  CALL_TIMEOUT_MS,
  FALLBACK_BUDGET_MS,
  isConfigured,
  getClient,
  classifyError,
  markCooldown,
  resolveModelChain,
  resetCooldowns,
};
