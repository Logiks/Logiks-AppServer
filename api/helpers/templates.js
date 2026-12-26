//Template Processing Helper
//TEMPLATES.process("", {typeo:"sql"}, {}, {}, ctx);

const ejs = require("ejs");
const Handlebars = require("handlebars");
const pug = require("pug");
const { Liquid } = require("liquidjs");

// Shared Liquid instance
const liquid = new Liquid({
    strictFilters: false,
    strictVariables: false,
    outputEscape: "escape",
    // Empty in-memory file system: {% include %}, {% render %} and {% layout %} cannot read from disk
    templates: {}
});

// Compiled template cache
const TEMPLATE_CACHE = new Map();

const MAX_TEMPLATE_CACHE = 500;

module.exports = {

	initialize : function() {
        log_boot("\x1b[36m%s\x1b[0m","Template Engine Initialized");
    },

    listEngines: function() {
        return ["default", "ejs", "handlebars", "pug", "liquid", "liquidjs"];
    },

    loadTemplate: async function(templateCode, data, ctx) {
        const templateObj = await _DB.db_findOne("appdb", "do_templates", "*", {template_code: templateCode, blocked: "false", guid: ctx.meta.user.guid}, 'id DESC', true);
        if(!templateObj) throw new LogiksError("Template not found: " + templateCode, 404, "TEMPLATE_NOT_FOUND");

        if(!templateObj.params) templateObj.params = {};
        else {
            try {
                templateObj.params = JSON.parse(templateObj.params);
            } catch(err) {
                templateObj.params = {};
            }
        }
        
        var templateContent = await this.process(templateObj.template_engine, templateObj.template_content, templateObj.sql_source, data, templateObj.params, ctx);

        return {
            content: `<style>${templateObj.template_style}</style>${templateContent}`,
            subject: templateObj.subject
        };
    },

    process: async function(templateEngine, template, sqlSource, data = {}, params = {}, ctx) {
        if(!template) return "";

        if(!data) data = {};
        if(!params) params = {};

        if(!sqlSource) sqlSource = [];
        else if(typeof sqlSource == "string") sqlSource = sqlSource.split("\n"); // one query per line
        else if(!Array.isArray(sqlSource)) sqlSource = [sqlSource];

        sqlSource = sqlSource.filter(q => typeof q == "string" ? q.trim().length > 0 : Boolean(q));

        const tempDataLookup = _.extend(_.omit(_.extend({}, params, data, ctx?.params), ["sessionId", "user"]), ctx?.meta);

        var FINAL_DATA = {};
        for (let k = 0; k < sqlSource.length; k++) {
            const sqlObj = sqlSource[k];
            const sqlQuery = await QUERY.parseQuery(sqlObj, {}, tempDataLookup);
            const dbkey = sqlObj?.dbkey ? sqlObj.dbkey : "appdb";

            const dbResponse = await _DB.db_query(dbkey, sqlQuery, {});
            const dbData = dbResponse?.results || [];

            FINAL_DATA[k] = dbData;
        }
        FINAL_DATA['DATA'] = tempDataLookup;
        
        const engine = (templateEngine || "default").toLowerCase();

        try {

            const compiled = getCompiledTemplate(engine, template);

            switch (engine) {

                case "ejs":
                case "handlebars":
                case "pug":
                    return compiled(FINAL_DATA);

                case "liquid":
                case "liquidjs":
                    return await liquid.render(compiled, FINAL_DATA);

                default: {
                    // {{key}} and {{DATA.key}} read from DATA; values are HTML escaped
                    const lookup = _.extend({}, tempDataLookup, _.mapKeys(tempDataLookup, (v, k) => `DATA.${k}`), FINAL_DATA);
                    return _replace(template, lookup, true, _.escape);
                }
            }

        } catch (err) {

            console.error("Template Processing Error:", {
                engine: engine,
                error: err.message
            });

            throw new Error(
                `Template processing failed [${engine}]: ${err.message}`
            );
        }

        // switch(templateEngine) {
        //     case "ejs":
        //         return await ejs.render(template, FINAL_DATA, {
        //                 async: false,
        //                 rmWhitespace: false
        //             });
        //     case "handlebars":
        //         const Handlebars = require("handlebars");

        //         const compiledTemplate = Handlebars.compile(template, {
        //                 noEscape: false,
        //                 strict: false
        //             });

        //         // Render with FINAL_DATA
        //         return compiledTemplate(FINAL_DATA);
        //     case "pug":
        //         const pug = require("pug");

        //         return pug.render(template, {
        //             ...FINAL_DATA,
        //             pretty: false
        //         });
        //     case "liquid":
        //     case "liquidjs":
        //         const { Liquid } = require("liquidjs");

        //         const liquid = new Liquid({
        //             strictFilters: false,
        //             strictVariables: false,
        //             outputEscape: "escape"
        //         });

        //         return await liquid.parseAndRender(template, FINAL_DATA);
        //     default:
        //         return _replace(template, FINAL_DATA);
        // }
    }
}


function getCompiledTemplate(engine, template) {

    engine = (engine || "default").toLowerCase();

    const cacheKey = engine + ":" + template;

    if (TEMPLATE_CACHE.has(cacheKey)) {
        // Refresh LRU position
        const cached = TEMPLATE_CACHE.get(cacheKey);

        TEMPLATE_CACHE.delete(cacheKey);
        TEMPLATE_CACHE.set(cacheKey, cached);

        return cached;
    }

    let compiled;

    switch (engine) {

        case "ejs":
            compiled = ejs.compile(template, {
                async: false,
                rmWhitespace: false
            });
            break;

        case "handlebars":
            compiled = Handlebars.compile(template, {
                noEscape: false,
                strict: false
            });
            break;

        case "pug":
            compiled = pug.compile(template, {
                pretty: false
            });
            break;

        case "liquid":
        case "liquidjs":
            compiled = liquid.parse(template);
            break;

        default:
            compiled = null;
    }

    if (compiled) {

        if (TEMPLATE_CACHE.size >= MAX_TEMPLATE_CACHE) {
            const oldestKey = TEMPLATE_CACHE.keys().next().value;
            TEMPLATE_CACHE.delete(oldestKey);
        }

        TEMPLATE_CACHE.set(cacheKey, compiled);
    }

    return compiled;
}