export function escapeHtmlPlain(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function cleanTeluguOutput(text, mode = 'chat') {
  if (!text || typeof text !== 'string') return text;
  const teL = '(?<![\\u0C00-\\u0C7F\\w])';
  const teR = '(?![\\u0C00-\\u0C7F\\w])';

  return text
    .split(/(```[\s\S]*?```|`[^`\n]+`)/g)
    .map((part) => {
      if (part.startsWith('```') || part.startsWith('`')) return part;
      let t = part.replace(/<think>[\s\S]*?<\/think>/gi, '');
      t = t.replace(/^(నక్షత్ర\s*(AI)?|Nakshatra\s*(AI)?|Assistant|AI|Bot)\s*[:：\-–]\s*/i, '');
      t = t.replace(/నేను\s*మీకు\s*ఎలా\s*సహాయపడగలను\??/gu, 'చెప్పండి, ఏంటి విశేషాలు?');
      t = t.replace(/\bI am doing well,\s*how are you\??/gi, "Hey! I'm doing great, how's it going?");
      t = t.replace(/\bHow can I help you\??/gi, "What's on your mind?");
      t = t.replace(/^\s*నేను\s+తెలుగు\s+మాత్రమే\s+మాట్లాడగలను[.!\s]*$/giu, "Sure thing! Let's talk in English.");
      t = t.replace(/గhee/giu, 'నెయ్యి');
      t = t.replace(/వెన్న\s*\(\s*గీ\s*\)/gu, 'నెయ్యి');
      t = t.replace(/దహి\s*\(\s*నెయ్యి\s*\)/gu, 'పెరుగు లేదా నెయ్యి');
      t = t.replace(/దయి\b/gu, 'పెరుగు');
      t = t.replace(/రాయితీ\s*\(\s*రాయిత్\s*\)/gu, 'రైతా');
      t = t.replace(/రాయతా/gu, 'రైతా');
      t = t.replace(/మందమైన\s*బాటిల్/gu, 'మందపాటి గిన్నె');
      t = t.replace(/వెండి\s*పాన్/gu, 'పాన్');
      t = t.replace(/సేవించడం/gu, 'వడ్డించడం');
      t = t.replace(/[“"]?(?:దంప్|దుమ్|డంప్)[”"]?/gu, 'దమ్');
      t = t.replace(/(\d+\s*నిమిషాలు\s*)మరిగించండి(?=\s*(?:[.,\n]|$))/gu, '$1పక్కన ఉంచండి');
      t = t.replace(/\s*\((?:సుమారు\s*)?\d+\s*W\)/giu, '');
      t = t.replace(new RegExp(`${teL}(చెప్పండి|చెప్పు|వింటున్నాను|బాగున్నాను|హలో|హాయ్)\\s*[,.]*\\s*(హా|హ|మరి|సరే)?\\s*[,.]*\\s*\\1${teR}`, 'giu'), '$1');
      t = t.replace(new RegExp(`${teL}చెప్పు\\s+రా${teR}`, 'giu'), 'చెప్పండి');
      t = t.replace(new RegExp(`${teL}(చెప్పం|చూడం|చేయం|మాట్లాడం|రెం|తీసుకోం|వినం)డీ[\\u0C00-\\u0C7F]*`, 'gu'), '$1డి');
      t = t.replace(new RegExp(`${teL}ఏంటీ${teR}`, 'gu'), 'ఏంటి');
      t = t.replace(new RegExp(`${teL}ఎలాగండీ${teR}`, 'gu'), 'ఎలాగండి');
      t = t.replace(/([\u0C3E-\u0C4C])\1+/gu, '$1').replace(/[\u0400-\u04FF\u4E00-\u9FFF\u0600-\u06FF]/g, '');
      if (mode === 'live') {
        t = t.replace(/(^|\s)(aaa+|ooo+|uhh+|umm+|errr+)\b[,:\s]*/gi, '$1');
      }
      t = t.replace(/\.{4,}/g, '...');
      return t;
    })
    .join('')
    .trim();
}

export function sanitizeForSpeech(text) {
  let s = cleanTeluguOutput(text || '', 'live');
  if (!s) return '';
  const isTeluguText = /[\u0C00-\u0C7F]/.test(s);
  s = s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/gi, '$1')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ')
    .replace(/\[\d+\]/g, ' ')
    .replace(/(\d+(?:\.\d+)?)\s*°\s*C\b/gi, isTeluguText ? '$1 డిగ్రీల సెల్సియస్' : '$1 degrees Celsius')
    .replace(/(\d+(?:\.\d+)?)\s*°\s*F\b/gi, isTeluguText ? '$1 డిగ్రీల ఫారెన్‌హీట్' : '$1 degrees Fahrenheit')
    .replace(/₹\s*(\d[\d,]*(?:\.\d+)?)/g, isTeluguText ? '$1 రూపాయలు' : '$1 rupees')
    .replace(/\bRs\.?\s*(\d[\d,]*(?:\.\d+)?)/gi, isTeluguText ? '$1 రూపాయలు' : '$1 rupees')
    .replace(/\$\s*(\d[\d,]*(?:\.\d+)?)/g, isTeluguText ? '$1 డాలర్లు' : '$1 dollars')
    .replace(/(\d+(?:\.\d+)?)\s*%/g, isTeluguText ? '$1 శాతం' : '$1 percent')
    .replace(/\s*&\s*/g, isTeluguText ? ' మరియు ' : ' and ')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[*_#`~>|]/g, ' ')
    .replace(/\(([^()]{1,60})\)/g, ', $1, ')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/([.!?।])\s*\r?\n+/g, '$1 ')
    .replace(/\r?\n+/g, '. ')
    .replace(/\.{4,}/g, '...')
    .replace(/\s+([.,!?])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return s;
}

