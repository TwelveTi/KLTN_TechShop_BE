const { Type } = require("@google/genai");

const aiRepository = require("../repositories/aiRepository");
const recommendationRepository = require("../repositories/recommendationRepository");
const ragService = require("./ragService");
const { getAgent } = require("./ai/prompts");
const explanationPrompt = require("./ai/prompts/explanation");
const { LANGUAGES, DEFAULT_LANGUAGE } = require("./ai/prompts/guardrails");
const {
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
} = require("../configs/geminiConfig");
const AppError = require("../utils/AppError");
const logger = require("../utils/logger");

// Trợ lý AI: model chỉ diễn giải dữ liệu tool trả về, thẻ sản phẩm luôn lấy từ DB.

const SEARCH_PRODUCTS_TOOL = {
  name: "search_products",
  description:
    "Search the shop's real catalogue. Call this before answering ANY question about products, " +
    "prices or specifications. Never state a product name, price or specification that did not " +
    "come back from this tool.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      categorySlug: {
        type: Type.STRING,
        description: "Category slug from the catalogue list in the system instruction. Omit to search every category.",
      },
      brandNames: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: "Brand names exactly as listed in the system instruction.",
      },
      minPrice: { type: Type.NUMBER, description: "Minimum price in VND (absolute, not millions)." },
      maxPrice: { type: Type.NUMBER, description: "Maximum price in VND (absolute, not millions)." },
      specFilters: {
        type: Type.ARRAY,
        description:
          "Specification constraints. Only use spec keys listed under the chosen category. " +
          "Use gte/lte/eq for NUMBER specs and contains for STRING specs.",
        items: {
          type: Type.OBJECT,
          properties: {
            key: { type: Type.STRING },
            op: { type: Type.STRING, enum: ["gte", "lte", "eq", "contains"] },
            value: {
              type: Type.STRING,
              description: "A number for gte/lte/eq (in the spec's unit), or a substring for contains.",
            },
          },
          required: ["key", "op", "value"],
        },
      },
      inStockOnly: { type: Type.BOOLEAN, description: "Only products currently in stock." },
      sortBy: {
        type: Type.STRING,
        enum: ["relevance", "priceAsc", "priceDesc", "rating", "bestSelling"],
      },
      limit: { type: Type.INTEGER, description: "How many products to return, 1-12. Default 8." },
    },
  },
};

const FIND_BY_NAME_TOOL = {
  name: "find_products_by_name",
  description:
    "Tra sản phẩm theo TÊN mà người dùng nhắc tới. Dùng khi người dùng hỏi về hoặc muốn so sánh " +
    "những sản phẩm cụ thể. Chỉ trả về sản phẩm có thật trong kho, kèm giá và thông số.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      names: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description:
          "Tên sản phẩm như người dùng viết, mỗi phần tử một sản phẩm. Không cần chính xác tuyệt đối.",
      },
    },
    required: ["names"],
  },
};

const SEARCH_KNOWLEDGE_BASE_TOOL = {
  name: "search_knowledge_base",
  description:
    "Search the knowledge base for store policies, product descriptions, and customer reviews. " +
    "Use this for questions about return/warranty/shipping/payment policies, subjective product " +
    "qualities (battery life, build quality, user experience), or what other customers said.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      query: {
        type: Type.STRING,
        description: "The search query in natural language.",
      },
      sourceTypes: {
        type: Type.ARRAY,
        items: { type: Type.STRING, enum: ["POLICY", "PRODUCT", "REVIEW"] },
        description: "Filter by source type. Omit to search all types.",
      },
    },
    required: ["query"],
  },
};

// Tool khả dụng, tra theo tên; mỗi agent tự khai dùng tool nào.
const TOOLS = {
  [SEARCH_PRODUCTS_TOOL.name]: SEARCH_PRODUCTS_TOOL,
  [FIND_BY_NAME_TOOL.name]: FIND_BY_NAME_TOOL,
  [SEARCH_KNOWLEDGE_BASE_TOOL.name]: SEARCH_KNOWLEDGE_BASE_TOOL,
};

