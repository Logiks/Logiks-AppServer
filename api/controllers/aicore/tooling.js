//MCP tool bridge for AICore (not the tooling *server* - that is
//api/controllers/tooling.js, global TOOLING).
//Wraps the existing MCP tool registry directly (in-process, no HTTP hop) -
//AICore does not have its own separate tool system, it uses the same local
//tools MCP clients see via tools/list and tools/call.

const { AsyncLocalStorage } = require("async_hooks");
const REGISTRY = require("../mcp/registry.js");

//Inside the local worker lane the registry here has only the built-in tools (the broker lives in the main process),
//so a run there gets its tool list with the job and has its tool calls carried out by the main process. withRemote()
//scopes that to one run; elsewhere the registry is used directly.
const REMOTE = new AsyncLocalStorage();

module.exports = {

    //remote: { tools: [definitions], call: async (name, args) => result }
    withRemote: function(remote, fn) {
        return REMOTE.run(remote, fn);
    },

    //Full MCP tool catalog, optionally narrowed to a persona's allowed_tools list.
    list: function(ctx, allowedTools = null) {
        const remote = REMOTE.getStore();
        const tools = remote ? remote.tools : REGISTRY.listTools(ctx);
        if (!Array.isArray(allowedTools) || allowedTools.length === 0) return tools;
        return tools.filter(t => allowedTools.indexOf(t.name) >= 0);
    },

    run: async function(toolId, args = {}, ctx) {
        const remote = REMOTE.getStore();
        if (remote) return await remote.call(toolId, args);
        return await REGISTRY.callTool(toolId, args, ctx);
    }
}
