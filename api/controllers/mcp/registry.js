//MCP tool registry.
//
//Holds two kinds of tools:
//  - system tools (./tools/*.js) - always available, implemented in core.
//  - plugin tools - declared per-plugin in a tools.json manifest next to
//    that plugin's logiks.json (see ./schema/tools.schema.json for the
//    format, ./schema/tools.example.json for a worked example). The Worker
//    reports them to the AppServer as a `tools` array in its
//    system.registerWorker call, the same way it reports `policies`, and
//    system.plugins hands every live worker's tools back as TOOLS. The
//    registry re-reads that list whenever a worker registers or leaves, and on
//    a slow timer, so a plugin's tools appear and disappear with its worker.

const SYSTEM_TOOLS = require("./tools/index.js");

const TOOLS = new Map();

function registerTool(definition, handler, source = "system") {
    if (!definition || !definition.name || typeof handler !== "function") {
        throw new Error("registerTool requires a definition with a `name` and a handler function");
    }
    TOOLS.set(definition.name, { definition, handler, source });
}

function registerSystemTools() {
    for (const tool of SYSTEM_TOOLS) {
        registerTool(tool.definition, tool.handler, "system");
    }
}

const NAME_RE = /^[a-zA-Z0-9_-]{1,40}$/;
const NAMESPACE_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const ACTION_RE = /^[a-zA-Z0-9_.-]+\.[a-zA-Z0-9_]+$/;
const MAX_TOOL_NAME = 64;//OpenAI's tool-name limit, and the convention other hosts follow

const PLUGIN_TOOL_NAMES = new Set();//names registered from a worker's tools.json, so a refresh can drop the ones that went away

//A worker reports one manifest per plugin ({namespace, plugin, tools: [...]}). The registry works on one
//flat entry per tool, so this turns manifests into entries. Entries that are already flat pass through.
function flattenManifests(list) {
    const out = [];
    for (const item of (Array.isArray(list) ? list : [])) {
        if (item && Array.isArray(item.tools)) {
            for (const tool of item.tools) {
                if (tool && typeof tool === "object") out.push({ ...tool, namespace: item.namespace, plugin: item.plugin });
            }
        } else if (item && typeof item === "object") {
            out.push(item);
        }
    }
    return out;
}

//Why a tool entry cannot be registered, or null when it is fine
function toolEntryProblem(entry) {
    if (!entry || typeof entry !== "object") return "not an object";
    if (typeof entry.namespace !== "string" || !NAMESPACE_RE.test(entry.namespace)) return "bad namespace";
    if (typeof entry.name !== "string" || !NAME_RE.test(entry.name)) return "bad name";
    if (`${entry.namespace}__${entry.name}`.length > MAX_TOOL_NAME) return `tool name longer than ${MAX_TOOL_NAME} characters`;
    if (typeof entry.description !== "string" || !entry.description.trim()) return "missing description";
    if (typeof entry.action !== "string" || !ACTION_RE.test(entry.action)) return "bad action";
    if (!entry.inputSchema || typeof entry.inputSchema !== "object" || entry.inputSchema.type !== "object") return "inputSchema must be a JSON Schema of type object";
    if (entry.policy !== undefined && typeof entry.policy !== "string") return "policy must be a string";
    return null;
}

//Reads plugin-declared tools out of system.plugins and makes them the registry's plugin tools. Tools of a
//worker that went away are dropped, new ones are added. Safe to call at any time.
async function loadPluginTools() {
    let aggregated;
    try {
        aggregated = await SERVER.getBroker().call("system.plugins", {});
    } catch (e) {
        console.error("MCP: failed to load plugin tools from system.plugins", e.message);
        return;
    }

    syncPluginTools((aggregated && aggregated.TOOLS) || []);
}

function syncPluginTools(manifestsOrEntries) {
    const wanted = flattenManifests(manifestsOrEntries);

    for (const name of Array.from(PLUGIN_TOOL_NAMES)) {
        TOOLS.delete(name);
        PLUGIN_TOOL_NAMES.delete(name);
    }

    for (const entry of wanted) {
        registerPluginTool(entry);
    }
}

function registerPluginTool(entry) {
    const problem = toolEntryProblem(entry);
    if (problem) {
        console.error(`MCP: skipping plugin tool '${entry && entry.namespace}__${entry && entry.name}' (${problem})`);
        return;
    }

    const toolName = `${entry.namespace}__${entry.name}`;

    if (TOOLS.has(toolName)) {
        console.error(`MCP: tool name collision on '${toolName}' - keeping the first registration, skipping '${entry.plugin || "unknown plugin"}'`);
        return;
    }

    registerTool(
        {
            name: toolName,
            description: entry.description,
            inputSchema: entry.inputSchema
        },
        async function pluginToolHandler(args, ctx) {
            if (entry.policy) {
                const allowed = await RBAC.checkPolicy(ctx, entry.policy, false);
                if (!allowed) {
                    const err = new Error(`Not authorized to use '${toolName}': missing policy '${entry.policy}'`);
                    err.code = "FORBIDDEN";
                    throw err;
                }
            }

            return await SERVER.getBroker().call(entry.action, args || {}, { meta: (ctx && ctx.meta) || {} });
        },
        entry.plugin || "plugin"
    );
    PLUGIN_TOOL_NAMES.add(toolName);
}

// System tools read schema and rows from any configured database for every tenant, so they are limited to platform
// admins (CONFIG.platform_admin), not to a tenant's own "admin" role. CONFIG.mcp.system_tool_privileges can add privileges.
function canUseSystemTools(ctx) {
    const user = ctx && ctx.meta && ctx.meta.user;
    if (!user) return false;

    const extra = (CONFIG.mcp && Array.isArray(CONFIG.mcp.system_tool_privileges)) ? CONFIG.mcp.system_tool_privileges : [];
    return _isPlatformAdmin(user) || extra.includes(user.privilege);
}

function listTools(ctx) {
    const allowSystem = canUseSystemTools(ctx);
    return Array.from(TOOLS.values())
        .filter((t) => t.source !== "system" || allowSystem)
        .map((t) => t.definition);
}

async function callTool(name, args, ctx) {
    const tool = TOOLS.get(name);
    if (!tool) {
        const err = new Error(`Unknown tool: ${name}`);
        err.code = "TOOL_NOT_FOUND";
        throw err;
    }

    if (tool.source === "system" && !canUseSystemTools(ctx)) {
        const err = new Error(`Not authorized to use '${name}'`);
        err.code = "FORBIDDEN";
        throw err;
    }

    return await tool.handler(args || {}, ctx);
}

module.exports = {
    registerTool,
    registerSystemTools,
    loadPluginTools,
    syncPluginTools,
    flattenManifests,
    toolEntryProblem,
    listTools,
    callTool
};
