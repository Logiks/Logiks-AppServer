// JSON Object Processor
// This helper is responsible for multiple key updates to all JSON objects that goes through the system

module.exports = {

    initialize: function() {
        // console.log("\x1b[36m%s\x1b[0m","DBOperation Engine Initialized");
    },

    processJSONComponent: async function(jsonObj, objId, moduleId, ctx) {
        // console.log("processJSONComponent", objId, moduleId, jsonObj);

        try {
            if(typeof jsonObj == "string") jsonObj = JSON.parse(jsonObj);
        } catch(e) {}
        
        if(!jsonObj) return false;

        
        //Process For Policies
        if(jsonObj.policy && jsonObj.policy.length>0) {
            var isAllowed = await checkAccessPolicy(ctx, jsonObj.policy, {type: moduleId, objId, moduleId, ...jsonObj});//false
            if(!isAllowed) {
                throw new LogiksError(
                    "Forbidden",
                    403,
                    "FORBIDDEN_ADMIN_ONLY"
                );
            }
        }
        jsonObj = await RBAC.processJSONComponent(ctx, jsonObj);

        //Process For Query
        try {
            var tempObj = _.cloneDeep(jsonObj);
            if(typeof tempObj == "string") tempObj  = JSON.parse(tempObj);
            
            switch(moduleId) {
                case "forms":
                case "infoview":
                    if(tempObj.source && tempObj.source.type=="sql") {
                        const operationId = ctx.params.operation?ctx.params.operation:"fetch";
                        const refid = ctx.params.refid?ctx.params.refid:0;
                        tempObj.source.refid = refid;

                        const dbOpsID = await DBOPS.storeDBOpsQuery(tempObj.source, tempObj.fields, operationId, tempObj.forcefill?tempObj.forcefill:{}, ctx.meta.user, {objId, moduleId, "refid": tempObj.source.refid}, tempObj.hooks?tempObj.hooks:{}, ctx);
                        tempObj.source = {
                            "type": "sql",
                            "dbopsid": dbOpsID
                        };
                    }
                    tempObj.fields = await JSONPROCESSOR.processFormFields(tempObj.fields, ctx, objId, moduleId);

                    if(tempObj.actions) {
                        const actionList1 = Object.keys(tempObj.actions);
                        for (var i = actionList1.length - 1; i >= 0; i--) {
                            const k = actionList1[i];
                            const v = tempObj.actions[k];

                            if(v.policy && v.policy.length>0) {
                                var isAllowed = await checkAccessPolicy(ctx, v.policy, {type: moduleId, objId, moduleId, ...jsonObj});
                                if(!isAllowed) {
                                    delete tempObj.actions[k];
                                    continue;
                                }
                            }

                            if(v.payload) {
                                const payloadId = `${objId}.${moduleId}.actions.${k}`;
                                _CACHE.storeDataEx(payloadId, v.payload, 60*60*24*7);//7 days
                                tempObj.actions[k].payload = payloadId;
                            }
                        }
                    }
                    

                    if(tempObj.infoview && tempObj.infoview.groups) {
                        const groupList = Object.keys(tempObj.infoview.groups);
                        for (var i = groupList.length - 1; i >= 0; i--) {
                            const k = groupList[i];
                            const v = tempObj.infoview.groups[k];

                            if(v.policy && v.policy.length>0) {
                                var isAllowed = await checkAccessPolicy(ctx, v.policy, {type: moduleId, objId, moduleId, ...jsonObj});
                                if(!isAllowed) {
                                    delete tempObj.infoview.groups[k];
                                    continue;
                                }
                            }

                            if(v.actions) {
                                const actionList = Object.keys(v.actions);
                                for (var i = actionList.length - 1; i >= 0; i--) {
                                    const k = actionList[i];
                                    const v = v.actions[k];

                                    if(v.policy && v.policy.length>0) {
                                        var isAllowed = await checkAccessPolicy(ctx, v.policy, {type: moduleId, objId, moduleId, ...jsonObj});
                                        if(!isAllowed) {
                                            delete tempObj.infoview.groups[k].actions[k];
                                            continue;
                                        }
                                    }
                                    if(v.payload) {
                                        const payloadId = `${objId}.${moduleId}.actions.${k}`;
                                        _CACHE.storeDataEx(payloadId, v.payload, 60*60*24*7);//7 days
                                        tempObj.infoview.groups[k].actions[k].payload = payloadId;
                                    }
                                }
                            }

                            if(v.config && v.config.table) {
                                if(!tempObj.infoview.groups[k].config.columns && tempObj.infoview.groups[k].config.cols) {
                                    tempObj.infoview.groups[k].config.columns = tempObj.infoview.groups[k].config.cols;
                                    delete tempObj.infoview.groups[k].config.cols;
                                }
                                const newRefID1 = `${objId}.infoviewTable.${k}`;
                                tempObj.infoview.groups[k].config = {
                                    ...v.config,
                                    queryid: await QUERY.storeQuery(v.config, ctx.meta.user, false, {objId: newRefID1, moduleId, "refid": `infoview.groups.${k}`}, ctx),
                                };

                                if(tempObj.infoview.groups[k].config.table) delete tempObj.infoview.groups[k].config.table;
                                if(tempObj.infoview.groups[k].config.columns) delete tempObj.infoview.groups[k].config.columns;
                                if(tempObj.infoview.groups[k].config.where) delete tempObj.infoview.groups[k].config.where;
                            }

                            if(v.config && v.config.form && v.config.form.source && v.config.form.source.type=="sql") {
                                if(v.config.hooks) v.config.form.source.hooks = v.config.hooks;
                                v.config.form.source.refid = tempObj.source.refid;
                                const newRefID = `${objId}.infoview.${k}`;
                                const dbOpsID = await DBOPS.storeDBOpsQuery(v.config.form.source, v.config.form.fields, "fetch", v.config.form.forcefill?v.config.form.forcefill:{}, ctx.meta.user, {objId: newRefID, moduleId, "refid": tempObj.source.refid}, v.config.form.hooks?v.config.form.hooks:{}, ctx);
                                v.config.form.source = {
                                    "type": "sql",
                                    "dbopsid": dbOpsID
                                };

                                if(v.config.form.fields) {
                                    v.config.form.fields = await JSONPROCESSOR.processFormFields(v.config.form.fields, ctx, objId, moduleId);
                                }
                            }

                            if(v.config && v.config['popup.form'] && v.config['popup.form'].source && v.config['popup.form'].source.type=="sql") {
                                if(v.config.hooks) v.config['popup.form'].source.hooks = v.config.hooks;
                                v.config['popup.form'].source.refid = tempObj.source.refid;
                                const newRefID1 = `${objId}.infoview_popup.${k}`;
                                const dbOpsID = await DBOPS.storeDBOpsQuery(v.config['popup.form'].source, v.config['popup.form'].fields, "fetch", v.config['popup.form'].forcefill?v.config['popup.form'].forcefill:{}, ctx.meta.user, {objId: newRefID1, moduleId, "refid": tempObj.source.refid}, v.config['popup.form'].hooks?v.config['popup.form'].hooks:{}, ctx);
                                v.config['popup.form'].source = {
                                    "type": "sql",
                                    "dbopsid": dbOpsID
                                };
                                if(v.config['popup.form'].fields) {
                                    v.config['popup.form'].fields = await JSONPROCESSOR.processFormFields(v.config['popup.form'].fields, ctx, objId, moduleId);
                                }
                            }
                        };
                    }
                    
                    jsonObj = tempObj;
                    break;
                case "dashboards":
                case "dashboard":
                    const cardList = Object.keys(tempObj?.cards || {});
                    for (var i = cardList.length - 1; i >= 0; i--) {
                        const k = cardList[i];
                        const v = tempObj.cards[k];

                        if(v.policy && v.policy.length>0) {
                            var isAllowed = await checkAccessPolicy(ctx, v.policy, {type: moduleId, objId, moduleId, ...jsonObj});
                            if(!isAllowed) {
                                delete tempObj.cards[k];
                                continue;
                            }
                        }

                        if(v.source && v.source.type && v.source.type=="sql") {
                            tempObj.cards[k].source = {
                                type: "sql",
                                queryid: await QUERY.storeQuery(v.source, ctx.meta.user, false, {objId, moduleId, "refid": `cards.${k}`}, ctx),
                            };
                        }
                    }
                    if(tempObj.filters) {
                        const filterList = Object.keys(tempObj.filters);
                        for (var i = filterList.length - 1; i >= 0; i--) {
                            const k = filterList[i];
                            const v = tempObj.filters[k];
                            if(v.table) {
                                tempObj.filters[k] = {
                                    ...v,
                                    queryid: await QUERY.storeQuery(v.filter, ctx.meta.user, false, {objId, moduleId, "refid": `filters.${k}`}, ctx),
                                };
                                if(tempObj.filters[k].table) delete tempObj.filters[k].table;
                                if(tempObj.filters[k].columns) delete tempObj.filters[k].columns;
                                if(tempObj.filters[k].where) delete tempObj.filters[k].where;
                            }
                        }
                    }

                    if(tempObj.actions) {
                        const actionList2 = Object.keys(tempObj.actions);
                        for (var i = actionList2.length - 1; i >= 0; i--) {
                            const k = actionList2[i];
                            const v = v.actions[k];

                            if(v.policy && v.policy.length>0) {
                                var isAllowed = await checkAccessPolicy(ctx, v.policy, {type: moduleId, objId, moduleId, ...jsonObj});
                                if(!isAllowed) {
                                    delete tempObj.actions[k];
                                    continue;
                                }
                            }
                            if(v.payload) {
                                const payloadId = `${objId}.${moduleId}.actions.${k}`;
                                _CACHE.storeDataEx(payloadId, v.payload, 60*60*24*7);//7 days
                                tempObj.actions[k].payload = payloadId;
                            }
                        }
                    }

                    if(tempObj.sidebar && tempObj.sidebar.source) {
                        const sidebarList = Object.keys(tempObj.sidebar.source);
                        for (var i = sidebarList.length - 1; i >= 0; i--) {
                            const k = sidebarList[i];
                            const v = tempObj.sidebar.source[k];

                            if(v.policy && v.policy.length>0) {
                                var isAllowed = await checkAccessPolicy(ctx, v.policy, {type: moduleId, objId, moduleId, ...jsonObj});
                                if(!isAllowed) {
                                    delete tempObj.sidebar.source[k];
                                    continue;
                                }
                            }

                            if(v.type=="sql") {
                                if(!v.columns && v.cols) {
                                    v.columns = v.cols;
                                    delete v.cols;
                                }
                                
                                const queryID = await QUERY.storeQuery(v, ctx.meta.user, false, {objId, moduleId, "refid": `sidebar.source.${k}`}, ctx);
                                tempObj.sidebar.source[k] = {
                                    "type": "sql",
                                    "queryid": queryID
                                };  
                            }

                            if(v.payload) {
                                const payloadId = `${objId}.${moduleId}.sidebar.source.${k}`;
                                _CACHE.storeDataEx(payloadId, v.payload, 60*60*24*7);//7 days
                                tempObj.sidebar.source[k].payload = payloadId;
                            }
                        }
                    }

                    jsonObj = tempObj;
                    break;
                case "charts":
                    if(tempObj.source && tempObj.source.type=="sql") {
                        if(!tempObj.source.columns && tempObj.source.cols) {
                            tempObj.source.columns = tempObj.source.cols;
                            delete tempObj.source.cols;
                        }
                        
                        const queryID = await QUERY.storeQuery(tempObj.source, ctx.meta.user, false, {objId, moduleId, "refid": "source"}, ctx);
                        tempObj.source = {
                            "type": "sql",
                            "queryid": queryID
                        };
                    }

                    if(tempObj.filters) {
                        const filterList = Object.keys(tempObj.filters);
                        for (var i = filterList.length - 1; i >= 0; i--) {
                            const k = filterList[i];
                            const v = tempObj.filters[k];
                            if(v.table) {
                                tempObj.filters[k] = {
                                    ...v,
                                    queryid: await QUERY.storeQuery(v.filter, ctx.meta.user, false, {objId, moduleId, "refid": `filters.${k}`}, ctx),
                                };
                                if(tempObj.filters[k].table) delete tempObj.filters[k].table;
                                if(tempObj.filters[k].columns) delete tempObj.filters[k].columns;
                                if(tempObj.filters[k].where) delete tempObj.filters[k].where;
                            }
                        }
                    }

                    if(tempObj.actions) {
                        const actionList = Object.keys(tempObj.actions);
                        for (var i = actionList.length - 1; i >= 0; i--) {
                            const k = actionList[i];
                            const v = tempObj.actions[k];

                            if(v.policy && v.policy.length>0) {
                                var isAllowed = await checkAccessPolicy(ctx, v.policy, {type: moduleId, objId, moduleId, ...jsonObj});
                                if(!isAllowed) {
                                    delete tempObj.actions[k];
                                    continue;
                                }
                            }

                            if(v.payload) {
                                const payloadId = `${objId}.${moduleId}.actions.${k}`;
                                _CACHE.storeDataEx(payloadId, v.payload, 60*60*24*7);//7 days
                                tempObj.actions[k].payload = payloadId;
                            }
                        }
                    }

                    if(tempObj.buttons) {
                        const buttonList = Object.keys(tempObj.buttons);
                        for (var i = buttonList.length - 1; i >= 0; i--) {
                            const k = buttonList[i];
                            const v = tempObj.buttons[k];

                            if(v.policy && v.policy.length>0) {
                                var isAllowed = await checkAccessPolicy(ctx, v.policy, {type: moduleId, objId, moduleId, ...jsonObj});
                                if(!isAllowed) {
                                    delete tempObj.buttons[k];
                                    continue;
                                }
                            }

                            if(v.payload) {
                                const payloadId = `${objId}.${moduleId}.buttons.${k}`;
                                _CACHE.storeDataEx(payloadId, v.payload, 60*60*24*7);//7 days
                                tempObj.buttons[k].payload = payloadId;
                            }
                        }
                    }

                    if(tempObj.sidebar && tempObj.sidebar.source) {
                        const sidebarList = Object.keys(tempObj.sidebar.source);
                        for (var i = sidebarList.length - 1; i >= 0; i--) {
                            const k = sidebarList[i];
                            const v = tempObj.sidebar.source[k];

                            if(v.policy && v.policy.length>0) {
                                var isAllowed = await checkAccessPolicy(ctx, v.policy, {type: moduleId, objId, moduleId, ...jsonObj});
                                if(!isAllowed) {
                                    delete tempObj.sidebar.source[k];
                                    continue;
                                }
                            }

                            if(v.type=="sql") {
                                if(!v.columns && v.cols) {
                                    v.columns = v.cols;
                                    delete v.cols;
                                }
                                
                                const queryID = await QUERY.storeQuery(v, ctx.meta.user, false, {objId, moduleId, "refid": `sidebar.source.${k}`}, ctx);
                                tempObj.sidebar.source[k] = {
                                    "type": "sql",
                                    "queryid": queryID
                                };  
                            }

                            if(v.payload) {
                                const payloadId = `${objId}.${moduleId}.sidebar.source.${k}`;
                                _CACHE.storeDataEx(payloadId, v.payload, 60*60*24*7);//7 days
                                tempObj.sidebar.source[k].payload = payloadId;
                            }
                        }
                    }

                    jsonObj = tempObj;
                    break;
                case "reports":
                    if(tempObj.source && tempObj.source.type=="sql") {
                        if(!tempObj.source.columns && tempObj.source.cols) {
                            tempObj.source.columns = tempObj.source.cols;
                            delete tempObj.source.cols;
                        }
                        
                        const queryID = await QUERY.storeQuery(tempObj.source, ctx.meta.user, false, {objId, moduleId, "refid": "source"}, ctx);
                        tempObj.source = {
                            "type": "sql",
                            "queryid": queryID
                        };
                    }

                    if(tempObj.smartfilter && tempObj.smartfilter.source) {
                        const smartfilterList = Object.keys(tempObj.smartfilter.source);
                        for (var i = smartfilterList.length - 1; i >= 0; i--) {
                            const k = smartfilterList[i];
                            const v = tempObj.smartfilter.source[k];

                            if(v.policy && v.policy.length>0) {
                                var isAllowed = await checkAccessPolicy(ctx, v.policy, {type: moduleId, objId, moduleId, ...jsonObj});
                                if(!isAllowed) {
                                    delete tempObj.smartfilter.source[k];
                                    continue;
                                }
                            }

                            if(v.type=="sql") {
                                if(!v.columns && v.cols) {
                                    v.columns = v.cols;
                                    delete v.cols;
                                }

                                const queryID = await QUERY.storeQuery(v, ctx.meta.user, false, {objId, moduleId, "refid": `smartfilter.source.${k}`}, ctx);
                                tempObj.smartfilter.source[k] = {
                                    "type": "sql",
                                    "queryid": queryID
                                };
                            }

                            if(v.payload) {
                                const payloadId = `${objId}.${moduleId}.smartfilter.source.${k}`;
                                _CACHE.storeDataEx(payloadId, v.payload, 60*60*24*7);//7 days
                                tempObj.smartfilter.source[k].payload = payloadId;
                            }
                        }
                    }

                    if(tempObj.sidebar && tempObj.sidebar.source) {
                        const sidebarList = Object.keys(tempObj.sidebar.source);
                        for (var i = sidebarList.length - 1; i >= 0; i--) {
                            const k = sidebarList[i];
                            const v = tempObj.sidebar.source[k];

                            if(v.policy && v.policy.length>0) {
                                var isAllowed = await checkAccessPolicy(ctx, v.policy, {type: moduleId, objId, moduleId, ...jsonObj});
                                if(!isAllowed) {
                                    delete tempObj.sidebar.source[k];
                                    continue;
                                }
                            }

                            if(v.type=="sql") {
                                if(!v.columns && v.cols) {
                                    v.columns = v.cols;
                                    delete v.cols;
                                }
                                
                                const queryID = await QUERY.storeQuery(v, ctx.meta.user, false, {objId, moduleId, "refid": `sidebar.source.${k}`}, ctx);
                                tempObj.sidebar.source[k] = {
                                    "type": "sql",
                                    "queryid": queryID
                                };  
                            }

                            if(v.payload) {
                                const payloadId = `${objId}.${moduleId}.sidebar.source.${k}`;
                                _CACHE.storeDataEx(payloadId, v.payload, 60*60*24*7);//7 days
                                tempObj.sidebar.source[k].payload = payloadId;
                            }
                        }
                    }

                    if(tempObj.actions) {
                        const actionList = Object.keys(tempObj.actions);
                        for (var i = actionList.length - 1; i >= 0; i--) {
                            const k = actionList[i];
                            const v = tempObj.actions[k];

                            if(v.policy && v.policy.length>0) {
                                var isAllowed = await checkAccessPolicy(ctx, v.policy, {type: moduleId, objId, moduleId, ...jsonObj});
                                if(!isAllowed) {
                                    delete tempObj.actions[k];
                                    continue;
                                }
                            }

                            if(v.payload) {
                                const payloadId = `${objId}.${moduleId}.actions.${k}`;
                                _CACHE.storeDataEx(payloadId, v.payload, 60*60*24*7);//7 days
                                tempObj.actions[k].payload = payloadId;
                            }
                        }
                    }

                    if(tempObj.buttons) {
                        const buttonList = Object.keys(tempObj.buttons);
                        for (var i = buttonList.length - 1; i >= 0; i--) {
                            const k = buttonList[i];
                            const v = tempObj.buttons[k];

                            if(v.policy && v.policy.length>0) {
                                var isAllowed = await checkAccessPolicy(ctx, v.policy, {type: moduleId, objId, moduleId, ...jsonObj});
                                if(!isAllowed) {
                                    delete tempObj.buttons[k];
                                    continue;
                                }
                            }

                            if(v.payload) {
                                const payloadId = `${objId}.${moduleId}.buttons.${k}`;
                                _CACHE.storeDataEx(payloadId, v.payload, 60*60*24*7);//7 days
                                tempObj.buttons[k].payload = payloadId;
                            }
                        }
                    }

                    // tempObj.datagrid.filter && type!= "dataMethod" && .table
                    const datagridList = Object.keys(tempObj.datagrid);
                    for (var i = datagridList.length - 1; i >= 0; i--) {
                        const k = datagridList[i];
                        const v = tempObj.datagrid[k];

                        if(v.policy && v.policy.length>0) {
                            var isAllowed = await checkAccessPolicy(ctx, v.policy, {type: moduleId, objId, moduleId, ...jsonObj});
                            if(!isAllowed) {
                                delete tempObj.datagrid[k];
                                continue;
                            }
                        }
                        
                        if(v.filter && v.filter.table) {
                            // 	tempObj.datagrid[k].filter = {
                            // 		type: v.filter.type,
                            // 		queryid: await QUERY.storeQuery(v.filter, ctx.meta.user, false, {objId, moduleId, "refid": `datagrid.${k}`}, ctx),
                            // 	};
                            switch(v.filter.type) {
                                case 'dataMethod': case 'dataSelector': case 'dataSelectorFromUniques': case 'dataSelectorFromTable':
                                case 'dropdown': case 'select': //case 'selectAJAX':
                                    var selectorOptions = await JSONPROCESSOR.generateSelector(v.filter, k, ctx);
                                    if(!selectorOptions) selectorOptions = [];

                                    tempObj.datagrid[k].filter.type = "select";
                                    tempObj.datagrid[k].filter.options = selectorOptions;

                                    if(tempObj.datagrid[k].filter.table) delete tempObj.datagrid[k].filter.table;
                                    if(tempObj.datagrid[k].filter.columns) delete tempObj.datagrid[k].filter.columns;
                                    if(tempObj.datagrid[k].filter.where) delete tempObj.datagrid[k].filter.where;
                                break;
                            }
                        }
                        if(v.editor && v.editor.table) {
                            // tempObj.datagrid[k].editor = {
                            // 	type: v.editor.type,
                            // 	queryid: await QUERY.storeQuery(v.editor, ctx.meta.user, false, {objId, moduleId, "refid": `datagrid.${k}`}, ctx),
                            // };

                            switch(v.editor.type) {
                                case 'dataMethod': case 'dataSelector': case 'dataSelectorFromUniques': case 'dataSelectorFromTable':
                                case 'dropdown': case 'select': //case 'selectAJAX':
                                    var selectorOptions = await JSONPROCESSOR.generateSelector(v.editor, k, ctx);
                                    if(!selectorOptions) selectorOptions = [];

                                    tempObj.datagrid[k].editor.type = "select";
                                    tempObj.datagrid[k].editor.options = selectorOptions;

                                    if(tempObj.datagrid[k].editor.table) delete tempObj.datagrid[k].editor.table;
                                    if(tempObj.datagrid[k].editor.columns) delete tempObj.datagrid[k].editor.columns;
                                    if(tempObj.datagrid[k].editor.where) delete tempObj.datagrid[k].editor.where;
                                break;
                            }
                        }
                    }

                    jsonObj = tempObj;
                    break;
                default:
                    //For other file types like layout, pages etc
                    if(tempObj.source && tempObj.source.type=="sql") {
                        if(!tempObj.source.columns && tempObj.source.cols) {
                            tempObj.source.columns = tempObj.source.cols;
                            delete tempObj.source.cols;
                        }
                        
                        const queryID = await QUERY.storeQuery(tempObj.source, ctx.meta.user, false, {objId, moduleId, "refid": "source"}, ctx);
                        tempObj.source = {
                            "type": "sql",
                            "queryid": queryID
                        };
                    }

                    jsonObj = tempObj;
                    break;
            }
        } catch(e) {
            console.error(e);
        }

        jsonObj.module_refid = objId;
        jsonObj.module_type = moduleId;

        return jsonObj;
    },

    processFormFields: async function(formFields, ctx, objId, moduleId) {
        if(!formFields) return {};
        const fieldList = Object.keys(formFields);
        for (var i = fieldList.length - 1; i >= 0; i--) {
            const k = fieldList[i];
            const v = formFields[k];

            try {
                if(v.policy && v.policy.length>0) {
                    var isAllowed = await checkAccessPolicy(ctx, v.policy, {type: "formfield", objId, moduleId, ...formFields, "field": k});
                    if(!isAllowed) {
                        delete formFields[k];
                        continue;
                    }
                }

                switch(v.type) {
                    case 'dataMethod': case 'dataSelector': case 'dataSelectorFromUniques': case 'dataSelectorFromTable':
                    case 'dropdown': case 'select': case 'autosuggest'://case 'selectAJAX':
                        // v.table = 
                        // v.columns = 
                        // v.columns = 
                        v.where = v.where || {};
                        var newWhere = {};
                        for (const [key, value] of Object.entries(v.where)) {
                            newWhere[await _replaceCtx(key, ctx)] = await _replaceCtx(value, ctx);
                        }
                        v.where = newWhere;

                        var selectorOptions = await JSONPROCESSOR.generateSelector(v, k, ctx);
                        if(!selectorOptions) selectorOptions = [];
                        
                        formFields[k].type = "select";
                        formFields[k].options = selectorOptions;

                        if(formFields[k].table) delete formFields[k].table;
                        if(formFields[k].columns) delete formFields[k].columns;
                        if(formFields[k].where) delete formFields[k].where;
                        
                        if(v.type=="autosuggest") {
                            formFields[k].type = "autosuggest";
                        }
                        break;
                    default:
                        if(v.table) {
                            formFields[k] = {
                                ...v,
                                queryid: await QUERY.storeQuery(v, ctx.meta.user, false, {objId, moduleId}, ctx),
                            };
                            if(formFields[k].table) delete formFields[k].table;
                            if(formFields[k].columns) delete formFields[k].columns;
                            if(formFields[k].where) delete formFields[k].where;
                        }
                }
                if(v.ajaxchain) {
                    if(Array.isArray(v.ajaxchain))
                        for (let k1 = 0; k1 < v.ajaxchain.length; k1++) {
                            const obj = v.ajaxchain[k1];
                            
                            if(!obj.src) continue;

                            if(!obj.src.type) obj.src.type = "sql";

                            if(obj.src.type=="sql") {
                                v.ajaxchain[k1].src = {
                                    "type": "sql",
                                    queryid: await QUERY.storeQuery(v.ajaxchain[k1].src, ctx.meta.user, false, {objId, moduleId, "refid": `fields.${k}.ajaxchain.${k1}`}, ctx),
                                }
                            }
                        }
                    else {
                        if(v.ajaxchain.src) {
                            if(!v.ajaxchain.src.type) v.ajaxchain.src.type = "sql";
                            if(v.ajaxchain.src.type=="sql") {
                                v.ajaxchain.src = {
                                    "type": "sql",
                                    queryid: await QUERY.storeQuery(v.ajaxchain.src, ctx.meta.user, false, {objId, moduleId, "refid": `fields.${k}.ajaxchain.0`}, ctx),
                                };
                            }
                        }
                    }
                }
                if(v.autocomplete && v.autocomplete.src) {
                    if(!v.autocomplete.src.type) v.autocomplete.src.type = "sql";
                    if(v.autocomplete.src.type=="sql") {
                        v.autocomplete.src = {
                            "type": "sql",
                            queryid: await QUERY.storeQuery(v.autocomplete.src, ctx.meta.user, false, {objId, moduleId, "refid": `fields.${k}.autocomplete.0`}, ctx),
                        };
                    }
                }
                if(v.default && v.default.length>0) {
                    v.default = await _replaceCtx(v.default, ctx);
                }
            } catch(errorField) {
                console.warn("FORM FIELD ERROR", errorField, objId, moduleId);
            }
        }

        return formFields;
    },
    generateSelector: async function(fieldObj, fieldKey, ctx) {
        var envData = await ENV.fetchEnvInfo(ctx.meta);
        envData = _.extend({}, ctx.params, envData);

        switch(fieldObj.type) {
            case 'dataMethod': 
                if(fieldObj.src) return await _call(fieldObj.src, fieldObj);
                else if(fieldObj.method) return await _call(fieldObj.method, fieldObj);
                return [];
                break;
            case 'dataSelector': 
                if(!fieldObj.groupid) return [];
                var whereObj = {
                        "blocked": false,
                        "guid": ctx.meta.user.guid,
                        "groupid": fieldObj.groupid,
                        "privilege": [["*", ctx.meta.user.privilege], "IN"]
                    };
                
                const sqlData1 = await _DB.db_selectQ(fieldObj.dbkey || "appdb", "do_lists", "title, value, class, privilege", whereObj, {}, " ORDER BY sortorder ASC");
                if(!sqlData1.results) sqlData1.results = [];
                return sqlData1.results;
                break;
            case 'dataSelectorFromUniques': 
                // fieldObj.where['guid'] = ctx.meta.user.guid;
                const defaultKey = /\bas\s+`?value`?\s*(,|$)/i.test(String(fieldObj.cols || fieldObj.columns || fieldObj.column || '')) ? 'value' : 'id';
                var whereObj2 = fieldObj.where || {};
                whereObj2 = QUERY.updateWhereFromEnv(whereObj2, envData);
                const sqlData2 = await _DB.db_selectQ(fieldObj.dbkey || "appdb", fieldObj.table, fieldObj.cols || fieldObj.columns || fieldObj.column, whereObj2, {}, ` GROUP BY ${fieldObj.groupby || defaultKey} ORDER BY ${fieldObj.orderby || defaultKey}`);
                if(!sqlData2.results) sqlData2.results = [];
                return sqlData2.results;
                break;
            case 'dataSelectorFromTable':
            case 'autosuggest':
                const defaultKey3 = /\bas\s+`?value`?\s*(,|$)/i.test(String(fieldObj.cols || fieldObj.columns || fieldObj.column || '')) ? 'value' : 'id';
                var whereObj3 = fieldObj.where || {};
                whereObj3 = QUERY.updateWhereFromEnv(whereObj3, envData);
                const sqlData3 = await _DB.db_selectQ(fieldObj.dbkey || "appdb", fieldObj.table, fieldObj.cols || fieldObj.columns || fieldObj.column, whereObj3, {}, ` GROUP BY ${fieldObj.groupby || defaultKey3} ORDER BY ${fieldObj.orderby || defaultKey3}`);
                if(!sqlData3.results) sqlData3.results = [];
                return sqlData3.results;
                break;
            case 'dropdown':
            case 'select': 
                if(!fieldObj.options) return [];
                return fieldObj.options;
                break;
        }
    }
}

async function checkAccessPolicy(ctx, policyStr, resource) {
    const checkArr = policyStr.split(":");
    if(checkArr.length<2) checkArr.unshift("rbac");

    switch(checkArr[0]) {
        case "abac":
            return ABAC.checkPolicy(ctx, checkArr[1], resource);
        case "rbac":
        default:
            return RBAC.checkPolicy(ctx, checkArr[1]);
    }
}
