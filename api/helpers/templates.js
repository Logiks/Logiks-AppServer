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
        
        const debug = String(templateObj.debug).trim().toLowerCase() === "true";
        const processed = await this.process(templateObj.template_engine, templateObj.template_content, templateObj.sql_source, data, templateObj.params, ctx, debug, templateObj.func_name);
        const templateContent = debug ? processed.content : processed;

        const response = {
            content: `<style>${templateObj.template_style}</style>${templateContent}`,
            subject: templateObj.subject
        };


        if (debug) response.data = processed.data;

        return response;

        /**
        return {
            content: `<style>${templateObj.template_style}</style>${templateContent}`,
            subject: templateObj.subject
        };
        */
    },

    process: async function(templateEngine, template, sqlSource, data = {}, params = {}, ctx, includeData = false, funcName = "") {
        if(!template) return includeData ? { content: "", data: {} } :  "";

        if(!data) data = {};
        if(!params) params = {};

        if(!sqlSource) sqlSource = [];
        else if(typeof sqlSource == "string") sqlSource = sqlSource.split("\n"); // one query per line
        else if(!Array.isArray(sqlSource)) sqlSource = [sqlSource];

        sqlSource = sqlSource.filter(q => typeof q == "string" ? q.trim().length > 0 : Boolean(q));

        const tempDataLookup = _.extend(_.omit(_.extend({}, params, data, ctx?.params), ["sessionId", "user"])/*, ctx?.meta*/);

        var FINAL_DATA = {DATA: {}}
        for (let k = 0; k < sqlSource.length; k++) {
            const sqlObj = sqlSource[k];
            const sqlQuery = await QUERY.parseQuery(sqlObj, {}, tempDataLookup);
            const dbkey = sqlObj?.dbkey ? sqlObj.dbkey : "appdb";

            const dbResponse = await _DB.db_query(dbkey, sqlQuery, {});
            const dbData = dbResponse?.results || [];

            FINAL_DATA['DATA'][k] = dbData;
        }
        //FINAL_DATA['DATA1'] = tempDataLookup;
        FINAL_DATA['DATA'] = stripTableNames(FINAL_DATA['DATA']);
        FINAL_DATA['DATA'] = _.extend(FINAL_DATA['DATA'], tempDataLookup);

        if (funcName) {
            // Plugin/service results extend DATA and can be used by every template engine.
            const functionData = await MISC.executeFunctionByName(funcName, _.extend({}, FINAL_DATA.DATA), ctx);
            if (functionData && typeof functionData === "object" && !Array.isArray(functionData)) {
                _.extend(FINAL_DATA.DATA, functionData);
            }
        }

        const engine = (templateEngine || "default").toLowerCase();
        try {

            const compiled = getCompiledTemplate(engine, template);
            let rendered;
            switch (engine) {

                case "ejs":
                case "handlebars":
                case "pug":
                    rendered = compiled(FINAL_DATA);
                    break;

                case "liquid":
                case "liquidjs":
                    rendered = await liquid.render(compiled, FINAL_DATA);
                    break;

                default: {
                    // {{key}} and {{DATA.key}} read from DATA; values are HTML escaped
                    const lookup = _.extend({}, tempDataLookup, _.mapKeys(tempDataLookup, (v, k) => `DATA1.${k}`), FINAL_DATA);
                    rendered = _replace(template, lookup, true, _.escape);
                }
            }

            return includeData ? { content: rendered, data: FINAL_DATA } : rendered;

        } catch (err) {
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

function stripTableNames(data) {
  if (Array.isArray(data)) {
    return data.map(stripTableNames);
  }

  if (
    data instanceof Date ||
    data instanceof RegExp ||
    data instanceof Map ||
    data instanceof Set ||
    data instanceof ArrayBuffer ||
    ArrayBuffer.isView(data)
  ) {
    return data;
  }

  if (data !== null && typeof data === "object") {
    const proto = Object.getPrototypeOf(data);
    if (proto !== Object.prototype && proto !== null) {
      return data;
    }

    return Object.fromEntries(
      Object.entries(data).map(([key, value]) => {
        const dotIndex = key.indexOf(".");
        const cleanKey = dotIndex !== -1 ? key.slice(dotIndex + 1) : key;
        return [cleanKey, stripTableNames(value)];
      })
    );
  }

  return data;
}