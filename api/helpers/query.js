/*
 * for supporting Logiks Query Style Json to SQL Query conversion
 * 
 * */

var DB_DRIVERS = {};
const BASE_DRIVER_DIR = __dirname+'/drivers/';

module.exports = {

    initialize : async function() {
        //Load all drivers
        // fs.readdirSync(BASE_DRIVER_DIR).forEach(function(file) {
        //     if ((file.indexOf(".js") > 0 && (file.indexOf(".js") + 3 == file.length))) {
        //         var filePath = path.resolve(BASE_DRIVER_DIR + file);
        //         var clsName = file.replace('.js','').toUpperCase();

        //         DB_DRIVERS[clsName] = require(filePath);

        //         // if(typeof global[clsName].initialize === "function") {
        //         // 	try {
        //         // 		global[clsName].initialize();
        //         // 	} catch(e) {
        //         // 		console.error("Error Initializing Controller "+clsName, e.message);
        //         // 	}
        //         // }
        //     }
        // });

        console.log("\x1b[36m%s\x1b[0m","Query Engine Initialized");
    },

    // A "RAW" value makes the key be used verbatim as SQL, which is only acceptable for server-built clauses.
    // Anything arriving in request params goes through this first.
    stripRawFilter: function(filter) {
        if(!filter || typeof filter !== "object" || Array.isArray(filter)) return {};
        return _.omitBy(filter, v => typeof v === "string" && v.trim().toUpperCase() === "RAW");
    },

    updateWhereFromEnv: function(whereObj, metaInfo, buildingQuery = false) {
        if(!whereObj) return whereObj;
        const rawData = sqlSafeData(metaInfo, buildingQuery ? escapeSQLValue : escapeLiteral);
        // console.log("updateWhereFromEnv", whereObj, typeof whereObj);
        if(typeof whereObj == "string") {
            return _replaceForQuery(whereObj, rawData);
        } else if(Array.isArray(whereObj)) {
            _.each(whereObj, function(arrObj,k) {
                _.each(arrObj, function(v, k1) {
                    // console.log("YYYY", v, k1, typeof v);
                    try {
                        if(v.toUpperCase()=="RAW") {
                            delete whereObj[k][k1];
                            whereObj[k][_replaceForQuery(k1, rawData)] = "RAW";
                        } else if(typeof v == "string") {
                            whereObj[k][k1] = _replaceForQuery(v, metaInfo);
                        } else if(typeof v == "object") {
                            try {
                                const v1 = JSON.parse(_replaceForQuery(JSON.stringify(v), metaInfo));
                                if(v1!=null) whereObj[k][k1] = v1;
                            } catch(e1) {}
                        }
                    } catch(e) {
                        console.error(e);
                    }
                })
            })
        } else if(typeof whereObj=="object") {
            _.each(whereObj, function(v,k) {
                // console.log("XXXX", v, k, typeof v);
                try {
                    if(typeof v == "string" && v.toUpperCase()=="RAW") {
                        delete whereObj[k];
                        whereObj[_replaceForQuery(k, rawData)] = "RAW";
                    } else if(typeof v == "string") {
                        whereObj[k] = _replaceForQuery(v, metaInfo);
                    } else if(typeof v == "object") {
                        try {
                            const v1 = JSON.parse(_replaceForQuery(JSON.stringify(v), metaInfo));
                            if(v1!=null) whereObj[k] = v1;
                        } catch(e1) {}
                    }
                } catch(e) {
                    console.error(e);
                }
            })
        }

        return whereObj;
    },

    saveQuery: async function(sqlObj, params, ctx, dbkey='*', module='general', title = 'Query', category = '-') {
        const queryId = UNIQUEID.generate(10);

        if(!params) params = {};

        var dataFields = _.extend({
            queryid: queryId,
            title: title,
            category: category,
            module: module,
            dbkey: dbkey,
            json_query: JSON.stringify(sqlObj),
            params: JSON.stringify(params),
            debug: "false",
            rowhash: ENCRYPTER.generateHash(`${queryId}${title}${category}${module}${dbkey}${JSON.stringify(sqlObj)}${JSON.stringify(params)}`)
        }, MISC.generateDefaultDBRecord(ctx, false));

        const ans = await _DB.db_insertQ1("appdb", "do_queries", dataFields);
        
        if(ans.status=="success")
            return queryId;
        else {
            log_error(ans);
            return false;
        }
    },

    getSavedQuery: async function(queryId, ctx, more = false) {
        var savedQuery = await _DB.db_selectQ("appdb", "do_queries", "*", {
                queryid: queryId,
                guid: ctx.meta.user.guid,
                blocked: "false"
            },{});
        if(!savedQuery || !savedQuery.results || savedQuery.results.length<=0) return false;
        
        try {
            savedQuery.results[0].json_query = JSON.parse(savedQuery.results[0].json_query);
        } catch(e) {
            return false;
        }

        try {
            savedQuery.results[0].params = JSON.parse(savedQuery.results[0].params);
        } catch(e) {
            savedQuery.results[0].params = {};
        }

        if(more)
            return savedQuery.results[0];
        else return {
            id: savedQuery.results[0].id,
            queryId: queryId,
            dbkey: savedQuery.results[0].dbkey,
            json_query: savedQuery.results[0].json_query,
            params: savedQuery.results[0].params,
            debug: (savedQuery.results[0].debug=="true"?true:false)
        }
    },

    storeQuery: async function(queryObj, userObj, queryID = false, params, ctx) {
        if(!queryID) queryID = encodeURIComponent(`${params.moduleId}@${params.objId}@${params.refid}`);//UNIQUEID.generate(12);@${userObj.user || "-"}

        CACHEMAP.set("QUERYMAP", queryID, queryObj, ctx);

        return queryID;
    },

    getQueryByID: async function(queryID, userObj, ctx) {
        const queryObj = await CACHEMAP.get("QUERYMAP", queryID, false, ctx);
        if(!queryObj) {
            var queryIDTemp = decodeURIComponent(`${queryID}`).split("@");
            
            var params = {};
            params.module = queryIDTemp[0];
            params.item = queryIDTemp[1];
            if(queryIDTemp[2]) params.operation = queryIDTemp[2];
            if(queryIDTemp[3]) params.refid = queryIDTemp[3];
            
            await ctx.call("modules.fetchModule", params);

            const queryObjNew = await CACHEMAP.get("QUERYMAP", queryID, false, ctx);

            return queryObjNew;
        }
        return queryObj;
    },

    // Process a SQL string directly. JSON query strings continue to use parseQuery's
    // JSON DSL; this method is for SQL supplied verbatim.
    // - ${key}, {{key}} and #key# placeholders are replaced with SQL-escaped values (%key% is left alone: it is the LIKE wildcard)
    // - the request filter is added to the statement's own WHERE (existing condition kept in brackets, so an OR in it
    //   cannot widen the result), placed before any GROUP BY / HAVING / ORDER BY / LIMIT / FOR UPDATE
    // - only one statement is accepted. A filter is only applied to SELECT / WITH / UPDATE / DELETE, and not to
    //   UNION / INTERSECT / EXCEPT (it is unclear which part it belongs to): those return false
    // @author - Vasudev
    parseSQLQuery: async function(sql, filter = {}, metaInfo = {}) {
        if(typeof sql !== "string" || sql.trim().length === 0) {
            console.error("No SQL Query Found");
            return false;
        }

        const rawData = sqlSafeData(metaInfo, escapeLiteral);
        var processedSQL = _replaceForQuery(sql.trim(), rawData, true);

        const scan = scanSQL(processedSQL);
        if(!scan) {
            console.error("Invalid SQL Query: unterminated quote, comment or bracket");
            return false;
        }
        // One trailing ; is dropped. Anything after a ; would be a second statement
        if(scan.semicolons.length > 1 || (scan.semicolons.length == 1 && scan.semicolons[0] != scan.lastIndex)) {
            console.error("Invalid SQL Query: only one statement is allowed");
            return false;
        }
        if(scan.semicolons.length == 1) {
            processedSQL = processedSQL.substring(0, scan.semicolons[0]).trimEnd();
            scan.tokens = scan.tokens.filter(t => t.end <= processedSQL.length);
        }

        // Request filters can also be applied to a raw SQL statement.
        if(filter && typeof filter === "object" && !Array.isArray(filter)) {
            filter = _.cloneDeep(filter);
            filter = QUERY.updateWhereFromEnv(filter, metaInfo, true);

            // Escaped quotes are placeholders while a where is built; raw SQL has no collapse step after it, so restore them here
            const sqlWhere = restoreEscapedQuotes(processSQLWhere(filter, "`"));
            if(sqlWhere.length > 0) {
                processedSQL = addFilterToSQL(processedSQL, scan.tokens, sqlWhere);
                if(processedSQL === false) return false;
            }
        }

        return cleanSQL(processedSQL);
    },

    parseQuery : async function(sqlObj, filter = {}, metaInfo = {}) {
        if(sqlObj==null) {
            console.error("No JSON Query Found");
            return false;
        }

        //Prepare MetaInfo
        metaInfo = await ENV.fetchEnvInfo(metaInfo);

        //Pre-Process sqlObj
        if(typeof sqlObj == "string") {
            try {
                sqlObj = JSON.parse(sqlObj);
            } catch(e) {
                // A string which is not JSON is run as raw SQL only when it starts like a SQL statement.
                // Broken JSON (or any other text) is an error, as before.
                if(!looksLikeSQL(sqlObj)) {
                    console.error("Invalid JSON Query String", e);
                    return false;
                }
                return QUERY.parseSQLQuery(sqlObj, filter, metaInfo);
            }
        }

        var columnsStr = "*";
        var limit = 1000;
        var offset = 0;
        var groupby = false;
        var orderby = false;
        var having = false;

        if(!sqlObj.column && sqlObj.cols) sqlObj.column = sqlObj.cols;
        if(!sqlObj.column && sqlObj.columns) sqlObj.column = sqlObj.columns;
        if(!sqlObj.alias) sqlObj.alias = {};

        if (Array.isArray(sqlObj.column)) {
            columnsStr = sqlObj.column
                .map((a) => {
                    return processTilde(a);
                })
                .join(", ");
        }
        else {
            columnsStr = processTilde(sqlObj.column);
        }
        if(columnsStr.length>2) columnsStr = _replaceForQuery(columnsStr, metaInfo);

        if (sqlObj.limit) {
            limit = sqlObj.limit;
        }
        if (sqlObj.offset) {
            offset = sqlObj.offset;
        }

        if (sqlObj.orderby) {
            orderby = sqlObj.orderby;
        }

        if (sqlObj.groupby) {
            groupby = sqlObj.groupby;
        }

        if (sqlObj.having) {
            having = sqlObj.having;
        }

        if (!limit || limit == null || limit.length <= 0) {
            limit = process.env.MAX_RECORDS;
        }
        
        //Prepare final SQL String
        var sql = `SELECT ${columnsStr} FROM ${sqlObj.table} `;

        //Handle sqlObj.join
        if(sqlObj.join && Array.isArray(sqlObj.join)) {
            _.each(sqlObj.join, function(sqlSingleObj, k) {
                const query = sqlSingleObj.query;
                var condition = sqlSingleObj.condition;
                const as = sqlSingleObj.as?sqlSingleObj.as:"";

                condition = QUERY.updateWhereFromEnv(condition, metaInfo);

                switch(sqlSingleObj.type) {
                    case "INNER":
                        sql += ` INNER JOIN ${query} ${as} ON ${condition}`;
                        break;
                    case "RIGHT":
                        sql += ` RIGHT JOIN ${query} ${as} ON ${condition}`;
                        break;
                    case "LEFT":
                    default:
                        sql += ` LEFT JOIN ${query} ${as} ON ${condition}`;
                        break;
                }
            });
        }
        
        //Handle sqlObj.table_connection

        var WHERE_ADDED = false;
        if(!filter) filter = {};

        filter = QUERY.updateWhereFromEnv(filter, metaInfo, true);
        sqlObj.where = QUERY.updateWhereFromEnv(sqlObj.where, metaInfo, true);
        sqlObj.filter = QUERY.updateWhereFromEnv(sqlObj.filter, metaInfo, true);

        
        sqlObj.filter = _.extend(sqlObj?.filter || {}, filter);
        
        _.each(sqlObj.filter, function(v, k) {
            if(sqlObj.alias[k]) {
                delete sqlObj.filter[k];
                sqlObj.filter[sqlObj.alias[k]] = v;
            }
        });
        _.each(sqlObj.where, function(v, k) {
            if(sqlObj.alias[k]) {
                delete sqlObj.where[k];
                sqlObj.where[sqlObj.alias[k]] = v;
            }
        });


        if(typeof sqlObj.where == "string") {
            sqlObj.where = processTilde(sqlObj.where);
        } else {
            var temp = {};
            _.each(sqlObj.where, function(k,v) {
                temp[processTilde(v)] = processTilde(k);
            });
            sqlObj.where = temp;
        }

        var sqlWhere = processSQLWhere(sqlObj.where, " ");
        // console.log("sqlWhere", sqlWhere);
        if (sqlWhere.length > 0) {
            sqlWhere = sqlWhere.replace(/``/g, "`");
            sql += " WHERE " + sqlWhere;
            WHERE_ADDED = true;
        }

        if(typeof sqlObj.filter == "string") {
            sqlObj.filter = processTilde(sqlObj.filter);
        } else {
            var temp = {};
            _.each(sqlObj.filter, function(k,v) {
                const v1 = processTilde(v);
                if(!sqlObj.where[v1]) temp[v1] = processTilde(k);
            });
            sqlObj.filter = temp;
        }

        var sqlWhere = processSQLWhere(sqlObj.filter, " ");
        if (sqlWhere.length > 0) {
            sqlWhere = sqlWhere.replace(/``/g, "`");
            if (WHERE_ADDED) sql += " AND " + sqlWhere;
            else sql += " WHERE " + sqlWhere;

            WHERE_ADDED = true;
        }

        // if(is_array(sqlObj.obj['groupby'])) {
        //     if(isset(sqlObj.obj['groupby']['group'])) {
        //         group=sqlObj.obj['groupby']['group'];
        //     }
        //     if(isset(sqlObj.obj['groupby']['having'])) {
        //         having=sqlObj.obj['groupby']['having'];
        //     }
        // }

        if (groupby && groupby.length > 0) {
            groupby = processTilde(groupby);
            sql += ` GROUP BY ${groupby}`;
        }
        if (having && having.length > 0) {
            having = processTilde(having);
            sql += ` HAVING ${having}`;
        }

        if (orderby && orderby.length > 0) {
            var direction = "DESC";
            if (orderby.indexOf(" DESC") > 0) {
                orderby = orderby.replace(" DESC", "");
            } else if (orderby.indexOf(" ASC") > 0) {
                direction = "ASC";
                orderby = orderby.replace(" ASC", "");
            } else if (orderby.indexOf(" desc") > 0) {
                orderby = orderby.replace(" desc", "");
            } else if (orderby.indexOf(" asc") > 0) {
                direction = "ASC";
                orderby = orderby.replace(" asc", "");
            }

            orderby = processTilde(orderby);
            sql += ` ORDER BY ${orderby} ${direction}`;
        }

        if (limit != null && limit > 0) {
            if (offset == null) {
                offset = 0;
            }
            sql += ` LIMIT ${offset}, ${limit}`;
        }

        sql = sql.replaceAll(/('')+/g,"'");
        sql = sql.replaceAll(/('')+/g,"'");

        sql = restoreEscapedQuotes(sql);

        //console.log("SQLOBJECT", sqlObj, sql);

        return sql;
    }
}


