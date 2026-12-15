//Environment Variables Helper
//This is used during variable replacement in enviroments
//Cached data used during session

var ENVIRONMENTS = {};

//Objects built here, with the time they were built. Held outside the object, so a request can never mark itself as processed
const PROCESSED = new WeakMap();

//Keys only this helper may produce
const TRUSTED_KEYS = /^(SESS_|USERID$|META_PROCESSED$)/;

//Lower privilege ids are more privileged (see ADMIN_PRIVILEGE_RANGE), so a missing one must never be blank: '' <= 5 is true in SQL
const NO_PRIVILEGE_ID = 999999;

module.exports = {

    initialize : async function() {
        await this.loadEnvironment();

        log_boot("\x1b[36m%s\x1b[0m","Environment Variables Loaded");
    },
    
    reloadEnvironment: async function() {
        ENVIRONMENTS = {};
        await this.loadEnvironment();
        return true;
    },

    loadEnvironment: async function() {
        var envData = await _DB.db_selectQ("appdb", "lgks_environment", "*", {
                blocked: "false"
            },{});
        if(!envData || !envData.results || envData.results.length<=0) return false;
        for(var i=0; i<envData.results.length; i++) {
            if(!ENVIRONMENTS[envData.results[i]['guid']]) ENVIRONMENTS[envData.results[i]['guid']] = {};
            ENVIRONMENTS[envData.results[i]['guid']][envData.results[i].var_code.toUpperCase()] = envData.results[i].var_value;
        }

        // console.log(ENVIRONMENTS);
    },

    registerEnvVariable : function(ctx, module, varName, varValue, varParams = {}, varNature = 'backend', varPrivilege = "*") {
        if(!ENVIRONMENTS[ctx?.meta?.user?.guid || "global"]) ENVIRONMENTS[ctx?.meta?.user?.guid || "global"] = {};
        ENVIRONMENTS[ctx?.meta?.user?.guid || "global"][`${module}:${varName}`.toUpperCase().trim()] = varValue;

        var dated = moment().format("YYYY-MM-DD HH:mm:ss");
        _DB.db_insertQ1("appdb", "lgks_environment", {
            "guid": ctx?.meta?.user?.guid || "global", 
            "module": module, 
            "var_title": varName, 
            "var_code": `${module}:${varName}`.toUpperCase().trim(), 
            "var_value": varValue, 
            "var_params": JSON.stringify(varParams), 
            "var_nature": varNature, 
            "privilege": varPrivilege,
            "blocked": "false", 
            "created_on": dated, 
            "created_by": ctx?.meta?.user?.userId || "system", 
            "edited_on": dated, 
            "edited_by": ctx?.meta?.user?.userId || "system", 
        });

        return varValue;
    },

    updateEnvVariable : function(ctx, varCode, varValue, varParams = {}, varNature = 'backend', varPrivilege = 'admin') {
        if(!ENVIRONMENTS[ctx?.meta?.user?.guid || "global"]) return false;

        var dated = moment().format("YYYY-MM-DD HH:mm:ss");
        _DB.db_updateQ("appdb", "lgks_environment", {
            "var_value": varValue, 
            "var_params": JSON.stringify(varParams), 
            "var_nature": varNature, 
            "privilege": varPrivilege,
            "edited_on": dated, 
            "edited_by": ctx?.meta?.user?.userId || "system", 
        }, {
            "guid": ctx?.meta?.user?.guid || "global",
            "var_code": varCode
        });

        ENVIRONMENTS[ctx?.meta?.user?.guid || "global"][String(varCode).toUpperCase().trim()] = varValue;
    },

    deleteEnvVariable : function(ctx, varCode) {
        if(!ENVIRONMENTS[ctx?.meta?.user?.guid || "global"]) return false;

        var dated = moment().format("YYYY-MM-DD HH:mm:ss");
        _DB.db_updateQ("appdb", "lgks_environment", {
            "blocked": "true", 
            "edited_on": dated, 
            "edited_by": ctx?.meta?.user?.userId || "system", 
        }, {
            "guid": ctx?.meta?.user?.guid || "global",
            "var_code": varCode
        });

        delete ENVIRONMENTS[ctx?.meta?.user?.guid || "global"][String(varCode).toUpperCase().trim()];
    },

    importEnvVariables: async function(ctx, module, envList) {
        for(var i=0; i<envList.length; i++) {
            var existingVar = ENVIRONMENTS[ctx?.meta?.user?.guid || "global"][`${module}:${envList[i].var_name}`.toUpperCase().trim()];
            if(existingVar===undefined) {
                this.registerEnvVariable(ctx, module, envList[i].var_name, envList[i].var_value, envList[i].var_params || {}, envList[i].var_nature || 'backend');
            } else {
                this.updateEnvVariable(ctx, `${module}:${envList[i].var_name}`.toUpperCase().trim(), envList[i].var_value, envList[i].var_params || {}, envList[i].var_nature || 'backend');
            }
        }
    },
    
    //nature = backend/frontend/mobile
    fetchEnvByNature: async function(ctx, nature) {
        var tempEnv = {};
        var envData = await _DB.db_selectQ("appdb", "lgks_environment", "*", {
                guid: ctx?.meta?.user?.guid || "global", 
                var_nature: nature,
                blocked: "false"
            },{});
        if(!envData || !envData.results || envData.results.length<=0) return false;

        for(var i=0; i<envData.results.length; i++) {
            tempEnv[envData.results[i].var_code.toUpperCase()] = envData.results[i].var_value;
        }

        return tempEnv;
    },

    getEnvModule: function(ctx, moduleName) {
        if(!ENVIRONMENTS[ctx?.meta?.user?.guid || "global"]) return false;

        var moduleEnv = {};
        _.each(ENVIRONMENTS[ctx?.meta?.user?.guid || "global"], function(value, key) {
            if(key.startsWith(moduleName.toUpperCase()+":")) {
                moduleEnv[key] = value;
            }
        });
        return moduleEnv;
    },

    getEnvVariable: function(ctx, varName, defaultValue=null) {
        if(!ENVIRONMENTS[ctx?.meta?.user?.guid || "global"]) return false;

        if(ENVIRONMENTS[ctx?.meta?.user?.guid || "global"][varName] && ENVIRONMENTS[ctx?.meta?.user?.guid || "global"][varName].length>0) {
            return ENVIRONMENTS[ctx?.meta?.user?.guid || "global"][varName];
        }
        return defaultValue;
    },

    //Drops keys which only this helper may produce, from anything that could carry request input
    stripTrustedKeys: function(obj) {
        return stripTrustedKeys(obj);
    },

    //metaInfo = ctx.meta
    fetchEnvInfo: async function(metaInfo) {
        return await generateEnvObj(metaInfo);
    },
}

