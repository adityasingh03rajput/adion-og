// og/init.js — One-command `adion-og init` setup for .mcp.json, AGENTS.md,
// and Claude Code PreToolUse Read hook. Pure-ish (takes io) for unit testing.

export const GITHUB_PKG = 'github:adityasingh03rajput/adion-og';

const AGENTS_MARKER = '<!-- adion-og -->';
const AGENTS_SNIPPET = `${AGENTS_MARKER}
## ObjectGraph (\`.og\`) & Selective Reading
For \`.og\` files (or when \`adion-og\` MCP tools are available), do **not** read large files in full.
Call \`og_search_index\` first, then \`og_resolve_context\` with only the node IDs you need.
`;

function parseJsonSafe(raw, fallback) {
  if (!raw || !raw.trim()) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

export async function initProject(opts = {}, io) {
  const targetDir = opts.dir || '.';
  const mcpTarget = opts.mcpTarget || '.';
  const actions = [];

  const readOpt = async (path) => {
    try { return await io.readFile(path); } catch { return null; }
  };

  // 1. .mcp.json
  if (opts.mcp !== false) {
    const mcpPath = `${targetDir}/.mcp.json`.replace(/\\/g, '/');
    const existing = parseJsonSafe(await readOpt(mcpPath), {});
    existing.mcpServers = existing.mcpServers || {};
    existing.mcpServers['adion-og'] = {
      command: 'npx',
      args: ['-y', GITHUB_PKG, 'mcp', mcpTarget],
    };
    await io.writeFile(mcpPath, JSON.stringify(existing, null, 2) + '\n');
    actions.push(`configured ${mcpPath} (adion-og MCP server)`);
  }

  // 2. AGENTS.md
  if (opts.agents !== false) {
    const agentsPath = `${targetDir}/AGENTS.md`.replace(/\\/g, '/');
    const existing = await readOpt(agentsPath);
    if (existing === null) {
      await io.writeFile(agentsPath, AGENTS_SNIPPET);
      actions.push(`created ${agentsPath}`);
    } else if (!existing.includes(AGENTS_MARKER)) {
      const sep = existing.endsWith('\n') ? '\n' : '\n\n';
      await io.writeFile(agentsPath, existing + sep + AGENTS_SNIPPET);
      actions.push(`updated ${agentsPath}`);
    } else {
      actions.push(`${agentsPath} already configured`);
    }
  }

  // 3. Claude Code PreToolUse Read hook (.claude/settings.local.json)
  if (opts.hook !== false) {
    const hookPath = `${targetDir}/.claude/settings.local.json`.replace(/\\/g, '/');
    const cfg = parseJsonSafe(await readOpt(hookPath), {});
    cfg.hooks = cfg.hooks || {};
    cfg.hooks.PreToolUse = Array.isArray(cfg.hooks.PreToolUse) ? cfg.hooks.PreToolUse : [];
    const already = cfg.hooks.PreToolUse.some((h) =>
      h?.matcher === 'Read' && JSON.stringify(h).includes('adion-og'));
    if (!already) {
      cfg.hooks.PreToolUse.push({
        matcher: 'Read',
        hooks: [{ type: 'command', command: `npx -y ${GITHUB_PKG} hook --claude` }],
      });
      await io.writeFile(hookPath, JSON.stringify(cfg, null, 2) + '\n');
      actions.push(`configured ${hookPath} (Read PreToolUse hook)`);
    } else {
      actions.push(`${hookPath} already configured`);
    }
  }

  return { actions };
}
