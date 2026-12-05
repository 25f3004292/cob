import { execFile } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import type {
  ProjectMap,
  ProjectSetupInput,
  ProjectSetupResult,
} from "../shared/types";
import { cleanText } from "./team/clean-data";

export type ProjectGitRunner = (args: string[], cwd: string) => Promise<void>;
const git: ProjectGitRunner = (args, cwd) =>
  new Promise((ok, fail) => {
    execFile(
      "git",
      args,
      {
        cwd,
        timeout: 60_000,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_COUNT: "0",
        },
      },
      (error) => {
        if (!error) ok();
        else
          fail(
            new Error(
              "Git could not finish setup. Check that Git is installed and your Git user.name and user.email are configured. Files were kept so you can recover.",
            ),
          );
      },
    );
  });
const safe = (s: string, max = 300) =>
  cleanText(s)
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .trim()
    .slice(0, max);
const skipped =
  /^(?:\.git|node_modules|dist|build|coverage|\.venv|venv|__pycache__|\.next|target|\.env.*)$/i;
const folderDescriptions: Record<string, string> = {
  src: "Source code",
  app: "Application code",
  lib: "Shared code",
  test: "Tests",
  tests: "Tests",
  docs: "Documentation",
  public: "Public assets",
  assets: "Assets",
  scripts: "Project scripts",
  config: "Configuration",
};
const languages: Record<string, string> = {
  ".ts": "TypeScript",
  ".tsx": "TypeScript",
  ".js": "JavaScript",
  ".jsx": "JavaScript",
  ".py": "Python",
  ".rs": "Rust",
  ".go": "Go",
  ".java": "Java",
  ".css": "CSS",
  ".html": "HTML",
};
export function inspectProject(workspace: string): ProjectMap {
  const root = realpathSync(workspace);
  if (!lstatSync(root).isDirectory())
    throw new Error("Choose a project folder.");
  const files: string[] = [],
    folders: ProjectMap["folders"] = [],
    found = new Set<string>();
  let entries = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 3 || entries >= 600) return;
    let names: string[];
    try {
      names = readdirSync(join(root, dir)).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (++entries > 600) break;
      if (skipped.test(name)) continue;
      const path = dir ? `${dir}/${name}` : name;
      try {
        const st = lstatSync(join(root, path));
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          if (depth === 0 && folders.length < 20)
            folders.push({
              path: safe(path),
              description: `${folderDescriptions[name.toLowerCase()] ?? "Project files; purpose not detected"} (inferred from its name).`,
            });
          walk(path, depth + 1);
        } else if (st.isFile()) {
          files.push(path);
          const lang = languages[extname(name)];
          if (lang) found.add(lang);
        }
      } catch {
        /* Ignore inaccessible entries. */
      }
    }
  };
  walk("", 0);
  const read = (path: string) => {
    if (!files.includes(path)) return "";
    try {
      const st = lstatSync(join(root, path));
      return st.size <= 32_768 ? readFileSync(join(root, path), "utf8") : "";
    } catch {
      return "";
    }
  };
  const commands: ProjectMap["commands"] = { run: [], build: [], test: [] };
  const declared: string[] = [];
  const addEntry = (value: unknown) => {
    if (typeof value !== "string" || value.length > 300) return;
    const path = value.replace(/^\.\//, "");
    if (
      !path ||
      path
        .split("/")
        .some(
          (p) =>
            !p ||
            p === "." ||
            p === ".." ||
            /^(?:\.git|node_modules|\.env.*)$/i.test(p),
        ) ||
      !/^[A-Za-z0-9_./@-]+$/.test(path)
    )
      return;
    try {
      // Validate each segment: never traverse a symlink, even one within the root.
      let current = root;
      for (const part of path.split("/")) {
        current = join(current, part);
        if (lstatSync(current).isSymbolicLink()) return;
      }
      if (
        lstatSync(current).isFile() &&
        declared.length < 20 &&
        !declared.includes(path)
      )
        declared.push(safe(path));
    } catch {
      /* Missing or inaccessible declared targets are skipped. */
    }
  };
  try {
    const pkg = JSON.parse(read("package.json"));
    addEntry(pkg.main);
    addEntry(pkg.module);
    if (typeof pkg.bin === "string") addEntry(pkg.bin);
    else if (pkg.bin && typeof pkg.bin === "object")
      Object.values(pkg.bin).slice(0, 20).forEach(addEntry);
    let exportEntries = 0;
    const exports = (value: unknown, depth = 0): void => {
      if (++exportEntries > 80 || depth > 4) return;
      if (typeof value === "string") {
        if (value.startsWith("./")) addEntry(value);
      } else if (value && typeof value === "object" && !Array.isArray(value))
        Object.values(value)
          .slice(0, 20)
          .forEach((v) => exports(v, depth + 1));
    };
    exports(pkg.exports);
    for (const [key, value] of Object.entries(pkg.scripts ?? {})) {
      if (typeof value !== "string") continue;
      const target = /^(start|dev|run)$/.test(key)
        ? "run"
        : /^(build|test)$/.test(key)
          ? (key as "build" | "test")
          : null;
      if (target) commands[target].push(`npm run ${key}`);
    }
  } catch {
    /* Malformed metadata does not block import. */
  }
  let scriptSection = false;
  for (const line of read("pyproject.toml").split(/\r?\n/).slice(0, 300)) {
    if (/^\s*\[/.test(line))
      scriptSection =
        /^\s*\[(?:project\.scripts|tool\.poetry\.scripts)\]\s*$/.test(line);
    else if (scriptSection) {
      const script = /^\s*([A-Za-z0-9_-]{1,80})\s*=\s*["'][^"']+["']/.exec(
        line,
      );
      if (script) commands.run.push(safe(script[1]!));
    }
  }
  for (const file of ["pyproject.toml", "Makefile", "README.md", "README"]) {
    const text = read(file);
    for (const line of text.split(/\r?\n/).slice(0, 300)) {
      const target = /^(run|start|dev|build|test):\s*(?:#.*)?$/.exec(line);
      if (file === "Makefile" && target)
        commands[
          target[1] === "build"
            ? "build"
            : target[1] === "test"
              ? "test"
              : "run"
        ].push(`make ${target[1]}`);
      const cmd =
        /^\s*(?:\$\s+)?((?:(?:python(?:3)? -m|npm run|uv run|poetry run) [\w ./:-]+|(?:pytest|npm (?:start|test))(?: [\w ./:-]+)?))\s*$/.exec(
          line,
        );
      if (cmd)
        commands[
          /test|pytest/.test(cmd[1]!)
            ? "test"
            : /build/.test(cmd[1]!)
              ? "build"
              : "run"
        ].push(safe(cmd[1]!, 200));
    }
  }
  for (const key of ["run", "build", "test"] as const)
    commands[key] = [...new Set(commands[key])].slice(0, 6);
  return {
    languages: [...found].sort(),
    folders,
    entryPoints: [
      ...new Set([
        ...declared,
        ...files
          .filter((f) =>
            /(?:^|\/)(?:main|index|app|__main__)\.(?:[cm]?[jt]sx?|py)$|^index\.html$/.test(
              f,
            ),
          )
          .slice(0, 20)
          .map((f) => safe(f)),
      ]),
    ].slice(0, 20),
    commands,
    overview:
      "Inferred from project files; commands are recorded only and have not been run.",
  };
}
export function projectMapText(map: ProjectMap, maxChars = 2400): string {
  // Each section has its own allowance so large folder lists cannot hide commands.
  const compact = (values: string[], limit: number, fallback: string) => {
    const text = values.map((v) => safe(v, limit + 1)).join("; ") || fallback;
    return text.length <= limit ? text : `${text.slice(0, limit - 3)}...`;
  };
  const sections: [string, string[], string][] = [
    ["Project map", [map.overview], "Not detected"],
    ["Languages", map.languages, "Not detected"],
    [
      "Folders",
      map.folders.map((f) => `${safe(f.path, 60)}: ${safe(f.description, 70)}`),
      "Not detected",
    ],
    ["Entry points", map.entryPoints, "Not detected"],
    ...(["run", "build", "test"] as const).map(
      (k) => [k, map.commands[k], "Not found"] as [string, string[], string],
    ),
  ];
  const budget = Math.max(0, Math.min(2400, maxChars));
  const contentBudget = Math.max(
    0,
    budget - sections.reduce((n, [label]) => n + label.length + 2, 0) - 6,
  );
  const weights = [0.1, 0.08, 0.22, 0.15, 0.15, 0.15, 0.15];
  return sections
    .map(
      ([label, values, fallback], i) =>
        `${label}: ${compact(values, Math.floor(contentBudget * weights[i]!), fallback)}`,
    )
    .join("\n")
    .slice(0, budget);
}
export async function setupProject(
  input: ProjectSetupInput,
  runGit: ProjectGitRunner = git,
): Promise<ProjectSetupResult> {
  if (!input || !["new", "import-local", "import-github"].includes(input.kind))
    throw new Error("Choose how to set up the project.");
  if (
    typeof input.name !== "string" ||
    !input.name.trim() ||
    input.name.length > 100
  )
    throw new Error("Enter a project name (up to 100 characters).");
  if (
    typeof input.folder !== "string" ||
    !input.folder.trim() ||
    input.folder.includes("\0")
  )
    throw new Error("Choose a project folder.");
  const name = safe(input.name, 100),
    destination = resolve(input.folder);
  let plan = "Review the project map and choose the next change.";
  if (input.kind === "new") {
    if (
      typeof input.description !== "string" ||
      !input.description.trim() ||
      input.description.length > 2000 ||
      !["empty", "node-typescript", "react-vite", "python"].includes(
        input.starter,
      )
    )
      throw new Error("Enter a short description and choose a starter.");
    plan = safe(input.description, 500).replace(/\[|\]/g, "");
  }
  let url = "";
  if (input.kind === "import-github") {
    try {
      const u = new URL(input.url);
      if (
        u.protocol !== "https:" ||
        u.hostname !== "github.com" ||
        u.port ||
        u.username ||
        u.password ||
        u.search ||
        u.hash ||
        !/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/.test(u.pathname)
      )
        throw 0;
      url = u.toString();
    } catch {
      throw new Error(
        "Use an HTTPS github.com repository URL without credentials, query or fragment.",
      );
    }
  }
  if (input.kind === "import-local") {
    if (
      !existsSync(destination) ||
      !lstatSync(destination).isDirectory() ||
      lstatSync(destination).isSymbolicLink()
    )
      throw new Error("Choose an existing project folder.");
  } else {
    if (
      existsSync(destination) &&
      (lstatSync(destination).isSymbolicLink() ||
        !lstatSync(destination).isDirectory() ||
        readdirSync(destination).length)
    )
      throw new Error(
        "Choose an empty folder. Existing files will not be replaced.",
      );
    mkdirSync(destination, { recursive: true });
    if (input.kind === "import-github")
      await runGit(
        [
          "-c",
          "core.hooksPath=/dev/null",
          "clone",
          "--no-recurse-submodules",
          "--",
          url,
          destination,
        ],
        dirname(destination),
      );
    else {
      const files: Record<string, string> = {
        "README.md": `# ${name}\n\n${plan}\n`,
        ".gitignore": "node_modules/\ndist/\n.env\n.venv/\n__pycache__/\n",
        "docs/BACKLOG.md": `# Build plan\n\n- [ ] ${plan}\n`,
      };
      if (
        input.starter === "node-typescript" ||
        input.starter === "react-vite"
      ) {
        const react = input.starter === "react-vite";
        files["package.json"] =
          JSON.stringify(
            {
              name: "project",
              private: true,
              type: "module",
              scripts: react
                ? { dev: "vite", build: "tsc && vite build" }
                : { build: "tsc", start: "node dist/index.js" },
              ...(react
                ? { dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" } }
                : {}),
              devDependencies: {
                typescript: "^5.9.0",
                ...(react
                  ? {
                      vite: "^7.0.0",
                      "@types/react": "^19.0.0",
                      "@types/react-dom": "^19.0.0",
                    }
                  : {}),
              },
            },
            null,
            2,
          ) + "\n";
        files["tsconfig.json"] = JSON.stringify(
          {
            compilerOptions: {
              target: "ES2022",
              module: "ESNext",
              moduleResolution: "bundler",
              strict: true,
              outDir: "dist",
              ...(react ? { jsx: "react-jsx", lib: ["ES2022", "DOM"] } : {}),
            },
            include: ["src"],
          },
          null,
          2,
        );
        files[react ? "src/main.tsx" : "src/index.ts"] = react
          ? 'import { createRoot } from "react-dom/client";\ncreateRoot(document.getElementById("root")!).render(<h1>Hello</h1>);\n'
          : 'export const message = "Hello";\n';
        if (react)
          files["index.html"] =
            '<!doctype html><html><head><title>Project</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>\n';
      }
      if (input.starter === "python") {
        files["main.py"] =
          'def main():\n    print("Hello")\n\nif __name__ == "__main__":\n    main()\n';
        files["pyproject.toml"] =
          '[project]\nname = "project"\nversion = "0.1.0"\nrequires-python = ">=3.10"\n';
      }
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(destination, path)), { recursive: true });
        writeFileSync(join(destination, path), content, { flag: "wx" });
      }
      await runGit(["init"], destination);
      await runGit(
        ["-c", "core.hooksPath=/dev/null", "add", "--", "."],
        destination,
      );
      await runGit(
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-m",
          "Initial project",
        ],
        destination,
      );
    }
  }
  const workspace = realpathSync(destination);
  return { workspace, name, plan, map: inspectProject(workspace) };
}
