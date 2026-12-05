/** Shared, side-effect-free admission policy for automatic upgrades. */
export const DEFAULT_DAILY_UPGRADE_LIMIT = 3;

export type UpgradeRisk = "dependencies" | "security" | "data-deletion" | "deploy";
export type UpgradeGuardDecision =
  | { kind: "allow" }
  | { kind: "blocked"; reason: string }
  | { kind: "ask"; reason: string; risks: UpgradeRisk[] };

function normalizePath(value: string): string {
  const parts: string[] = [];
  for (const part of value.replace(/\\/g, "/").toLowerCase().split("/")) {
    if (!part || part === ".") continue;
    if (part === ".." && parts.length && parts.at(-1) !== "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

// Extract rule literals and file/directory spellings, never source URLs.
function mentionedPaths(text: string): string[] {
  text = text.replace(/https?:\/\/[^\s<>`")]+/gi, "");
  const quoted = [...text.matchAll(/[`"]([^`"\r\n]+)[`"]/g)].map((m) => m[1]!);
  const bare = text.match(/(?:[a-z]:[\\/])?(?:[.\w*?@-]+[\\/])+[.\w*?@/-]*|(?:[.\w@*-]+\.)+[a-z0-9*?]+/gi) ?? [];
  return [...quoted, ...bare].map((p) => normalizePath(p.replace(/[:.,;]+$/, "")));
}

// Only direct change targets establish scope. Citations and examples do not.
// This is conservative text classification, not runtime filesystem enforcement.
function affectedPaths(text: string): string[] {
  text = text.split(/\b(?:sources?|citations?|references?|for example|e\.g\.|examples?)\s*[:(]?/i)[0]!;
  const targets = [...text.matchAll(/\b(?:improv\w*|fix\w*|edit|chang\w*|modif\w*|updat\w*|refactor\w*|remov\w*|delet\w*|add|creat\w*)\s+(?:(?:the|a|an|file|files|directory|folder)\s+)*([`"][^`"\r\n]+[`"]|[^\s,;]+)/gi)];
  return targets.flatMap((match) => {
    const target = match[1]!.replace(/^[`"]|[`"]$/g, "");
    return !/\s/.test(target) && /[.\\/]/.test(target) ? mentionedPaths(target) : [];
  });
}