// Phát lại tối đa 20 tin nhắn / 6000 ký tự gần nhất của hội thoại.
const HISTORY_MAX_MESSAGES = 20;
const HISTORY_MAX_CHARS = 6000;

// Trần độ dài mô tả đưa vào khi so sánh.
const DESCRIPTION_MAX_CHARS = 900;

// Chỉ lấy hành vi 30 ngày gần đây làm bằng chứng cho lời giải thích.
const EXPLANATION_WINDOW_DAYS = 30;

// Cache lời giải thích theo ngôn ngữ trong `reasonMetadata`. `explanation` giữ cho tiếng Việt như bản cũ.
const EXPLANATION_FIELDS = { vi: "explanation", en: "explanationEn" };

// Còn ít hơn mức này thì không gọi thêm lượt mới.
const MIN_CALL_MS = 5000;

/** Timeout cho một lượt gọi model, không vượt phần thời gian còn lại của câu hỏi. */
const callHttpOptions = (deadline) => {
  if (!deadline) return {};

  const remaining = deadline - Date.now();
  if (remaining < MIN_CALL_MS) {
    const error = new Error("Gemini time budget spent");
    error.name = "AbortError";
    throw error;
  }

  return { httpOptions: { timeout: Math.min(CALL_TIMEOUT_MS, remaining) } };
};

const NO_ANSWER = {
  vi: "Xin lỗi, hiện tại tôi chưa trả lời được câu hỏi này.",
  en: "Sorry, I can't answer this question right now.",
};

/** `["laptop", "phone"]` hoặc `[{name}]` → danh sách tên. Cột JSON nên phải phòng cả hai. */
const toNameList = (value) => {
  if (!Array.isArray(value)) return [];

  return value
    .map((entry) => (typeof entry === "string" ? entry : entry?.name || entry?.slug || null))
    .filter(Boolean)
    .slice(0, 4);
};

/** Tiền cho prompt: gọn, có đơn vị, không phụ thuộc locale của máy chủ. */
const formatVnd = (amount) => {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) return null;

  return `${Math.round(value).toLocaleString("vi-VN")}đ`;
};

// Cache danh mục và thông số 5 phút vì ít khi đổi.
const VOCABULARY_TTL_MS = 5 * 60 * 1000;
let vocabularyCache = { value: null, expiresAt: 0 };

const loadVocabulary = async () => {
  const now = Date.now();

  if (!vocabularyCache.value || vocabularyCache.expiresAt < now) {
    vocabularyCache = {
      value: await aiRepository.findFilterVocabulary(),
      expiresAt: now + VOCABULARY_TTL_MS,
    };
  }

  return vocabularyCache.value;
};

