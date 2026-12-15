/*
 * DB Operations Controller
 * 
 * */

module.exports = {

    initialize: function() {
        log_boot("\x1b[36m%s\x1b[0m","DBOperation Engine Initialized");
    },

    storeDBOpsQuery: async function(jsonQuery, fields, operation, forcefill, userInfo, params, hooks, ctx) {
        //jsonQuery = table, where, fields
        const dbOpsID = params? encodeURIComponent(`${params.moduleId}@${params.objId}@${params.refid || ''}`): UNIQUEID.generate(12);
        
        const dbOPSObj = {"operation": operation, "source": jsonQuery, "fields": fields, "forcefill": forcefill, "userInfo": userInfo, "hooks": hooks};
        
        await CACHEMAP.set("DBOPSMAP", dbOpsID, dbOPSObj, ctx);

        return dbOpsID;
    },

    getDBOpsQuery: async function(dbOpsID, userInfo, ctx) {
        const dbOPSObj = await CACHEMAP.get("DBOPSMAP", dbOpsID, false, ctx);

        if(dbOPSObj) return _.cloneDeep(dbOPSObj);
        // console.log("getDBOpsQuery", dbOpsID);

        var queryIDTemp = decodeURIComponent(`${dbOpsID}`).split("@");
        var params = {};
        params.module = queryIDTemp[0];
        params.item = queryIDTemp[1];
        if(queryIDTemp[2]) params.operation = queryIDTemp[2];
        if(queryIDTemp[3]) params.refid = queryIDTemp[3];

        //This generates the dbOpsID using storeDBOpsQuery
        await ctx.call("modules.fetchModule", params);

        const dbOPSObjNew = await CACHEMAP.get("DBOPSMAP", dbOpsID, false, ctx);

        return dbOPSObjNew;
    },

    //formObj = source, fields, forcefill
    saveFormObject: async function(dbops, formObj, userInfo, ctx) {
        if(!["create","update","delete","read","fetch"].includes(dbops)) return false;

        return this.storeDBOpsQuery(formObj.source, formObj.fields, dbops, formObj.forcefill, userInfo, ctx);
    },
}