async function generateEnvObj(metaInfo) {
    if(!metaInfo) metaInfo = {};
    // console.log("Generating Environment Object for Meta Info", metaInfo);

    const processedOn = PROCESSED.get(metaInfo);
    if(processedOn && moment().unix() - processedOn < 300) {
        // Return cached info if less than 5 minutes old, with fresh session variables
        const cachedMeta = await SESSVAR.apply(metaInfo);
        PROCESSED.set(cachedMeta, processedOn);
        return cachedMeta;
    }

    var newMeta = stripTrustedKeys(_.cloneDeep(metaInfo));

    if(newMeta?.sessionId || newMeta?.user) {
        //API keys, S2S and time limited tokens have no login session, only the verified identity of the request
        const newUser = (newMeta.sessionId ? await USERS.getUserData(newMeta.sessionId) : userFromIdentity(newMeta.user)) || {};
        newMeta["SESS_LOGIN_TIME"] = newUser.timestamp || moment().format("YYYY-MM-DD HH:mm:ss");

        newMeta["SESS_GUID"] = newUser.guid;
        newMeta["SESS_USER_ID"] = newUser.userId;
        newMeta["SESS_USERID"] = newUser.userId;
        newMeta["USERID"] = newUser.userId;
        newMeta["SESS_TENANT_ID"] = newUser.tenantId;
        newMeta["SESS_USER_NAME"] = newUser.username || newUser.name;
        newMeta["SESS_REPORTING_TO"] = newUser.reporting_to;
        newMeta["SESS_USER_MOBILE"] = newUser.mobile;
        newMeta["SESS_USER_CELL"] = newMeta["SESS_USER_MOBILE"];
        newMeta["SESS_USER_EMAIL"] = newUser.email;
        newMeta["SESS_USER_COUNTRY"] = newUser.country;
        newMeta["SESS_USER_ZIPCODE"] = newUser.zipcode;
        newMeta["SESS_USER_GEOLOC"] = newUser.geolocation;
        newMeta["SESS_USER_AVATAR"] = newUser.avatar?newUser.avatar:"";

        newMeta["SESS_ACCESS_ID"] = newUser.access?.id;
        newMeta["SESS_ACCESS_NAME"] = newUser.access?.name;
        newMeta["SESS_ACCESS_SITES"] = newUser.access?.sites;
        
        newMeta["SESS_PRIVILEGE_ID"] = newUser.privilege?.id || newUser.privilege_details?.id;
        newMeta["SESS_PRIVILEGE_NAME"] = newUser.privilege?.name || newUser.privilege_details?.name;
        newMeta["SESS_PRIVILEGE_HASH"] = newUser.privilege?.hash || newUser.privilege_details?.hash;

        newMeta["SESS_GROUP_ID"] = newUser.group?.id;
        newMeta["SESS_GROUP_NAME"] = newUser.group?.name;
        newMeta["SESS_GROUP_MANAGER"] = newUser.group?.manager;
        // newMeta["SESS_GROUP_DESCS"] = newUser.group?.groupDescs;

        // newMeta["SESS_PROFILE_ID"] = newUser.profile.id;
        // newMeta["SESS_PROFILE_CODE"] = newUser.profile.code;
        // newMeta["SESS_PROFILE_DESIGNATION"] = newUser.profile.designation;
        // newMeta["SESS_PROFILE_SUBTYPE"] = newUser.profile.subtype;
        // newMeta["SESS_REPORTING_TO"] = newUser.profile.reporting_to;
        // newMeta["SESS_REPORTING_TO_HR"] = newUser.profile.reporting_to_hr;

        // newMeta["SESS_BRANCH_ID"] = newUser.branch.id;
        // newMeta["SESS_BRANCH_CODE"] = newUser.branch.code;
        // newMeta["SESS_BRANCH_NAME"] = newUser.branch.name;

        newMeta["SESS_ROLE_LIST"] = newUser.roles;
        newMeta["SESS_SCOPE_LIST"] = newUser.scopes;

        newMeta["SESS_GEOLOCATION"] = newMeta.geolocation?newMeta.geolocation:newUser?.geolocation;
    } else {
        newMeta["SESS_GEOLOCATION"] = newMeta.geolocation?newMeta.geolocation:"0,0";
    }

    if(!newMeta["SESS_PRIVILEGE_ID"]) newMeta["SESS_PRIVILEGE_ID"] = NO_PRIVILEGE_ID;

    newMeta["SESS_ACTIVE_SITE"] = newMeta?.appInfo?.appid || "-";
    newMeta["SESS_LOGIN_SITE"] = newMeta["SESS_ACTIVE_SITE"]
    newMeta["SESS_SITEID"] = newMeta["SESS_ACTIVE_SITE"]
    
    newMeta["ADMIN_PRIVILEGE_RANGE"] = 5;

    newMeta["SESS_CURRENT_DATE"] = moment().format("YYYY-MM-DD");
    newMeta["SESS_CURRENT_DATE_DMY"] = moment().format("D-M-Y");
    newMeta["SESS_CURRENT_DATETIME"] = moment().format("YYYY-MM-DD HH:mm:ss");
    newMeta["SESS_CURRENT_DAY"] = moment().format("D");
    newMeta["SESS_CURRENT_DAYNAME"] = moment().format("dddd");
    newMeta["SESS_CURRENT_MONTH"] = moment().format("M");
    newMeta["SESS_CURRENT_MONTH_NAME"] = moment().format("MMMM");
    newMeta["SESS_CURRENT_TIME"] = moment().format("HH:mm:ss");
    newMeta["SESS_CURRENT_YEAR"] = moment().format("Y");
    newMeta["SESS_DATE_YESTERDAY"] = moment().subtract(1, 'days').format("YYYY-MM-DD");

    newMeta["SESS_POLICY"] = {};
    
    newMeta["GEOLOCATION"] = newMeta["SESS_GEOLOCATION"];
    newMeta["CLIENT_IP"] = newMeta.remoteIP;
    newMeta["SERVER_IP"] =  newMeta.serverIP?newMeta.serverIP:newMeta.serverHost;
    
    //Load Environment Variables
    //Only the shared (global) variables and the caller's own tenant, never another tenant's
    //A variable can never replace a session / system value set above
    const envGuid = newMeta?.user?.guid || newMeta?.user?.tenantId;
    const RESERVED = /^(SESS_|META_|USERID$|CLIENT_IP$|SERVER_IP$|GEOLOCATION$|ADMIN_PRIVILEGE_RANGE$)/;
    const loadVars = function(vars) {
        _.each(vars || {}, function(value, key) {
            if(!RESERVED.test(String(key).toUpperCase())) newMeta[key] = value;
        });
    };
    loadVars(ENVIRONMENTS["global"]);
    if(envGuid) loadVars(ENVIRONMENTS[envGuid]);

    // console.log("META_INFO", newMeta);

    //Temporary session variables (TMP_*)
    const finalMeta = await SESSVAR.apply(newMeta);
    PROCESSED.set(finalMeta, moment().unix());

    return finalMeta;
}

//ctx.meta.user in the shape of a session record
function userFromIdentity(user) {
    return {
        guid: user.guid || user.tenantId,
        userId: user.userId,
        tenantId: user.tenantId || user.guid,
        username: user.username,
        privilege: { name: user.privilege },
        roles: user.roles
    };
}

function stripTrustedKeys(obj) {
    if(!obj || typeof obj !== "object") return {};

    const isTrustedKey = (v, k) => TRUSTED_KEYS.test(String(k));
    const clean = _.omitBy(obj, isTrustedKey);
    //_replace() also looks inside .data for a key
    if(clean.data && typeof clean.data === "object") clean.data = _.omitBy(clean.data, isTrustedKey);

    return clean;
}