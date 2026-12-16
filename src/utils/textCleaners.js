export function escapeHtmlPlain(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const LIVE_TELUGU_LOANWORDS = [
  [/\bStep\s*1\s*[:：\-]?/gi, 'మొదటి స్టెప్,'],
  [/\bStep\s*2\s*[:：\-]?/gi, 'రెండో స్టెప్,'],
  [/\bStep\s*3\s*[:：\-]?/gi, 'మూడో స్టెప్,'],
  [/\bStep\s*(\d+)\s*[:：\-]?/gi, 'స్టెప్ $1,'],
  [/\b(\d+)\s*(?:hrs?|hours?)\b/gi, '$1 గంటలు'],
  [/\b(\d+)\s*(?:mins?|minutes?)\b/gi, '$1 నిమిషాలు'],
  [/\b(\d+)\s*(?:secs?|seconds?)\b/gi, '$1 సెకన్లు'],
  [/\bAI\b/g, 'ఏఐ'],
  [/\b(?:biryani|briyani)\b/gi, 'బిర్యానీ'],
  [/\bchicken\b/gi, 'చికెన్'],
  [/\bmutton\b/gi, 'మటన్'],
  [/\bpaneer\b/gi, 'పనీర్'],
  [/\bmasala\b/gi, 'మసాలా'],
  [/\bcurry\b/gi, 'కర్రీ'],
  [/\bdosa\b/gi, 'దోసె'],
  [/\bidli\b/gi, 'ఇడ్లీ'],
  [/\bsambar\b/gi, 'సాంబార్'],
  [/\bchutney\b/gi, 'చట్నీ'],
  [/\braita\b/gi, 'రైతా'],
  [/\bcoffee\b/gi, 'కాఫీ'],
  [/\btea\b/gi, 'టీ'],
  [/\bwater\b/gi, 'వాటర్'],
  [/\bbasmati\b/gi, 'బాస్మతి'],
  [/\brice\b/gi, 'రైస్'],
  [/\bghee\b/gi, 'నెయ్యి'],
  [/\boil\b/gi, 'ఆయిల్'],
  [/\bsalt\b/gi, 'సాల్ట్'],
  [/\brecipe\b/gi, 'రెసిపీ'],
  [/\blunch\b/gi, 'లంచ్'],
  [/\bdinner\b/gi, 'డిన్నర్'],
  [/\bbreakfast\b/gi, 'టిఫిన్'],
  [/\bfood\b/gi, 'ఫుడ్'],
  [/\btime\b/gi, 'టైమ్'],
  [/\btasty\b/gi, 'టేస్టీ'],
  [/\btaste\b/gi, 'టేస్ట్'],
  [/\bopinion\b/gi, 'ఒపీనియన్'],
  [/\bbreak\b/gi, 'బ్రేక్'],
  [/\bmusic\b/gi, 'మ్యూజిక్'],
  [/\bmood\b/gi, 'మూడ్'],
  [/\bfresh\b/gi, 'ఫ్రెష్'],
  [/\brest\b/gi, 'రెస్ట్'],
  [/\btension\b/gi, 'టెన్షన్'],
  [/\bsorry\b/gi, 'సారీ'],
  [/\bthank\s*you\b/gi, 'థాంక్యూ'],
  [/\bthanks\b/gi, 'థాంక్స్'],
  [/\bsuper\b/gi, 'సూపర్'],
  [/\bnice\b/gi, 'నైస్'],
  [/\bgood\b/gi, 'గుడ్'],
  [/\bgreat\b/gi, 'గ్రేట్'],
  [/\bhappy\b/gi, 'హ్యాపీ'],
  [/\bcool\b/gi, 'కూల్'],
  [/\bready\b/gi, 'రెడీ'],
  [/\bstart\b/gi, 'స్టార్ట్'],
  [/\bnext\b/gi, 'నెక్స్ట్'],
  [/\bcheck\b/gi, 'చెక్'],
  [/\bperfect\b/gi, 'పర్ఫెక్ట్'],
  [/\bsimple\b/gi, 'సింపుల్'],
  [/\beasy\b/gi, 'ఈజీ'],
  [/\bbro\b/gi, 'బ్రో'],
  [/\bhello\b/gi, 'హలో'],
  [/\bhi\b/gi, 'హాయ్'],
  [/\bbye\b/gi, 'బాయ్'],
  [/\bok(?:ay)?\b/gi, 'ఓకే'],
  [/\bplease\b/gi, 'ప్లీజ్'],
  [/\bphone\b/gi, 'ఫోన్'],
  [/\bvideo\b/gi, 'వీడియో'],
  [/\bapp\b/gi, 'యాప్'],
  [/\bcode\b/gi, 'కోడ్'],
  [/\bmovie\b/gi, 'మూవీ']
];

export function stripStageDirections(text) {
  return String(text || '')
    .replace(/\[(?:laughs?|sighs?|chuckles?|smiles?|giggles?|pauses?|whispers?|softly|gently|clears\s+throat)[^\]]*\]/gi, ' ')
    .replace(/\((?:laughs?|sighs?|chuckles?|smiles?|giggles?|pauses?|whispers?|softly|gently)\)/gi, ' ')
    .replace(/\*(?:laughs?|sighs?|chuckles?|smiles?|giggles?|softly|gently|whispers?)\*/gi, ' ');
}

