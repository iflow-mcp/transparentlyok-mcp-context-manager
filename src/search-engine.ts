import { Symbol, FileIndex } from './indexer.js';

/**
 * Advanced search engine with BM25 ranking, fuzzy matching, phrase boosting,
 * trigram similarity, and intelligent tokenization.
 */

export interface SearchMatch {
  symbol: Symbol;
  score: number;
  matchReason: string[];
  highlights: string[];
}

export interface SearchOptions {
  maxResults?: number;
  fuzzyThreshold?: number;
  includeCodeBodies?: boolean;
  includeComments?: boolean;
  boostExactMatches?: boolean;
}

export class CodeSearchEngine {
  private static readonly BM25_K1 = 1.5;
  private static readonly BM25_B = 0.75;

  /**
   * Tokenize text intelligently:
   * - camelCase: "getUserData" → ["get", "user", "data"]
   * - snake_case / kebab-case: "get_user-data" → ["get", "user", "data"]
   * - dots / slashes: "user.service.ts" → ["user", "service", "ts"]
   * - preserves numbers in identifiers: "encode64" → ["encode", "64"]
   */
  static tokenize(text: string): string[] {
    if (!text) return [];

    const tokens = text
      .replace(/([a-z])([A-Z])/g, '$1 $2')           // camelCase
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')      // HTTPServer → HTTP Server
      .replace(/([a-zA-Z])(\d)/g, '$1 $2')             // encode64 → encode 64
      .replace(/(\d)([a-zA-Z])/g, '$1 $2')             // 64bit → 64 bit
      .replace(/[_\-./\\@#$%^&*()\[\]{}<>|]/g, ' ')   // separators
      .toLowerCase()
      .split(/\s+/)
      .filter(t => t.length > 1);

    const stopwords = new Set([
      'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to',
      'for', 'of', 'with', 'by', 'from', 'as', 'is', 'was', 'are', 'be',
      'it', 'its', 'this', 'that', 'are', 'has', 'had', 'not', 'no',
    ]);

    return tokens.filter(t => !stopwords.has(t));
  }

  /**
   * Levenshtein distance using optimized O(min(m,n)) space
   */
  static levenshteinDistance(a: string, b: string): number {
    if (a === b) return 0;
    if (a.length === 0) return b.length;
    if (b.length === 0) return a.length;

    // Ensure 'a' is the shorter string for space efficiency
    if (a.length > b.length) [a, b] = [b, a];

    const m = a.length;
    const n = b.length;
    let prev = Array.from({ length: m + 1 }, (_, i) => i);
    let curr = new Array<number>(m + 1);

    for (let j = 1; j <= n; j++) {
      curr[0] = j;
      for (let i = 1; i <= m; i++) {
        curr[i] = a[i - 1] === b[j - 1]
          ? prev[i - 1]
          : 1 + Math.min(prev[i - 1], prev[i], curr[i - 1]);
      }
      [prev, curr] = [curr, prev];
    }

    return prev[m];
  }

  static isFuzzyMatch(query: string, target: string, threshold = 0.7): boolean {
    if (!query || !target) return false;
    const q = query.toLowerCase();
    const t = target.toLowerCase();
    const dist = this.levenshteinDistance(q, t);
    const similarity = 1 - dist / Math.max(q.length, t.length);
    return similarity >= threshold;
  }

  /**
   * Generate character trigrams for a string.
   * "hello" → {"hel", "ell", "llo"}
   */
  static trigrams(text: string): Set<string> {
    const t = text.toLowerCase();
    const result = new Set<string>();
    for (let i = 0; i <= t.length - 3; i++) result.add(t.slice(i, i + 3));
    return result;
  }

  static trigramSimilarity(a: string, b: string): number {
    if (a.length < 3 || b.length < 3) return a.toLowerCase() === b.toLowerCase() ? 1 : 0;
    const ta = this.trigrams(a);
    const tb = this.trigrams(b);
    let intersection = 0;
    for (const gram of ta) if (tb.has(gram)) intersection++;
    return (2 * intersection) / (ta.size + tb.size);
  }

  /**
   * Expand query with common programming abbreviations
   */
  static expandQuery(query: string): string[] {
    const expansions: Record<string, string[]> = {
      'auth': ['auth', 'authenticate', 'authentication', 'authorize', 'authorization'],
      'config': ['config', 'configuration', 'configure', 'settings', 'options', 'prefs'],
      'init': ['init', 'initialize', 'initialization', 'setup', 'bootstrap', 'start'],
      'db': ['db', 'database', 'datastore', 'storage'],
      'repo': ['repo', 'repository', 'store', 'dao'],
      'func': ['func', 'function', 'fn', 'method'],
      'proc': ['proc', 'process', 'procedure', 'handler'],
      'util': ['util', 'utility', 'utilities', 'helper', 'helpers', 'tools'],
      'mgr': ['mgr', 'manager'],
      'ctrl': ['ctrl', 'controller', 'control'],
      'svc': ['svc', 'service', 'srv'],
      'req': ['req', 'request', 'query'],
      'res': ['res', 'response', 'result', 'reply'],
      'err': ['err', 'error', 'exception', 'fault'],
      'msg': ['msg', 'message', 'notification', 'event'],
      'val': ['val', 'value', 'validate', 'validation', 'validator'],
      'temp': ['temp', 'temporary', 'template', 'tpl'],
      'str': ['str', 'string', 'text'],
      'num': ['num', 'number', 'numeric', 'int', 'integer', 'float'],
      'bool': ['bool', 'boolean', 'flag'],
      'obj': ['obj', 'object', 'entity', 'model'],
      'arr': ['arr', 'array', 'list', 'collection', 'items'],
      'idx': ['idx', 'index'],
      'max': ['max', 'maximum', 'limit', 'cap'],
      'min': ['min', 'minimum', 'floor'],
      'conn': ['conn', 'connection', 'socket', 'link'],
      'ctx': ['ctx', 'context', 'scope'],
      'fmt': ['fmt', 'format', 'formatter', 'serializer'],
      'parse': ['parse', 'parser', 'deserialize', 'decode'],
      'gen': ['gen', 'generate', 'generator', 'builder', 'factory'],
      'cache': ['cache', 'store', 'memo', 'memoize', 'buffer'],
      'log': ['log', 'logger', 'logging', 'debug', 'trace'],
      'test': ['test', 'spec', 'suite', 'assert', 'expect', 'check'],
      'api': ['api', 'endpoint', 'route', 'handler', 'controller'],
      'http': ['http', 'request', 'response', 'server', 'client'],
      'io': ['io', 'input', 'output', 'read', 'write', 'stream'],
      'chan': ['chan', 'channel', 'queue', 'pipe', 'stream'],
      'async': ['async', 'await', 'promise', 'future', 'concurrent'],
      'cmd': ['cmd', 'command', 'action', 'operation'],
      'evt': ['evt', 'event', 'listener', 'handler', 'subscriber'],
      'pkg': ['pkg', 'package', 'module', 'lib'],
      'usr': ['usr', 'user', 'account', 'profile', 'member'],
    };

    const lower = query.toLowerCase();
    return expansions[lower] || [query];
  }

  /**
   * BM25 scoring — higher = more relevant
   */
  static calculateBM25Score(
    queryTokens: string[],
    documentTokens: string[],
    avgDocLength: number,
    totalDocs: number,
    docsWithTerm: Map<string, number>
  ): number {
    const docLength = documentTokens.length;
    // Build term freq map for this document
    const tfMap = new Map<string, number>();
    for (const t of documentTokens) tfMap.set(t, (tfMap.get(t) || 0) + 1);

    let score = 0;
    for (const queryToken of queryTokens) {
      const tf = tfMap.get(queryToken) || 0;
      if (tf === 0) continue;

      const docsContaining = docsWithTerm.get(queryToken) || 1;
      const idf = Math.log((totalDocs - docsContaining + 0.5) / (docsContaining + 0.5) + 1);
      const norm = this.BM25_K1 * (1 - this.BM25_B + this.BM25_B * docLength / avgDocLength);
      score += idf * tf * (this.BM25_K1 + 1) / (tf + norm);
    }

    return score;
  }

  /**
   * Check if query tokens appear as a consecutive sequence in tokens array
   */
  static hasConsecutiveTokens(queryTokens: string[], documentTokens: string[]): boolean {
    if (queryTokens.length < 2) return false;
    for (let i = 0; i <= documentTokens.length - queryTokens.length; i++) {
      let match = true;
      for (let j = 0; j < queryTokens.length; j++) {
        if (documentTokens[i + j] !== queryTokens[j]) { match = false; break; }
      }
      if (match) return true;
    }
    return false;
  }

  /**
   * Multi-strategy search combining exact, fuzzy, BM25, trigram, and phrase matching.
   */
  static search(
    query: string,
    allSymbols: Symbol[],
    files: FileIndex[],
    options: SearchOptions = {}
  ): SearchMatch[] {
    const {
      maxResults = 20,
      fuzzyThreshold = 0.7,
      includeCodeBodies = true,
      includeComments = true,
    } = options;

    const queryTokens = this.tokenize(query);
    const expandedTokens = new Set<string>();
    for (const token of queryTokens) {
      this.expandQuery(token).forEach(e => expandedTokens.add(e));
    }
    const queryLower = query.toLowerCase();

    // Build IDF data for BM25
    const termDocFreq = new Map<string, number>();
    let totalTokenCount = 0;

    for (const symbol of allSymbols) {
      const symbolTokens = this.tokenize(symbol.name);
      const uniqueTokens = new Set(symbolTokens);
      for (const token of uniqueTokens) termDocFreq.set(token, (termDocFreq.get(token) || 0) + 1);
      totalTokenCount += symbolTokens.length;
    }
    const avgDocLength = allSymbols.length > 0 ? totalTokenCount / allSymbols.length : 1;

    const matches: SearchMatch[] = [];

    for (const symbol of allSymbols) {
      let score = 0;
      const matchReasons: string[] = [];
      const highlights: string[] = [];
      const symbolNameLower = symbol.name.toLowerCase();
      const symbolTokens = this.tokenize(symbol.name);

      // ── Name Matching ────────────────────────────────────────────────────────

      // 1. Exact name match
      if (symbolNameLower === queryLower) {
        score += 1000;
        matchReasons.push('exact name match');
        highlights.push(symbol.name);
      }

      // 2. Starts with query
      else if (symbolNameLower.startsWith(queryLower)) {
        score += 600;
        matchReasons.push('name starts with query');
        highlights.push(symbol.name);
      }

      // 3. Contains query as substring
      else if (symbolNameLower.includes(queryLower)) {
        score += 350;
        matchReasons.push('name contains query');
        highlights.push(symbol.name);
      }

      // 4. Trigram name similarity (better than pure fuzzy for longer names)
      const trigramSim = this.trigramSimilarity(query, symbol.name);
      if (trigramSim >= 0.5) {
        score += trigramSim * 300;
        matchReasons.push(`trigram name similarity: ${(trigramSim * 100).toFixed(0)}%`);
        highlights.push(symbol.name);
      }

      // 5. Fuzzy match on full name
      if (score < 300 && this.isFuzzyMatch(query, symbol.name, fuzzyThreshold)) {
        score += 200;
        matchReasons.push('fuzzy name match');
        highlights.push(symbol.name);
      }

      // 6. BM25 on tokenized name
      const bm25Score = this.calculateBM25Score(
        queryTokens, symbolTokens, avgDocLength, allSymbols.length, termDocFreq
      );
      if (bm25Score > 0) {
        score += bm25Score * 60;
        matchReasons.push(`BM25: ${bm25Score.toFixed(2)}`);
      }

      // 7. Phrase bonus — consecutive query tokens in name tokens
      if (this.hasConsecutiveTokens(queryTokens, symbolTokens)) {
        score += 150;
        matchReasons.push('phrase match in name');
      }

      // 8. Expanded query tokens
      for (const token of expandedTokens) {
        if (symbolTokens.some(st => st === token || this.isFuzzyMatch(token, st, 0.85))) {
          score += 30;
          matchReasons.push(`expanded token: "${token}"`);
        }
      }

      // ── Code / Comment Search ─────────────────────────────────────────────────

      // 9. Code body search
      if (includeCodeBodies && symbol.code) {
        const codeTokens = this.tokenize(symbol.code);
        for (const queryToken of queryTokens) {
          const matchCount = codeTokens.filter(t => t === queryToken || this.isFuzzyMatch(queryToken, t, 0.88)).length;
          if (matchCount > 0) {
            score += Math.min(matchCount * 8, 60); // cap code body boost
            matchReasons.push(`"${queryToken}" ×${matchCount} in code`);
            // Extract a relevant highlight line
            for (const line of symbol.code.split('\n')) {
              if (line.toLowerCase().includes(queryToken)) {
                highlights.push(line.trim().substring(0, 120));
                break;
              }
            }
          }
        }

        // Phrase in code body
        if (this.hasConsecutiveTokens(queryTokens, codeTokens)) {
          score += 40;
          matchReasons.push('phrase match in code');
        }
      }

      // 10. Doc comment search
      if (includeComments && symbol.docComment) {
        const commentTokens = this.tokenize(symbol.docComment);
        for (const queryToken of queryTokens) {
          if (commentTokens.includes(queryToken)) {
            score += 20;
            matchReasons.push(`"${queryToken}" in doc`);
          }
        }
        const commentTrigramSim = this.trigramSimilarity(query, symbol.docComment.substring(0, 100));
        if (commentTrigramSim >= 0.3) {
          score += commentTrigramSim * 30;
        }
      }

      // 11. Type matching bonus
      if (queryLower.includes(symbol.type)) {
        score += 20;
        matchReasons.push(`type: ${symbol.type}`);
      }

      // 12. Signature matching
      if (symbol.signature) {
        const sigTokens = this.tokenize(symbol.signature);
        for (const queryToken of queryTokens) {
          if (sigTokens.includes(queryToken)) {
            score += 25;
            matchReasons.push(`"${queryToken}" in signature`);
          }
        }
      }

      if (score > 0) {
        matches.push({
          symbol,
          score,
          matchReason: matchReasons,
          highlights: highlights.length > 0 ? highlights : [symbol.name],
        });
      }
    }

    matches.sort((a, b) => b.score - a.score);
    return matches.slice(0, maxResults);
  }

  /**
   * Search for code patterns with context and ranking
   */
  static searchCodePatterns(
    pattern: string,
    files: FileIndex[],
    maxResults = 20
  ): Array<{
    filePath: string;
    line: number;
    matchedText: string;
    context: string;
    score: number;
  }> {
    const results: Array<{
      filePath: string; line: number;
      matchedText: string; context: string; score: number;
    }> = [];

    try {
      const regex = new RegExp(pattern, 'gi');
      const queryTokens = this.tokenize(pattern);

      for (const file of files) {
        const fullCode = file.content || file.symbols.map(s => s.code).join('\n\n');
        const lines = fullCode.split('\n');
        const lineMatches = new Map<number, string[]>();
        let match: RegExpExecArray | null;

        while ((match = regex.exec(fullCode)) !== null) {
          const lineNumber = fullCode.substring(0, match.index).split('\n').length;
          if (!lineMatches.has(lineNumber)) lineMatches.set(lineNumber, []);
          lineMatches.get(lineNumber)!.push(match[0]);
          // Prevent infinite loop on zero-length matches
          if (match.index === regex.lastIndex) regex.lastIndex++;
        }

        for (const [lineNumber, matchedTexts] of lineMatches.entries()) {
          if (results.length >= maxResults * 3) break; // gather more, sort later

          const contextStart = Math.max(0, lineNumber - 3);
          const contextEnd = Math.min(lines.length, lineNumber + 3);
          const context = lines.slice(contextStart, contextEnd)
            .map((line, idx) => {
              const actual = contextStart + idx + 1;
              return `${actual === lineNumber ? '> ' : '  '}${actual}: ${line}`;
            })
            .join('\n');

          let score = 100;
          const lineText = lines[lineNumber - 1] || '';

          // Boost for definition lines
          if (/\b(?:function|class|def |func |fn |interface|struct|enum)\b/.test(lineText)) score += 60;

          // Boost for multiple query tokens nearby
          const contextTokens = this.tokenize(context);
          score += queryTokens.filter(qt => contextTokens.includes(qt)).length * 12;

          // Boost for exported/public symbols
          if (/\b(?:export|public|pub|module\.exports)\b/.test(lineText)) score += 20;

          results.push({ filePath: file.path, line: lineNumber, matchedText: matchedTexts.join(', '), context, score });
        }
      }

      results.sort((a, b) => b.score - a.score);
      return results.slice(0, maxResults);
    } catch (error) {
      console.error('Pattern search error:', error);
      return [];
    }
  }

  /**
   * Find symbols similar to a given symbol using Jaccard + trigram similarity
   */
  static findSimilarSymbols(targetSymbol: Symbol, allSymbols: Symbol[], limit = 5): SearchMatch[] {
    const targetTokens = this.tokenize(targetSymbol.name + ' ' + (targetSymbol.code || ''));
    const targetSet = new Set(targetTokens);

    const matches: SearchMatch[] = [];

    for (const symbol of allSymbols) {
      if (symbol === targetSymbol || symbol.name === targetSymbol.name) continue;

      const symbolTokens = this.tokenize(symbol.name + ' ' + (symbol.code || ''));
      const symbolSet = new Set(symbolTokens);

      // Jaccard similarity
      let intersection = 0;
      for (const t of targetSet) if (symbolSet.has(t)) intersection++;
      const union = new Set([...targetSet, ...symbolSet]).size;
      const jaccard = union > 0 ? intersection / union : 0;

      // Trigram name similarity
      const nameSim = this.trigramSimilarity(targetSymbol.name, symbol.name);

      // Combined score
      const similarity = (jaccard * 0.7) + (nameSim * 0.3);

      if (similarity > 0.08) {
        matches.push({
          symbol,
          score: similarity * 100,
          matchReason: [`${(similarity * 100).toFixed(1)}% similar`],
          highlights: [symbol.name],
        });
      }
    }

    matches.sort((a, b) => b.score - a.score);
    return matches.slice(0, limit);
  }
}
