const express = require("express");
const rateLimit = require("express-rate-limit");
const router = express.Router();

const aiController = require("../controllers/aiController");
const { authMiddleware, optionalAuth } = require("../middlewares/authMiddleware");
const { attachSessionId } = require("../middlewares/behaviorValidation");
const { validateAskAdvisor, validateLanguage } = require("../middlewares/aiValidation");
const { validateIdParam } = require("../middlewares/adminValidation");
const asyncHandler = require("../utils/asyncHandler");

// Giới hạn 10 câu/phút vì mỗi câu là một lần gọi API tính tiền.
const advisorLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { code: 429, message: "Too many questions, please wait a moment" },
});

// Không bắt đăng nhập; khách vãng lai giữ hội thoại theo session key.
router.post(
  "/ai/advisor",
  advisorLimiter,
  optionalAuth,
  attachSessionId,
  validateAskAdvisor,
  asyncHandler(aiController.askAdvisor),
);

// So sánh sản phẩm, dùng chung giới hạn và middleware với `/ai/advisor`.
router.post(
  "/ai/compare",
  advisorLimiter,
  optionalAuth,
  attachSessionId,
  validateAskAdvisor,
  asyncHandler(aiController.askComparison),
);

// Giải thích một gợi ý sản phẩm, chỉ cho người đã đăng nhập.
router.post(
  "/ai/recommendations/:itemId/explain",
  advisorLimiter,
  // Chỉ người đã đăng nhập: khách không có tín hiệu cá nhân để giải thích.
  authMiddleware,
  validateIdParam("itemId"),
  validateLanguage,
  asyncHandler(aiController.explainRecommendation),
);

// Lịch sử tư vấn chỉ đọc/ghi DB nên không qua `advisorLimiter`.
router.get(
  "/ai/conversations",
  optionalAuth,
  attachSessionId,
  asyncHandler(aiController.listConversations),
);

router.get(
  "/ai/conversations/:id",
  optionalAuth,
  attachSessionId,
  validateIdParam(),
  asyncHandler(aiController.getConversation),
);

router.delete(
  "/ai/conversations/:id",
  optionalAuth,
  attachSessionId,
  validateIdParam(),
  asyncHandler(aiController.closeConversation),
);

module.exports = router;