export function detectVoiceMoodProfile(text = '', model = 'bulbul:v3') {
  const t = String(text || '');
  if (
    /(?:అయ్యో|అవునా,\s*కొంచెం\s*కష్టం|కష్టంగానే|బాధ|కష్టం|టెన్షన్|సారీ|ప్రశాంతంగా|కంగారు\s*పడకండి|డల్|ఒంటరి|అలసి|భయం|నొప్పి|ఏడుపు|\bsorry\b|\bheavy\b|\btake a (?:quiet|slow) breath\b|\bsad\b|\bstress(?:ed)?\b|\bworried\b|\bhurt\b|\btired\b|\blonely\b|\bcalm\b|\btough\b)/iu.test(
      t
    )
  ) {
    return { mood: 'sad', pace: 0.96, temperature: 0.58 };
  }
  if (
    /(?:హహ|హహహ|అవునా,\s*సూపర్|కంగ్రాట్స్|సూపర్|భలే|హ్యాపీ|మజా|అదిరి|సంతోషం|గ్రేట్|వావ్|ఫుల్ చిల్|\bhaha\b|\bawesome\b|\bcongrats\b|\bcongratulations\b|\bnice one\b|\bamazing\b|\bcelebrat|\bexcited\b|\bhappy\b|\byay\b|\bgreat\b)/iu.test(
      t
    )
  ) {
    return { mood: 'happy', pace: 1.08, temperature: 0.8 };
  }
  return { mood: 'normal', pace: 1.05, temperature: model === 'bulbul:v4-flash' ? 0.48 : 0.42 };
}

