const aiService = require("../services/aiService");
const APIResponse = require("../utils/ApiResponse");

class AiController {
  // Không bắt đăng nhập; khách vãng lai giữ hội thoại theo session key.
  async askAdvisor(req, res) {
    const result = await aiService.ask({
      userId: req.user?.id || null,
      sessionId: req.sessionKey || null,
      conversationId: req.body.conversationId,
      message: req.body.message,
      language: req.body.language,
    });

    return APIResponse.success(res, "Advisor answered successfully", result);
  }

  // Giống `askAdvisor` nhưng dùng prompt và tool của chế độ so sánh.
  async askComparison(req, res) {
    const result = await aiService.ask({
      userId: req.user?.id || null,
      sessionId: req.sessionKey || null,
      conversationId: req.body.conversationId,
      message: req.body.message,
      conversationType: "PRODUCT_COMPARISON",
      productNames: req.body.productNames,
      language: req.body.language,
    });

    return APIResponse.success(res, "Comparison answered successfully", result);
  }

  async explainRecommendation(req, res) {
    const result = await aiService.explainRecommendation({
      userId: req.user.id,
      itemId: req.params.itemId,
      language: req.body?.language,
    });

    return APIResponse.success(res, "Explanation ready", result);
  }

  async listConversations(req, res) {
    const result = await aiService.listConversations({
      userId: req.user?.id || null,
      sessionId: req.sessionKey || null,
    });

    return APIResponse.success(res, "Get conversations successfully", result);
  }

  async getConversation(req, res) {
    const result = await aiService.getConversation({
      userId: req.user?.id || null,
      sessionId: req.sessionKey || null,
      conversationId: req.params.id,
    });

    return APIResponse.success(res, "Get conversation successfully", result);
  }

  async closeConversation(req, res) {
    const result = await aiService.closeConversation({
      userId: req.user?.id || null,
      sessionId: req.sessionKey || null,
      conversationId: req.params.id,
    });

    return APIResponse.success(res, "Conversation closed", result);
  }
}

module.exports = new AiController();
