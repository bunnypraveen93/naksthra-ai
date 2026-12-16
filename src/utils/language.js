const EXPLICIT_LANG_MAP = {
  telugu: 'te',
  english: 'en',
  hindi: 'hi',
  tamil: 'ta',
  kannada: 'kn',
  malayalam: 'ml',
  marathi: 'mr',
  bengali: 'bn',
  gujarati: 'gu',
  punjabi: 'pa',
  odia: 'or',
  oriya: 'or',
  spanish: 'es',
  french: 'fr',
  german: 'de'
};

const LANG_NAME_PATTERN =
  'telugu|english|hindi|tamil|kannada|malayalam|marathi|bengali|gujarati|punjabi|odia|oriya|spanish|french|german';

const INDIC_SCRIPT_RANGES = {
  te: /[\u0C00-\u0C7F]/g,
  hi: /[\u0900-\u097F]/g,
  ta: /[\u0B80-\u0BFF]/g,
  ml: /[\u0D00-\u0D7F]/g,
  kn: /[\u0C80-\u0CFF]/g,
  bn: /[\u0980-\u09FF]/g,
  gu: /[\u0A80-\u0AFF]/g,
  pa: /[\u0A00-\u0A7F]/g,
  or: /[\u0B00-\u0B7F]/g
};

const GLOBAL_SCRIPT_RANGES = {
  ar: /[\u0600-\u06FF]/g,
  ja: /[\u3040-\u30FF]/g,
  ko: /[\uAC00-\uD7AF]/g,
  zh: /[\u4E00-\u9FFF]/g
};

const INDIC_LANGS = ['te', 'hi', 'mr', 'ta', 'ml', 'kn', 'bn', 'gu', 'pa', 'or'];
const REGIONAL_TTS_LANGS = ['ta', 'ml', 'kn', 'mr', 'bn', 'gu', 'pa', 'or'];
const GLOBAL_LANGS = ['es', 'fr', 'de', 'ar', 'ja', 'ko', 'zh'];

const LANG_BCP47_MAP = {
  en: 'en-IN',
  hi: 'hi-IN',
  mr: 'mr-IN',
  te: 'te-IN',
  ta: 'ta-IN',
  ml: 'ml-IN',
  kn: 'kn-IN',
  bn: 'bn-IN',
  gu: 'gu-IN',
  pa: 'pa-IN',
  or: 'od-IN',
  es: 'es-ES',
  fr: 'fr-FR',
  de: 'de-DE',
  ar: 'ar-SA',
  ja: 'ja-JP',
  ko: 'ko-KR',
  zh: 'zh-CN'
};

