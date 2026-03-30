import express from "express";
import { randomUUID } from "crypto";
import { execSync } from "child_process";
import fs from "fs";
import path from "path";

// ─── Config ───────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const CLONE_BASE = process.env.CLONE_DIR || "/tmp/mcp-repos";

// ─── State ────────────────────────────────────────────────────────────────────
const sessions = new Map(); // sessionId → { res, repoDir }

// ─── Helpers ──────────────────────────────────────────────────────────────────

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function cloneRepo(repoUrl) {
  const id = randomUUID().slice(0, 8);
  const dest = path.join(CLONE_BASE, id);
  ensureDir(CLONE_BASE);
  console.log(`[clone] ${repoUrl} → ${dest}`);
  execSync(`git clone --depth 1 ${JSON.stringify(repoUrl)} ${JSON.stringify(dest)}`, {
    stdio: "pipe",
    timeout: 120_000,
  });
  return dest;
}

function walkDir(dir, base = dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue; // skip hidden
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
    return out
      .split("\n")
      .filter(Boolean)
      .slice(0, maxResults)
      .map((line) => {
        const relative = line.replace(dir + "/", "");
        return relative;
      });
  } catch {
    return [];
  }
}

// ─── Tool definitions ─────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: "clone_repo",
    description:
      "Clone a GitHub repository (or any git URL). Must be called first before using other tools. Returns the repo ID for subsequent operations.",
    inputSchema: {
      type: "object",
      properties: {
        repo_url: {
          type: "string",
          description: "Full git URL, e.g. https://github.com/user/repo.git",
        },
      },
      required: ["repo_url"],
    },
  },
  {
    name: "list_files",
    description:
      "List all files and directories in the cloned repo (recursive). Returns paths, types, and file sizes.",
    inputSchema: {
      type: "object",
      properties: {
        path_filter: {
          type: "string",
          description:
            'Optional: filter results to paths containing this string, e.g. ".cpp" or "src/"',
        },
      },
    },
  },
  {
    name: "read_file",
    description:
      "Read the contents of a file from the cloned repo. Returns the full text content.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "Relative path within the repo, e.g. src/main.c",
        },
      },
      required: ["file_path"],
    },
  },
  {
    name: "search_code",
    description:
      "Search for a text pattern (grep) across all files in the repo. Returns matching lines with file paths and line numbers.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Text or regex pattern to search for, e.g. malloc or TODO",
        },
        max_results: {
          type: "number",
          description: "Max number of results to return (default 50)",
        },
      },
      required: ["pattern"],
    },
  },
  {
    name: "get_file_info",
    description:
      "Get metadata about a file: size, last modified, line count.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "Relative path within the repo",
        },
      },
      required: ["file_path"],
    },
  },
  {
    name: "get_directory_tree",
    description:
      "Get a visual directory tree of the repo or a subdirectory (like the `tree` command).",
    inputSchema: {
      type: "object",
      properties: {
        subdir: {
          type: "string",
          description: "Optional subdirectory to start from, e.g. src/",
        },
        max_depth: {
          type: "number",
          description: "Max depth to traverse (default 3)",
        },
      },
    },
  },
];

// ─── Tool execution ───────────────────────────────────────────────────────────