export function cleanTeluguOutput(text, mode = 'chat', langHint = null) {
  if (!text || typeof text !== 'string') return text;
  return text
    .split(/(```[\s\S]*?```)/g)
    .map((part) => {
      if (part.startsWith('```')) return part;
      let t = part.replace(/<think>[\s\S]*?<\/think>/gi, '');
      t = t.replace(/^(నక్షత్ర\s*(AI)?|Nakshatra\s*(AI)?|Assistant|AI|Bot)\s*[:：\-–]\s*/i, '');
      t = t.replace(/నేను\s*మీకు\s*ఎలా\s*సహాయపడగలను\??/gu, 'చెప్పండి, ఏంటి విశేషాలు?');
      t = t.replace(/\bI am doing well,\s*how are you\??/gi, "Hey! I'm doing great, how's it going?");
      t = t.replace(/\bHow can I help you\??/gi, "What's on your mind?");
      t = t.replace(/(^|\s)నేడు(?=\s|[.,!?]|$)/gu, '$1ఈరోజు');
      t = t.replace(/సౌకర్యంగా\s*ఉండండి/gu, 'కూల్‌గా ఉండండి');
      t = t.replace(/విశ్రాంతి\s*తీసుకోండి/gu, 'రెస్ట్ తీసుకోండి');
      t = t.replace(/చిన్న\s*విరామం/gu, 'చిన్న బ్రేక్');
      t = t.replace(/విరామం\s*తీసుకోండి/gu, 'బ్రేక్ తీసుకోండి');
      t = t.replace(/గాఢంగా\s*శ్వాసించండి/gu, 'కాస్త రిలాక్స్ అవ్వండి');
      t = t.replace(/(?:మళ్ళీ\s+|మళ్లీ\s+)?శక్తి(?:ని)?\s*(?:తిరిగి\s*)?(?:వస్తుంది|పొందండి|పొందు)/gu, 'మళ్ళీ ఫ్రెష్‌గా అనిపిస్తుంది');
      t = t.replace(/(కాఫీ|టీ|ఛాయ్)\s+ఒక\s+గ్లాస్/gu, 'ఒక కప్పు $1');
      t = t.replace(/ఒక\s+గ్లాస్\s+(కాఫీ|టీ|ఛాయ్)/gu, 'ఒక కప్పు $1');
      t = t.replace(/సమయం\s+ఉంటే/gu, 'టైమ్ ఉంటే');
      t = t.replace(/కొంత\s+సమయం/gu, 'కాసేపు');
      t = t.replace(/సమయంలో/gu, 'టైమ్‌లో');
      t = t.replace(/సమయానికి/gu, 'టైమ్‌కి');
      t = t.replace(/(^|\s)సమయం(?=\s|[.,!?]|$)/gu, '$1టైమ్');
      t = t.replace(/రుచికరమైన/gu, 'సూపర్ టేస్ట్ ఉండే');
      t = t.replace(/రుచిగా/gu, 'టేస్టీగా');
      t = t.replace(/రుచికి/gu, 'టేస్ట్ కోసం');
      t = t.replace(/రుచిని/gu, 'టేస్ట్‌ని');
      t = t.replace(/(^|\s)రుచి(?=\s|[.,!?]|$)/gu, '$1టేస్ట్');
      t = t.replace(/అభిప్రాయాలు/gu, 'ఒపీనియన్స్');
      t = t.replace(/(^|\s)అభిప్రాయం(?=\s|[.,!?]|$)/gu, '$1ఒపీనియన్');
      t = t.replace(/సంగీతంతో/gu, 'మంచి మ్యూజిక్‌తో');
      t = t.replace(/సంగీతం/gu, 'మ్యూజిక్');
      t = t.replace(/కలుసుకోవడానికి/gu, 'కలవడానికి');
      t = t.replace(/హృదయపూర్వకంగా/gu, 'చాలా నేచురల్‌గా');
      t = t.replace(/సులభంగా/gu, 'ఈజీగా');
      t = t.replace(/సందర్భంలో/gu, 'సిట్యుయేషన్‌లో');
      t = t.replace(/ప్రయత్నించండి/gu, 'ట్రై చేయండి');
      t = t.replace(/ప్రయత్నించు/gu, 'ట్రై చెయ్');
      if (mode === 'live') {
        t = stripStageDirections(t);
        // Collapse stretched lowercase Latin vowels/letters (e.g. "biryaniiii" -> "biryani") before loanword mapping
        t = t.replace(/([a-z])\1{2,}/g, '$1');
        if (langHint === 'te' || /[\u0C00-\u0C7F]/.test(t)) {
          for (const [pattern, replacement] of LIVE_TELUGU_LOANWORDS) {
            t = t.replace(pattern, replacement);
          }
        }
      }
      t = t.replace(/గhee/giu, 'నెయ్యి');
      t = t.replace(/వెన్న\s*\(\s*గీ\s*\)/gu, 'నెయ్యి');
      t = t.replace(/దహి\s*\(\s*నెయ్యి\s*\)/gu, 'పెరుగు లేదా నెయ్యి');
      t = t.replace(/(^|\s)దయి(?=\s|[.,!?]|$)/gu, '$1పెరుగు');
      t = t.replace(/రాయితీ\s*\(\s*రాయిత్\s*\)/gu, 'రైతా');
      t = t.replace(/రాయతా/gu, 'రైతా');
      t = t.replace(/మందమైన\s*బాటిల్/gu, 'మందపాటి గిన్నె');
      t = t.replace(/వెండి\s*పాన్/gu, 'పాన్');
      t = t.replace(/సేవించడం/gu, 'వడ్డించడం');
      t = t.replace(/[“"]?(?:దంప్|దుమ్|డంప్)[”"]?/gu, 'దమ్');
      t = t.replace(/(\d+\s*నిమిషాలు\s*)మరిగించండి(?=\s*(?:[.,\n]|$))/gu, '$1పక్కన ఉంచండి');
      t = t.replace(/\s*\((?:సుమారు\s*)?\d+\s*W\)/giu, '');
      t = t
        .replace(/([\u0C3E-\u0C4C\u0C4D])\1+/gu, '$1')
        .replace(/([\u0C05-\u0C14])\1+/gu, '$1')
        .replace(/\u0C3E[\u0C05\u0C06]+/gu, '\u0C3E')
        .replace(/[\u0C3F\u0C40][\u0C07\u0C08]+/gu, (m) => m[0])
        .replace(/[\u0C41\u0C42][\u0C09\u0C0A]+/gu, (m) => m[0])
        .replace(/[\u0C46\u0C47][\u0C0E\u0C0F]+/gu, (m) => m[0])
        .replace(/[\u0C4A\u0C4B][\u0C12\u0C13]+/gu, (m) => m[0])
        .replace(/[\u0400-\u04FF\u4E00-\u9FFF\u0600-\u06FF]/g, '');
      return t;
    })
    .join('')
    .trim();
}