class AiService {
  // Một lượt hỏi đáp: câu trả lời của model kèm sản phẩm lấy từ DB.
  async ask({
    userId = null,
    sessionId = null,
    conversationId = null,
    message,
    conversationType = "PRODUCT_ADVISOR",
    productNames = null,
    language = DEFAULT_LANGUAGE,
  }) {
    if (!isConfigured()) {
      throw new AppError("AI advisor is not configured on this server", 503);
    }

    const receivedAt = new Date();

    // Chỉ ghi hội thoại và câu hỏi sau khi model trả lời xong, để lượt lỗi không để lại rác.
    const existing = conversationId
      ? await this.resolveConversation({ userId, sessionId, conversationId })
      : null;
    const history = existing
      ? trimHistory(await aiRepository.findMessages(existing.id, { limit: HISTORY_MAX_MESSAGES }))
      : [];

    const contents = history.map((row) => ({
      role: row.role === "ASSISTANT" ? "model" : "user",
      parts: [{ text: row.content }],
    }));
    contents.push({ role: "user", parts: [{ text: message }] });

    // So sánh từ giỏ hàng đã biết tên sản phẩm: tra DB trước để bớt một lượt gọi Gemini.
    const prefetched =
      productNames && !existing && conversationType === "PRODUCT_COMPARISON"
        ? await this.runTool({ name: FIND_BY_NAME_TOOL.name, args: { names: productNames } })
        : null;

    const { answer, products, ragSources, toolCalls, toolRecords, usage, model } = await this.runWithFallback(
      // Mỗi lần thử model dùng bản sao `contents` riêng.
      (model, deadline) =>
        this.runToolLoop({
          contents: [...contents],
          conversationType: existing?.conversationType || conversationType,
          model,
          language,
          deadline,
          prefetched: prefetched?.payload?.error ? null : prefetched,
        }),
    );

    const conversation =
      existing ||
      (await aiRepository.createConversation({
        userId,
        sessionId,
        conversationType,
        // Câu hỏi đầu làm tiêu đề hội thoại.
        title: message.slice(0, 120),
      }));

    const userMessage = await aiRepository.createMessage({
      conversationId: conversation.id,
      role: "USER",
      content: message,
      // Lấy giờ lúc hỏi để câu hỏi luôn đứng trước câu trả lời.
      createdAt: receivedAt,
    });

    // Ghi lượt tool trước câu trả lời để đúng thứ tự hỏi → tra → trả lời.
    for (const record of toolRecords) {
      await aiRepository.createMessage({ conversationId: conversation.id, ...record });
    }

    const assistantMessage = await aiRepository.createMessage({
      conversationId: conversation.id,
      role: "ASSISTANT",
      content: answer,
      // Lưu id sản phẩm cạnh câu trả lời để đánh giá sau này.
      structuredData: { productIds: products.map((product) => product.id), toolCalls, language },
      // Ghi model thực sự đã trả lời, không phải model cấu hình.
      modelName: model,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
    });

    // Chỉ hiện thẻ của sản phẩm mà câu trả lời có nhắc tới.
    const shownProducts = pickMentionedProducts(answer, products);

    await aiRepository.linkRecommendedProducts(assistantMessage.id, shownProducts);

    const sources = (ragSources || []).map((r) => ({
      content: r.content,
      sourceType: r.sourceType,
      sourceName: r.sourceName,
      score: Math.round(r.score * 1000) / 1000,
    }));

    return {
      conversationId: conversation.id,
      messageId: assistantMessage.id,
      userMessageId: userMessage.id,
      answer,
      products: shownProducts,
      sources,
      grounding: {
        toolCalls,
        productCount: products.length,
        model,
      },
    };
  }

  // Chạy vòng tool trên model chính, lỗi thì chạy lại nguyên vòng trên model dự phòng.
  async runWithFallback(run) {
    const chain = resolveModelChain();
    const startedAt = Date.now();
    // Hạn chung cho mọi lượt gọi của mọi model.
    const deadline = startedAt + FALLBACK_BUDGET_MS;
    let lastError = null;

    for (const model of chain) {
      // Hết giờ thì dừng, không thử thêm model.
      if (lastError && deadline - Date.now() < MIN_CALL_MS) {
        logger.warn("Gemini fallback budget spent, giving up", { elapsedMs: Date.now() - startedAt });
        break;
      }

      try {
        return await run(model, deadline);
      } catch (error) {
        const { kind, tryNextModel } = classifyError(error);
        lastError = error;

        if (!tryNextModel) break;

        markCooldown(model, kind);
        logger.warn("Gemini model unavailable, trying next", {
          model,
          kind,
          remaining: chain.slice(chain.indexOf(model) + 1),
        });
      }
    }

    throw toAppError(lastError) || lastError;
  }

