//Database Helper Functions - dialect-agnostic dispatcher.
//Each dbkey is backed by a driver (api/helpers/db/drivers/*) chosen by
//DBManager based on which CONFIG section (dbmysql/dbpgsql/...) declared it.
//This file owns everything that must behave identically regardless of
//engine: field encryption (via DATAMODELS), hooks, logging and the
//{status,...} response envelope. SQL/driver-specific mechanics live in the
//driver classes themselves.
// SELECT @@global.time_zone, @@session.time_zone, @@system_time_zone;
// If system_time_zone = IST, then in config mysql - add timezone: "-05:30";

const DBMANAGER = require('./db/DBManager');
const mysql = require('mysql2');
const DBDRIVER = require('./db/DBDriver');
const WRITEBUFFER = require('./db/writeBuffer');
const TRANSACTION = require('./db/transaction');

//Inside a transaction the dbkey is the transaction's handle (see db/transaction.js)
function driverFor(dbkey) {
	return dbkey?.isTransaction ? dbkey.driver : DBMANAGER.getDriver(dbkey);
}

//One INSERT takes its columns from its first row, so rows are sent in runs of the same shape. Several runs
//share a transaction where the engine has one, so the batch is still all or nothing. A row without a column
//leaves it to the table's default.
async function insertRows(dbkey, driver, table, rows) {
	const runs = [];
	let shape = null;
	for(const row of rows) {
		const columns = Object.keys(row).sort().join(",");
		if(columns !== shape) runs.push([]);
		runs[runs.length - 1].push(row);
		shape = columns;
	}
	if(runs.length === 1) return await driver.insertBatch(table, rows);

	//Already inside one when the dbkey is a transaction handle
	const transactional = !dbkey?.isTransaction && driver.beginTransaction && driver.beginTransaction !== DBDRIVER.prototype.beginTransaction;
	let connection = null;
	try {
		if(transactional) connection = await driver.beginTransaction();

		const results = [];
		for(const run of runs) {
			const result = await (connection?.driver || driver).insertBatch(table, run);
			if(result.error) {
				await connection?.rollback();
				return result;
			}
			results.push(result.raw);
		}
		await connection?.commit();

		const raw = { ...results[0], affectedRows: results.reduce((n, r) => n + (r?.affectedRows || 0), 0) };
		if(raw.insertIds) raw.insertIds = results.flatMap(r => r.insertIds);
		return { raw };
	} catch(e) {
		await connection?.rollback().catch(() => {});
		return { error: { code: e.code, sqlMessage: e.message } };
	}
}

//Inside a transaction a data model hook waits for the commit
function fireHook(table, operation, dbkey, param) {
	if(dbkey?.isTransaction) dbkey.hooks.push(() => DATAMODELS.checkHook(table, operation, dbkey.dbkey, param));
	else DATAMODELS.checkHook(table, operation, dbkey, param);
}

//Column names are placed in SQL text (values are bound), and they can come from request JSON keys.
//Returns an error envelope for the first unsafe name, or null when all are plain identifiers.
function unsafeColumnError(names) {
	for(const name of names) {
		try {
			DBDRIVER.assertSafeColumn(name);
		} catch(e) {
			return {
				"status": "error",
				"err_code": "UNSAFE_COLUMN",
				"err_message": e.message
			};
		}
	}
	return null;
}

//A select-list: "*", "a, b.c" or an array of names. Expressions are not accepted here.
function unsafeColumnListError(columns) {
	if(columns === undefined || columns === null || columns === "" || columns === "*") return null;

	const names = (Array.isArray(columns) ? columns : String(columns).split(",")).map(c => String(c).trim()).filter(c => c !== "*");
	return unsafeColumnError(names);
}

