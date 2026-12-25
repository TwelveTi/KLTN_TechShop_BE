const advisor = require("./advisor");
const comparison = require("./comparison");

// Danh sách agent theo `conversationType`, mỗi agent một file prompt và bộ tool riêng.

const agents = {
  [advisor.conversationType]: advisor,
  [comparison.conversationType]: comparison,
};

const getAgent = (conversationType) => {
  const agent = agents[conversationType];

  if (!agent) {
    throw new Error(`No AI prompt registered for conversationType "${conversationType}"`);
  }

  return agent;
};

module.exports = { agents, getAgent };
