"use strict";
//To be used by LRC/DataControl Components

const crypto = require("crypto");

module.exports = {
	name: "dbops",

	actions: {
        start: {
            rest: {
				method: "GET",
				path: "/"
			},
            async handler(ctx) {
                return {
                    "status": "success",
                    "refhash": this.getDBOpsHash(ctx)
                };
            }
        },
        save: {
            rest: {
				method: "POST",
				path: "/save"
			},
            params: {
                "operation": "string",
                "source": "object",
                "fields": "object",
                // "forcefill": "object"
            },
            async handler(ctx) {
                if(!isDevelopment) {
					throw new LogiksError(
						"Restricted, Only Development Environment has access to this API",
						404,
						"RESTRICTED_ENVIRONMENT"
					);
				}
                
                const dbOpsID = await DBOPS.storeDBOpsQuery(ctx.params.source, ctx.params.fields, ctx.params.operation, ctx.params.forcefill, ctx.meta.user, {}, {}, ctx);

                return {
                    "status": "success",
                    "refid": dbOpsID
                };
            }
        },
        create: {
			rest: {
				method: "POST",
				path: "/create"
			},
            params: {
                "refid": "string",
                "fields": "object",
                "datahash": "string"
            },
            async handler(ctx) {
                const dbOpsID = ctx.params.refid;
                const dbOpsHash = ctx.params.datahash;
                this.assertDataHash(ctx);
                var dataFields = ctx.params.fields;
                const moduleRefID = decodeURIComponent(ctx.params.refid).split("@");

                ctx.params.refid = ctx.params.refid1 ?? ctx.params.refid;

                const jsonQuery = await DBOPS.getDBOpsQuery(dbOpsID, ctx.meta.user, ctx);

                if(!jsonQuery) {
                    throw new LogiksError(
                        "Provided RefID is invalid",
                        400,
                        "INVALID_REQUEST"
                    );
                }
                // if(jsonQuery.operation!="create") {
                //     throw new LogiksError(
                //         "Error in selected operation for the RefID",
                //         400,
                //         "INVALID_REQUEST",
                //         jsonQuery.operation
                //     );
                // }

                // Only the columns the form defines and allows to be saved are taken from the request
                dataFields = pickFormFields(dataFields, jsonQuery.fields);

                var IS_HOOK_ERROR = false;
                if(jsonQuery.hooks && jsonQuery.hooks.presubmit) {
                    for(var i=0;i<jsonQuery.hooks.presubmit.length;i++) {
                        var func = jsonQuery.hooks.presubmit[i];

                        var a1 = await _call(func, {"data": dataFields, "operation": "insert", "meta": ctx.meta});

                        if(a1===false) {
                            IS_HOOK_ERROR = true;
                        }
                        if(a1?.err) {
                            IS_HOOK_ERROR = true;
                            throw new LogiksError(
                                a1.err.message,
                                400,
                                "INVALID_REQUEST"
                            );
                        }
                        if(a1 && a1.data) {
                            dataFields = a1.data;
                        }
                    }
                }
                if(IS_HOOK_ERROR) {
                    throw new LogiksError(
                        "Invalid data or wrong record submited",
                        400,
                        "INVALID_REQUEST"
                    );
                    return;
                }
                
                const sqlTable = jsonQuery.source.table;
                const sqlFields = filterNoDbNoSave(jsonQuery.fields);
                var forcefill = jsonQuery.forcefill;
                const userInfo = jsonQuery.userInfo;
                const validationRules = convertToValidatorRules(sqlFields, "create");

                var vStatus = VALIDATIONS.validateRule(dataFields, validationRules);
                
                if (!vStatus.status) {
                    throw new LogiksError(
                        "Input Validation Failed",
                        400,
                        "VALIDATION_ERROR",
                        vStatus.errors
                    );
                }
                dataFields = _.extend(dataFields, MISC.generateDefaultDBRecord(ctx, false));
                // console.log(dataFields, MISC.generateDefaultDBRecord(ctx, false));
                //Single Insert

                var forcefillData = await ENV.fetchEnvInfo(ctx.meta);
                forcefillData = _.extend({}, ctx.params, forcefillData);
                forcefill = QUERY.updateWhereFromEnv(forcefill, forcefillData);
                if(forcefill && Object.keys(forcefill).length>0) dataFields = _.extend(dataFields, forcefill);

                const dbkey = jsonQuery.source?.dbkey || jsonQuery.dbkey || "appdb";

                const dbResponse = await _DB.db_insertQ1(dbkey, sqlTable, dataFields);
                const insertId = dbResponse.insertId;

                if(!insertId) {
                    if(!isDevelopment) {
                        throw new LogiksError(
                            "Error creating db record",
                            400,
                            "DB_ERROR",
                        );
                    } else {
                        throw new LogiksError(
                            `Error creating db record`,
                            404,
                            "DB_ERROR",
                            dbResponse
                        );    
                    }
                }

                if(jsonQuery.source.workflow && jsonQuery.source.workflow.length>0) {
                    WORKFLOWS.createWorkflow(ctx, jsonQuery.source.workflow, insertId, dataFields, true);
                }

                if(jsonQuery.hooks && jsonQuery.hooks.postsubmit) {
                    _.each(jsonQuery.hooks.postsubmit, function(func, k) {
                        _call(func, {"id": insertId, "data": dataFields, "operation": "insert", "meta": ctx.meta});
                    });
                }
                ctx.emit("dbops.create", {"id": insertId, "data": dataFields, "operation": "insert", "json": jsonQuery, dbOpsID: dbOpsID, "user": ctx.meta.user});
                ctx.emit("messaging.dispatch", {
                    "topic": `create@${moduleRefID[0]}@${moduleRefID[1]}`,
                    "data": {"id": insertId, "data": dataFields, "operation": "insert", "json": jsonQuery, dbOpsID: dbOpsID, "user": ctx.meta.user}
                });
                ctx.emit("messaging.dispatch", {
                    "topic": `create_record`,
                    "data": {"id": insertId, "data": dataFields, "operation": "insert", "json": jsonQuery, dbOpsID: dbOpsID, "user": ctx.meta.user}
                });
                ctx.emit("logs.activity", {
                    "subject": `record_created`,
                    "category": `record_created_${sqlTable}`,
                    "ref_id": insertId,
                    "ref_src": decodeURIComponent(dbOpsID),
                    "userid": ctx.meta.user.userId,
                    "guid": ctx.meta.user.guid,
                    "appid": ctx.meta.appInfo.appid,
                    "post_data": dataFields
                });
                
                return {
                    "status": "success",
                    "refid": insertId
                };
            }
        },
        bulk: {
			rest: {
				method: "POST",
				path: "/bulk"
			},
            params: {
                "refid": "string",
                "fields": "array",
                "datahash": "string"
            },
            async handler(ctx) {
                const dbOpsID = ctx.params.refid;
                const dbOpsHash = ctx.params.datahash;
                this.assertDataHash(ctx);
                var dataFields = ctx.params.fields;
                const moduleRefID = decodeURIComponent(ctx.params.refid).split("@");

                ctx.params.refid = ctx.params.refid1 ?? ctx.params.refid;

                const jsonQuery = await DBOPS.getDBOpsQuery(dbOpsID, ctx.meta.user, ctx);

                if(!jsonQuery) {
                    throw new LogiksError(
                        "Provided RefID is invalid",
                        400,
                        "INVALID_REQUEST"
                    );
                }
                // if(jsonQuery.operation!="create") {
                //     throw new LogiksError(
                //         "Error in selected operation for the RefID",
                //         400,
                //         "INVALID_REQUEST",
                //         jsonQuery.operation
                //     );
                // }

                // Only the columns the form defines and allows to be saved are taken from the request
                if(Array.isArray(dataFields)) dataFields = dataFields.map(row => pickFormFields(row, jsonQuery.fields));

                var IS_HOOK_ERROR = false;
                if(jsonQuery.hooks && jsonQuery.hooks.presubmit) {
                    for(var i=0;i<jsonQuery.hooks.presubmit.length;i++) {
                        var func = jsonQuery.hooks.presubmit[i];

                        var a1 = await _call(func, {"data": dataFields, "operation": "insert", "meta": ctx.meta});

                        if(a1===false) {
                            IS_HOOK_ERROR = true;
                        }
                        if(a1?.err) {
                            IS_HOOK_ERROR = true;
                            throw new LogiksError(
                                a1.err.message,
                                400,
                                "INVALID_REQUEST"
                            );
                        }
                        if(a1 && a1.data) {
                            dataFields = a1.data;
                        }
                    }
                }
                if(IS_HOOK_ERROR) {
                    throw new LogiksError(
                        "Invalid data or wrong record submited",
                        400,
                        "INVALID_REQUEST"
                    );
                    return;
                }
                
                const sqlTable = jsonQuery.source.table;
                const sqlFields = filterNoDbNoSave(jsonQuery.fields);
                var forcefill = jsonQuery.forcefill;
                const userInfo = jsonQuery.userInfo;
                const validationRules = convertToValidatorRules(sqlFields);
                
                var forcefillData = await ENV.fetchEnvInfo(ctx.meta);
                forcefillData = _.extend({}, ctx.params, forcefillData);
                forcefill = QUERY.updateWhereFromEnv(forcefill, forcefillData);

                if(Array.isArray(dataFields)) {
                    var errors = {};
                    _.each(dataFields, function(data, k) {
                        var vStatus = VALIDATIONS.validateRule(data, validationRules); 

                        if (!vStatus.status) {
                            errors[k] = vStatus.errors;
                        }
                    });

                    if(Object.keys(errors).length>0) {
                        throw new LogiksError(
                            "Input Validation Failed some of the data",
                            400,
                            "VALIDATION_ERROR",
                            errors
                        );
                    }

                    _.each(dataFields, function(data, k) {
                        dataFields[k] = _.extend(data, MISC.generateDefaultDBRecord(ctx, false));
                        
                        if(forcefill && Object.keys(forcefill).length>0) dataFields[k] = _.extend(dataFields[k], forcefill);
                    });

                    const dbkey = jsonQuery.source?.dbkey || jsonQuery.dbkey || "appdb";

                    //Bulk Insert
                    const dbResponse = await _DB.db_insert_batchQ(dbkey, sqlTable, dataFields);

                    if(jsonQuery.hooks && jsonQuery.hooks.postsubmit) {
                        _.each(jsonQuery.hooks.postsubmit, function(func, k) {
                            _call(func, {"response": dbResponse, "operation": "insert_bulk", "meta": ctx.meta});
                        });
                    }

                    ctx.emit("dbops.bulk", {"response": dbResponse, "data": dataFields, "operation": "bulk", "json": jsonQuery, dbOpsID: dbOpsID, "user": ctx.meta.user});

                    //For each records etc
                    ctx.emit("logs.activity", {
                        "nature": `record_created_bulk`,
                        "ref_id": 0,
                        "ref_src": decodeURIComponent(dbOpsID),
                        "userid": ctx.meta.user.userId,
                        "guid": ctx.meta.user.guid,
                        "appid": ctx.meta.appInfo.appid,
                        "post_data": dataFields
                    });

                    return dbResponse;
                } else {
                    throw new LogiksError(
                        "Fields should be an array of valid data",
                        400,
                        "INVALID_REQUEST"
                    );
                }
            }
        },
        fetchSingle: {
            rest: {
				method: "POST",
				path: "/fetch"
			},
            params: {
                "refid": "string",
                "datahash": "string"
            },
            async handler(ctx) {
                const dbOpsID = ctx.params.refid;
                const dbOpsHash = ctx.params.datahash;
                this.assertDataHash(ctx);
                var formFields = ctx.params.fields;

                ctx.params.refid = ctx.params.refid1 ?? ctx.params.refid;

                const jsonQuery = await DBOPS.getDBOpsQuery(dbOpsID, ctx.meta.user, ctx);

                if(!jsonQuery) {
                    throw new LogiksError(
                        "Provided RefID is invalid",
                        400,
                        "INVALID_REQUEST"
                    );
                }
                // if(jsonQuery.operation!="update") {
                //     throw new LogiksError(
                //         "Error in selected operation for the RefID",
                //         400,
                //         "INVALID_REQUEST",
                //         jsonQuery.operation
                //     );
                // }

                const sqlTable = jsonQuery.source.table;
                var sqlWhere = jsonQuery.source.where;
                const sqlRefid = ctx.params.refid1 ?? jsonQuery.source.refid;
                var sqlFields = filterNoDbNoSave(jsonQuery.fields);

                if(!sqlWhere || Array.isArray(sqlWhere)) sqlWhere = {};
                if(sqlRefid) {
                    sqlWhere = _.extend(sqlWhere, {
                        "id": sqlRefid
                    });
                } else {
                    throw new LogiksError(
                        "Which record to update/delete/fetch is not defined",
                        400,
                        "VALIDATION_ERROR"
                    );
                }
                if(!sqlTable) {
                    throw new LogiksError(
                        "Unable to find the Table to work on",
                        400,
                        "VALIDATION_ERROR"
                    );
                }

                if(formFields) {
                    if(typeof formFields == "string") formFields = formFields.split(",");
                    else if(!Array.isArray(formFields) && typeof formFields == "object") formFields = Object.keys(formFields);

                    sqlFields = formFields;
                }

                if(!Array.isArray(sqlFields) && typeof sqlFields == "object") {
                    sqlFields = Object.keys(sqlFields);
                }

                if(!sqlFields || sqlFields.length<=0) sqlFields = "*";

                // sqlWhere = QUERY.updateWhereFromEnv(sqlWhere, await ENV.fetchEnvInfo(ctx.meta));
                var sqlWhereData = await ENV.fetchEnvInfo(ctx.meta);
                sqlWhereData = _.extend({}, ctx.params, sqlWhereData);
                sqlWhere = QUERY.updateWhereFromEnv(sqlWhere, sqlWhereData);

                const dbkey = jsonQuery.source?.dbkey || jsonQuery.dbkey || "appdb";
                
                const dbResponse = await _DB.db_selectQ(dbkey, sqlTable, sqlFields, sqlWhere, {}, " LIMIT 1");
                
                if(!dbResponse.results) return dbResponse;
                else return dbResponse.results[0];
            }
        },
        update: {
			rest: {
				method: "POST",
				path: "/update"
			},
            params: {
                "refid": "string",
                "fields": "object",
                "datahash": "string"
            },
            async handler(ctx) {
                const dbOpsID = ctx.params.refid;
                const dbOpsHash = ctx.params.datahash;
                this.assertDataHash(ctx);
                var dataFields = ctx.params.fields;
                const moduleRefID = decodeURIComponent(ctx.params.refid).split("@");

                ctx.params.refid = ctx.params.refid1 ?? ctx.params.refid;

                const jsonQuery = await DBOPS.getDBOpsQuery(dbOpsID, ctx.meta.user, ctx);

                if(!jsonQuery) {
                    throw new LogiksError(
                        "Provided RefID is invalid",
                        400,
                        "INVALID_REQUEST"
                    );
                }
                // if(jsonQuery.operation!="update") {
                //     throw new LogiksError(
                //         "Error in selected operation for the RefID",
                //         400,
                //         "INVALID_REQUEST",
                //         jsonQuery.operation
                //     );
                // }

                // Only the columns the form defines and allows to be saved are taken from the request
                dataFields = pickFormFields(dataFields, jsonQuery.fields);

                var IS_HOOK_ERROR = false;
                if(jsonQuery.hooks && jsonQuery.hooks.presubmit) {
                    for(var i=0;i<jsonQuery.hooks.presubmit.length;i++) {
                        var func = jsonQuery.hooks.presubmit[i];

                        var a1 = await _call(func, {"data": dataFields, "operation": "update", "meta": ctx.meta});

                        if(a1===false) {
                            IS_HOOK_ERROR = true;
                        }
                        if(a1?.err) {
                            IS_HOOK_ERROR = true;
                            throw new LogiksError(
                                a1.err.message,
                                400,
                                "INVALID_REQUEST"
                            );
                        }
                        if(a1 && a1.data) {
                            dataFields = a1.data;
                        }
                    }
                }
                if(IS_HOOK_ERROR) {
                    throw new LogiksError(
                        "Invalid data or wrong record submited",
                        400,
                        "INVALID_REQUEST"
                    );
                    return;
                }

                const sqlTable = jsonQuery.source.table;
                var sqlWhere = jsonQuery.source.where;
                const sqlFields = filterNoDbNoSave(jsonQuery.fields);
                var forcefill = jsonQuery.forcefill;
                const userInfo = jsonQuery.userInfo;
                const sqlRefid = ctx.params.refid1 ?? jsonQuery.source.refid;

                _.each(sqlFields, function(conf, field) {
                    if(!dataFields[field]) delete sqlFields[field];
                });
                const validationRules = convertToValidatorRules(sqlFields);

                var vStatus = VALIDATIONS.validateRule(dataFields, validationRules);
                
                if (!vStatus.status) {
                    throw new LogiksError(
                        "Input Validation Failed",
                        400,
                        "VALIDATION_ERROR",
                        vStatus.errors
                    );
                }
                dataFields = _.extend(dataFields, MISC.generateDefaultDBRecord(ctx, true));

                var forcefillData = await ENV.fetchEnvInfo(ctx.meta);
                forcefillData = _.extend({}, ctx.params, forcefillData);
                forcefill = QUERY.updateWhereFromEnv(forcefill, forcefillData);
                if(forcefill && Object.keys(forcefill).length>0) dataFields = _.extend(dataFields, forcefill);
                
                //Single Update
                if(!sqlWhere || Array.isArray(sqlWhere)) sqlWhere = {};
                if(sqlRefid) {
                    sqlWhere = _.extend(sqlWhere, {
                        "id": sqlRefid
                    });
                } else {
                    throw new LogiksError(
                        "Which record to update is not defined",
                        400,
                        "VALIDATION_ERROR",
                        vStatus.errors
                    );
                }

                const newDataFields = dataFields;

                // sqlWhere = QUERY.updateWhereFromEnv(sqlWhere, await ENV.fetchEnvInfo(ctx.meta));
                var sqlWhereData = await ENV.fetchEnvInfo(ctx.meta);
                sqlWhereData = _.extend({}, ctx.params, sqlWhereData);
                sqlWhere = QUERY.updateWhereFromEnv(sqlWhere, sqlWhereData);

                const dbkey = jsonQuery.source?.dbkey || jsonQuery.dbkey || "appdb";

                const preData = await _DB.db_findOne(dbkey, sqlTable, Object.keys(newDataFields), sqlWhere, 'id DESC', true);
                
                const dbResponse = await _DB.db_updateQ(dbkey, sqlTable, newDataFields, sqlWhere);

                if(jsonQuery.source.workflow && jsonQuery.source.workflow.length>0) {
                    WORKFLOWS.getNextStep(ctx, jsonQuery.source.workflow, sqlRefid, dataFields);
                }

                if(jsonQuery.hooks && jsonQuery.hooks.postsubmit) {
                    _.each(jsonQuery.hooks.postsubmit, function(func, k) {
                        _call(func, {"where": sqlWhere, "data": newDataFields, "operation": "update", "meta": ctx.meta});
                    });
                }

                ctx.emit("dbops.update", {"where": sqlWhere, "data": newDataFields, "operation": "update", "json": jsonQuery, dbOpsID: dbOpsID, "user": ctx.meta.user});
                ctx.emit("messaging.dispatch", {
                    "topic": `update@${moduleRefID[0]}@${moduleRefID[1]}`,
                    "data": {"id": sqlRefid, "data": newDataFields, "operation": "insert", "json": jsonQuery, dbOpsID: dbOpsID, "user": ctx.meta.user}
                });
                ctx.emit("messaging.dispatch", {
                    "topic": `update_record`,
                    "data": {"id": sqlRefid, "data": newDataFields, "operation": "insert", "json": jsonQuery, dbOpsID: dbOpsID, "user": ctx.meta.user}
                });
                ctx.emit("logs.activity", {
                    "subject": `record_updated`,
                    "category": `record_updated_${sqlTable}`,
                    "ref_id": sqlRefid,
                    "ref_src": decodeURIComponent(dbOpsID),
                    "userid": ctx.meta.user.userId,
                    "guid": ctx.meta.user.guid,
                    "appid": ctx.meta.appInfo.appid,
                    "pre_data": preData || {},
                    "post_data": newDataFields
                });

                return dbResponse;
            }
        },
        delete: {
			rest: {
				method: "POST",
				path: "/delete"
			},
            params: {
                "refid": "string",
                "filter": "object",
                "datahash": "string"
            },
            async handler(ctx) {
                const dbOpsID = ctx.params.refid;
                const dbOpsHash = ctx.params.datahash;
                this.assertDataHash(ctx);
                var dataFields = ctx.params.fields;
                const moduleRefID = decodeURIComponent(ctx.params.refid).split("@");

                ctx.params.refid = ctx.params.refid1 ?? ctx.params.refid;

                var filter = QUERY.stripRawFilter(ctx.params.filter);
                const jsonQuery = await DBOPS.getDBOpsQuery(dbOpsID, ctx.meta.user, ctx);

                if(!jsonQuery) {
                    throw new LogiksError(
                        "Provided RefID is invalid",
                        400,
                        "INVALID_REQUEST"
                    );
                }
                // if(jsonQuery.operation!="update" && jsonQuery.operation!="delete") {
                //     throw new LogiksError(
                //         "Error in selected operation for the RefID",
                //         400,
                //         "INVALID_REQUEST",
                //         jsonQuery.operation
                //     );
                // }

                if(jsonQuery.hooks && jsonQuery.hooks.presubmit) {
                    for(const func of jsonQuery.hooks.presubmit) {
                        var a1 = await _call(func, {"data": dataFields, "operation": "delete", "meta": ctx.meta});
                        if(a1===false || a1?.err) {
                            throw new LogiksError(
                                a1?.err?.message || "Invalid data or wrong record submited",
                                400,
                                "INVALID_REQUEST"
                            );
                        }
                        if(a1 && a1.data) {
                            dataFields = a1.data;
                        }
                    }
                }

                const sqlTable = jsonQuery.source.table;
                var sqlWhere = jsonQuery.source.where;
                const sqlRefid = jsonQuery.source.refid;

                if(!sqlWhere || Array.isArray(sqlWhere)) sqlWhere = {};
                if(!filter || Array.isArray(filter)) filter = {};
                if(sqlRefid) {
                    sqlWhere = _.extend(filter, sqlWhere, {
                        "id": sqlRefid
                    });
                } else {
                    throw new LogiksError(
                        "Which record to delete is not defined",
                        400,
                        "VALIDATION_ERROR"
                    );
                }
                
                // sqlWhere = QUERY.updateWhereFromEnv(sqlWhere, await ENV.fetchEnvInfo(ctx.meta));
                var sqlWhereData = await ENV.fetchEnvInfo(ctx.meta);
                sqlWhereData = _.extend({}, ctx.params, sqlWhereData);
                sqlWhere = QUERY.updateWhereFromEnv(sqlWhere, sqlWhereData);
                const dataToUpdate = _.extend( {"blocked": "true"}, MISC.generateDefaultDBRecord(ctx, true));

                const dbkey = jsonQuery.source?.dbkey || jsonQuery.dbkey || "appdb";

                const preData = await _DB.db_findOne(dbkey, sqlTable, "blocked, created_on, edited_on, created_by, edited_by", sqlWhere, 'id DESC', true);

                const dbResponse = await _DB.db_updateQ(dbkey, sqlTable, dataToUpdate, sqlWhere);

                if(jsonQuery.hooks && jsonQuery.hooks.postsubmit) {
                    _.each(jsonQuery.hooks.postsubmit, function(func, k) {
                        _call(func, {"where": sqlWhere, "data": {}, "operation": "delete", "meta": ctx.meta});
                    });
                }

                ctx.emit("dbops.delete", {"where": sqlWhere, "data": dataFields, "operation": "delete", "json": jsonQuery, dbOpsID: dbOpsID, "user": ctx.meta.user});
                ctx.emit("messaging.dispatch", {
                    "topic": `delete@${moduleRefID[0]}@${moduleRefID[1]}`,
                    "data": {"id": sqlRefid, "data": dataFields, "operation": "insert", "json": jsonQuery, dbOpsID: dbOpsID, "user": ctx.meta.user}
                });
                ctx.emit("messaging.dispatch", {
                    "topic": `delete_record`,
                    "data": {"id": sqlRefid, "data": dataFields, "operation": "insert", "json": jsonQuery, dbOpsID: dbOpsID, "user": ctx.meta.user}
                });
                ctx.emit("logs.activity", {
                    "subject": `record_deleted`,
                    "category": `record_deleted_${sqlTable}`,
                    "ref_id": sqlRefid,
                    "ref_src": decodeURIComponent(dbOpsID),
                    "userid": ctx.meta.user.userId,
                    "guid": ctx.meta.user.guid,
                    "appid": ctx.meta.appInfo.appid,
                    "pre_data": preData,
                    "data": dataToUpdate,
                });

                return dbResponse;
            }
        },
        workflowApprove: {
			rest: {
				method: "POST",
				path: "/approve"
			},
            params: {
                "refid": "string",
                "filter": "object",
                "datahash": "string"
            },
            async handler(ctx) {
                const dbOpsID = ctx.params.refid;
                const dbOpsHash = ctx.params.datahash;
                this.assertDataHash(ctx);
                var dataFields = ctx.params.fields;
                const moduleRefID = decodeURIComponent(ctx.params.refid).split("@");

                ctx.params.refid = ctx.params.refid1 ?? ctx.params.refid;

                var filter = QUERY.stripRawFilter(ctx.params.filter);
                const jsonQuery = await DBOPS.getDBOpsQuery(dbOpsID, ctx.meta.user, ctx);

                const sqlRefid = ctx.params.refid1 ?? jsonQuery.source.refid;

                if(!jsonQuery) {
                    throw new LogiksError(
                        "Provided RefID is invalid",
                        400,
                        "INVALID_REQUEST"
                    );
                }

                if(jsonQuery.source.workflow && jsonQuery.source.workflow.length>0) {
                    const response = WORKFLOWS.approveFlow(ctx, jsonQuery.source.workflow, sqlRefid, ctx.meta.user.userId, dataFields);
                    return response;
                } else {
                    throw new LogiksError(
                        "Provided Workflow Not Found",
                        400,
                        "INVALID_REQUEST"
                    );
                }
            }
        },
        workflowReject: {
			rest: {
				method: "POST",
				path: "/reject"
			},
            params: {
                "refid": "string",
                "filter": "object",
                "datahash": "string"
            },
            async handler(ctx) {
                const dbOpsID = ctx.params.refid;
                const dbOpsHash = ctx.params.datahash;
                this.assertDataHash(ctx);
                var dataFields = ctx.params.fields;
                const moduleRefID = decodeURIComponent(ctx.params.refid).split("@");

                ctx.params.refid = ctx.params.refid1 ?? ctx.params.refid;

                var filter = QUERY.stripRawFilter(ctx.params.filter);
                const jsonQuery = await DBOPS.getDBOpsQuery(dbOpsID, ctx.meta.user, ctx);

                const sqlRefid = ctx.params.refid1 ?? jsonQuery.source.refid;

                if(!jsonQuery) {
                    throw new LogiksError(
                        "Provided RefID is invalid",
                        400,
                        "INVALID_REQUEST"
                    );
                }

                if(jsonQuery.source.workflow && jsonQuery.source.workflow.length>0) {
                    const response = WORKFLOWS.rejectFlow(ctx, jsonQuery.source.workflow, sqlRefid, ctx.meta.user.userId);
                    return response;
                } else {
                    throw new LogiksError(
                        "Provided Workflow Not Found",
                        400,
                        "INVALID_REQUEST"
                    );
                }
            }
        },
        workflowValidate: {
			rest: {
				method: "POST",
				path: "/validate"
			},
            params: {
                "refid": "string",
                "filter": "object",
                "datahash": "string"
            },
            async handler(ctx) {
                const dbOpsID = ctx.params.refid;
                const dbOpsHash = ctx.params.datahash;
                this.assertDataHash(ctx);
                var dataFields = ctx.params.fields;
                const moduleRefID = decodeURIComponent(ctx.params.refid).split("@");

                ctx.params.refid = ctx.params.refid1 ?? ctx.params.refid;

                var filter = QUERY.stripRawFilter(ctx.params.filter);
                const jsonQuery = await DBOPS.getDBOpsQuery(dbOpsID, ctx.meta.user, ctx);

                const sqlRefid = ctx.params.refid1 ?? jsonQuery.source.refid;

                if(!jsonQuery) {
                    throw new LogiksError(
                        "Provided RefID is invalid",
                        400,
                        "INVALID_REQUEST"
                    );
                }
                
                if(jsonQuery.source.workflow && jsonQuery.source.workflow.length>0) {
                    const response = WORKFLOWS.validateTransition(ctx, jsonQuery.source.workflow, sqlRefid, dataFields);
                    return response;
                } else {
                    throw new LogiksError(
                        "Provided Workflow Not Found",
                        400,
                        "INVALID_REQUEST"
                    );
                }
            }
        }
    },
    methods: {
        // Tied to the caller's token. API key / service callers have no token hash, so one is derived from who they are.
        getDBOpsHash(ctx) {
            const user = ctx.meta.user || {};
            if(user.secure_hash) return user.secure_hash;

            return crypto.createHmac("sha256", String(CONFIG.authjwt?.secret || ""))
                .update(`dbops:${user.tenantId || user.guid || ""}:${user.userId || ""}`)
                .digest("hex");
        },

        // datahash must be the value dbops.start handed to this caller (CONFIG.dbops.enforce_datahash = false turns the check off)
        assertDataHash(ctx) {
            if(CONFIG.dbops && CONFIG.dbops.enforce_datahash === false) return;

            const expected = Buffer.from(String(this.getDBOpsHash(ctx)));
            const given = Buffer.from(String(ctx.params.datahash || ""));
            if(expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
                throw new LogiksError("Invalid data hash for this request", 400, "INVALID_DATAHASH");
            }
        }
    }
}


function filterNoDbNoSave(obj) {
  return Object.fromEntries(
    Object.entries(obj).filter(([key, field]) => {
      return field.nodb !== true && field.nosave !== true;
    })
  );
}

// Keeps only the keys that are saveable columns of the form definition; anything else in the request is dropped
function pickFormFields(row, formFields) {
  if(!row || typeof row !== "object" || Array.isArray(row)) return {};
  const allowed = Object.keys(filterNoDbNoSave(formFields || {}));
  return _.pick(row, allowed);
}