module.exports = {

	initialize : function() {
		DBMANAGER.initialize();

		log_boot("\x1b[36m%s\x1b[0m", "Database Engine Intialized");
	},

	//Dbkeys this app actually has a registered driver for - not every microapp
	//configures/enables the same set of databases.
	db_keys : function() {
		return Object.keys(DBMANAGER.drivers);
	},

	db_connection : function(dbkey) {
		const driver = driverFor(dbkey);
		return driver ? driver.getRawConnection() : undefined;
	},

	db_now: function() {
		return moment().format("YYYY-MM-DD HH:mm:ss");
	},

	db_nowunix: function() {
		return Math.floor(Date.now() / 1000);
	},

	db_clean: function(value) {
		return clean(value);
	},

	db_clean_key: function(value) {
		return clean(value).replace(/'/g,'');
	},

	//Standard raw-SQL passthrough. The SQL text is written for whichever
	//dialect dbkey's driver runs (MySQL/PGSQL/MSSQL) - it is not translated
	//across engines. Not supported against a MongoDB dbkey.
	//Raw SQL passthrough. For a SELECT on a named table the MySQL driver returns table-prefixed keys ("log_audit.id", ".n" for a
	//computed column); the query engine relies on that. Pass { flat: true } to get plain column names instead.
	db_query : async function(dbkey, sql, params, options = {}) {
		const driver = driverFor(dbkey);
		if(driver==null) {
			console.warn("\x1b[31m%s\x1b[0m",`DATABASE Not Connected for ${dbkey}`);
			return false;
		}

		if(CONFIG.log_sql) {
			log_system("SQL", sql, params);
		}
		const queryType = sql.toLowerCase().split(" ")[0];
		var table = false;

		switch(queryType) {
			case "select":case "delete":
				var table = sql.toLowerCase().split("from");
				if(table[1]) table = table[1].trim().split(" ")[0].replace(";","");
				else table = false;
				break;
			case "insert":
				var table = sql.toLowerCase().split("into");
				if(table[1]) table = table[1].trim().split(" ")[0].replace(";","");
				else table = false;
				break;
			case "update":
				var table = sql.toLowerCase().split("update");
				if(table[1]) table = table[1].trim().split(" ")[0].replace(";","");
				else table = false;
				break;
			default:
				break;
		}

		try {
			sql = await DATAMODELS.processQuery(table || "", sql);
		} catch(err) {}

		const IS_SELECT = (sql.toLowerCase().trim().indexOf("select")===0)?true:false;

		const { error, rows } = await driver.rawQuery(sql, params, options && options.flat ? false : table);

		if(error) {
			if(CONFIG.log_sql) console.log(error);
			return {
				"status": "error",
				"err_code": error.code,
				"err_message": error.sqlMessage
			};
		}

		if(!rows || rows.length<=0) {
			return {
				"status": "success",
				"results": []
			};
		}

		if(IS_SELECT) {
			const encryptedData = await enum_encrypted(rows[0]);

			if(encryptedData.fields.length>0) {
				for (var k = rows.length - 1; k >= 0; k--) {
					const row = rows[k];
					const cols = Object.keys(row);
					for (var i = cols.length - 1; i >= 0; i--) {
						const col = cols[i];
						const val = row[col];

						if(encryptedData.fields.indexOf(col)>=0) {
							if(col.indexOf(".")>0 || !table)
								rows[k][col] = await field_decrypter(`${col}`, val);
							else
								rows[k][col] = await field_decrypter(`${table}.${col}`, val);
						}
					}
				}
			}
		}

		return {
			"status": "success",
			"results": rows
		};
	},

	db_findOne : async function(dbkey, table, columns, where, orderBy = "id DESC", flatObj = false) {
		const driver = driverFor(dbkey);
		if(driver==null) {
			console.warn("\x1b[31m%s\x1b[0m",`DATABASE Not Connected for ${dbkey}`);
			return false;
		}

		const badColumn = unsafeColumnListError(columns);
		if(badColumn) return flatObj ? false : badColumn;

		const { error, rows } = await driver.findOne(table, columns, where, orderBy);

		if(error || !rows || rows.length<=0) {
			const err = error || {"code":"NOT_FOUND","sqlMessage":"No records found"};
			if(CONFIG.log_sql) console.log(err);
			if(flatObj) return false;
			else return {
				"status": "error",
				"err_code": err.code,
				"err_message": err.sqlMessage
			};
		}

		const results = JSON.parse(JSON.stringify(rows));

		const k = 0;
		const row = results[k];
		const cols = Object.keys(row);
		for (var i = cols.length - 1; i >= 0; i--) {
			const col = cols[i];
			const val = row[col];

			if(col.indexOf(".")>0 || !table)
				results[k][col] = await field_decrypter(`${col}`, val);
			else
				results[k][col] = await field_decrypter(`${table}.${col}`, val);
		}

		if(flatObj) return results[0];
		else return {
			"status": "success",
			"results": results[0],
		};
	},

	db_selectQ : async function(dbkey, table, columns, where, whereParams, additionalQueryParams, joins, flattenColumn = false) {
		const driver = driverFor(dbkey);
		if(driver==null) {
			console.warn("\x1b[31m%s\x1b[0m",`DATABASE Not Connected for ${dbkey}`);
			return false;
		}
		if(!table) return false;
		if(whereParams?.nodeID) whereParams = {};

		const { error, rows } = await driver.select(table, columns, where, whereParams?Object.values(whereParams):[], additionalQueryParams, joins);

		if(error) {
			if(CONFIG.log_sql) console.log(error);
			return {
				"status": "error",
				"err_code": error.code,
				"err_message": error.sqlMessage
			};
		}

		const encryptedData = await enum_encrypted(rows[0], (table.indexOf(",")>0 || table.indexOf(" ")>0)?false: table);

		if(encryptedData.fields.length>0) {
			for (var k = rows.length - 1; k >= 0; k--) {
				const row = rows[k];
				const cols = Object.keys(row);
				for (var i = cols.length - 1; i >= 0; i--) {
					const col = cols[i];
					const val = row[col];

					if(encryptedData.fields.indexOf(col)>=0) {
						if(col.indexOf(".")>0 || !table)
							rows[k][col] = await field_decrypter(`${col}`, val);
						else
							rows[k][col] = await field_decrypter(`${table}.${col}`, val);
					}
				}
			}
		}

		if(flattenColumn) {
			for (var k = rows.length - 1; k >= 0; k--) {
				const row = rows[k];
				const cols = Object.keys(row);

				const newCol = {};
				for (var i = cols.length - 1; i >= 0; i--) {
					const col = cols[i];
					const colArr = col.split(".");
					const col1 = colArr[colArr.length-1];
					newCol[col1] = rows[k][col];
				}
				rows[k] = newCol;
			}
		}

		return {
			"status": "success",
			"results": rows
		};
	},

	//Takes a single query-descriptor object and dispatches it to db_selectQ -
	//convenient for analytics/dashboard-style queries (derived tables,
	//joins, group by) that would otherwise mean juggling db_selectQ's many
	//positional args. Shape:
	//   {
	//     type: "sql",          // optional, only "sql" is supported today
	//     table: "...",         // required - table name or a derived-table expression, eg. "(SELECT ...) AS months"
	//     cols: "...",          // optional, defaults to "*" (also accepts "columns")
	//     where: {...},         // optional, same where-object contract as db_selectQ
	//     whereParams: {...},   // optional, same as db_selectQ's whereParams
	//     join: [...],          // optional, same join-array contract as db_selectQ's `joins`
	//     groupby / having / orderby: "...",  // optional raw SQL fragments
	//     limit / offset: number             // optional
	//   }
	db_selectObj : async function(dbkey, jsonObj) {
		if(!jsonObj || typeof jsonObj != "object") {
			return {
				"status": "error",
				"err_code": "INVALID_QUERY_OBJECT",
				"err_message": "db_selectObj requires a query descriptor object"
			};
		}

		const type = jsonObj.type || "sql";
		if(type != "sql") {
			return {
				"status": "error",
				"err_code": "UNSUPPORTED_QUERY_TYPE",
				"err_message": `db_selectObj does not support type "${type}" - only "sql" is implemented`
			};
		}

		if(!jsonObj.table) {
			return {
				"status": "error",
				"err_code": "TABLE_NOT_FOUND",
				"err_message": "db_selectObj requires a \"table\" (a table name or a derived-table expression)"
			};
		}

		const columns = jsonObj.cols || jsonObj.columns || "*";

		var tail = [];
		if(jsonObj.groupby) tail.push("GROUP BY " + jsonObj.groupby);
		if(jsonObj.having) tail.push("HAVING " + jsonObj.having);
		if(jsonObj.orderby) tail.push("ORDER BY " + jsonObj.orderby);
		if(jsonObj.limit != null) tail.push("LIMIT " + jsonObj.limit);
		if(jsonObj.offset != null) tail.push("OFFSET " + jsonObj.offset);

		return await this.db_selectQ(dbkey, jsonObj.table, columns, jsonObj.where || {}, jsonObj.whereParams, tail.join(" "), jsonObj.join);
	},

	db_insertQ1 : async function(dbkey, table, data) {
		const driver = driverFor(dbkey);
		if(driver==null) {
			console.warn("\x1b[31m%s\x1b[0m",`DATABASE Not Connected for ${dbkey}`);
			return false;
		}

		var finalData = {};
		const colKeys = Object.keys(data);

		const badColumn = unsafeColumnError(colKeys);
		if(badColumn) return badColumn;

		for(var i=0;i<colKeys.length;i++) {
			var b = colKeys[i];
			var a = data[b];

			if(Array.isArray(a)) a = a.join(",");
			else if(a !== null && typeof a == "object") a = JSON.stringify(a);

			if(b.indexOf(".")>0)
				a = await field_encrypter(`${b}`, a, data);
			else
				a = await field_encrypter(`${table}.${b}`, a, data);

			finalData[b] = a;
		}

		const { error, insertId } = await driver.insertOne(table, finalData);

		if(error) {
			if(CONFIG.log_sql) console.log(error);
			return {
				"status": "error",
				"err_code": error.code,
				"err_message": error.sqlMessage
			};
		}

		fireHook(table, "insert", dbkey, {
			id: insertId
		});

		return {
			"status": "success",
			"insertId": insertId
		};
	},

	db_insert_batchQ : async function(dbkey, table, data) {
		const driver = driverFor(dbkey);
		if(driver==null) {
			console.warn("\x1b[31m%s\x1b[0m",`DATABASE Not Connected for ${dbkey}`);
			return false;
		}

		if(data[0]==null) {
			return false;
		}

		//Every column any row has: rows need not be shaped alike
		let cols = [...new Set(data.flatMap(row => Object.keys(row)))];

		for(var r=0;r<data.length;r++) {
			const badColumn = unsafeColumnError(Object.keys(data[r]));
			if(badColumn) return badColumn;
		}

		for(var i=0;i<data.length;i++) {
			const obj = data[i];

			for(var j=0;j<cols.length;j++) {
				var key = cols[j];

				if(!obj[key]) continue;

				var a = obj[key];
				if(Array.isArray(a)) a = a.join(",");
				else if(typeof a == "object") a = JSON.stringify(a);

				if(key.indexOf(".")>0)
					a = await field_encrypter(`${key}`, a, obj);
				else
					a = await field_encrypter(`${table}.${key}`, a, obj);

				data[i][key] = a;
			}
		}

		const { error, raw } = await insertRows(dbkey, driver, table, data);

		if(error) {
			if(CONFIG.log_sql) console.log(error);
			return {
				"status": "error",
				"err_code": error.code,
				"err_message": error.sqlMessage
			};
		}

		fireHook(table, "batchq", dbkey, raw);
		return {
			"status": "success",
			"results": raw
		};
	},

	//Deferred insert of a row or an array of rows: batched once db_buffer.threshold (100) writes are waiting,
	//or by the flush timer. No insertId is returned. See db/writeBuffer.js.
	db_insertQueue : async function(dbkey, table, data) {
		if(DBMANAGER.getDriver(dbkey)==null) {
			console.warn("\x1b[31m%s\x1b[0m",`DATABASE Not Connected for ${dbkey}`);
			return false;
		}

		const rows = Array.isArray(data) ? data : [data];
		if(rows.length === 0 || rows.some(r => !r || typeof r !== "object" || Object.keys(r).length === 0)) {
			return { "status": "error", "err_code": "DATA_NOT_FOUND", "err_message": "Rows to insert not found" };
		}
		for(const row of rows) {
			const badColumn = unsafeColumnError(Object.keys(row));
			if(badColumn) return badColumn;
		}

		return await WRITEBUFFER.add(dbkey, table, rows.map(row => ({ op: "insert", data: row })));
	},

	//Deferred update, applied in the background one statement at a time. Raw SET strings are refused,
	//because a write can run twice and "a = a + 1" would then count twice.
	db_updateQueue : async function(dbkey, table, data, where) {
		if(DBMANAGER.getDriver(dbkey)==null) {
			console.warn("\x1b[31m%s\x1b[0m",`DATABASE Not Connected for ${dbkey}`);
			return false;
		}

		if(!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length === 0) {
			return { "status": "error", "err_code": "DATA_NOT_FOUND", "err_message": "Columns to update not found" };
		}
		if(!where || Object.keys(where).length === 0) {
			return { "status": "error", "err_code": "WHERE_NOT_FOUND", "err_message": "A where condition is required" };
		}

		const badColumn = unsafeColumnError(Object.keys(data));
		if(badColumn) return badColumn;

		return await WRITEBUFFER.add(dbkey, table, [{ op: "update", data, where }]);
	},

	db_startWriteBuffer : function() {
		WRITEBUFFER.start();
	},

	db_stopWriteBuffer : async function() {
		await WRITEBUFFER.stop();
	},

	//Buffered writes the database refused, or null when that cannot be read
	db_bufferFailed : async function() {
		return await WRITEBUFFER.failedCount();
	},

	//Engine behind a dbkey (MYSQL, PGSQL, ...), or null when it is not connected
	db_dialect : function(dbkey) {
		return DBMANAGER.getDriver(dbkey)?.DRIVER_NAME || null;
	},

	//Runs work(trx) on one connection: committed when it returns, rolled back when it throws or any statement
	//fails. Unlike the other helpers this throws. trx has the query helpers without the dbkey argument.
	//options.retries (default 2): how often the whole block is run again after a deadlock.
	db_transaction : async function(dbkey, work, options) {
		const driver = DBMANAGER.getDriver(dbkey);
		if(driver==null) throw new Error(`DATABASE Not Connected for ${dbkey}`);

		return await TRANSACTION.run(this, driver, dbkey, work, options);
	},

	db_increamentQ : async function(dbkey, table, column, where, userid, increamentBy = 1) {
		var dated = moment().format("YYYY-MM-DD HH:mm:ss");
		return await this.db_updateQ(dbkey, table, `${column} = ${column} + ${increamentBy}, edited_on = '${dated}', edited_by = '${userid}'`, where);
	},

	db_decreamentQ : async function(dbkey, table, column, where, userid, decreamentBy = 1) {
		var dated = moment().format("YYYY-MM-DD HH:mm:ss");
		return await this.db_updateQ(dbkey, table, `${column} = ${column} - ${decreamentBy}, edited_on = '${dated}', edited_by = '${userid}'`, where);
	},

	db_updateQ : async function(dbkey, table, data, where) {
		const driver = driverFor(dbkey);
		if(driver==null) {
			console.warn("\x1b[31m%s\x1b[0m",`DATABASE Not Connected for ${dbkey}`);
			return false;
		}

		var finalData;
		if(typeof data == "string") {
			if(data.length<=0) {
				return {
					"status": "error",
					"err_code": "DATA_NOT_FOUND",
					"err_message": "Columns to update not found"
				}
			}
			finalData = data;
		} else {
			finalData = {};
			const colKeys = Object.keys(data);

			const badColumn = unsafeColumnError(colKeys);
			if(badColumn) return badColumn;

			for(var i=0;i<colKeys.length;i++) {
				var b = colKeys[i];
				var a = data[b];

				if(Array.isArray(a)) a = a.join(",");
				else if(a !== null && typeof a == "object") a = JSON.stringify(a);

				if(b.indexOf(".")>0)
					a = await field_encrypter(`${b}`, a);
				else
					a = await field_encrypter(`${table}.${b}`, a);

				finalData[b] = a;
			}

			if(Object.keys(finalData).length<=0) {
				return {
					"status": "error",
					"err_code": "DATA_NOT_FOUND",
					"err_message": "Columns to update not found"
				}
			}
		}

		const { error, raw, where: builtWhere } = await driver.update(table, finalData, where);

		if(error) {
			if(CONFIG.log_sql) console.log(error);
			return {
				"status": "error",
				"err_code": error.code,
				"err_message": error.sqlMessage
			};
		}

		fireHook(table, "update", dbkey, builtWhere);

		return {
			"status": "success",
			"results": raw
		};
	},

	db_deleteQ : async function(dbkey, table, where) {
		const driver = driverFor(dbkey);
		if(driver==null) {
			console.warn("\x1b[31m%s\x1b[0m",`DATABASE Not Connected for ${dbkey}`);
			return false;
		}

		const { error, raw, where: builtWhere } = await driver.delete(table, where);

		if(error) {
			if(CONFIG.log_sql) console.log(error);
			return {
				"status": "error",
				"err_code": error.code,
				"err_message": error.sqlMessage
			};
		}

		fireHook(table, "delete", dbkey, builtWhere);

		return {
			"status": "success",
			"results": raw
		};
	}
}

//Find Encryption in given records
async function enum_encrypted(record, table = false) {
	if(!record) {
		return {
			tables: [],
			fields: []
		};
	}

	const cols = Object.keys(record);

	const tables = new Set();

	if(table) {
		tables.add(table);
	} else {
		for (let i = 0; i < cols.length; i++) {
		    const col = cols[i];
		    const idx = col.indexOf(".");

		    if (idx > 0) {
		        tables.add(col.substring(0, idx));
		    }
		}
	}

	const uniqueTables = [...tables];
	var uniqueFields = [];

	for (var i = uniqueTables.length - 1; i >= 0; i--) {
		var fields = await DATAMODELS.getEncryptedFields(uniqueTables[i]);
		var fields1 = fields.map(a=>`${uniqueTables[i]}.${a}`);
		uniqueFields = [...fields, ...fields1];
	}

	return {
		tables: uniqueTables,
		fields: uniqueFields
	};
}

//fieldId = table.column
async function field_encrypter(fieldId, data) {
	var colArr = fieldId.split(".");
	return await DATAMODELS.prepareField(colArr[0], colArr[1], data);
}

//fieldId = table.column
async function field_decrypter(fieldId, data) {
	var colArr = fieldId.split(".");
	const d1 = await DATAMODELS.processField(colArr[0], colArr[1], data);
	return d1;
}

function clean(value) {
  if (Array.isArray(value)) {
    return value.map(v => clean(v));
  }

  if (value === null || value === undefined) {
    return null;
  }

  return mysql.escape(value);
}