  // "Vì sao tôi được gợi ý sản phẩm này?", có lưu lại để không gọi model lần hai.
  async explainRecommendation({ userId, itemId, language = DEFAULT_LANGUAGE }) {
    if (!isConfigured()) {
      throw new AppError("AI advisor is not configured on this server", 503);
    }

    const item = await recommendationRepository.findItemById(itemId);

    // Chỉ chủ của dòng gợi ý được hỏi; trả 404 chứ không 403 để không lộ id của người khác.
    if (!item || !userId || item.recommendation?.userId !== userId) {
      throw new AppError("Recommendation not found", 404);
    }

    const metadata = item.reasonMetadata || {};
    const field = EXPLANATION_FIELDS[language];

    if (metadata[field]) {
      return { itemId: item.id, explanation: metadata[field], cached: true, language };
    }

    const signals = await this.collectExplanationSignals({ userId, item });
    const cards = await recommendationRepository.findProductCards([item.productId]);
    const card = cards.get(item.productId);

    if (!card) {
      throw new AppError("Recommendation product no longer exists", 404);
    }

    const product = {
      name: card.name,
      category: card.category?.name || null,
      brand: card.brand?.name || null,
      price: formatVnd(card.salePrice ?? card.basePrice),
    };

    const { text, model } = await this.runWithFallback((candidate, deadline) =>
      this.generateText({
        model: candidate,
        deadline,
        system: explanationPrompt.buildSystem(language),
        prompt: explanationPrompt.buildUserPrompt({
          product,
          dominant: metadata.dominant,
          signals,
        }),
      }),
    );

    const explanation = text.trim();

    await recommendationRepository.updateItem(item, {
      reasonMetadata: { ...metadata, [field]: explanation, explainedAt: new Date().toISOString(), model },
    });

    return { itemId: item.id, explanation, cached: false, model, language };
  }

  // Tín hiệu cá nhân của khách dùng làm bằng chứng cho lời giải thích.
  async collectExplanationSignals({ userId, item }) {
    if (!userId) {
      return {};
    }

    const [profile, keywords, behaviors] = await Promise.all([
      recommendationRepository.findProfile(userId),
      recommendationRepository.findRecentKeywords(userId, { limit: 8 }),
      recommendationRepository.findRecentBehaviors(userId, {
        since: new Date(Date.now() - EXPLANATION_WINDOW_DAYS * 24 * 60 * 60 * 1000),
        limit: 60,
      }),
    ]);

    const viewedIds = [
      ...new Set(behaviors.map((row) => row.productId).filter((id) => id && id !== item.productId)),
    ].slice(0, 12);

    const viewedCards = viewedIds.length > 0 ? await recommendationRepository.findProductCards(viewedIds) : new Map();
    const target = (await recommendationRepository.findProductCards([item.productId])).get(item.productId);

    return {
      keywords: [...new Set(keywords.map((row) => row.keyword).filter(Boolean))].slice(0, 5),
      preferredCategories: toNameList(profile?.preferredCategories),
      preferredBrands: toNameList(profile?.preferredBrands),
      priceRange:
        profile?.minPrice && profile?.maxPrice
          ? `${formatVnd(profile.minPrice)} – ${formatVnd(profile.maxPrice)}`
          : null,
      // Chỉ lấy sản phẩm đã xem cùng danh mục với sản phẩm được gợi ý.
      viewedInSameCategory: [...viewedCards.values()]
        .filter((row) => row.category?.id && row.category.id === target?.category?.id)
        .map((row) => row.name)
        .slice(0, 3),
    };
  }

  /** Một lượt gọi model không tool, dùng cho sinh văn bản một-lượt. */
  async generateText({ model, system, prompt, deadline = null }) {
    const client = getClient();

    try {
      const response = await client.models.generateContent({
        model,
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        config: {
          systemInstruction: system,
          temperature: TEMPERATURE,
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          thinkingConfig: { thinkingLevel: THINKING_LEVEL },
          ...callHttpOptions(deadline),
        },
      });

      return { text: response.text || "", model };
    } catch (error) {
      logger.error("Gemini text call failed", { model, error: logger.serializeError(error) });
      throw error;
    }
  }

  /** Hội thoại của người gọi, cho trang quản lý lịch sử tư vấn. */
  async listConversations({ userId = null, sessionId = null }) {
    // Khách chưa có session key thì không có hội thoại nào.
    if (!userId && !sessionId) {
      return { items: [] };
    }

    const rows = await aiRepository.findConversations({ userId, sessionId });

    return { items: rows };
  }