export function sanitizeForSpeech(text, langHint = null) {
  let s = cleanTeluguOutput(stripStageDirections(text || ''), 'live', langHint);
  if (!s) return '';
  const isTeluguText = langHint === 'te' || /[\u0C00-\u0C7F]/.test(s);
  s = s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ')
    .replace(/\[\d+\]/g, ' ')
    .replace(/(\d+(?:\.\d+)?)\s*°\s*C\b/gi, isTeluguText ? '$1 డిగ్రీల సెల్సియస్' : '$1 degrees Celsius')
    .replace(/(\d+(?:\.\d+)?)\s*°\s*F\b/gi, isTeluguText ? '$1 డిగ్రీల ఫారెన్‌హీట్' : '$1 degrees Fahrenheit')
    .replace(/₹\s*(\d[\d,]*(?:\.\d+)?)/g, isTeluguText ? '$1 రూపాయలు' : '$1 rupees')
    .replace(/\bRs\.?\s*(\d[\d,]*(?:\.\d+)?)/gi, isTeluguText ? '$1 రూపాయలు' : '$1 rupees')
    .replace(/\$\s*(\d[\d,]*(?:\.\d+)?)/g, isTeluguText ? '$1 డాలర్లు' : '$1 dollars')
    .replace(/(\d+(?:\.\d+)?)\s*%/g, '$1 percent')
    .replace(/\s*&\s*/g, ' and ')
    .replace(/[*_#`~>|]/g, ' ')
    .replace(/\u2011/g, ' ')
    .replace(/\(([^()]{1,60})\)/g, ', $1, ')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/\r?\n+/g, '. ')
    .replace(/\.{2,}|…+/g, ', ')
    .replace(/\s*,\s*,+/g, ', ')
    .replace(/,\s*([.!?])/g, '$1')
    .replace(/\s+([.,!?])/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/[,;:\s]+$/, '')
    .trim();
  return s;
}

export function splitSpeechChunks(cleanText) {
  const txt = String(cleanText || '').trim();
  if (!txt || txt.length <= 165) return txt ? [txt] : [];
  const rawParts = txt
    .replace(/([.!?\u0964])\s+/g, '$1\n')
    .split('\n')
    .map((p) => p.trim())
    .filter(Boolean);
  const subParts = [];
  for (const part of rawParts) {
    const maxLen = subParts.length === 0 ? 110 : 165;
    if (part.length <= maxLen) {
      subParts.push(part);
    } else {
      let rest = part;
      while (rest.length > maxLen) {
        let cut = -1;
        for (const sep of [', ', '; ']) {
          const idx = rest.lastIndexOf(sep, maxLen - 2);
          if (idx >= 38) {
            cut = idx + 1;
            break;
          }
        }
        if (cut < 0) {
          const sp = rest.lastIndexOf(' ', maxLen - 3);
          if (sp >= 38) cut = sp;
        }
        if (cut < 0) break;
        subParts.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
      }
      if (rest) subParts.push(rest);
    }
  }
  const merged = [];
  for (const part of subParts) {
    const prev = merged[merged.length - 1];
    const limit = merged.length <= 1 ? 115 : 165;
    if (prev && prev.length + 1 + part.length <= limit) {
      merged[merged.length - 1] += ' ' + part;
    } else {
      merged.push(part);
    }
  }
  // Merge tiny isolated tail chunks (< 38 chars) so TTS does not stretch single trailing words
  if (merged.length >= 2 && merged[merged.length - 1].length < 38) {
    const prev = merged[merged.length - 2];
    const last = merged[merged.length - 1];
    if (prev.length + 1 + last.length <= 220) {
      merged[merged.length - 2] = `${prev} ${last}`.trim();
      merged.pop();
    }
  }
  return merged.length ? merged : [txt];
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
  return !/[.?!।…]$/.test(t.replace(/[*_`"' )\]>]+$/g, ''));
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
