//Intent detection: which agent should take a message that names none. Two steps, cheapest first.
//
//  1. Rules (detectIntent): regular expressions, no model call. The built-in rules are below; a deployment adds its own
//     in CONFIG.aicore.intentRules, { "<intent>": ["<regex>", ...] }, which are tried alongside them.
//  2. A model (classifyIntent): when no rule matches, the message is classified by the model into one of the intents
//     that have an agent. It costs one short call, so it only runs when there is something to choose between, and
//     it can be switched off with CONFIG.aicore.intent.llm = false.
//
//The intent -> agent mapping is CONFIG.aicore.intentAgentMap ({ "<intent>": "<agentCode>" }); an intent with no
//agent is not a choice. CONFIG.aicore.intentDescriptions ({ "<intent>": "when it applies" }) helps the model choose.

const RULES = [
  {
    intent: "summarize",
    patterns: [
      /summari[sz]e/i,
      /\bsummary\b/i,
      /\btldr\b/i
    ]
  },
  {
    intent: "sql_report",
    patterns: [
      /\bsql\b/i,
      /generate.*report/i,
      /database.*report/i,
      /query.*table/i
    ]
  }
];

const MAX_MESSAGE = 2000;
const NONE = "none";

//extra: { intent: [regex source or RegExp] } from configuration, added to the built-in rules
function detectIntent(text, extra = {}) {
  let winner = { intent: "unknown", score: 0 };

  for (const rule of rulesWith(extra)) {
    let score = 0;

    for (const pattern of rule.patterns) {
      if (pattern.test(text)) score += 10;
    }

    if (score > winner.score) {
      winner = {
        intent: rule.intent,
        score
      };
    }
  }

  return winner;
}

function rulesWith(extra) {
  const rules = RULES.map(r => ({ intent: r.intent, patterns: [...r.patterns] }));

  for (const [intent, patterns] of Object.entries(extra || {})) {
    const compiled = (Array.isArray(patterns) ? patterns : [patterns]).map(toRegExp).filter(Boolean);
    if (!compiled.length) continue;

    const existing = rules.find(r => r.intent === intent);
    if (existing) existing.patterns.push(...compiled);
    else rules.push({ intent, patterns: compiled });
  }
  return rules;
}

//A pattern from configuration that is not a valid regular expression is skipped, not fatal
function toRegExp(pattern) {
  if (pattern instanceof RegExp) return pattern;
  try {
    return new RegExp(String(pattern), "i");
  } catch (e) {
    console.error(`AICore: ignoring invalid intent rule /${pattern}/ - ${e.message}`);
    return null;
  }
}

//The model step. `classify(text, labels, ctx)` is AICORE's classify (-> { category }); intents are the ones that have
//an agent. Returns { intent, agent } or null when the model finds none that fits, or the call fails.
async function classifyIntent(text, agentMap, descriptions, classify, ctx) {
  const intents = Object.keys(agentMap || {}).filter(i => agentMap[i]);
  if (!intents.length || !text || !String(text).trim()) return null;

  const labels = intents.map(i => descriptions?.[i] ? `${i}: ${descriptions[i]}` : i);
  labels.push(`${NONE}: the message fits none of the above`);

  let result;
  try {
    result = await classify(String(text).slice(0, MAX_MESSAGE), labels, ctx);
  } catch (err) {
    console.error(`AICore: intent classification failed - ${err.message}`);
    return null;
  }

  const answer = String(result?.category || "").trim().toLowerCase();
  const intent = intents.find((i, n) => answer === labels[n].toLowerCase() || answer === i.toLowerCase() || answer.startsWith(i.toLowerCase() + ":"));
  return intent ? { intent, agent: agentMap[intent] } : null;
}

module.exports = detectIntent;
module.exports.detectIntent = detectIntent;
module.exports.classifyIntent = classifyIntent;