  /** Toàn bộ lượt hỏi đáp của một hội thoại, kèm sản phẩm từng lượt đã gợi ý. */
  async getConversation({ userId = null, sessionId = null, conversationId }) {
    const conversation = await this.assertOwnership({ userId, sessionId, conversationId });
    const { messages, productsByMessage } = await aiRepository.findConversationMessages(conversation.id);

    return {
      conversation: {
        id: conversation.id,
        title: conversation.title,
        conversationType: conversation.conversationType,
        createdAt: conversation.createdAt,
        updatedAt: conversation.updatedAt,
      },
      messages: messages.map((message) => ({
        id: message.id,
        role: message.role,
        content: message.content,
        createdAt: message.createdAt,
        products: productsByMessage[message.id] || [],
        // Trả kèm các tool đã gọi để xem lại hội thoại cũ.
        toolCalls: message.structuredData?.toolCalls || [],
      })),
    };
  }

  async closeConversation({ userId = null, sessionId = null, conversationId }) {
    await this.assertOwnership({ userId, sessionId, conversationId });
    await aiRepository.closeConversation(conversationId);

    return { conversationId };
  }

  // Trả về hội thoại nếu đúng chủ, không thì 404.
  async assertOwnership({ userId, sessionId, conversationId }) {
    const conversation = await aiRepository.findConversation(conversationId);

    if (!conversation) {
      throw new AppError("Conversation not found", 404);
    }

    const ownedByUser = userId && conversation.userId === userId;
    const ownedBySession = !conversation.userId && sessionId && conversation.sessionId === sessionId;

    if (!ownedByUser && !ownedBySession) {
      throw new AppError("Conversation not found", 404);
    }

    return conversation;
  }

  // Kiểm quyền và trạng thái của hội thoại đang tiếp tục.
  async resolveConversation({ userId, sessionId, conversationId }) {
    const existing = await this.assertOwnership({ userId, sessionId, conversationId });

    if (existing.status === "CLOSED") {
      throw new AppError("Conversation is closed", 409);
    }

    // Kiểu hội thoại cố định theo lượt đầu tiên.
    return existing;
  }