function executeTool(toolName, args, session) {
  switch (toolName) {
    case "clone_repo": {
      const url = args.repo_url;
      if (!url || typeof url !== "string") {
        return { error: "repo_url is required" };
      }
      // Basic URL validation
      if (!/^https?:\/\/.+/.test(url)) {
        return { error: "repo_url must start with https://" };
      }
      try {
        const repoDir = cloneRepo(url);
        session.repoDir = repoDir;
        const files = walkDir(repoDir);
        return {
          success: true,
          message: `Repo cloned successfully (${files.filter((f) => f.type === "file").length} files)`,
          repo_dir: repoDir,
        };
      } catch (e) {
        return { error: `Clone failed: ${e.message}` };
      }
    }

    case "list_files": {
      if (!session.repoDir) return { error: "No repo cloned yet. Call clone_repo first." };
      let files = walkDir(session.repoDir);
      if (args.path_filter) {
        files = files.filter((f) => f.path.includes(args.path_filter));
      }
      return { files, total: files.length };
    }

    case "read_file": {
      if (!session.repoDir) return { error: "No repo cloned yet. Call clone_repo first." };
      const filePath = path.join(session.repoDir, args.file_path);
      // Prevent path traversal
      if (!filePath.startsWith(session.repoDir)) {
        return { error: "Path traversal not allowed" };
      }
      if (!fs.existsSync(filePath)) {
        return { error: `File not found: ${args.file_path}` };
      }
      const stat = fs.statSync(filePath);
      if (stat.size > 512_000) {
        return { error: `File too large (${stat.size} bytes). Max 512KB.` };
      }
      const content = fs.readFileSync(filePath, "utf-8");
      return { file: args.file_path, content, lines: content.split("\n").length };
    }

    case "search_code": {
      if (!session.repoDir) return { error: "No repo cloned yet. Call clone_repo first." };
      const max = args.max_results || 50;
      const matches = grepDir(session.repoDir, args.pattern, max);
      return { pattern: args.pattern, matches, total: matches.length };
    }

    case "get_file_info": {
      if (!session.repoDir) return { error: "No repo cloned yet. Call clone_repo first." };
      const fp = path.join(session.repoDir, args.file_path);
      if (!fp.startsWith(session.repoDir)) return { error: "Path traversal not allowed" };
      if (!fs.existsSync(fp)) return { error: `Not found: ${args.file_path}` };
      const stat = fs.statSync(fp);
      const lineCount = stat.isFile()
        ? fs.readFileSync(fp, "utf-8").split("\n").length
        : null;
      return {
        file: args.file_path,
        size: stat.size,
        modified: stat.mtime.toISOString(),
        lines: lineCount,
        isDirectory: stat.isDirectory(),
      };
    }

    case "get_directory_tree": {
      if (!session.repoDir) return { error: "No repo cloned yet. Call clone_repo first." };
      const startDir = args.subdir
        ? path.join(session.repoDir, args.subdir)
        : session.repoDir;
      if (!startDir.startsWith(session.repoDir)) return { error: "Path traversal not allowed" };
      const maxDepth = args.max_depth || 3;

      function buildTree(dir, depth = 0, prefix = "") {
        if (depth >= maxDepth) return prefix + "...\n";
        let result = "";
        const entries = fs.readdirSync(dir, { withFileTypes: true })
          .filter((e) => !e.name.startsWith("."))
          .sort((a, b) => a.name.localeCompare(b.name));
        entries.forEach((entry, i) => {
          const isLast = i === entries.length - 1;
          const connector = isLast ? "└── " : "├── ";
          const nextPrefix = prefix + (isLast ? "    " : "│   ");
          result += prefix + connector + entry.name + (entry.isDirectory() ? "/" : "") + "\n";
          if (entry.isDirectory()) {
            result += buildTree(path.join(dir, entry.name), depth + 1, nextPrefix);
          }
        });
        return result;
      }

      const tree = buildTree(startDir);
      return { tree, subdir: args.subdir || "/" };
    }

    default:
      return { error: `Unknown tool: ${toolName}` };
  }
}

// ─── MCP Protocol via SSE ─────────────────────────────────────────────────────

const app = express();
app.use(express.json());

// Health check
app.get("/", (req, res) => {
  res.json({
    name: "mcp-git-explorer",
    version: "1.0.0",
    description: "MCP server that clones GitHub repos and provides file exploration tools",
    status: "running",
  });
});

// SSE endpoint — the MCP transport
app.get("/sse", (req, res) => {
  const sessionId = randomUUID();

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "Access-Control-Allow-Origin": "*",
  });

  // Send the endpoint URI for the client to POST messages to
  res.write(`event: endpoint\ndata: /messages?sessionId=${sessionId}\n\n`);

  sessions.set(sessionId, { res, repoDir: null });
  console.log(`[sse] Session ${sessionId} connected`);

  req.on("close", () => {
    sessions.delete(sessionId);
    console.log(`[sse] Session ${sessionId} disconnected`);
  });
});

// Message handler — receives JSON-RPC from the MCP client
app.post("/messages", (req, res) => {
  const sessionId = req.query.sessionId;
  const session = sessions.get(sessionId);

  if (!session) {
    return res.status(404).json({ error: "Session not found" });
  }

  const { id, method, params } = req.body;
  console.log(`[msg] ${method}`, JSON.stringify(params || {}).slice(0, 200));

  let result;

  switch (method) {
    case "initialize":
      result = {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: {
          name: "mcp-git-explorer",
          version: "1.0.0",
        },
      };
      break;

    case "notifications/initialized":
      // Acknowledgment, no response needed
      res.status(200).json({});
      return;

    case "tools/list":
      result = { tools: TOOLS };
      break;

    case "tools/call": {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const toolResult = executeTool(toolName, toolArgs, session);
      result = {
        content: [
          {
            type: "text",
            text: JSON.stringify(toolResult, null, 2),
          },
        ],
      };
      break;
    }

    case "ping":
      result = {};
      break;

    default:
      result = { error: { code: -32601, message: `Method not found: ${method}` } };
  }

  const response = { jsonrpc: "2.0", id, result };

  // Send via SSE
  session.res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);

  // Also respond to the POST
  res.status(202).json({ status: "ok" });
});

// CORS preflight
app.options("*", (req, res) => {
  res.set({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.sendStatus(204);
});

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`✅ MCP Git Explorer running on port ${PORT}`);
  console.log(`   SSE endpoint: http://localhost:${PORT}/sse`);
  console.log(`   Health check: http://localhost:${PORT}/`);
});
