export interface SessionSearchItem {
  id: string;
  title: string;
  updated: number;
  directory: string;
  active: boolean;
}

export interface SessionSearchResult extends SessionSearchItem {
  score: number;
}

export interface SessionSearchIndex {
  docs: SearchDoc[];
}

interface SearchDoc {
  item: SessionSearchItem;
  titleNorm: string;
  titleTokens: string[];
  directoryNorm: string;
  directoryTokens: string[];
  order: number;
}

function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(norm: string): string[] {
  const words = norm.match(/[\p{L}\p{N}_]+/gu);
  if (!words) return [];
  return Array.from(new Set(words));
}

function maxTyposFor(term: string): number {
  const length = Array.from(term).length;
  if (length < 4) return 0;
  if (length < 7) return 1;
  return 2;
}

/** Optimal-string-alignment Damerau-Levenshtein distance, capped at max. */
export function boundedEditDistance(
  a: string,
  b: string,
  max: number,
): number {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;
  let prev2 = new Array<number>(lb + 1).fill(0);
  let prev = new Array<number>(lb + 1);
  let cur = new Array<number>(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    cur[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      let value = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (
        i > 1 &&
        j > 1 &&
        ca === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === b.charCodeAt(j - 1)
      ) {
        value = Math.min(value, prev2[j - 2] + 1);
      }
      cur[j] = value;
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > max) return max + 1;
    const recycle = prev2;
    prev2 = prev;
    prev = cur;
    cur = recycle;
  }
  return prev[lb];
}

function matchInField(
  term: string,
  norm: string,
  tokens: string[],
  base: number,
): number {
  if (!norm) return 0;
  const exact = norm.indexOf(term);
  if (exact >= 0) {
    const before = exact === 0 || !/[\p{L}\p{N}_]/u.test(norm[exact - 1]);
    const afterIndex = exact + term.length;
    const after =
      afterIndex >= norm.length ||
      !/[\p{L}\p{N}_]/u.test(norm[afterIndex]);
    const boundary = before && after;
    return base + (boundary ? 45 : 30) - Math.min(exact / 500, 4);
  }

  let best = 0;
  for (const token of tokens) {
    if (token.startsWith(term)) {
      best = Math.max(best, base + 20 + (term.length / token.length) * 6);
      if (token === term) break;
    }
  }
  if (best > 0) return best;

  for (const token of tokens) {
    if (token.length > term.length && token.includes(term)) {
      best = Math.max(best, base + 8 + (term.length / token.length) * 6);
    }
  }
  if (best > 0) return best;

  const maxTypos = maxTyposFor(term);
  if (maxTypos === 0) return 0;
  let bestDistance = maxTypos + 1;
  let bestToken = "";
  for (const token of tokens) {
    if (Math.abs(token.length - term.length) > maxTypos) continue;
    const distance = boundedEditDistance(term, token, maxTypos);
    if (distance > maxTypos) continue;
    if (
      distance < bestDistance ||
      (distance === bestDistance &&
        (bestToken === "" || token.length < bestToken.length))
    ) {
      bestDistance = distance;
      bestToken = token;
      if (distance === 0) break;
    }
  }
  if (bestDistance <= maxTypos && bestToken) {
    const similarity =
      1 - bestDistance / Math.max(term.length, bestToken.length);
    return base - 12 + similarity * 14;
  }
  return 0;
}

export function buildSessionSearchIndex(
  sessions: SessionSearchItem[],
): SessionSearchIndex {
  return {
    docs: sessions.map((item, order) => {
      const titleNorm = normalizeText(item.title);
      const directoryNorm = normalizeText(
        item.directory.replace(/[\\/]+/g, " "),
      );
      return {
        item,
        titleNorm,
        titleTokens: tokenize(titleNorm),
        directoryNorm,
        directoryTokens: tokenize(directoryNorm),
        order,
      };
    }),
  };
}

export function searchSessions(
  index: SessionSearchIndex,
  rawQuery: string,
  limit = 60,
): SessionSearchResult[] {
  const query = normalizeText(rawQuery);
  const terms = query.split(" ").filter(Boolean);

  if (terms.length === 0) {
    return index.docs
      .slice(0, limit)
      .map((doc) => ({ ...doc.item, score: 0 }));
  }

  const results: (SessionSearchResult & { order: number })[] = [];
  for (const doc of index.docs) {
    let score = 0;
    let matchedAll = true;
    for (const term of terms) {
      const titleScore = matchInField(
        term,
        doc.titleNorm,
        doc.titleTokens,
        100,
      );
      const directoryScore = matchInField(
        term,
        doc.directoryNorm,
        doc.directoryTokens,
        45,
      );
      const best = Math.max(titleScore, directoryScore);
      if (best <= 0) {
        matchedAll = false;
        break;
      }
      score += best;
    }
    if (!matchedAll) continue;
    if (doc.titleNorm.includes(query)) score += 60;
    else if (doc.directoryNorm.includes(query)) score += 25;
    results.push({ ...doc.item, score, order: doc.order });
  }

  results.sort(
    (a, b) =>
      b.score - a.score ||
      b.updated - a.updated ||
      a.order - b.order,
  );
  return results
    .slice(0, limit)
    .map(({ order: _order, ...result }) => result);
}