  // Gọi model tới khi nó thôi gọi tool, tối đa `MAX_TOOL_TURNS` vòng.
  async runToolLoop({ contents, conversationType, model, language = DEFAULT_LANGUAGE, deadline = null, prefetched = null }) {
    const client = getClient();
    const agent = getAgent(conversationType);
    const systemInstruction = agent.buildSystemInstruction(await loadVocabulary(), language);

    // Mỗi agent chỉ thấy tool của mình.
    const functionDeclarations = agent.toolNames.map((name) => TOOLS[name]);

    const baseConfig = {
      systemInstruction,
      temperature: TEMPERATURE,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      thinkingConfig: { thinkingLevel: THINKING_LEVEL },
    };

    let products = [];
    let ragSources = [];
    const toolCalls = [];
    // Bản ghi TOOL chờ ghi DB sau khi có câu trả lời.
    const toolRecords = [];
    const usage = { promptTokens: 0, completionTokens: 0 };
    let turn = 0;
    // Tra sẵn đủ mọi sản phẩm thì lượt đầu trả lời luôn, không cho gọi tool.
    let answerNow = false;

    if (prefetched) {
      products = [...prefetched.products];
      toolCalls.push({ name: FIND_BY_NAME_TOOL.name, args: prefetched.record.structuredData.args, resultCount: prefetched.payload.count });
      toolRecords.push(prefetched.record);
      answerNow = !prefetched.payload.notFound && prefetched.payload.count >= 2;

      // Thay phần tử cuối chứ không sửa tại chỗ vì object này dùng chung giữa các model.
      const question = contents[contents.length - 1];
      contents[contents.length - 1] = {
        ...question,
        parts: [
          ...question.parts,
          { text: `Kết quả find_products_by_name đã tra sẵn cho câu hỏi này, không cần gọi lại:\n${JSON.stringify(prefetched.payload)}` },
        ],
      };
    }

    while (true) {
      const toolsExhausted = turn >= MAX_TOOL_TURNS;

      // Hết lượt tool thì cấm gọi tool và nhắc model trả lời ngay.
      if (toolsExhausted) {
        contents.push({
          role: "user",
          parts: [
            {
              text: `Đã tìm xong. Hãy trả lời ngay bây giờ bằng ${LANGUAGES[language]}, dùng dữ liệu đã có ở trên, không gọi thêm tool nữa.`,
            },
          ],
        });
      }

      let response;

      try {
        const callConfig = { ...baseConfig, ...callHttpOptions(deadline) };
        response = await client.models.generateContent({
          model,
          contents,
          config: toolsExhausted || answerNow
            ? { ...callConfig, toolConfig: { functionCallingConfig: { mode: "NONE" } } }
            : { ...callConfig, tools: [{ functionDeclarations }] },
        });
      } catch (error) {
        // Ném nguyên lỗi SDK để `runWithFallback` phân loại.
        logger.error("Gemini call failed", { model, error: logger.serializeError(error) });
        throw error;
      }

      usage.promptTokens += response.usageMetadata?.promptTokenCount || 0;
      // Token suy nghĩ cũng tính tiền như output.
      usage.completionTokens +=
        (response.usageMetadata?.candidatesTokenCount || 0) +
        (response.usageMetadata?.thoughtsTokenCount || 0);

      const calls = response.functionCalls || [];

      if (calls.length === 0 || toolsExhausted || answerNow) {
        return {
          answer: response.text || NO_ANSWER[language],
          products,
          ragSources,
          toolCalls,
          toolRecords,
          usage,
          model,
        };
      }

      // Gửi lại nguyên lượt của model để giữ thought signature.
      const modelTurn = response.candidates?.[0]?.content;
      contents.push(modelTurn || { role: "model", parts: calls.map((call) => ({ functionCall: call })) });

      const responseParts = [];

      for (const call of calls) {
        const result = await this.runTool(call);
        // Gom sản phẩm của mọi lượt tìm, bỏ trùng.
        const known = new Set(products.map((product) => product.id));
        products = [...products, ...result.products.filter((product) => !known.has(product.id))];
        if (result.ragSources?.length > 0) ragSources = result.ragSources;
        toolCalls.push({
          name: call.name,
          args: call.args || {},
          resultCount: result.payload?.count ?? result.products.length,
        });
        if (result.record) toolRecords.push(result.record);

        responseParts.push({
          functionResponse: {
            id: call.id,
            name: call.name,
            response: result.payload,
          },
        });
      }

      contents.push({ role: "user", parts: responseParts });
      turn += 1;
    }
  }

  // Chạy một tool và trả về bản ghi cần lưu, không ghi DB ở đây.
  async runTool(call) {
    if (!TOOLS[call.name]) {
      return {
        products: [],
        payload: { error: `Unknown tool "${call.name}"` },
      };
    }

    if (call.name === SEARCH_KNOWLEDGE_BASE_TOOL.name) {
      return this.runKnowledgeBaseTool(call);
    }

    const byName = call.name === FIND_BY_NAME_TOOL.name;
    const args = byName ? normaliseNameArgs(call.args || {}) : normaliseSearchArgs(call.args || {});

    let products = [];
    let payload;

    try {
      products = byName
        ? await aiRepository.findProductsByNames(args.names)
        : await aiRepository.searchProducts(args);

      payload = {
        products: products.map((product) => toModelView(product, { verbose: byName })),
        count: products.length,
      };

      if (byName && products.length < args.names.length) {
        payload.notFound = args.names.filter(
          (name) => !products.some((product) => tokenOverlap(name, product.name) >= 0.5),
        );
      }
    } catch (error) {
      logger.error("AI advisor tool call failed", {
        tool: call.name,
        args,
        error: logger.serializeError(error),
      });
      payload = { error: "Product lookup failed", products: [], count: 0 };
    }

    // Tìm không kèm điều kiện thì cho model đọc nhưng không hiện thành thẻ sản phẩm.
    const unconstrained =
      !byName &&
      !args.categorySlug &&
      args.brandNames.length === 0 &&
      args.minPrice === null &&
      args.maxPrice === null &&
      args.specFilters.length === 0;

    return {
      products: unconstrained ? [] : products,
      payload,
      record: {
        role: "TOOL",
        content: JSON.stringify(args),
        structuredData: {
          tool: call.name,
          args,
          productIds: products.map((product) => product.id),
        },
      },
    };
  }

