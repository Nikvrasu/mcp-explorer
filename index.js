import express from "express";
import { randomUUID } from "crypto";
import { execSync } from "child_process";
import fs from "fs";
import path from "path";

// ─── Config ───────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const CLONE_BASE = process.env.CLONE_DIR || "/tmp/mcp-repos";
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || "";

// ─── State ────────────────────────────────────────────────────────────────────
const sessions = new Map(); // sessionId → { res, repoDir, repoUrl, owner, repo }

// ─── Helpers ──────────────────────────────────────────────────────────────────

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function gitExec(cmd, cwd, timeout = 60_000) {
  return execSync(cmd, { cwd, stdio: "pipe", timeout, maxBuffer: 5 * 1024 * 1024 }).toString("utf-8").trim();
}

function parseGitHubUrl(url) {
  const match = url.match(/github\.com\/([^/]+)\/([^/.]+)/);
  if (!match) return null;
  return { owner: match[1], repo: match[2] };
}

function getAuthUrl(repoUrl) {
  if (!GITHUB_TOKEN) return repoUrl;
  return repoUrl.replace("https://", `https://${GITHUB_TOKEN}@`);
}

function cloneRepo(repoUrl) {
  const id = randomUUID().slice(0, 8);
  const dest = path.join(CLONE_BASE, id);
  ensureDir(CLONE_BASE);

  const authUrl = getAuthUrl(repoUrl);
  console.log(`[clone] ${repoUrl} → ${dest}`);
  execSync(`git clone ${JSON.stringify(authUrl)} ${JSON.stringify(dest)}`, {
    stdio: "pipe",
    timeout: 120_000,
  });

  gitExec('git config user.email "mcp-bot@github.com"', dest);
  gitExec('git config user.name "MCP Git Explorer"', dest);

  return dest;
}

function walkDir(dir, base = dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full);
    if (entry.isDirectory()) {
      results.push({ path: rel + "/", type: "directory" });
      results.push(...walkDir(full, base));
    } else {
      const stat = fs.statSync(full);
      results.push({ path: rel, type: "file", size: stat.size });
    }
  }
  return results;
}

function grepDir(dir, pattern, maxResults = 50) {
  try {
    const out = execSync(
      `grep -rn --include='*' -I ${JSON.stringify(pattern)} ${JSON.stringify(dir)}`,
      { stdio: "pipe", timeout: 30_000, maxBuffer: 1024 * 1024 }
    ).toString("utf-8");
    return out.split("\n").filter(Boolean).slice(0, maxResults)
      .map((line) => line.replace(dir + "/", ""));
  } catch {
    return [];
  }
}

function safePath(session, filePath) {
  const full = path.join(session.repoDir, filePath);
  if (!full.startsWith(session.repoDir)) return null;
  return full;
}

