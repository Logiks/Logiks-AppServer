"use strict";

const { Readable } = require('stream');

// const mime = require("mime-types");

// /api/modules/reports/doc.main
// /api/modules/forms/doc.main
// /api/modules/dashboards/doc.main

// PAGES
// /api/modules/docs/main
// /api/modules/pages/docs.main

// Components
// /api/modules/components/docs.main

const COMPONENT_CACHE = {};

// module / plugin / file names come from the URL and become a broker service name (`<name>.source`) and a file name
function assertSafeNames(...names) {
	for(const n of names) {
		if(!/^[A-Za-z0-9_\-]+(\.[A-Za-z0-9_\-]+)*$/.test(String(n || ""))) {
			throw new LogiksError("Invalid module or file name", 400, "INVALID_NAME");
		}
	}
}

module.exports = {
	name: "modules",

	actions: {
		//For supporting
		// /api/modules/reports/lead.main
		// /api/modules/lead/main
		fetchModule: {
			rest: {
				method: "GET",
				// fullPath: "/api/modules/:module/:item?/:operation?/:refid?"///:action/:item?
				fullPath: "/api/modules/:module{/:item}{/:operation}{/:refid}"
			},
			async handler(ctx) {
				if(CONFIG.disable_cache.modules) ctx.params.recache = true;
				if(!ctx.params.item) return false;
				assertSafeNames(ctx.params.module, ...String(ctx.params.item).split("."));
				
				const moduleName = ctx.params.module;
				var item = ctx.params.item.split(".");
				
				// console.log("MODULE_HANDLER", ctx.params, item.length, item);

				if(item.length>1) {
					var pluginID = item[0];
					var submoduleFile = item[1];
					var modname = moduleName.substring(moduleName.length-1,moduleName.length)=="s"?moduleName.substring(0,moduleName.length-1):moduleName;

					if(CONFIG.JSON_MODULES.indexOf(moduleName)>=0) {
						submoduleFile = `${submoduleFile}.json`;
					}

					if(process.env.NODE_ENV== "development" || ctx.params.recache===true || ctx.params.recache==="true") {
						if(COMPONENT_CACHE[`${pluginID}:${moduleName}:${submoduleFile}`]) delete COMPONENT_CACHE[`${pluginID}:${moduleName}:${submoduleFile}`];
					}

					if(COMPONENT_CACHE[`${pluginID}:${moduleName}:${submoduleFile}`]) {
						return {
							"component": modname,
							"content": await JSONPROCESSOR.processJSONComponent(COMPONENT_CACHE[`${pluginID}:${moduleName}:${submoduleFile}`].data, ctx.params.item, ctx.params.module, ctx)
						};
					}

					const fileContent = await ctx.call(`${pluginID}.source`, {folder: moduleName, file: submoduleFile, params: ctx.params});

					COMPONENT_CACHE[`${pluginID}:${moduleName}:${submoduleFile}`] = {
							component: modname,
							data: fileContent,
							version: Date.now(),
							updatedAt: Date.now()
						};
					
					return {
						"component": modname,
						"content": await JSONPROCESSOR.processJSONComponent(fileContent, ctx.params.item, ctx.params.module, ctx)
					};
				} else {
					var submoduleFile = ctx.params.item+".json";
					const pluginID = moduleName;

					if(process.env.NODE_ENV== "development" || ctx.params.recache===true || ctx.params.recache==="true") {
						if(COMPONENT_CACHE[`PAGE:${moduleName}:${submoduleFile}`]) delete COMPONENT_CACHE[`PAGE:${moduleName}:${submoduleFile}`];
					}

					if(COMPONENT_CACHE[`PAGE:${moduleName}:${submoduleFile}`]) {
						return {
							"component": "page",
							"content": await JSONPROCESSOR.processJSONComponent(COMPONENT_CACHE[`PAGE:${moduleName}:${submoduleFile}`].data, ctx.params.item, ctx.params.module, ctx)
						};
					}
					
					const fileContent = await ctx.call(`${pluginID}.source`, {folder: "pages", file: submoduleFile, params: ctx.params});

					COMPONENT_CACHE[`PAGE:${moduleName}:${submoduleFile}`] = {
							component: "page",
							data: fileContent,
							version: Date.now(),
							updatedAt: Date.now()
						};

					return {
						"component": "page",
						"content": await JSONPROCESSOR.processJSONComponent(fileContent, ctx.params.item, ctx.params.module, ctx)
					};
				}
			}
		},
		fetchComponent: {
			rest: {
				method: "GET",
				// fullPath: "/api/modules/:module/component/:item?"
				fullPath: "/api/modules/:module/component{/:item}"
			},
			async handler(ctx) {
				if(CONFIG.disable_cache.modules) ctx.params.recache = true;
				
				const moduleName = ctx.params.module;
				var fileName = ctx.params.item;
				assertSafeNames(moduleName, fileName);
				

				if(process.env.NODE_ENV== "development" || ctx.params.recache===true || ctx.params.recache==="true") {
					if(COMPONENT_CACHE[`COMPONENTS:${moduleName}:${fileName}`]) delete COMPONENT_CACHE[`COMPONENTS:${moduleName}:${fileName}`];
				}

				if(COMPONENT_CACHE[`COMPONENTS:${moduleName}:${fileName}`]) {
					return Readable.from(COMPONENT_CACHE[`COMPONENTS:${moduleName}:${fileName}`].data);
				}

				const fileContent = await ctx.call(`${moduleName}.source`, {folder: "component", file: fileName, params: ctx.params});
				if(!fileContent) {
					throw new LogiksError(
						"Invalid Component",
						404,
						"COMPONENT_NOT_FOUND"
					);
				}
				COMPONENT_CACHE[`COMPONENTS:${moduleName}:${fileName}`] = {
						data: fileContent,
						version: Date.now(),
						updatedAt: Date.now()
					};

				return Readable.from(fileContent);
				// return fileContent;
			}
		},
		fetchService: {
			rest: {
				method: "POST",
				// fullPath: "/api/requests/:moduleId/:actionId?"
				fullPath: "/api/requests/:moduleId{/:actionId}"
			},
			async handler(ctx) {
				const moduleName = ctx.params.moduleId;
				const actionId = ctx.params.actionId;

				// Only plain service / action names, and only what CONFIG.request_whitelist.actions lists
				if(!actionId || !/^[A-Za-z0-9_\-.]+$/.test(String(moduleName)) || !/^[A-Za-z0-9_\-.]+$/.test(String(actionId))) {
					throw new LogiksError("Invalid service or action name", 400, "INVALID_NAME");
				}
				
				var cmdString = `${moduleName}.${actionId}`;

				// Internal services and the auth / admin namespaces are never reachable through this endpoint
				const alwaysBlocked = ["auth.*", "admin.*", "worker.*", "$node.*"];
				if(cmdString.startsWith("$") || _matchWhitelist(alwaysBlocked, cmdString) || !_matchWhitelist(CONFIG.request_whitelist?.actions, cmdString)) {
					throw new LogiksError(
						"This action is not available through requests",
						403,
						"ACTION_NOT_WHITELISTED"
					);
				}

				console.debug("SERVICE_HANDLER", cmdString);

				const a1 = await ctx.call(cmdString, ctx.params);
                return {"status": "okay", "results": a1};
			}
		},
		fetchUI: {
			rest: {
				method: "GET",
				// fullPath: "/api/ui/:module/:asset1?/:asset2?"
				fullPath: "/api/ui/:module{/:asset1}{/:asset2}"
			},
			async handler(ctx) {
				const moduleName = ctx.params.module;
				const asset1 = ctx.params.asset1;
				const asset2 = ctx.params.asset2;

				var cmdString = `${moduleName}.www`;

				console.debug("UI_ASSET_HANDLER", cmdString, {folder: asset1, file: asset2});

				if(!asset2 || asset2.length<=0) {
					const folder = "";
					const file = asset1;

					const fileContent = await ctx.call(cmdString, {folder: folder, file: file});
				
                	return Readable.from(fileContent);
				} else {
					const folder = asset1;
					const file = asset2;

					const fileContent = await ctx.call(cmdString, {folder: folder, file: file});
				
                	return Readable.from(fileContent);
				}
			}
		}
	}
};