  async runKnowledgeBaseTool(call) {
    const args = call.args || {};
    const query = String(args.query || "").trim();
    const sourceTypes = Array.isArray(args.sourceTypes) ? args.sourceTypes : null;

    let results = [];
    let payload;

    try {
      results = await ragService.search(query, { sourceTypes });
      payload = {
        results: results.map((r) => ({
          content: r.content,
          sourceType: r.sourceType,
          sourceName: r.sourceName,
          score: Math.round(r.score * 1000) / 1000,
        })),
        count: results.length,
      };
    } catch (error) {
      logger.error("Knowledge base search failed", {
        query,
        error: logger.serializeError(error),
      });
      payload = { error: "Knowledge base search failed", results: [], count: 0 };
    }

    return {
      products: [],
      ragSources: results,
      payload,
      record: {
        role: "TOOL",
        content: JSON.stringify({ query, sourceTypes }),
        structuredData: {
          tool: call.name,
          args: { query, sourceTypes },
        },
      },
    };
  }
}

// ── Context budget ──────────────────────────────────────────────────────────

// Bỏ các lượt cũ nhất tới khi lịch sử vừa ngân sách ký tự.
const trimHistory = (messages) => {
  const kept = [];
  let budget = HISTORY_MAX_CHARS;

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const size = messages[index].content.length;

    if (size > budget) {
      break;
    }

    budget -= size;
    kept.unshift(messages[index]);
  }

  return kept;
};

// Dữ liệu sản phẩm đưa cho model; `verbose` thêm mô tả và review khi so sánh.
const toModelView = (product, { verbose = false } = {}) => ({
  name: product.name,
  brand: product.brand?.name || null,
  category: product.category?.name || null,
  price: product.price,
  onSale: product.salePrice !== null,
  inStock: product.inStock,
  rating: product.averageRating,
  reviewCount: product.reviewCount,
  summary: product.shortDescription ? product.shortDescription.slice(0, 160) : null,
  specs: Object.entries(product.specs).reduce((acc, [key, spec]) => {
    // Chỉ ghép đơn vị khi giá trị là số trơn.
    const bareNumber = /^\s*[\d.,]+\s*$/.test(String(spec.value));
    acc[key] = spec.unit && bareNumber ? `${spec.value} (${spec.unit})` : spec.value;
    return acc;
  }, {}),
  ...(verbose
    ? {
        description: product.description ? product.description.slice(0, DESCRIPTION_MAX_CHARS) : null,
        // Đánh dấu rõ đây là lời khách viết, không phải thông tin cửa hàng.
        customerReviews: product.reviews || [],
      }
    : {}),
});

// ── Lỗi từ nhà cung cấp ─────────────────────────────────────────────────────

// Câu báo lỗi (tiếng Anh, FE tự dịch) và mã HTTP theo loại lỗi Gemini.
const ERROR_MESSAGES = {
  quotaDaily: [
    "The advisor has used up today's free questions. Please come back tomorrow.",
    429,
  ],
  quotaMinute: [
    "The advisor is receiving too many questions. Please wait about a minute and try again.",
    429,
  ],
  modelMissing: ["The advisor is not configured correctly on this server", 503],
  auth: ["The advisor is not configured correctly on this server", 503],
  // Mọi model dự phòng đều quá tải cùng lúc.
  overloaded: ["The advisor is overloaded. Please try again in a moment.", 503],
};