function processTilde(str) {
    if(str==null || typeof str != "string") return str;
    var a1 = str;
    var k1 = 0;
    // while(a1.indexOf("`")>=0) {
    //     // console.log(k1, a1);
    //     if(k1%2==0)
    //         a1 = a1.replace("`", "[");
    //     else
    //         a1 = a1.replace("`", "]");
    //     k1++;
    // }
    const regex = /( as )[a-zA-Z0-9_-]+/gm;
    a1 = a1.replace(regex, function(k,v) {
        var t = k.replace(" as ", "").trim();
        return ` as '${t}'`;
    })
    // console.log(">", a1);
    return a1;
};


function processSQLWhere (sqlWhereObj, colDelimiter = "`", whereJoiner = "AND") {
    if (sqlWhereObj == null || colDelimiter.length <= 0) {
        return "";
    }
    if(typeof sqlWhereObj == "string") {
        var temp = {};
        temp[sqlWhereObj] = "RAW";
        sqlWhereObj = temp;
    }

    if (colDelimiter.length == 1)
        colDelimiter = [colDelimiter, colDelimiter];
    else if (typeof colDelimiter == "string")
        colDelimiter = colDelimiter.split("");

    var sqlWhere = [];
    if (typeof sqlWhereObj == "object" && !Array.isArray(sqlWhereObj)) {
        _.each(sqlWhereObj, function (a, b) {
            if (a == "RAW") {
                sqlWhere.push(b);
            } else if (Array.isArray(a) && a.length == 2) {
                // sqlWhere.push(b + a[1] + "'" + a[0] + "'");
                sqlWhere.push(parseRelation(b, a, colDelimiter));
            } else if (["~", "!", "@", "#"].indexOf(a[0]) >= 0) {
                sqlWhere.push(parseRelation(b, a, colDelimiter));
            } else {
                if(typeof b == "string") b = b.replace(/`/g, "");
                sqlWhere.push(
                    `${colDelimiter[0]}${b}${colDelimiter[1]}` +
                        "='" +
                        escapeSQLValue(typeof a === "object" && a !== null ? JSON.stringify(a) : a) +
                        "'"
                );
            }
        });
    } else {
        sqlWhere.push(sqlWhereObj);
    }

    return sqlWhere.join(` ${whereJoiner} `);
};

function parseRelation (col, arr, colDelimiter = ["`", "`"]) {
    col = col.replace(/`/g, "");
    // console.log("SQLWHERE_PARSER", col, arr);
    if (typeof arr == "string") {
        if (["~", "^", "!", "@", "#"].indexOf(arr[0]) >= 0) {
            switch (arr[0]) {
                case "^":
                    arr = {
                        OP: "SW",
                        VALUE: arr.substr(1),
                    };
                    break;
                case "!":
                case "~":
                    arr = {
                        OP: "NE",
                        VALUE: arr.substr(1),
                    };
                    break;
                case "@":
                    arr = {
                        OP: "FIND",
                        VALUE: arr.substr(1),
                    };
                    break;
                case "#":
                    arr = {
                        OP: "LIKE",
                        VALUE: arr.substr(1),
                    };
                    break;

                default:
                    arr = escapeSQLValue(arr.substr(1));
                    return `\`${col}\`='${arr}'`;
                    break;
            }
        } else {
            return `\`${col}\`=` + sqlData(escapeSQLValue(arr));
        }
    }

    if (arr.VALUE != null) arr[0] = arr.VALUE;
    if (arr.OP != null) arr[1] = arr.OP;

    // Values are interpolated into SQL text below, so neutralise quotes/backslashes once, up front
    arr[0] = Array.isArray(arr[0]) ? arr[0].map(escapeSQLValue) : escapeSQLValue(arr[0]);

    if (arr[1] == null) arr[1] = "=";

    // console.log("SQLWHERE_PARSER_2", col, arr);
    //col = `\`${col}\``;
    col = `${colDelimiter[0]}${col}${colDelimiter[1]}`;
    var s = "";
    switch (arr[1].toLowerCase()) {
        case "eq":
        case ":eq:":
        case "=":
            arr[0] = sqlData(arr[0]);
            s = `${col}=${arr[0]}`;
            break;

        case "ne":
        case ":ne:":
        case "neq":
        case ":neq:":
        case "<>":
            arr[0] = sqlData(arr[0]);
            s = `${col}<>${arr[0]}`;
            break;

        case "lt":
        case ":lt:":
        case "<":
            arr[0] = sqlData(arr[0]);
            s = `${col}<${arr[0]}`;
            break;

        case "le":
        case ":le:":
        case "lte":
        case ":lte:":
        case "<=":
            arr[0] = sqlData(arr[0]);
            s = `${col}<=${arr[0]}`;
            break;

        case "gt":
        case ":gt:":
        case ">":
            arr[0] = sqlData(arr[0]);
            s = `${col}>${arr[0]}`;
            break;

        case "ge":
        case ":ge:":
        case "gte":
        case ":gte:":
        case ">=":
            arr[0] = sqlData(arr[0]);
            s = `${col}>=${arr[0]}`;
            break;

        case "nn":
        case ":nn:":
            s = `${col} IS NOT NULL`;
            break;

        case "nu":
        case ":nu:":
            s = `${col} IS NULL`;
            break;

        case "bw":
        case ":bw:":
        case "sw":
        case ":sw:":
        case "starts":
            s = `${col} LIKE '${arr[0]}%'`;
            break;

        case "bn":
        case ":bn:":
        case "sn":
        case ":sn:":
            s = `${col} NOT LIKE '${arr[0]}%'`;
            break;

        case "lw":
        case ":lw:":
        case "ew":
        case ":ew:":
        case "ends":
            s = `${col} LIKE '%${arr[0]}'`;
            break;

        case "ln":
        case ":ln:":
        case "en":
        case ":en:":
            s = `${col} NOT LIKE '%${arr[0]}'`;
            break;

        case "cw":
        case ":cw:":
        case "between":
        case "like":
            s = `${col} LIKE '%${arr[0]}%'`;
            break;

        case "cn":
        case ":cn:":
        case "notbetween":
        case "notlike":
            s = `${col} NOT LIKE '%${arr[0]}%'`;
            break;

        case "s":
        case ":s:":
        case "find":
        case ":find:":
            s = `FIND_IN_SET('${arr[0]}',${col})`;
            break;

        case "in":
        case ":in:":
            if (typeof arr[0] == "object") {
                _.each(arr[0], function (b, a) {
                    arr[0][a] = `'${b}'`;
                });
                s = `${col} IN (` + arr[0].join(",") + `)`;
            } else if (isNaN(arr[0])) {
                if (
                    arr[0].substr(0, 1) == "'" ||
                    arr[0].substr(0, 1) == '"'
                ) {
                    s = `${col} IN (${arr[0]})`;
                } else if (onlyNumbers(arr[0].split(","))) {
                    s = `${col} IN (${arr[0]})`;
                } else {
                    s = `${col} IN ('${arr[0]}')`;
                }
            } else {
                s = `${col} IN (${arr[0]})`;
            }
            break;

        case "ni":
        case ":ni:":
            if (typeof arr[0] == "object") {
                _.each(arr[0], function (b, a) {
                    arr[0][a] = `'${b}'`;
                });
                s = `${col} NOT IN (` + arr[0].join(",") + `)`;
            } else if (isNaN(arr[0])) {
                if (
                    arr[0].substr(0, 1) == "'" ||
                    arr[0].substr(0, 1) == '"'
                ) {
                    s = `${col} NOT IN (${arr[0]})`;
                } else if (onlyNumbers(arr[0].split(","))) {
                    s = `${col} NOT IN (${arr[0]})`;
                } else {
                    s = `${col} NOT IN ('${arr[0]}')`;
                }
            } else {
                s = `${col} NOT IN (${arr[0]})`;
            }
            break;
        // case "daterange":
        //     break;
        case "range":
            if (typeof arr[0] == "object") {
                if (is_numeric(arr[0][0])) {
                    s = `${col} BETWEEN ${arr[0][0]} AND ${arr[0][1]}`;
                } else {
                    s = `${col} BETWEEN '${arr[0][0]}' AND '${arr[0][1]}'`;
                }
            } else {
                if (arr[0].indexOf(",") > 0) {
                    var x1 = arr[0].split(",");
                    s = `${col} BETWEEN ${x1[0]} AND ${x1[1]}`;
                } else s = `${col} BETWEEN ${arr[0]}`;
            }
            break;
        case "rangestr":
            if (typeof arr[0] == "object") {
                s = `${col} BETWEEN '${arr[0][0]}' AND '${arr[0][1]}'`;
            } else {
                if (arr[0].indexOf(",") > 0) {
                    var x1 = arr[0].split(",");
                    s = `${col} BETWEEN '${x1[0]}' AND '${x1[1]}'`;
                } else s = `${col} BETWEEN ${arr[0]}`;
            }
            break;

        default:
            arr[0] = sqlData(arr[0]);
            s = `${col} ${arr[0]}`;
    }
    return s;
};

function sqlDataArr (arr, sqlType = "*") {
    _.each(arr, function (b, a) {
        arr[a] = sqlData(b, sqlType);
    });
    return arr;
};

function sqlData (str, sqlType = "*") {
    if (Array.isArray(str)) {
        str = str.join(",");
    }

    str = cleanSQL(str);

    if (str.length <= 0) return "";

    if (sqlType == "*" || sqlType == "auto") {
        if (str == "TRUE" || str == "FALSE") return str.toUpperCase();
        else if (str === true || str === false)
            return str === true ? "TRUE" : "FALSE";
        else if (typeof str == "number") return str;
        else if (typeof str == "boolean") return str;
        else if (str.substr(0, 1) == "0") return `'${str}'`;
        // elseif(strlen(str)==10 && preg_match("/\d{2}\-\d{2}-\d{4}/",str_replace("/","-",str)) && strlen(str)=="10") return "'"._date(str)."'";
        else if (/^[A-Za-z_]+\(\)$/.test(str)) return str; // bare function call such as NOW()
        else if (str == "..") return `''`;
        return `'${str}'`;
    } else if (
        sqlType == "int" ||
        sqlType == "float" ||
        sqlType == "bool"
    ) {
        if (str.length <= 0 || isNaN(Number(str))) return "0";
        else return str;
    } else if (sqlType == "date") {
        str = _date(str);
        return `'${str}'`;
    } else if (sqlType == "func") {
        return str;
    } else {
        return `'${str}'`;
    }
};

function cleanSQL (str) {
    return str;
};

// Statements that parseQuery accepts as raw SQL when the string is not JSON
function looksLikeSQL (str) {
    return /^\s*(\(\s*)*(select|with|insert|update|delete|replace|call|show|describe|explain)\b/i.test(str);
};

// Walks a SQL string, skipping quoted text ('..', "..", `..`) and comments (-- .., # .., /* .. */).
// Returns the words found outside brackets (with their positions) and the ; found outside brackets,
// or null when a quote, comment or bracket is not closed.
function scanSQL (sql) {
    const tokens = [], semicolons = [];
    let depth = 0, i = 0;
    const n = sql.length;
    while(i < n) {
        const c = sql[i], c2 = sql[i + 1];
        if(c === "'" || c === '"' || c === "`") {
            i++;
            while(i < n) {
                if(sql[i] === "\\" && c !== "`") { i += 2; continue; }
                if(sql[i] === c) {
                    if(sql[i + 1] === c) { i += 2; continue; }   // doubled quote
                    break;
                }
                i++;
            }
            if(i >= n) return null;
            i++;
        } else if((c === "-" && c2 === "-" && /\s/.test(sql[i + 2] || " ")) || c === "#") {
            while(i < n && sql[i] !== "\n") i++;
        } else if(c === "/" && c2 === "*") {
            const end = sql.indexOf("*/", i + 2);
            if(end < 0) return null;
            i = end + 2;
        } else if(c === "(") { depth++; i++; }
        else if(c === ")") { depth--; i++; if(depth < 0) return null; }
        else if(c === ";") { if(depth === 0) semicolons.push(i); i++; }
        else if(/[A-Za-z_]/.test(c)) {
            let j = i;
            while(j < n && /[A-Za-z0-9_$]/.test(sql[j])) j++;
            if(depth === 0) tokens.push({word: sql.substring(i, j).toUpperCase(), start: i, end: j});
            i = j;
        } else i++;
    }
    if(depth !== 0) return null;
    return {tokens, semicolons, lastIndex: n - 1};
};

// Adds a condition to a single SQL statement, see parseSQLQuery. Returns false when it cannot be done safely.
function addFilterToSQL (sql, tokens, condition) {
    const first = tokens.length > 0 ? tokens[0].word : "";
    if(!["SELECT", "WITH", "UPDATE", "DELETE"].includes(first)) {
        console.error("Filters can only be applied to SELECT, WITH, UPDATE or DELETE statements");
        return false;
    }
    if(tokens.some(t => ["UNION", "INTERSECT", "EXCEPT"].includes(t.word))) {
        console.error("Filters cannot be applied to UNION, INTERSECT or EXCEPT statements");
        return false;
    }

    // Words which end the WHERE part of the statement
    const enders = ["GROUP", "HAVING", "WINDOW", "ORDER", "LIMIT", "OFFSET", "FOR", "LOCK", "INTO"];
    const where = tokens.find(t => t.word === "WHERE");
    const from = where ? where.end : 0;
    const ender = tokens.find(t => t.start >= from && enders.includes(t.word));
    const endIdx = ender ? ender.start : sql.length;

    // New lines, so a -- or # comment at the end of a part cannot swallow what is added after it
    if(where) {
        return sql.substring(0, where.end) + " (" + sql.substring(where.end, endIdx).trim() + "\n) AND (" + condition + ")\n" + sql.substring(endIdx);
    }
    return sql.substring(0, endIdx) + "\nWHERE (" + condition + ")\n" + sql.substring(endIdx);
};

// Request params are part of metaInfo, and RAW where-clauses are SQL text, so substituted string values
// have their quotes/backslashes neutralised (stored clauses should still quote or cast what they embed).
function sqlSafeData (data, escape = escapeLiteral) {
    if(!data || typeof data !== "object") return data;
    return new Proxy(data, {
        get: (target, key) => {
            const v = target[key];
            if(typeof v === "string") return escape(v);
            // Nested objects/arrays are wrapped too, so values reached through a JSON path (${$.a.b}) are escaped as well
            if(v !== null && typeof v === "object" && !(v instanceof Date)) return sqlSafeData(v, escape);
            return v;
        }
    });
};

// parseQuery ends by collapsing every `''` in the finished SQL into `'` (older query definitions rely on that), which
// would undo quote-doubling. So while a query is being built an escaped quote is a placeholder, turned into `''` only
// after that collapse (restoreEscapedQuotes). updateWhereFromEnv has other callers that never reach the collapse and
// gets plain doubling (escapeLiteral).
const ESCAPED_QUOTE = "\u0001SQ\u0001";

function escapeSQLValue (v) {
    return typeof v === "string" ? v.replace(/\\/g, "\\\\").replace(/'/g, ESCAPED_QUOTE) : v;
};

function escapeLiteral (v) {
    return typeof v === "string" ? v.replace(/\\/g, "\\\\").replace(/'/g, "''") : v;
};

function restoreEscapedQuotes (sql) {
    return String(sql).split(ESCAPED_QUOTE).join("''");
};

function is_numeric (v) {
    return v !== null && v !== "" && typeof v !== "boolean" && !isNaN(Number(v)) && isFinite(Number(v));
};
function _date (str) {
    return new moment(str).format("YYYY-MM-DD");
};

function _datetime (str) {
    return new moment(str).format("YYYY-MM-DD HH:mm:ss");
};

function onlyNumbers(array) {
    array = array.map((a) => (isNaN(parseFloat(a)) ? a : parseFloat(a)));
    return array.every((element) => {
        return typeof element === "number";
    });
};

function detectDataType(input, defaultValue) {
    if(defaultValue==null || defaultValue=="string") defaultValue = "varchar";

    // Check for Boolean
    if (input.toLowerCase() === "true" || input.toLowerCase() === "false") {
        return "bool";
    }

    // Check for Integer
    if (!isNaN(input) && parseInt(input) == input && input.indexOf('.') === -1) {
        return "int";
    }

    // Check for Float
    if (!isNaN(input) && parseFloat(input) == input) {
        return "float";
    }

    if(input.substr(0,1)=="{" && input.substr(input.length-1,1)=="}") {
        try {
            JSON.parse(input);
            return "json";
        } catch(e) {}
    }

    // Default to String
    return defaultValue;
}
