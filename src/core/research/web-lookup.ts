/**
 * Web answers for everyone, without an API key: when a question in Your chat
 * needs current information, Cobble looks it up with free, keyless sources
 * (Wikipedia's search and page summaries, DuckDuckGo's instant answers) and
 * gives at most five short results with their links to its prompt.
 *
 * Only the words of the question are searched: no project names, file paths,
 * code, data or names of people. A slow or failing source never blocks the
 * reply; it just adds nothing.
 */

export interface WebResult {
  title: string;
  text: string;
  url: string;
}

export const WEB_LIMITS = { results: 5, timeoutMs: 4_000, textChars: 300, queryChars: 120 };

/** Whether a message is a question that likely needs the internet. */
export function needsWeb(message: string): boolean {
  const t = message.trim();
  if (t.length < 8 || t.length > 400) return false;
  // About this project or the team: answered from Cobble's own records.
  if (/\b(?:the team|my (?:code|project|repo|plan|app)|this (?:project|repo|code|app|run|task)|our (?:code|project|app)|backlog|build plan|the run|which agent|cobble)\b/i.test(t)) return false;
  if (/[\\/][\w.-]+\.\w{1,5}\b|`/.test(t)) return false;
  const question = /\?\s*$/.test(t) || /^(?:what|who|when|where|which|how|is|are|can|does|do|should|why)\b/i.test(t);
  if (!question) return false;
  return /\b(?:what is|what are|who is|who are|latest|current|currently|today|this year|news|price|pricing|release|version|announced|launch|can i use|is it free|does .+ support|compare|vs\.?|versus|challenge|competition|deadline)\b/i.test(t) || /^(?:what|who)\b/i.test(t);
}

/**
 * The search text: the question's own words, without project names, paths,
 * addresses, numbers that look like data, or the names of people.
 */
export function webQuery(message: string, exclude: { projectNames?: string[]; peopleNames?: string[] } = {}): string {
  let q = message
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\S+@\S+/g, " ")
    .replace(/(?:[A-Za-z]:)?[\w.-]*[\\/][\w.\\/-]+/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/\b\d{5,}\b/g, " ");
  const drop = [...(exclude.projectNames ?? []), ...(exclude.peopleNames ?? [])]
    .flatMap((n) => n.split(/\s+/))
    .filter((w) => w.length >= 2)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (drop.length) q = q.replace(new RegExp(`\\b(?:${drop.join("|")})\\b`, "gi"), " ");
  q = q.replace(/\b(?:please|hey|hi|cobble|can you|could you|tell me|do you know)\b/gi, " ").replace(/[?!.,;:"']+/g, " ");
  return q.replace(/\s+/g, " ").trim().slice(0, WEB_LIMITS.queryChars);
}

type Fetch = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

async function getJson(fetcher: Fetch, url: string, timeoutMs: number): Promise<unknown> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(timeoutMs), headers: { "Api-User-Agent": "Cobble (open-source desktop app)", Accept: "application/json" } });
  if (!response.ok) throw new Error("not ok");
  return response.json();
}

const clip = (s: string) => s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim().slice(0, WEB_LIMITS.textChars);

/** Looks the query up; never throws, and gives up after the timeout. */
export async function webLookup(query: string, fetcher: Fetch = fetch as unknown as Fetch, timeoutMs = WEB_LIMITS.timeoutMs): Promise<WebResult[]> {
  if (!query) return [];
  const q = encodeURIComponent(query);
  const sources = await Promise.allSettled([
    (async () => {
      const data = (await getJson(fetcher, `https://api.duckduckgo.com/?q=${q}&format=json&no_html=1&skip_disambig=1`, timeoutMs)) as {
        Heading?: string;
        AbstractText?: string;
        AbstractURL?: string;
        RelatedTopics?: { Text?: string; FirstURL?: string }[];
      };
      const out: WebResult[] = [];
      if (data.AbstractText && data.AbstractURL) out.push({ title: data.Heading || query, text: clip(data.AbstractText), url: data.AbstractURL });
      for (const t of data.RelatedTopics ?? []) if (t.Text && t.FirstURL && out.length < 2) out.push({ title: clip(t.Text).split(" - ")[0]!.slice(0, 80), text: clip(t.Text), url: t.FirstURL });
      return out;
    })(),
    (async () => {
      const search = (await getJson(fetcher, `https://en.wikipedia.org/w/rest.php/v1/search/page?q=${q}&limit=3`, timeoutMs)) as { pages?: { key: string; title: string; excerpt?: string; description?: string }[] };
      const pages = (search.pages ?? []).slice(0, 3);
      const summaries = await Promise.allSettled(
        pages.map((p) => getJson(fetcher, `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(p.key)}`, timeoutMs) as Promise<{ extract?: string; content_urls?: { desktop?: { page?: string } } }>),
      );
      return pages.map((p, i) => {
        const s = summaries[i]!.status === "fulfilled" ? (summaries[i] as PromiseFulfilledResult<{ extract?: string; content_urls?: { desktop?: { page?: string } } }>).value : undefined;
        return { title: p.title, text: clip(s?.extract || p.description || p.excerpt || ""), url: s?.content_urls?.desktop?.page ?? `https://en.wikipedia.org/wiki/${encodeURIComponent(p.key)}` };
      }).filter((r) => r.text);
    })(),
  ]);
  const seen = new Set<string>();
  const results: WebResult[] = [];
  for (const s of sources) if (s.status === "fulfilled") for (const r of s.value) if (!seen.has(r.url) && results.length < WEB_LIMITS.results) (seen.add(r.url), results.push(r));
  return results;
}

/** The prompt section: short results with links, to cite. */
export function webSection(results: readonly WebResult[]): string {
  if (!results.length) return "";
  return results.map((r, i) => `[W${i + 1}] ${r.title}: ${r.text} (${r.url})`).join("\n") + "\nCite the links you use from these web results; say when they may be out of date.";
}