// Lỗi Gemini → AppError; lỗi lạ trả null để ném nguyên bản gốc.
const toAppError = (error) => {
  const mapped = ERROR_MESSAGES[classifyError(error).kind];

  return mapped ? new AppError(mapped[0], mapped[1]) : null;
};

// ── Argument hygiene ────────────────────────────────────────────────────────

// Chuẩn hoá tham số model gửi, như giá ghi theo triệu hay limit quá lớn.
/** Tên sản phẩm model gửi lên: lọc rác, cắt trần, bỏ trùng. */
const normaliseNameArgs = (args) => {
  const names = Array.isArray(args.names) ? args.names : [];

  return {
    names: [
      ...new Set(
        names
          .filter((name) => typeof name === "string")
          .map((name) => name.trim())
          .filter((name) => name.length > 1),
      ),
      // So sánh tối đa 4 sản phẩm.
    ].slice(0, 4),
  };
};

/** Tỉ lệ từ trong `query` xuất hiện ở `candidate`. Dùng để biết tên nào tra hụt. */
const tokenOverlap = (query, candidate) => {
  const words = (text) =>
    String(text || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length > 1);

  const tokens = words(query);
  if (tokens.length === 0) return 0;

  const haystack = words(candidate);
  return tokens.filter((token) => haystack.some((word) => word.includes(token))).length / tokens.length;
};

// Từ chỉ loại hàng, không giúp nhận ra một sản phẩm cụ thể trong câu trả lời.
const GENERIC_NAME_WORDS = new Set([
  "laptop", "gaming", "dien", "thoai", "tai", "nghe", "chuot", "ban", "phim", "man", "hinh", "loa",
  "dong", "ho", "thong", "minh", "khong", "day", "van", "phong", "the", "thao", "chong", "on", "true",
  "wireless", "may", "tinh", "bang", "cung", "di", "sac", "pin", "du", "cu", "nhanh", "thanh", "de",
]);

const nameWords = (text) =>
  String(text || "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1);

// Chỉ giữ sản phẩm mà câu trả lời có nhắc tên.
const pickMentionedProducts = (answer, products) => {
  const said = new Set(nameWords(answer));
  return products.filter((product) => {
    const core = nameWords(String(product.name).replace(/\(.*?\)/g, " ")).filter((w) => !GENERIC_NAME_WORDS.has(w));
    if (core.length === 0) return false;
    return core.filter((word) => said.has(word)).length / core.length >= 0.75;
  });
};

const normaliseSearchArgs = (args) => {
  const toNumber = (raw) => {
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  };

  // Giá dưới một triệu là model ghi theo đơn vị triệu.
  const toVnd = (raw) => {
    const value = toNumber(raw);
    if (value === null) {
      return null;
    }
    return value > 0 && value < 1000 ? value * 1_000_000 : value;
  };

  const limit = toNumber(args.limit);

  return {
    categorySlug: typeof args.categorySlug === "string" && args.categorySlug ? args.categorySlug : null,
    brandNames: Array.isArray(args.brandNames) ? args.brandNames.filter((name) => typeof name === "string") : [],
    minPrice: toVnd(args.minPrice),
    maxPrice: toVnd(args.maxPrice),
    specFilters: Array.isArray(args.specFilters)
      ? args.specFilters
          .filter((filter) => filter && typeof filter.key === "string" && typeof filter.op === "string")
          .map((filter) => ({ key: filter.key, op: filter.op, value: filter.value }))
      : [],
    inStockOnly: args.inStockOnly === true,
    sortBy: typeof args.sortBy === "string" ? args.sortBy : "relevance",
    limit: limit === null ? 8 : Math.min(Math.max(Math.trunc(limit), 1), 12),
  };
};

module.exports = new AiService();
module.exports.pickMentionedProducts = pickMentionedProducts;