function matchesProtection(path: string, pattern: string): boolean {
  if (!pattern.includes("*") && !pattern.includes("?")) {
    return path === pattern || path.startsWith(`${pattern}/`);
  }
  let expression = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*" && pattern[i + 1] === "*") {
      i++;
      if (pattern[i + 1] === "/") {
        expression += "(?:.*/)?";
        i++;
      }
      else expression += ".*";
    } else if (c === "*") expression += "[^/]*";
    else if (c === "?") expression += "[^/]";
    else expression += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${expression}(?:/.*)?$`).test(path);
}

export function evaluateUpgrade(input: {
  text: string;
  paths?: readonly string[];
  rules: readonly string[];
  usedToday: number;
  dailyLimit?: number;
}): UpgradeGuardDecision {
  const paths = (input.paths !== undefined ? input.paths.map(normalizePath) : affectedPaths(input.text)).filter(Boolean);
  for (const rule of input.rules) {
    if (!/\b(?:never|don'?t|do not|must not|protect(?:ed)?|untouched|read.only|leave\b.*\balone)\b/i.test(rule)) continue;
    if (!/\b(?:touch|chang\w*|edit|modif\w*|writ\w*|delet\w*|remov\w*|protect\w*|untouched|read.only|leave)\b/i.test(rule)) continue;
    const protectedPaths = mentionedPaths(rule);
    // Natural-language scope cannot safely be inferred (e.g. "the payments code").
    if (!protectedPaths.length || !paths.length || paths.some((p) => protectedPaths.some((r) => matchesProtection(p, r)))) {
      return { kind: "blocked", reason: "Your rules protect this work, or its affected files are unclear. Please check the scope first." };
    }
  }

  const risks: UpgradeRisk[] = [];
  // Match actions, not incidental mentions in explanations, test names or sources.
  const text = input.text.toLowerCase();
  const bridge = "(?:(?!\\b(?:tests?|docs?|documentation|explanations?|examples?)\\b)[^.!?;\\n])";
  const action = "(?:add|install|updat\\w*|upgrad\\w*|bump|replac\\w*|remov\\w*|chang\\w*|modif\\w*|enabl\\w*|disabl\\w*|configur\\w*|set|adjust|relax|tighten|turn on|turn off)";
  const dependencyFile = /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|cargo\.(?:toml|lock)|go\.(?:mod|sum)|gemfile(?:\.lock)?|composer\.(?:json|lock))$/;
  const installIntent = /\binstall\s+(?!(?:a\s+|the\s+)?(?:tests?|docs?|documentation|examples?)\b)(?:@[\w.-]+\/)?[\w.-]+/i.test(text);
  const packageCommand = /\b(?:(?:npm|pnpm)\s+(?:install|i|add|update|upgrade|remove|uninstall)|yarn\s+(?:add|install|up|upgrade|remove)|bun\s+(?:add|install|update|remove)|(?:pip3?|uv)\s+install|cargo\s+add|go\s+get)\b/.test(text);
  if (installIntent || packageCommand || paths.some((p) => dependencyFile.test(p)) || new RegExp(`\\b${action}\\b${bridge}{0,65}\\b(?:dependenc\\w*|packages?|libraries|library|npm|yarn|pnpm)\\b`).test(text)) risks.push("dependencies");
  const securityFile = /(?:^|\/)(?:\.env(?:\.[^/]+)?|\.npmrc|\.htaccess|security\.[^/]+|(?:auth|permissions|firewall|cors|csp)[.-](?:config|settings)\.[^/]+)$/;
  if (paths.some((p) => securityFile.test(p)) || new RegExp(`\\b${action}\\b${bridge}{0,65}\\b(?:security (?:settings?|config\\w*|polic\\w*)|auth(?:entication|orization)?|permissions?|firewall|cors|csp|csrf|tls|ssl|access control|password polic\\w*)\\b`).test(text)) risks.push("security");
  if (/\b(?:delet\w*|drop|purg\w*|eras\w*|wip\w*|truncat\w*|remov\w*)\b[^.!?;\n]{0,45}\b(?:data|database|tables?|records?|rows?|user files?|backups?|stored files?)\b/.test(text)) risks.push("data-deletion");
  const deployFile = /(?:^|\/)(?:\.github\/workflows\/[^/]+|dockerfile(?:\.[^/]+)?|docker-compose[^/]*|compose\.ya?ml|vercel\.json|netlify\.toml|fly\.toml|(?:deploy|deployment)[^/]*\.ya?ml|terraform\.tfvars|[^/]+\.tf)$/;
  const namedDeployment = [...input.text.matchAll(/\b(?:deploy|redeploy|publish|release|ship)\s+(?:(?:the|a|an|our|this)\s+)*([\w.-]+)/gi)]
    .some((match) => /^[A-Z]/.test(match[1]!) && !/^(?:tests?|docs?|documentation|explanations?|examples?)$/i.test(match[1]!));
  if (namedDeployment || paths.some((p) => deployFile.test(p)) || /\b(?:deploy|redeploy|publish|release|roll out|ship)\s+(?:(?:the|a|new|latest|this|our)\s+)*(?:app|application|site|service|build|release|version|package|to production)\b|\b(?:deploy|redeploy)\s+to\b|\b(?:change|update|configure|enable|add)\b(?:(?!\b(?:tests?|docs?|documentation|explanations?|examples?)\b)[^.!?;\n]){0,45}\b(?:deployment|deploy pipeline|release pipeline)\b/.test(text)) risks.push("deploy");
  if (risks.length) return { kind: "ask", reason: "This change needs your approval before it can be added automatically.", risks };

  const limit = input.dailyLimit ?? DEFAULT_DAILY_UPGRADE_LIMIT;
  if (!Number.isFinite(limit) || limit < 0 || !Number.isFinite(input.usedToday) || input.usedToday < 0 || input.usedToday >= limit) {
    return { kind: "blocked", reason: "The daily limit for automatic upgrades has been reached." };
  }
  return { kind: "allow" };
}