export function splitSpeechChunks(cleanText, maxChunkLen = 450) {
  const txt = String(cleanText || '').trim();
  if (!txt) return [];
  if (txt.length <= maxChunkLen) return [txt];

  const sentences = txt
    .replace(/([.!?।])\s+/g, '$1\n')
    .split('\n')
    .map((p) => p.trim())
    .filter(Boolean);

  const chunks = [];
  let current = '';

  const pushOversized = (segment) => {
    let rem = segment.trim();
    while (rem.length > maxChunkLen) {
      let cut = rem.lastIndexOf(',', maxChunkLen);
      if (cut < Math.floor(maxChunkLen * 0.45)) cut = rem.lastIndexOf(' ', maxChunkLen);
      if (cut < 20) cut = maxChunkLen;
      chunks.push(rem.slice(0, cut + 1).trim());
      rem = rem.slice(cut + 1).trim();
    }
    if (rem) current = rem;
  };

  for (const s of sentences) {
    if (s.length > maxChunkLen) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      pushOversized(s);
      continue;
    }
    if (!current) {
      current = s;
    } else if (current.length + 1 + s.length <= maxChunkLen) {
      current += ' ' + s;
    } else {
      chunks.push(current);
      current = s;
    }
  }
  if (current) chunks.push(current);
  return chunks.length ? chunks : [txt];
}

export function manageConversationHistory(history, maxTurns = 8) {
  return history.slice(-(maxTurns * 2));
}

export function isReplyCutOff(text) {
  if (!text) return false;
  const t = text.trim();
  if (t.endsWith('```')) return false;
  const lastLine = (t.split('\n').pop() || '').trim();
  if (/^(#{1,6}\s|-{3,}|\|)/.test(lastLine)) return false;
  const stripped = t
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\s]+$/gu, '')
    .replace(/[*_`"' )\]>]+$/g, '');
  if (!stripped) return false;
  return !/[.?!।…]$/.test(stripped);
}

export function classifyPromptComplexity(text) {
  const t = (text || '').trim();
  const lower = t.toLowerCase();
  const hasDeepKeyword =
    /\b(puzzle|riddle|trick|logic|logical|paradox|brain\s*teaser|solve|calculate|compute|evaluate|prove|proof|derivation|compare|analyze|debug|algorithm|probability|pattern|sequence|missing\s+number|odd\s+one|truth|liar|knight|knave|how\s+many|ratio|percent|percentage|equation|find\s+x|step\s+by\s+step|verify|fact\s+check|difference\s+between|write\s+code|podupu)\b/i.test(
      lower
    ) || /(పొడుపు|తర్కం|లెక్క|సమాధానం|ఎంత|తేడా|పోల్చు|కోడ్)/.test(t);
  const hasHowToOrRecipe =
    /\b(how\s+to|recipe|cook|make|prepare|bake|fry|brew|boil|roast|build|setup|set\s+up|configure|fix|troubleshoot|instructions|method|process|biryani|briyani|dosa|curry|masala)\b/i.test(
      lower
    ) ||
    /(ఎలా\s*వండాలి|ఎలా\s*చేయాలి|తయారీ|విధానం|వంట|బిర్యానీ|రెసిపీ|కైసే\s*బనాయే|कैसे\s*बनाएं|कैसे\s*पकाएं|ela\s+cheyyali|ela\s+vandali)/.test(
      t
    );
  const hasMultiConstraint =
    /\b(if|suppose|assuming|all\s+\w+\s+are|none\s+of|either|neither|only\s+one|twice|half|times\s+as|heavier|lighter|older|younger|weigh|door|hat|coin|box|train|speed|distance|clock|angle)\b/i.test(
      lower
    );
  const hasCode = /(```|\bfunction\b|\bclass\b|\bconst\b|\bdef\b|\bSELECT\b|\bTypeError\b|\bException\b)/i.test(t);
  const hasMathNumbers =
    (t.match(/\d+(?:\.\d+)?/g) || []).length >= 2 && /[?+\-*/=^%]|\b(total|sum|cost|left|remaining|find|many|much)\b/i.test(lower);
  return {
    isDeep: hasDeepKeyword || hasMultiConstraint || hasCode || hasMathNumbers || t.length > 180,
    isHowTo: hasHowToOrRecipe
  };
}