const NON_LATIN_CHAR_REGEX = /[\u0900-\u0DFF\u0600-\u06FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/g;
const NON_LATIN_TOKEN_TEST = /[\u0900-\u0DFF\u0600-\u06FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/;

function normalizeAcousticCode(sttMeta) {
  const raw = sttMeta?.languageCode ? String(sttMeta.languageCode).toLowerCase().split('-')[0] : '';
  return raw === 'od' ? 'or' : raw;
}

export function analyzeLanguageSignal(
  text,
  isVoiceInput = false,
  sttMeta = null,
  prevLang = 'en',
  liveLangMode = 'auto'
) {
  const hasPrevLang = Boolean(prevLang);
  const fallbackLang = prevLang || 'en';

  if (!text || typeof text !== 'string') {
    return { lang: fallbackLang, strength: 'neutral', isBackchannel: true };
  }
  const t = text.trim();
  if (!t || /^[\s.,!?…\-–—~"'`।]+$/u.test(t)) {
    return { lang: fallbackLang, strength: 'neutral', isBackchannel: true };
  }
  if (isVoiceInput && liveLangMode === 'te') {
    return { lang: 'te', strength: 'explicit', isBackchannel: false };
  }
  if (isVoiceInput && liveLangMode === 'en') {
    return { lang: 'en', strength: 'explicit', isBackchannel: false };
  }

  const lower = t.toLowerCase();
  const normalized = lower
    .replace(/^[\s.,!?'"~…\-–—।]+|[\s.,!?'"~…\-–—।]+$/gu, '')
    .replace(/\s+/g, ' ');

  // 1. Explicit language switch requests (ignore meta-questions like "how do you say X in Telugu")
  const isMetaLangQuestion =
    /\b(?:how\s+do\s+you\s+(?:say|write|spell|pronounce)|how\s+to\s+(?:say|write|spell|pronounce)|what\s+is\s+the\s+(?:word|meaning)|why\s+do\s+people|do\s+people\s+speak)\b/i.test(
      lower
    );

  if (!isMetaLangQuestion) {
    // Strip negated / inability clauses without breaking "no, speak in telugu"
    const cleanedForSwitch = lower
      .replace(
        new RegExp(
          `\\b(?:don'?t|do\\s+not|can'?t|cannot|won'?t|wouldn'?t|stop|never|not|no\\s+more)\\s+(?:(?:want\\s+to|like\\s+to|need\\s+to|prefer\\s+to|try\\s+to|know\\s+how\\s+to|able\\s+to)\\s+)?(?:(?:speak|talk|reply|respond|answer|chat|explain|tell|write|continue|switch|change|set|use|understand)\\s+)?(?:(?:to\\s+me|with\\s+me|this|that|it|me|us|(?:the\\s+)?language)\\s+)?(?:(?:in|to)\\s+)?(?:${LANG_NAME_PATTERN})\\b`,
          'gi'
        ),
        ' '
      )
      .replace(new RegExp(`\\bno\\s+(?:more\\s+)?(?:${LANG_NAME_PATTERN})\\b`, 'gi'), ' ')
      .replace(/^[\s,;:\-–—]+/g, '')
      .replace(/^(?:but|and|just|instead)\s+/i, '')
      .trim();

    if (cleanedForSwitch) {
      const switchRegexes = [
        // "switch to telugu", "switch language to telugu", "change the language from english to telugu"
        new RegExp(
          `\\b(?:switch|change|set)\\s+(?:(?:(?:the|your|our|my|this)\\s+)?(?:language|lang|mode|voice|reply|it)\\s+)?(?:from\\s+[a-z]+\\s+)?to\\s+(${LANG_NAME_PATTERN})\\b`,
          'i'
        ),
        // "explain this in telugu", "tell me in english", "speak to me in telugu" (requires "in")
        new RegExp(
          `\\b(?:speak|talk|reply|respond|answer|chat|explain|tell|write|continue)\\s+(?:(?:to\\s+me|with\\s+me|with|to|this|that|it|me|us|everything)\\s+)*in\\s+(${LANG_NAME_PATTERN})\\b`,
          'i'
        ),
        // "speak telugu please", "talk english" (strict end anchor; excludes explain/tell/write)
        new RegExp(
          `^(?:please\\s+|pls\\s+|can\\s+you\\s+|could\\s+you\\s+|let'?s\\s+|now\\s+|ok(?:ay)?\\s+|hey\\s+|nakshatra\\s+)*(?:speak|talk|reply|respond|answer|chat|continue|switch)\\s+(?:(?:to\\s+me|with\\s+me|with|to)\\s+)?(${LANG_NAME_PATTERN})(?:\\s+(?:please|pls|only|now))?[.!?\\s]*$`,
          'i'
        ),
        // Bare language request: "telugu", "english please", "in telugu"
        new RegExp(
          `^(?:please\\s+|pls\\s+|ok(?:ay)?\\s+|hey\\s+|nakshatra\\s+)*(?:in\\s+)?(${LANG_NAME_PATTERN})\\s*(?:lo|mein|me|la|please|pls|only)?[.!?\\s]*$`,
          'i'
        )
      ];

      for (const re of switchRegexes) {
        const m = cleanedForSwitch.match(re);
        if (m && m[1] && EXPLICIT_LANG_MAP[m[1].toLowerCase()]) {
          return { lang: EXPLICIT_LANG_MAP[m[1].toLowerCase()], strength: 'explicit', isBackchannel: false };
        }
      }
    }
  }

  // Romanized + Unicode explicit switch triggers (Unicode branches avoid ASCII \b bug)
  if (
    /\btelugu\s*(?:lo|mein|me|la)\s*(?:cheppu|cheppandi|matladu|matladandi|cheptha|matladukundam|explain\s*ch(?:eyy?i|eyy?andi|yi)|bolo|boliye|batao|bataiye|baat\s*(?:karo|kariye|kijiye)|samjhao|pesu|pesunga|sollu|sollunga)(?!\s*(?:vaddu|vaddhu|kadu|kaadu))\b/i.test(
      lower
    ) ||
    /తెలుగు\s*లో\s*(?:చెప్పు|చెప్పండి|మాట్లాడు|మాట్లాడండి|చెప్తారా|మాట్లాడుకుందాం|వివరించు|వివరించండి)(?!\s*వద్దు)/u.test(t) ||
    /^(?:తెలుగు|తెలుగులో|తెలుగు\s*లో)(?:\s*(?:please|pls|ప్లీజ్))?[.!?\s]*$/iu.test(t)
  ) {
    return { lang: 'te', strength: 'explicit', isBackchannel: false };
  }

  if (
    /\benglish\s*(?:lo|mein|me|la)\s*(?:cheppu|cheppandi|matladu|matladandi|matladukundam|explain\s*ch(?:eyy?i|eyy?andi|yi)|bolo|boliye|batao|bataiye|baat\s*(?:karo|kariye|kijiye)|samjhao|pesu|pesunga|sollu|sollunga)(?!\s*(?:vaddu|vaddhu|kadu|kaadu))\b/i.test(
      lower
    ) ||
    /ఇంగ్లీష్\s*లో\s*(?:చెప్పు|చెప్పండి|మాట్లాడు|మాట్లాడండి|వివరించు|వివరించండి)(?!\s*వద్దు)/u.test(t) ||
    /(?:इंग्लिश|इंगलिश|अंग्रेजी|अंग्रेज़ी)\s*में\s*(?:बोलो|बोलिए|बताओ|बताइए|बात\s*(?:करो|करिए|कीजिए)|समझाओ)(?!\s*मत)/u.test(t) ||
    /^(?:ఇంగ్లీష్|ఇంగ్లీష్\s*లో|इंग्लिश|इंगलिश|अंग्रेजी|अंग्रेज़ी)(?:\s*(?:please|pls|లో|में))?[.!?\s]*$/iu.test(t)
  ) {
    return { lang: 'en', strength: 'explicit', isBackchannel: false };
  }

  if (
    /\bhindi\s*(?:lo|mein|me|la)\s*(?:bolo|boliye|batao|bataiye|baat\s*(?:karo|kariye|kijiye)|samjhao|cheppu|cheppandi|matladu|matladandi)(?!\s*(?:mat|vaddu|vaddhu))\b/i.test(
      lower
    ) ||
    /हिंदी\s*में\s*(?:बोलो|बोलिए|बताओ|बताइए|बात\s*(?:करो|करिए|कीजिए)|समझाओ)(?!\s*मत)/u.test(t) ||
    /^(?:हिंदी|हिंदी\s*में)(?:\s*(?:please|pls))?[.!?\s]*$/iu.test(t)
  ) {
    return { lang: 'hi', strength: 'explicit', isBackchannel: false };
  }

  if (
    /\btamil\s*(?:la|il|lo|mein|me)\s*(?:pesu|pesunga|sollu|sollunga|bolo|boliye|baat\s*(?:karo|kariye|kijiye)|cheppu|cheppandi)\b/i.test(
      lower
    ) ||
    /தமிழ்(?:ல|ல்)\s*(?:பேசு|பேசுங்க|சொல்லு|சொல்லுங்க)/u.test(t)
  ) {
    return { lang: 'ta', strength: 'explicit', isBackchannel: false };
  }

  // 2. Universal short backchannels / fillers (keep current language; do not lock new sessions)
  const singleBackchannel =
    /^(?:ok|okay|k|kk|oh|ooh|ah|aah|uh|um|umm|uhh|h+m+|m+m+|yes|yeah|yep|yup|ya|no|nope|nah|hi|hey|hello|hii+|heyy+|bye|byee+|namaste|nice|cool|super|good|great|fine|right|alright|all\s+right|sure|wow|really|please|pls|sorry|thanks|thank\s+you|thank\s+u|tx|thx|got\s+it|i\s+see|wait|hold\s+on|hang\s+on|one\s+sec|one\s+second|one\s+minute|just\s+a\s+sec|go\s+ahead|go\s+on|carry\s+on|continue|what|why|how|when|where|who|pardon|excuse\s+me|say\s+again|come\s+again|tell\s+me|true|same|correct|exactly|awesome|wonderful|amazing|nothing|never\s+mind|no\s+problem|no\s+worries|sounds\s+good|all\s+good|gotcha|uh\s+huh|mm\s+hmm)$/i;
  const comboBackchannel =
    /^(?:ok|okay|k|oh|ooh|ah|uh|um|umm|h+m+|yes|yeah|yep|yup|ya|no|nope|nah|hi|hey|hello|namaste|alright|all\s+right|sure|well|so|actually|really)(?:[\s,]+(?:ok|okay|thanks|thank\s+you|thank\s+u|nice|cool|good|great|super|fine|right|sure|what|why|how|really|please|pls|sorry|bye|wait|wait\s+a\s+(?:sec|second|minute|moment)|one\s+(?:sec|second|minute|moment)|hold\s+on|go\s+ahead|go\s+on|tell\s+me|got\s+it|i\s+see|no\s+problem|no\s+worries|never\s+mind|all\s+good|sounds\s+good|hello|hi|sir|bro|buddy))+$/i;
  const politeFiller =
    /^(?:thank\s+you(?:\s+(?:so|very)\s+much)?|thanks(?:\s+a\s+lot)?|wait\s+(?:a|one)\s+(?:sec|second|minute|moment)|(?:one|just\s+a)\s+(?:sec|second|minute|moment)(?:\s+wait)?|say\s+(?:that\s+)?again|come\s+again|what\s+(?:is\s+it|was\s+that|happened|did\s+you\s+say)|is\s+that\s+so|oh\s+(?:really|my\s+god|i\s+see)|so\s+(?:nice|cool|good|great)|sounds\s+(?:good|great|fun|nice|cool)|that'?s\s+(?:nice|cool|good|great|fine|true|awesome|interesting|ok|okay)|it'?s\s+(?:ok|okay|fine|good|alright)|good\s+(?:morning|afternoon|evening|night)|see\s+you(?:\s+later)?|take\s+care)$/i;
  const indicTranslitFillerTe =
    /^(?:ఓకే|ఒకే|హలో|హాయ్|హే|హేయ్|ఎస్|యెస్|యా|నో|థాంక్స్|థ్యాంక్స్|థాంక్యూ|థ్యాంక్యూ|సారీ|గుడ్|నైస్|సూపర్|గ్రేట్|బాయ్|వాట్|వెయిట్|ప్లీజ్|రైట్|కంటిన్యూ|గాట్\s*ఇట్|నో\s*ప్రాబ్లం|గుడ్\s*మార్నింగ్|గుడ్\s*నైట్|ఆల్\s*రైట్|హమ్+|ఆ+|ఓ+)(?:[\s,]+(?:ఓకే|ఒకే|థాంక్స్|థ్యాంక్స్|థాంక్యూ|థ్యాంక్యూ|సార్|అండి|బాయ్|ప్లీజ్|వాట్|యెస్|నో|నైస్|గుడ్))*$/u;
  const indicTranslitFillerHi =
    /^(?:ओके|ओ\s*के|हेलो|हैलो|हाय|हे|यस|या|नो|थैंक्स|थैंक\s*यू|थैंक्यू|सॉरी|गुड|नाइस|सुपर|ग्रेट|बाय|वाट|व्हाट|वेट|प्लीज|प्लीज़|राइट|ऑल\s*राइट|गुड\s*मॉर्निंग|गुड\s*नाइट|नो\s*प्रॉब्लम|हम्म+|ओ+|आ+)(?:[\s,।]+(?:ओके|थैंक्स|थैंक\s*यू|जी|सर|प्लीज|बाय|नाइस|गुड))*$/u;

  const isVoiceTranslitFiller =
    isVoiceInput &&
    (indicTranslitFillerTe.test(t.replace(/[\s.,!?…\-–—]+$/u, '').trim()) ||
      indicTranslitFillerHi.test(t.replace(/[\s.,!?…\-–—।]+$/u, '').trim()));

  if (
    singleBackchannel.test(normalized) ||
    comboBackchannel.test(normalized) ||
    politeFiller.test(normalized) ||
    isVoiceTranslitFiller
  ) {
    return { lang: fallbackLang, strength: 'neutral', isBackchannel: true };
  }

  const acousticCode = normalizeAcousticCode(sttMeta);
  const acousticProb = Number(sttMeta?.languageProbability || 0);

  const englishWordMatches =
    lower.match(
      /\b(i|i'm|i've|i'll|i'd|you|you're|you've|we|we're|they|they're|he|she|it|it's|that's|what's|there's|here's|don't|can't|won't|didn't|doesn't|isn't|aren't|the|a|an|is|are|am|was|were|be|been|being|have|has|had|do|does|did|can|could|would|should|will|shall|may|might|must|what|why|how|when|where|who|which|whose|whom|this|that|these|those|its|your|yours|my|mine|me|our|their|him|her|them|us|and|or|but|if|then|because|so|for|with|from|into|about|after|before|between|under|over|above|below|not|no|yes|explain|tell|speak|talk|show|give|make|take|know|think|want|need|like|love|help|play|open|read|write|check|find|start|stop|keep|stay|listen|watch|look|feel|seem|sound|sounds|mean|means|say|said|ask|answer|try|use|work|working|fix|debug|code|error|errors|bug|bugs|build|create|update|improve|analyze|summarize|summary|translate|convert|generate|design|deploy|install|setup|test|run|edit|delete|remove|add|change|compare|review|list|plan|draft|email|message|script|function|component|file|app|website|page|server|api|data|database|video|audio|image|photo|react|javascript|python|html|css|node|android|kotlin|windows|time|today|tomorrow|yesterday|now|here|there|story|joke|fact|weather|music|movie|food|water|ocean|space|moon|earth|sun|star|stars|science|history|news|price|score|cricket|coffee|tea|please|thanks|thank|sorry|morning|evening|night|actually|honestly|really|very|much|more|most|some|any|all|every|many|few|just|also|even|still|already|awesome|wonderful|amazing|fantastic|interesting|maybe|nothing|something|everything|everyone|someone|always|never|welcome|problem|idea|life|world|people|thing|things|way|good|great|bad|new|old|first|last|next|fun|right|wrong|true|false|fine|nice|cool|super|little|big|small|long|short|high|low|easy|hard|fast|slow|best|better)\b/g
    ) || [];
  const englishGrammarMatches =
    lower.match(
      /\b(i|i'm|i've|i'll|i'd|you|you're|we|they|he|she|it|it's|that's|what's|don't|can't|won't|didn't|doesn't|isn't|aren't|the|a|an|is|are|am|was|were|be|been|have|has|had|do|does|did|will|would|can|could|should|what|why|how|when|where|who|which|this|that|these|those|and|or|but|if|because|for|with|from|into|about|not|my|your|our|their)\b/g
    ) || [];
  const latinCount = (t.match(/[a-zA-Z]/g) || []).length;
  const latinWords = t.match(/[a-zA-Z]+(?:'[a-zA-Z]+)?/g) || [];
  const isStrongEnglishSentence = englishWordMatches.length >= 4 && englishGrammarMatches.length >= 2;

  // 3. Native Unicode script detection across Indic & global scripts
  let bestScript = null;
  let bestCount = 0;
  for (const [code, re] of Object.entries(INDIC_SCRIPT_RANGES)) {
    const cnt = (t.match(re) || []).length;
    if (cnt > bestCount) {
      bestCount = cnt;
      bestScript = code;
    }
  }

  if (bestCount >= 2 || (bestCount >= 1 && !/[a-zA-Z]{3,}/.test(t))) {
    const scriptCode = bestScript === 'hi' && acousticCode === 'mr' ? 'mr' : bestScript;
    const indicTokens = t.split(/\s+/).filter((tok) => /[\u0900-\u0DFF]/.test(tok));
    const isEnglishMatrixWithQuotedIndic =
      latinCount > bestCount * 2.2 && indicTokens.length <= 1 && englishWordMatches.length >= 2;

    if (!isEnglishMatrixWithQuotedIndic) {
      if ((hasPrevLang && scriptCode === fallbackLang) || !isVoiceInput) {
        return { lang: scriptCode, strength: 'strong', isBackchannel: false };
      }
      const hasIndicGrammar = {
        te: /(?:ఎలా|ఏంటి|ఏమిటి|ఏం|ఉన్నా|ఉంది|ఉన్నది|బాగు|నేను|మీరు|నువ్వు|నాకు|నీకు|మనం|చెప్పు|చెప్పండి|చెప్పవా|చేస్తున్నా|తిన్నా|కావాలి|వద్దు|లేదు|అవును|సరే|ఎందుకు|ఎక్కడ|ఎప్పుడు|ఎవరు|ఎంత|అయింది|ఇక్కడ|అక్కడ|గురించి|ఇప్పుడు|కదా|చూడు|చూడండి|వినండి|తెలుసా|తెలియదు|మాట్లాడు|మాట్లాడండి|ఈరోజు|రేపు|నిన్న|కొంచెం|చాలా|మంచి|అంత|ఇంత|కథ|నమస్తే|నమస్కారం|ధన్యవాదాలు)/u,
        hi: /(?:कैसे|कैसी|क्यों|क्या|कहाँ|कब|कौन|कितना|मैं|आप|तुम|हम|मेरा|मेरी|तुम्हारा|आपका|मुझे|तुम्हें|हूँ|है|हैं|था|थी|थे|बताओ|बताइए|बोलो|बोलिए|करो|कीजिए|रहा|रही|रहे|नहीं|हाँ|जी|अच्छा|ठीक|बहुत|थोड़ा|आज|कल|नमस्ते|धन्यवाद|शुक्रिया|चाहिए|समझ)/u,
        ta: /(?:எப்படி|இருக்கீங்க|என்ன|நான்|நீங்கள்|சொல்லுங்க|சொல்லு|வணக்கம்|நன்றி|இல்லை|ஆமா|வேணும்|ரொம்ப|ஏன்|எங்க)/u,
        kn: /(?:ಹೇಗಿದ್ದೀರಾ|ಏನು|ನಾನು|ನೀವು|ಹೇಳಿ|ನಮಸ್ಕಾರ|ಧನ್ಯವಾದ|ಇಲ್ಲ|ಹೌದು|ಬೇಕು|ತುಂಬಾ|ಯಾಕೆ|ಎಲ್ಲಿ)/u,
        ml: /(?:എങ്ങനെയുണ്ട്|എന്താണ്|ഞാൻ|നിങ്ങൾ|പറയൂ|നമസ്കാരം|നന്ദി|ഇല്ല|അതെ|വേണം|വളരെ)/u
      };
      const hasGrammar = hasIndicGrammar[scriptCode]?.test(t) || false;

      if (sttMeta) {
        if (
          indicTokens.length >= 3 ||
          (indicTokens.length >= 2 && acousticProb >= 0.6) ||
          (hasGrammar && acousticProb >= 0.55) ||
          (bestCount >= 10 && acousticProb >= 0.72)
        ) {
          return { lang: scriptCode, strength: 'strong', isBackchannel: false };
        }
        if (hasGrammar || (indicTokens.length >= 2 && acousticProb >= 0.55)) {
          return { lang: scriptCode, strength: 'moderate', isBackchannel: false };
        }
        if (acousticProb > 0 && acousticProb < 0.55) {
          return { lang: scriptCode, strength: 'weak_noise', isBackchannel: false };
        }
        return { lang: scriptCode, strength: 'weak', isBackchannel: false };
      }
      if (indicTokens.length >= 2 || hasGrammar || bestCount >= 6) {
        return { lang: scriptCode, strength: 'strong', isBackchannel: false };
      }
      return { lang: scriptCode, strength: 'weak', isBackchannel: false };
    }
  }

  // Global non-Latin scripts (check Japanese Kana + Kanji before pure Chinese)
  const kanaCount = (t.match(GLOBAL_SCRIPT_RANGES.ja) || []).length;
  const kanjiCount = (t.match(GLOBAL_SCRIPT_RANGES.zh) || []).length;
  if (kanaCount >= 1 && kanaCount + kanjiCount >= 2) {
    return { lang: 'ja', strength: kanaCount + kanjiCount >= 4 ? 'strong' : 'moderate', isBackchannel: false };
  }
  const arCount = (t.match(GLOBAL_SCRIPT_RANGES.ar) || []).length;
  if (arCount >= 2) {
    return { lang: 'ar', strength: arCount >= 4 ? 'strong' : 'moderate', isBackchannel: false };
  }
  const koCount = (t.match(GLOBAL_SCRIPT_RANGES.ko) || []).length;
  if (koCount >= 2) {
    return { lang: 'ko', strength: koCount >= 4 ? 'strong' : 'moderate', isBackchannel: false };
  }
  if (kanjiCount >= 2) {
    const cjkLang = fallbackLang === 'ja' ? 'ja' : 'zh';
    return { lang: cjkLang, strength: kanjiCount >= 4 ? 'strong' : 'moderate', isBackchannel: false };
  }

  // 4. Unambiguous Romanized Indic vocabulary & multi-word phrases
  const tenglishMatches =
    lower.match(
      /\b(nuvvu|nenu|naaku|naku|neeku|meeru|manam|manaki|maaku|maku|meeku|unnav|unna|unnaru|unnava|unnanu|unnam|unnara|unnadhi|undhi|undi|vundi|vundhi|undali|vundali|unnayi|unte|vunte|enti|yenti|emiti|yemiti|emaina|yemaina|emundi|emledu|inkenti|inkem|inka|cheppu|cheppandi|cheppava|cheppaledu|cheppaku|cheppakandi|cheppali|cheyi|cheyyi|chyi|cheyandi|cheyyandi|cheyyali|cheyali|cheyachu|cheyyachu|cheptha|chepthava|chepthunna|chesava|chesaru|chesanu|chesara|chesthe|cheste|cheddam|chesthunnav|chestunnav|chesthunna|chestunna|chesthunnam|chestunnaru|thinnava|tinnava|tinnav|thinnav|thinnanu|tinnanu|thinnara|tinnara|bagunnava|bagunnav|bagunnara|bagunnanu|bagundi|bagundhi|baagunnava|baagunnav|baagunnara|baagunnanu|baagundi|baagundhi|kavali|kaavali|kavalante|vaddu|vaddhu|ledu|ledhu|enduku|yenduku|endukante|ekkada|yekkada|ekkadiki|eppudu|yeppudu|eppudaina|evaru|yevaru|evarandi|entha|yentha|enta|aagu|ayindi|ayyindi|avuthundi|avutundi|avthundi|avvali|avali|avakunda|avvakunda|avkunda|ikkada|akkada|ikkadiki|akkadiki|gurinchi|ippudu|ippude|appudu|sare|sarele|sarigga|avuna|avunu|aunu|ayyo|kadha|kada|chudu|chudandi|chuddam|chusanu|chusava|chusaru|chusthunna|chustunna|chupinchu|chupinchandi|vinu|vinandi|vintunna|vinnava|vinnanu|telusa|teliyadu|thelusa|theliyadu|matladu|matladandi|matladaku|matladakandi|matladukundam|eroju|repu|ninna|konchem|chala|manchi|manchidi|parledu|parvaledu|thappakunda|tappakunda|antha|intha|vishayam|vishesham|visheshalu|sangathi|sangatulu|sahayam|bhojanam|neellu|kuda|kaani|aithe|ayithe|lekapothe|kaakapothe|kakapothe|vachindi|ochindi|vachava|vacharu|vastava|vasthundi|vastundi|osthundi|ostundi|vasthe|raadu|radu|vellali|vellanu|vellava|vellaru|vastunna|vasthunna|vasthunnava|vastunnava|velthunna|veltunna|velthundi|veltundi|antunna|kaadu|kadu|podam|veldam|inkoka|anduke|andukani|malli|nijama|nijame|namaskaram|ivvu|evu|ivvandi|teesko|teeskondi|theesko|theeskondi|santosham|kashtam|ishtam|indulo|andulo|vere|kosam|tarvata|tharvatha|mundu|ekkuva|takkuva|ardham|artham|pettu|pettandi|rayi|rayandi|marchu|marchandi|nundi|nunchi)\b/g
    ) || [];
  const tenglishPhrases =
    lower.match(
      /\b(?:em\s+(?:undi|undhi|ledu|ledhu|ayindi|ayyindi|chesthunnav|chestunnav|chesthunna|chestunna|cheyali|cheyyali|kavali|kaavali|sangathi|vishesham|visheshalu|le|ra|andi|cheppu|cheppandi|jarigindi|untundi|avuthundi|avutundi)|ela\s+(?:unnav|unnaru|unnava|undi|undhi|ayindi|ayyindi|cheyali|cheyyali|cheppu|cheppandi|vundhi|vundi|cheppali|veldam|vellali)|(?:adi|idi|mari|oka)\s+(?:kuda|kaadu|kadu|bagundi|baagundi|manchidi|ledu|undi|undhi|enti|emiti|cheppu|cheppandi)|(?:telugu|english|chat|live\s+mode)\s+lo\s+(?:start|continue|cheppu|cheyi|cheyyi|chyi|undi|avvali|avali))\b/g
    ) || [];
  const teTotalHits = tenglishMatches.length + tenglishPhrases.length;
  if (teTotalHits >= 1 && !(isStrongEnglishSentence && teTotalHits === 1 && tenglishPhrases.length === 0)) {
    if (
      (hasPrevLang && fallbackLang === 'te') ||
      (!isVoiceInput && (teTotalHits >= 2 || tenglishPhrases.length >= 1 || englishWordMatches.length <= 2)) ||
      (isVoiceInput && (teTotalHits >= 2 || tenglishPhrases.length >= 1 || englishWordMatches.length <= 1))
    ) {
      return { lang: 'te', strength: 'strong', isBackchannel: false };
    }
    return { lang: 'te', strength: 'moderate', isBackchannel: false };
  }

  const hinglishMatches =
    lower.match(
      /\b(kaise|kaisa|kaisi|kyun|kyon|batao|bataiye|theek|thik|nahi|nahin|haan|hanji|accha|achha|bahot|bahut|yaar|thakan|samajh|mujhe|tumhe|aapka|aapko|mera|meri|mere|humara|hamara|chahiye|kahan|kaha|kya|karo|kijiye|karna|hoga|raha|rahi|rahe|bhai|dost|zindagi|waqt|samay|aaj|shukriya|dhanyavad|maaf|zaroor|bilkul|sach|jhooth|kuch)\b/g
    ) || [];
  if (hinglishMatches.length >= 1 && !(isStrongEnglishSentence && hinglishMatches.length === 1)) {
    if (
      (hasPrevLang && fallbackLang === 'hi') ||
      (!isVoiceInput && hinglishMatches.length >= 2) ||
      (hinglishMatches.length >= 2 && englishWordMatches.length <= 1)
    ) {
      return { lang: 'hi', strength: 'strong', isBackchannel: false };
    }
    return { lang: 'hi', strength: 'moderate', isBackchannel: false };
  }

  const tanglishMatches =
    lower.match(
      /\b(eppadi|epdi|irukinga|irukken|irukku|iruka|vanakkam|sollunga|sollu|enna|ennanga|romba|nandri|pannunga|pannu|panna|vaanga|ponga|theriyum|theriyadu|theriyadhu|nalla|inga|anga|eppothu|eppo|edhuku|yaaru)\b/g
    ) || [];
  if (tanglishMatches.length >= 1 && !(isStrongEnglishSentence && tanglishMatches.length === 1)) {
    return {
      lang: 'ta',
      strength:
        (hasPrevLang && fallbackLang === 'ta') || tanglishMatches.length >= 2 || (!isVoiceInput && englishWordMatches.length <= 1)
          ? 'strong'
          : 'moderate',
      isBackchannel: false
    };
  }

  const kanglishMatches =
    lower.match(
      /\b(hegiddira|hegidiya|chennagiddini|chennagide|yaake|elli|yavaga|maadi|helu|heli|gottilla|gottu|banni|hogi|dhanyavada)\b/g
    ) || [];
  if (kanglishMatches.length >= 1 && !(isStrongEnglishSentence && kanglishMatches.length === 1)) {
    return {
      lang: 'kn',
      strength: (hasPrevLang && fallbackLang === 'kn') || kanglishMatches.length >= 2 ? 'strong' : 'moderate',
      isBackchannel: false
    };
  }

  const manglishMatches =
    lower.match(
      /\b(sukhamaano|sukhamano|engane|enthokke|njan|ningal|ariyaam|ariyilla|parayu|parayoo|cheyyu|cheyyoo|nanni)\b/g
    ) || [];
  if (manglishMatches.length >= 1 && !(isStrongEnglishSentence && manglishMatches.length === 1)) {
    return {
      lang: 'ml',
      strength: (hasPrevLang && fallbackLang === 'ml') || manglishMatches.length >= 2 ? 'strong' : 'moderate',
      isBackchannel: false
    };
  }

  // 5. Common global Latin languages (single casual loanword ignored in strong English sentences)
  const esMatches =
    lower.match(
      /\b(hola|gracias|buenos|buenas|como estas|cómo estás|por favor|que tal|qué tal|donde|dónde|español|espanol|hablar|quiero|necesito|amigo|muy bien)\b/g
    ) || [];
  if (esMatches.length >= 1 && !(isStrongEnglishSentence && esMatches.length === 1)) {
    return {
      lang: 'es',
      strength: (hasPrevLang && fallbackLang === 'es') || esMatches.length >= 2 ? 'strong' : 'moderate',
      isBackchannel: false
    };
  }
  const frMatches =
    lower.match(
      /\b(bonjour|bonsoir|merci|comment ca va|comment ça va|salut|s'il vous plait|s'il vous plaît|pourquoi|aujourd'hui|français|francais|parler|très bien|tres bien)\b/g
    ) || [];
  if (frMatches.length >= 1 && !(isStrongEnglishSentence && frMatches.length === 1)) {
    return {
      lang: 'fr',
      strength: (hasPrevLang && fallbackLang === 'fr') || frMatches.length >= 2 ? 'strong' : 'moderate',
      isBackchannel: false
    };
  }
  const deMatches =
    lower.match(/\b(hallo|danke|guten|wie geht|bitte|warum|heute|deutsch|sprechen|sehr gut)\b/g) || [];
  if (deMatches.length >= 1 && !(isStrongEnglishSentence && deMatches.length === 1)) {
    return {
      lang: 'de',
      strength: (hasPrevLang && fallbackLang === 'de') || deMatches.length >= 2 ? 'strong' : 'moderate',
      isBackchannel: false
    };
  }

  // 6. Standard English evaluation (respect high-confidence Indic STT on mixed short voice turns)
  if (englishWordMatches.length >= 1) {
    if (isVoiceInput && INDIC_LANGS.includes(acousticCode) && acousticProb >= 0.8 && !isStrongEnglishSentence) {
      return {
        lang: acousticCode,
        strength: acousticProb >= 0.88 ? 'strong' : 'moderate',
        isBackchannel: false
      };
    }
    if (hasPrevLang && fallbackLang === 'en') {
      return { lang: 'en', strength: 'strong', isBackchannel: false };
    }
    if (!hasPrevLang) {
      if (isStrongEnglishSentence || (!isVoiceInput && englishWordMatches.length >= 2)) {
        return { lang: 'en', strength: 'strong', isBackchannel: false };
      }
      if (
        englishWordMatches.length >= 2 &&
        (!sttMeta || !acousticCode || acousticCode === 'en' || acousticProb < 0.72)
      ) {
        return { lang: 'en', strength: 'strong', isBackchannel: false };
      }
      if (latinWords.length >= 2) {
        return { lang: 'en', strength: 'moderate', isBackchannel: false };
      }
      return { lang: 'en', strength: 'weak', isBackchannel: false };
    }
    if (
      isStrongEnglishSentence &&
      (!sttMeta || !acousticCode || acousticCode === 'en' || acousticProb < 0.75)
    ) {
      return { lang: 'en', strength: 'strong', isBackchannel: false };
    }
    if (englishWordMatches.length >= 3 || (latinWords.length >= 4 && englishGrammarMatches.length >= 2)) {
      return { lang: 'en', strength: 'moderate', isBackchannel: false };
    }
    return { lang: 'en', strength: 'weak', isBackchannel: false };
  }

  // 7. Fallback for unrecognized Latin / acoustic STT LID
  if (/^[a-zA-Z0-9\s.,!?'"~@#$%^&*()_\-+=/<>:;]+$/.test(t)) {
    if (isVoiceInput && hasPrevLang && fallbackLang !== 'en') {
      if (
        INDIC_LANGS.includes(acousticCode) &&
        acousticCode !== fallbackLang &&
        acousticProb >= 0.9 &&
        latinWords.length >= 3
      ) {
        return { lang: acousticCode, strength: 'moderate', isBackchannel: false };
      }
      return { lang: fallbackLang, strength: 'neutral', isBackchannel: false };
    }
    if (
      INDIC_LANGS.includes(acousticCode) &&
      acousticProb >= (isVoiceInput ? 0.88 : 0.85) &&
      latinWords.length >= 2
    ) {
      return { lang: acousticCode, strength: isVoiceInput ? 'moderate' : 'strong', isBackchannel: false };
    }
    // Fresh text chat with 2+ pure Latin words (e.g., "Quantum entanglement") defaults to English lock
    if (!isVoiceInput && !hasPrevLang && latinWords.length >= 2) {
      return { lang: 'en', strength: 'moderate', isBackchannel: false };
    }
    return { lang: fallbackLang, strength: isVoiceInput ? 'weak' : 'neutral', isBackchannel: false };
  }

  return { lang: fallbackLang, strength: 'neutral', isBackchannel: false };
}

export function detectLanguage(
  text,
  isVoiceInput = false,
  sttMeta = null,
  prevLang = 'en',
  lastLiveTurnLang = null,
  liveLangMode = 'auto'
) {
  const effectivePrevLang = isVoiceInput && !lastLiveTurnLang ? null : prevLang;
  const sig = analyzeLanguageSignal(text, isVoiceInput, sttMeta, effectivePrevLang, liveLangMode);

  // 1. Explicit language switch (or forced liveLangMode 'te'/'en') always wins
  if (sig.strength === 'explicit') {
    return sig.lang;
  }

  // 2. Sticky session lock: once locked, never drift to another language
  if (lastLiveTurnLang) {
    return lastLiveTurnLang;
  }

  // 3. Live Mode first turn
  if (isVoiceInput) {
    if (sig.strength === 'strong' || sig.strength === 'moderate') {
      return sig.lang;
    }
    return prevLang || 'en';
  }

  // 4. Text Chat fallback when caller does not track lastLiveTurnLang
  if (prevLang && prevLang !== 'en') {
    return prevLang;
  }

  if (!prevLang) {
    return sig.strength === 'neutral' || sig.strength === 'weak' || sig.strength === 'weak_noise'
      ? 'en'
      : sig.lang;
  }

  if (sig.strength === 'strong') {
    return sig.lang;
  }

  return 'en';
}

export function updateSessionLanguage(
  text,
  isVoiceInput = false,
  sttMeta = null,
  currentSessionLang = null,
  liveLangMode = 'auto'
) {
  // Pass currentSessionLang directly (null when unlocked) so Turn 1 evaluates cleanly
  const sig = analyzeLanguageSignal(text, isVoiceInput, sttMeta, currentSessionLang, liveLangMode);

  if (sig.strength === 'explicit') {
    return {
      lang: sig.lang,
      sessionLang: sig.lang,
      strength: sig.strength,
      isBackchannel: false,
      switched: sig.lang !== currentSessionLang
    };
  }

  if (currentSessionLang) {
    return {
      lang: currentSessionLang,
      sessionLang: currentSessionLang,
      strength: sig.strength,
      isBackchannel: sig.isBackchannel,
      switched: false
    };
  }

  // Unlocked Turn 1: do not lock on greetings/fillers ("Hi", "Hello", "Ok") or weak noise
  if (
    sig.isBackchannel ||
    sig.strength === 'neutral' ||
    sig.strength === 'weak' ||
    sig.strength === 'weak_noise'
  ) {
    return {
      lang: 'en',
      sessionLang: null,
      strength: sig.strength,
      isBackchannel: sig.isBackchannel,
      switched: false
    };
  }

  return {
    lang: sig.lang,
    sessionLang: sig.lang,
    strength: sig.strength,
    isBackchannel: false,
    switched: true
  };
}

export function getLangDirective(lang, mode = 'chat') {
  const isLive = mode === 'live';
  const liveMap = {
    en: 'Reply 100% in natural, fluent spoken Indian English. Do not switch to another language unless explicitly asked.',
    hi: 'Reply in natural conversational spoken Hindi (Devanagari script) with zero markdown.',
    mr: 'Reply in natural conversational spoken Marathi (Devanagari script) with zero markdown.',
    ta: 'Reply in natural conversational spoken Tamil with zero markdown.',
    ml: 'Reply in natural conversational spoken Malayalam with zero markdown.',
    kn: 'Reply in natural conversational spoken Kannada with zero markdown.',
    bn: 'Reply in natural conversational spoken Bengali with zero markdown.',
    gu: 'Reply in natural conversational spoken Gujarati with zero markdown.',
    pa: 'Reply in natural conversational spoken Punjabi with zero markdown.',
    or: 'Reply in natural conversational spoken Odia with zero markdown.',
    te: 'Reply strictly in fluent everyday spoken Telugu script (తెలుగు లిపి) ONLY, writing modern English loanwords in clean Telugu script with zero Latin characters. Never switch languages unless explicitly asked.',
    es: 'Reply in natural conversational spoken Spanish.',
    fr: 'Reply in natural conversational spoken French.',
    de: 'Reply in natural conversational spoken German.',
    ar: 'Reply in natural conversational spoken Arabic.',
    ja: 'Reply in natural conversational spoken Japanese.',
    ko: 'Reply in natural conversational spoken Korean.',
    zh: 'Reply in natural conversational spoken Chinese.'
  };
  const chatMap = {
    en: 'Reply 100% in natural, fluent English. Do not switch to another language unless explicitly asked.',
    hi: 'Reply in natural conversational Hindi (Devanagari script). Do not switch languages unless explicitly asked.',
    mr: 'Reply in natural conversational Marathi (Devanagari script).',
    ta: 'Reply in natural conversational Tamil.',
    ml: 'Reply in natural conversational Malayalam.',
    kn: 'Reply in natural conversational Kannada.',
    bn: 'Reply in natural conversational Bengali.',
    gu: 'Reply in natural conversational Gujarati.',
    pa: 'Reply in natural conversational Punjabi.',
    or: 'Reply in natural conversational Odia.',
    te: 'Reply in fluent, natural everyday Telugu (తెలుగు లిపి) unless the user explicitly asks for Tenglish/Roman script. Do not switch to another language unless explicitly asked.',
    es: 'Reply in natural conversational Spanish.',
    fr: 'Reply in natural conversational French.',
    de: 'Reply in natural conversational German.',
    ar: 'Reply in natural conversational Arabic.',
    ja: 'Reply in natural conversational Japanese.',
    ko: 'Reply in natural conversational Korean.',
    zh: 'Reply in natural conversational Chinese.'
  };
  const activeMap = isLive ? liveMap : chatMap;
  const fallback = isLive
    ? "Reply naturally in crisp spoken sentences matching the exact language of the user's latest message."
    : "Reply naturally in the exact language of the user's latest message.";
  return 'CRITICAL LANGUAGE DIRECTIVE: ' + (activeMap[lang] || fallback);
}

export function isLiveReplyLanguageMismatch(replyText, targetLang) {
  const raw = String(replyText || '').trim();
  if (!raw || !targetLang) return false;

  // Strip fenced/inline code so technical explanations don't trigger false English drift
  const t = raw.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]+`/g, ' ').trim();
  if (!t) return false;

  const latinWords = t.match(/[a-zA-Z]+/g) || [];
  const latinChars = (t.match(/[a-zA-Z]/g) || []).length;
  const allNonLatinCount = (t.match(NON_LATIN_CHAR_REGEX) || []).length;

  const scriptRegexMap = {
    ...INDIC_SCRIPT_RANGES,
    mr: /[\u0900-\u097F]/g,
    ...GLOBAL_SCRIPT_RANGES,
    ja: /[\u3040-\u30FF\u4E00-\u9FFF]/g
  };

  if (scriptRegexMap[targetLang]) {
    const targetCount = (t.match(scriptRegexMap[targetLang]) || []).length;
    const otherNonLatinCount = Math.max(0, allNonLatinCount - targetCount);

    if (targetCount === 0) {
      return latinWords.length >= 2 || otherNonLatinCount >= 2;
    }
    if (otherNonLatinCount >= 6 && otherNonLatinCount > targetCount * 2) {
      return true;
    }
    if (latinWords.length >= 12 && targetCount < latinChars * 0.2) {
      return true;
    }
    return false;
  }

  if (targetLang === 'en') {
    return (
      (allNonLatinCount >= 2 && latinWords.length === 0) ||
      (allNonLatinCount >= 4 && latinWords.length < 4) ||
      allNonLatinCount > latinWords.length * 3
    );
  }

  return false;
}

export function resolveTtsVoice(txt, hintLang) {
  const safeTxt = String(txt || '');
  const base = hintLang || 'en';
  const combinedRanges = { ...INDIC_SCRIPT_RANGES, ...GLOBAL_SCRIPT_RANGES };

  const kanaCount = (safeTxt.match(GLOBAL_SCRIPT_RANGES.ja) || []).length;
  const kanjiCount = (safeTxt.match(GLOBAL_SCRIPT_RANGES.zh) || []).length;

  let best = null;
  let bestN = 0;
  for (const [c, re] of Object.entries(combinedRanges)) {
    const n = (safeTxt.match(re) || []).length;
    if (n > bestN) {
      bestN = n;
      best = c;
    }
  }

  // Japanese text with Kana + Kanji should route to 'ja', not 'zh'
  if (kanaCount >= 1 && kanaCount + kanjiCount >= bestN) {
    best = 'ja';
    bestN = kanaCount + kanjiCount;
  }

  const latinChars = (safeTxt.match(/[a-zA-Z]/g) || []).length;
  const latinWords = safeTxt.match(/[a-zA-Z]+/g) || [];
  const nonLatinTokens = safeTxt.split(/\s+/).filter((tok) => NON_LATIN_TOKEN_TEST.test(tok));

  let lang = base;
  let resolvedBest = best;
  if (best === 'hi' && base === 'mr') resolvedBest = 'mr';
  else if (best === 'zh' && base === 'ja') resolvedBest = 'ja';

  if (bestN >= 2) {
    const matchesBase = resolvedBest === base;
    const isNoSpaceScript = ['ja', 'zh'].includes(resolvedBest);
    const dominatesEnough =
      latinWords.length < 3 ||
      (nonLatinTokens.length >= 2 && bestN >= latinChars * 0.25) ||
      (isNoSpaceScript && bestN >= 4 && bestN >= latinChars * 0.4);

    if (matchesBase || dominatesEnough) {
      lang = resolvedBest;
    }
  } else if (bestN === 0 && latinWords.length >= 2 && INDIC_LANGS.includes(base)) {
    lang = 'en';
  } else if (GLOBAL_LANGS.includes(base) && bestN === 0) {
    lang = base;
  }

  const regional = REGIONAL_TTS_LANGS.includes(lang);
  const useEl = GLOBAL_LANGS.includes(lang);
  // Telugu uses bulbul:v3 ('kavitha') because bulbul:v4-flash stretches final Telugu vowels
  const useV3 = regional || lang === 'te';
  const speaker = (regional || lang === 'te')
    ? 'kavitha'
    : lang === 'hi'
      ? 'kavya_hi_conversational'
      : 'simran_en_conversation';

  const targetLang = LANG_BCP47_MAP[lang] || 'en-IN';

  return {
    lang,
    targetLang,
    target_language_code: targetLang,
    speech_locale: targetLang,
    model: useV3 ? 'bulbul:v3' : 'bulbul:v4-flash',
    speaker,
    speech_sample_rate: 24000,
    enable_preprocessing: true,
    output_audio_codec: 'mp3',
    useEl
  };
}