async function githubApi(endpoint, method = "GET", body = null, owner, repo) {
  if (!GITHUB_TOKEN) throw new Error("GITHUB_TOKEN not set");
  const url = `https://api.github.com/repos/${owner}/${repo}${endpoint}`;
  const opts = {
    method,
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "mcp-git-explorer",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  };
  if (body) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const data = await res.json();
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${JSON.stringify(data)}`);
  return data;
}

// ─── Tool definitions ─────────────────────────────────────────────────────────

const TOOLS = [
  // ── READ ──
  {
    name: "clone_repo",
    description: "Clone a GitHub repository. Must be called first. Full clone so branches and push work.",
    inputSchema: {
      type: "object",
      properties: {
        repo_url: { type: "string", description: "Full git URL, e.g. https://github.com/user/repo.git" },
      },
      required: ["repo_url"],
    },
  },
  {
    name: "list_files",
    description: "List all files and directories in the cloned repo (recursive).",
    inputSchema: {
      type: "object",
      properties: {
        path_filter: { type: "string", description: 'Filter paths containing this string, e.g. ".cpp" or "src/"' },
      },
    },
  },
  {
    name: "read_file",
    description: "Read the contents of a file from the cloned repo.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Relative path, e.g. src/main.c" },
      },
      required: ["file_path"],
    },
  },
  {
    name: "search_code",
    description: "Search for a text pattern (grep) across all files.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Text or regex pattern" },
        max_results: { type: "number", description: "Max results (default 50)" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "get_file_info",
    description: "Get metadata about a file: size, last modified, line count.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Relative path" },
      },
      required: ["file_path"],
    },
  },
  {
    name: "get_directory_tree",
    description: "Visual directory tree (like `tree`).",
    inputSchema: {
      type: "object",
      properties: {
        subdir: { type: "string", description: "Subdirectory to start from" },
        max_depth: { type: "number", description: "Max depth (default 3)" },
      },
    },
  },

  // ── WRITE ──
  {
    name: "write_file",
    description: "Create or overwrite a file. Does NOT auto-commit.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Relative path" },
        content: { type: "string", description: "Full file content" },
      },
      required: ["file_path", "content"],
    },
  },
  {
    name: "edit_file",
    description: "Find and replace text in a file. Does NOT auto-commit.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Relative path" },
        old_text: { type: "string", description: "Exact text to find" },
        new_text: { type: "string", description: "Replacement text" },
      },
      required: ["file_path", "old_text", "new_text"],
    },
  },
  {
    name: "delete_file",
    description: "Delete a file. Does NOT auto-commit.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Relative path to delete" },
      },
      required: ["file_path"],
    },
  },

  // ── GIT ──
  {
    name: "git_status",
    description: "Show git status (modified, staged, untracked files) and current branch.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "git_diff",
    description: "Show diff of uncommitted changes.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Optional: diff only this file" },
      },
    },
  },
  {
    name: "git_log",
    description: "Show recent commit history.",
    inputSchema: {
      type: "object",
      properties: {
        max_count: { type: "number", description: "Number of commits (default 10)" },
      },
    },
  },
  {
    name: "git_branch",
    description: "List, create, or switch branches.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", description: "'list', 'create', or 'switch'", enum: ["list", "create", "switch"] },
        branch_name: { type: "string", description: "Branch name (for create/switch)" },
      },
      required: ["action"],
    },
  },
  {
    name: "git_commit",
    description: "Stage changes and commit. Stages all by default, or specific files.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "Commit message" },
        files: { type: "array", items: { type: "string" }, description: "Specific files to stage (optional, default: all)" },
      },
      required: ["message"],
    },
  },
  {
    name: "git_push",
    description: "Push current branch to origin. Requires GITHUB_TOKEN env var.",
    inputSchema: {
      type: "object",
      properties: {
        force: { type: "boolean", description: "Force push (default false)" },
      },
    },
  },

  // ── GITHUB API ──
  {
    name: "create_pull_request",
    description: "Create a GitHub pull request. Requires GITHUB_TOKEN.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "PR title" },
        body: { type: "string", description: "PR description (markdown)" },
        head: { type: "string", description: "Source branch" },
        base: { type: "string", description: "Target branch (default: main)" },
      },
      required: ["title", "head"],
    },
  },
  {
    name: "list_pull_requests",
    description: "List pull requests on the repo.",
    inputSchema: {
      type: "object",
      properties: {
        state: { type: "string", enum: ["open", "closed", "all"], description: "Default: open" },
      },
    },
  },
  {
    name: "list_issues",
    description: "List issues on the repo.",
    inputSchema: {
      type: "object",
      properties: {
        state: { type: "string", enum: ["open", "closed", "all"], description: "Default: open" },
      },
    },
  },
  {
    name: "create_issue",
    description: "Create a GitHub issue.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Issue title" },
        body: { type: "string", description: "Description (markdown)" },
        labels: { type: "array", items: { type: "string" }, description: "Labels" },
      },
      required: ["title"],
    },
  },
];

// ─── Tool execution ───────────────────────────────────────────────────────────

async function executeTool(toolName, args, session) {
  if (toolName !== "clone_repo" && !session.repoDir) {
    return { error: "No repo cloned yet. Call clone_repo first." };
  }

  switch (toolName) {
    // ── READ ──
    case "clone_repo": {
      const url = args.repo_url;
      if (!url || !/^https?:\/\/.+/.test(url)) return { error: "repo_url must be a valid https:// URL" };
      try {
        const repoDir = cloneRepo(url);
        session.repoDir = repoDir;
        session.repoUrl = url;
        const parsed = parseGitHubUrl(url);
        if (parsed) { session.owner = parsed.owner; session.repo = parsed.repo; }
        const files = walkDir(repoDir);
        const branch = gitExec("git branch --show-current", repoDir);
        return {
          success: true,
          message: `Repo cloned (${files.filter((f) => f.type === "file").length} files)`,
          branch,
          github: parsed ? `${parsed.owner}/${parsed.repo}` : null,
          has_token: !!GITHUB_TOKEN,
        };
      } catch (e) {
        return { error: `Clone failed: ${e.message}` };
      }
    }

    case "list_files": {
      let files = walkDir(session.repoDir);
      if (args.path_filter) files = files.filter((f) => f.path.includes(args.path_filter));
      return { files, total: files.length };
    }

    case "read_file": {
      const fp = safePath(session, args.file_path);
      if (!fp) return { error: "Path traversal not allowed" };
      if (!fs.existsSync(fp)) return { error: `File not found: ${args.file_path}` };
      const stat = fs.statSync(fp);
      if (stat.size > 512_000) return { error: `File too large (${stat.size} bytes). Max 512KB.` };
      const content = fs.readFileSync(fp, "utf-8");
      return { file: args.file_path, content, lines: content.split("\n").length };
    }

    case "search_code": {
      const matches = grepDir(session.repoDir, args.pattern, args.max_results || 50);
      return { pattern: args.pattern, matches, total: matches.length };
    }

    case "get_file_info": {
      const fp = safePath(session, args.file_path);
      if (!fp) return { error: "Path traversal not allowed" };
      if (!fs.existsSync(fp)) return { error: `Not found: ${args.file_path}` };
      const stat = fs.statSync(fp);
      return {
        file: args.file_path, size: stat.size, modified: stat.mtime.toISOString(),
        lines: stat.isFile() ? fs.readFileSync(fp, "utf-8").split("\n").length : null,
        isDirectory: stat.isDirectory(),
      };
    }

    case "get_directory_tree": {
      const startDir = args.subdir ? path.join(session.repoDir, args.subdir) : session.repoDir;
      if (!startDir.startsWith(session.repoDir)) return { error: "Path traversal not allowed" };
      const maxDepth = args.max_depth || 3;
      function buildTree(dir, depth = 0, prefix = "") {
        if (depth >= maxDepth) return prefix + "...\n";
        let result = "";
        const entries = fs.readdirSync(dir, { withFileTypes: true })
          .filter((e) => !e.name.startsWith(".")).sort((a, b) => a.name.localeCompare(b.name));
        entries.forEach((entry, i) => {
          const isLast = i === entries.length - 1;
          result += prefix + (isLast ? "└── " : "├── ") + entry.name + (entry.isDirectory() ? "/" : "") + "\n";
          if (entry.isDirectory()) result += buildTree(path.join(dir, entry.name), depth + 1, prefix + (isLast ? "    " : "│   "));
        });
        return result;
      }
      return { tree: buildTree(startDir), subdir: args.subdir || "/" };
    }

    // ── WRITE ──
    case "write_file": {
      const fp = safePath(session, args.file_path);
      if (!fp) return { error: "Path traversal not allowed" };
      ensureDir(path.dirname(fp));
      fs.writeFileSync(fp, args.content, "utf-8");
      return { success: true, file: args.file_path, size: Buffer.byteLength(args.content) };
    }

    case "edit_file": {
      const fp = safePath(session, args.file_path);
      if (!fp) return { error: "Path traversal not allowed" };
      if (!fs.existsSync(fp)) return { error: `File not found: ${args.file_path}` };
      const content = fs.readFileSync(fp, "utf-8");
      if (!content.includes(args.old_text)) return { error: "old_text not found in file" };
      const newContent = content.replace(args.old_text, args.new_text);
      fs.writeFileSync(fp, newContent, "utf-8");
      return { success: true, file: args.file_path };
    }

    case "delete_file": {
      const fp = safePath(session, args.file_path);
      if (!fp) return { error: "Path traversal not allowed" };
      if (!fs.existsSync(fp)) return { error: `File not found: ${args.file_path}` };
      fs.unlinkSync(fp);
      return { success: true, deleted: args.file_path };
    }

    // ── GIT ──
    case "git_status": {
      const status = gitExec("git status --short", session.repoDir);
      const branch = gitExec("git branch --show-current", session.repoDir);
      return { branch, changes: status || "(clean)" };
    }

    case "git_diff": {
      const cmd = args.file_path ? `git diff -- ${JSON.stringify(args.file_path)}` : "git diff";
      return { diff: gitExec(cmd, session.repoDir) || "(no changes)" };
    }

    case "git_log": {
      return { log: gitExec(`git log --oneline -${args.max_count || 10}`, session.repoDir) };
    }

    case "git_branch": {
      switch (args.action) {
        case "list": return { branches: gitExec("git branch -a", session.repoDir), current: gitExec("git branch --show-current", session.repoDir) };
        case "create":
          if (!args.branch_name) return { error: "branch_name required" };
          gitExec(`git checkout -b ${JSON.stringify(args.branch_name)}`, session.repoDir);
          return { success: true, branch: args.branch_name, action: "created and switched" };
        case "switch":
          if (!args.branch_name) return { error: "branch_name required" };
          gitExec(`git checkout ${JSON.stringify(args.branch_name)}`, session.repoDir);
          return { success: true, branch: args.branch_name, action: "switched" };
        default: return { error: "action must be 'list', 'create', or 'switch'" };
      }
    }

    case "git_commit": {
      if (args.files?.length > 0) {
        gitExec(`git add ${args.files.map((f) => JSON.stringify(f)).join(" ")}`, session.repoDir);
      } else {
        gitExec("git add -A", session.repoDir);
      }
      try {
        return { success: true, output: gitExec(`git commit -m ${JSON.stringify(args.message)}`, session.repoDir) };
      } catch (e) {
        return { error: `Commit failed: ${e.message}` };
      }
    }

    case "git_push": {
      if (!GITHUB_TOKEN) return { error: "GITHUB_TOKEN not set. Add it as environment variable on Render." };
      const branch = gitExec("git branch --show-current", session.repoDir);
      try {
        const out = gitExec(`git push origin ${branch}${args.force ? " --force" : ""}`, session.repoDir, 120_000);
        return { success: true, branch, output: out || "Pushed successfully" };
      } catch (e) {
        if (e.message.includes("Everything up-to-date")) return { success: true, branch, output: "Everything up-to-date" };
        return { error: `Push failed: ${e.message}` };
      }
    }

    // ── GITHUB API ──
    case "create_pull_request": {
      if (!session.owner) return { error: "Not a GitHub repo" };
      try {
        const pr = await githubApi("/pulls", "POST", { title: args.title, body: args.body || "", head: args.head, base: args.base || "main" }, session.owner, session.repo);
        return { success: true, pr_number: pr.number, url: pr.html_url };
      } catch (e) { return { error: `PR failed: ${e.message}` }; }
    }

    case "list_pull_requests": {
      if (!session.owner) return { error: "Not a GitHub repo" };
      try {
        const prs = await githubApi(`/pulls?state=${args.state || "open"}`, "GET", null, session.owner, session.repo);
        return { pull_requests: prs.map((p) => ({ number: p.number, title: p.title, state: p.state, author: p.user.login, url: p.html_url, head: p.head.ref, base: p.base.ref })) };
      } catch (e) { return { error: e.message }; }
    }

    case "list_issues": {
      if (!session.owner) return { error: "Not a GitHub repo" };
      try {
        const issues = await githubApi(`/issues?state=${args.state || "open"}`, "GET", null, session.owner, session.repo);
        return { issues: issues.filter((i) => !i.pull_request).map((i) => ({ number: i.number, title: i.title, state: i.state, author: i.user.login, labels: i.labels.map((l) => l.name), url: i.html_url })) };
      } catch (e) { return { error: e.message }; }
    }

    case "create_issue": {
      if (!session.owner) return { error: "Not a GitHub repo" };
      try {
        const issue = await githubApi("/issues", "POST", { title: args.title, body: args.body || "", labels: args.labels || [] }, session.owner, session.repo);
        return { success: true, issue_number: issue.number, url: issue.html_url };
      } catch (e) { return { error: e.message }; }
    }

    default:
      return { error: `Unknown tool: ${toolName}` };
  }
}

// ─── MCP Protocol via SSE ─────────────────────────────────────────────────────

const app = express();
app.use(express.json());

app.get("/", (req, res) => {
  res.json({
    name: "mcp-git-explorer", version: "2.0.0",
    description: "MCP server: clone, read, edit, commit, push, PRs, issues",
    status: "running", has_token: !!GITHUB_TOKEN,
  });
});

app.get("/sse", (req, res) => {
  const sessionId = randomUUID();
  res.writeHead(200, {
    "Content-Type": "text/event-stream", "Cache-Control": "no-cache",
    Connection: "keep-alive", "Access-Control-Allow-Origin": "*",
  });
  res.write(`event: endpoint\ndata: /messages?sessionId=${sessionId}\n\n`);
  sessions.set(sessionId, { res, repoDir: null, repoUrl: null, owner: null, repo: null });
  console.log(`[sse] Session ${sessionId} connected`);
  req.on("close", () => {
    const s = sessions.get(sessionId);
    if (s?.repoDir && fs.existsSync(s.repoDir)) {
      try { execSync(`rm -rf ${JSON.stringify(s.repoDir)}`); } catch {}
    }
    sessions.delete(sessionId);
    console.log(`[sse] Session ${sessionId} disconnected`);
  });
});

app.post("/messages", async (req, res) => {
  const sessionId = req.query.sessionId;
  const session = sessions.get(sessionId);
  if (!session) return res.status(404).json({ error: "Session not found" });

  const { id, method, params } = req.body;
  console.log(`[msg] ${method}`, JSON.stringify(params || {}).slice(0, 200));

  let result;
  switch (method) {
    case "initialize":
      result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mcp-git-explorer", version: "2.0.0" } };
      break;
    case "notifications/initialized":
      res.status(200).json({});
      return;
    case "tools/list":
      result = { tools: TOOLS };
      break;
    case "tools/call":
      result = { content: [{ type: "text", text: JSON.stringify(await executeTool(params?.name, params?.arguments || {}, session), null, 2) }] };
      break;
    case "ping":
      result = {};
      break;
    default:
      result = { error: { code: -32601, message: `Method not found: ${method}` } };
  }

  session.res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
  res.status(202).json({ status: "ok" });
});

app.options("*", (req, res) => {
  res.set({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" });
  res.sendStatus(204);
});

app.listen(PORT, () => {
  console.log(`✅ MCP Git Explorer v2.0 on port ${PORT}`);
  console.log(`   SSE: http://localhost:${PORT}/sse`);
  console.log(`   Token: ${GITHUB_TOKEN ? "✓ configured" : "✗ NOT SET (read-only)"}`);
});