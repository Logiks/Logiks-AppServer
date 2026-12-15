//Control Center for various control activities like linking urls, start time, build no, etc
//Never Cache - Full Realtime

module.exports = {

    initialize: function() {
    },

    listControls: async function(nature = "backend", module = false, guid = false) {
        const whereLogic = {
            blocked: "false",
        };
        if(guid) whereLogic['guid'] = guid;
        if(module) whereLogic['module'] = module;

        var data = await _DB.db_selectQ("appdb", "lgks_ctrlcenter", "module, var_title, var_code, var_value", whereLogic,{});
        if(!data || !data?.results || data.results.length<=0) data = {results: []};

        return data.results;
    },

    getAppFeatureFlags: async function(ctx) {
        var data1 = await _DB.db_selectQ("appdb", "lgks_ctrlcenter", "module, var_code, var_value", {
            "blocked": "false",
            "module": [["*", ctx?.meta?.appInfo?.appid], "IN"],
            "var_nature": "frontend"
        }, {});
        if(!data1.results) return {};
        data1 = data1.results;
        
        var feature_flags = {};
        for (let index = 0; index < data1.length; index++) {
            feature_flags[data1[index]["var_code"]] = data1[index]["var_value"];
        }

        return feature_flags;
    },

    getControl: async function(ctrlId, defaultValue = false, nature = "backend", module = false, guid = false) {
        const whereLogic = {
            blocked: "false",
            var_code: ctrlId
        };
        if(guid) whereLogic['guid'] = guid;
        if(module) whereLogic['module'] = module;

        var data = await _DB.db_selectQ("appdb", "lgks_ctrlcenter", "module, var_title, var_code, var_value", whereLogic,{});
        if(!data || !data?.results || data.results.length<=0) {
            var dated = moment().format("YYYY-MM-DD HH:mm:ss");
            _DB.db_insertQ1("appdb", "lgks_ctrlcenter", {
                guid: guid || "-", 
                module: module || "-", 
                var_title: ctrlId.replace(/[^a-zA-Z0-9]/g, ' ').toUpperCase().trim(), 
                var_code: ctrlId, 
                var_value: defaultValue, 
                var_params: "{}", 
                var_nature: nature, 
                blocked: "false", 
                created_on: dated, 
                created_by: "-", 
                edited_on: dated, 
                edited_by: "-"
            });

            return {module: module || "-", var_title: ctrlId.replace(/[^a-zA-Z0-9]/g, ' ').toUpperCase().trim(), var_code: ctrlId, var_value: defaultValue};
        } else {
            return data.results[0]
        }
    },

    getControlValue: async function(ctrlId, defaultValue = false, nature = "backend", module = false, guid = false) {
        return await this.getControl(ctrlId, defaultValue, nature, module, guid).then((data) => {
            return data.var_value;
        });
    }
}